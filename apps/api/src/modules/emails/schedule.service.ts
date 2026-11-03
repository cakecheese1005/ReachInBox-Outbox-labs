// POST /api/emails/schedule — the write path.
//
//   1. Idempotency-Key already used by this user?  → replay (same payload) or 409 (different)
//   2. Sender must belong to the user and be active
//   3. ONE transaction: campaign row + one ScheduledEmail row per recipient
//   4. AFTER commit: one delayed BullMQ job per row (jobId = row id)
//
// Why DB first, queue second: if we enqueued first, a job could fire before its row was
// committed (or for a transaction that rolled back). With DB first, the worst case is a
// committed row without a job, which is detectable and repairable (replay with the same
// Idempotency-Key, or reconciliation on startup). A job without a row would just be a no-op.
import { randomUUID } from 'node:crypto';
import type { ScheduleEmailsResponse } from '@reachinbox/shared';
import { prisma } from '../../lib/prisma.js';
import { sha256 } from '../../lib/crypto.js';
import { createLogger } from '../../lib/logger.js';
import { AppError } from '../../middleware/errors.js';
import { EmailStatus, Prisma, type EmailCampaign } from '../../generated/prisma/client.js';
import { enqueueEmails, withTimeout } from '../../queue/email.queue.js';
import type { ScheduleEmailsInput } from './schedule.schema.js';
import { dedupeRecipients, planSendTimes } from './schedule-plan.js';

const log = createLogger('schedule');
const INSERT_CHUNK = 1000; // 1000 rows × ~11 params stays far below Postgres's 65 535-param limit
const ENQUEUE_TIMEOUT_MS = 15_000;

export interface ScheduleOutcome {
  response: ScheduleEmailsResponse;
  /** 201 for a new campaign, 200 for a replay. */
  httpStatus: 200 | 201;
}

/** Deterministic per-email key: one email per recipient per campaign, retries can't duplicate. */
export const emailIdempotencyKey = (campaignId: string, recipient: string) =>
  sha256(`${campaignId}:${recipient}`);

function hashRequest(input: ScheduleEmailsInput): string {
  // Stable field order; recipients already normalized by the schema.
  return sha256(
    JSON.stringify([
      input.senderAccountId,
      input.subject,
      input.body,
      input.recipients,
      new Date(input.startAt).toISOString(),
      input.delayBetweenEmailsSeconds,
      input.hourlyLimit,
    ]),
  );
}

export async function scheduleEmails(
  userId: string,
  input: ScheduleEmailsInput,
  idempotencyKey: string,
): Promise<ScheduleOutcome> {
  const requestHash = hashRequest(input);
  const { unique: recipients, duplicates } = dedupeRecipients(input.recipients);

  // 1. Replay?
  const existing = await prisma.emailCampaign.findUnique({
    where: { userId_idempotencyKey: { userId, idempotencyKey } },
  });
  if (existing) return replay(existing, requestHash, duplicates);

  // 2. Sender ownership — the user id comes from the session, never from the body.
  const sender = await prisma.senderAccount.findFirst({
    where: { id: input.senderAccountId, userId },
    select: { id: true, isActive: true },
  });
  if (!sender) throw new AppError(404, 'SENDER_NOT_FOUND', 'Sender account not found');
  if (!sender.isActive) throw new AppError(409, 'SENDER_INACTIVE', 'Sender account is deactivated');

  // 3. Plan + persist atomically.
  const requestedStart = new Date(input.startAt);
  const startAt = requestedStart.getTime() < Date.now() ? new Date() : requestedStart; // past = ASAP
  const delayMs = input.delayBetweenEmailsSeconds * 1000;
  const sendTimes = planSendTimes(recipients.length, startAt, delayMs, input.hourlyLimit);

  const campaignId = randomUUID();
  const rows = recipients.map((recipient, i) => ({
    id: randomUUID(), // generated here so we know every job id without re-reading
    campaignId,
    userId,
    senderAccountId: sender.id,
    recipient,
    subject: input.subject,
    body: input.body,
    scheduledAt: sendTimes[i]!,
    idempotencyKey: emailIdempotencyKey(campaignId, recipient),
  }));

  let campaign: EmailCampaign;
  try {
    campaign = await prisma.$transaction(
      async (tx) => {
        const created = await tx.emailCampaign.create({
          data: {
            id: campaignId,
            userId,
            senderAccountId: sender.id,
            subject: input.subject,
            body: input.body,
            startAt,
            delayBetweenMs: delayMs,
            hourlyLimit: input.hourlyLimit,
            totalRecipients: rows.length,
            idempotencyKey,
            requestHash,
          },
        });
        for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
          await tx.scheduledEmail.createMany({ data: rows.slice(i, i + INSERT_CHUNK) });
        }
        return created;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
  } catch (err) {
    // Two identical requests raced: the unique (userId, idempotencyKey) index let only one
    // transaction commit. The loser replays the winner's result.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const winner = await prisma.emailCampaign.findUnique({
        where: { userId_idempotencyKey: { userId, idempotencyKey } },
      });
      if (winner) return replay(winner, requestHash, duplicates);
    }
    throw err;
  }

  // 4. Enqueue after commit.
  await enqueueOrExplain(campaign.id, rows);

  log.info({ campaignId, userId, emails: rows.length }, 'campaign scheduled');
  return {
    httpStatus: 201,
    response: buildResponse(campaign, {
      scheduledCount: rows.length,
      duplicatesRemoved: duplicates,
      first: rows[0]?.scheduledAt ?? null,
      last: rows.at(-1)?.scheduledAt ?? null,
      replayed: false,
    }),
  };
}

async function enqueueOrExplain(
  campaignId: string,
  emails: { id: string; scheduledAt: Date }[],
): Promise<void> {
  try {
    await withTimeout(enqueueEmails(emails), ENQUEUE_TIMEOUT_MS, 'enqueue');
  } catch (err) {
    log.error({ err, campaignId }, 'emails saved but enqueue failed');
    // The rows are committed. Retrying with the SAME Idempotency-Key replays this campaign
    // and re-enqueues its pending emails; startup reconciliation is the fallback.
    throw new AppError(
      503,
      'QUEUE_UNAVAILABLE',
      'Emails were saved but could not be queued. Retry the request with the same Idempotency-Key.',
      { campaignId },
    );
  }
}

async function replay(
  campaign: EmailCampaign,
  requestHash: string,
  duplicatesRemoved: number,
): Promise<ScheduleOutcome> {
  if (campaign.requestHash !== requestHash) {
    throw new AppError(
      409,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different request',
    );
  }

  // Heal a previous partial failure (rows committed, enqueue failed). Already-queued jobs
  // are ignored by BullMQ because their jobId exists.
  const pending = await prisma.scheduledEmail.findMany({
    where: {
      campaignId: campaign.id,
      status: { in: [EmailStatus.SCHEDULED, EmailStatus.PROCESSING] },
    },
    select: { id: true, scheduledAt: true },
  });
  if (pending.length > 0) await enqueueOrExplain(campaign.id, pending);

  const range = await prisma.scheduledEmail.aggregate({
    where: { campaignId: campaign.id },
    _min: { scheduledAt: true },
    _max: { scheduledAt: true },
  });

  log.info({ campaignId: campaign.id, requeued: pending.length }, 'idempotent replay');
  return {
    httpStatus: 200,
    response: buildResponse(campaign, {
      scheduledCount: campaign.totalRecipients,
      duplicatesRemoved,
      first: range._min.scheduledAt,
      last: range._max.scheduledAt,
      replayed: true,
    }),
  };
}

function buildResponse(
  c: EmailCampaign,
  extra: {
    scheduledCount: number;
    duplicatesRemoved: number;
    first: Date | null;
    last: Date | null;
    replayed: boolean;
  },
): ScheduleEmailsResponse {
  return {
    campaign: {
      id: c.id,
      status: c.status,
      senderAccountId: c.senderAccountId,
      subject: c.subject,
      startAt: c.startAt.toISOString(),
      delayBetweenEmailsSeconds: c.delayBetweenMs / 1000,
      hourlyLimit: c.hourlyLimit,
      totalRecipients: c.totalRecipients,
      createdAt: c.createdAt.toISOString(),
    },
    scheduledCount: extra.scheduledCount,
    duplicatesRemoved: extra.duplicatesRemoved,
    firstScheduledAt: extra.first?.toISOString() ?? null,
    lastScheduledAt: extra.last?.toISOString() ?? null,
    replayed: extra.replayed,
  };
}
