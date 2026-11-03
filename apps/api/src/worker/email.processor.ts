// The send pipeline for ONE email job.
//
// State machine (PostgreSQL is authoritative; the BullMQ job is just a wake-up call):
//
//   SCHEDULED ──rate-limit gate──claim──▶ PROCESSING ──SMTP ok──▶ SENT
//       ▲  │                                  │
//       │  └─ no slot yet: scheduledAt := reserved slot, job delayed until then (stays SCHEDULED)
//       │                                     │
//       └── transient error ─┤ (released, BullMQ retries with exponential backoff)
//                            ├── permanent error / last attempt ──▶ FAILED
//                            └── ambiguous (may have been delivered) ──▶ FAILED "outcome unknown"
//
// Every transition is a conditional UPDATE (WHERE status = expected), so two workers can never
// both move the same row, and a stale job can never resend a SENT email.
import { DelayedError, UnrecoverableError, type Job } from 'bullmq';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { createLogger } from '../lib/logger.js';
import { classifySmtpError, sendViaSmtp } from '../lib/smtp.js';
import {
  EmailStatus,
  type ScheduledEmail,
  type SenderAccount,
} from '../generated/prisma/client.js';
import type { EmailJobData } from '../queue/email.queue.js';
import { acquireSendSlot, effectiveLimits } from '../queue/rate-limiter.js';
import { scheduleRateLimitAlert } from '../queue/notification.queue.js';
import { deleteSentMarker, readSentMarker, writeSentMarker } from './sent-marker.js';
import { markCampaignRunning, refreshCampaignCompletion } from './campaign-status.js';

const baseLog = createLogger('processor');

/** Jobs may fire this early (clock skew, rounding) and still count as due. */
const EARLY_TOLERANCE_MS = 1_000;

export type ProcessOutcome =
  | { outcome: 'sent'; messageId: string }
  | {
      outcome: 'skipped';
      reason: 'not_found' | 'already_sent' | 'already_failed' | 'claimed_elsewhere';
    }
  | { outcome: 'repaired_sent'; messageId: string };

type EmailWithSender = ScheduledEmail & { senderAccount: SenderAccount };

/** Overridable for tests (e.g. to simulate a crash at a precise point). */
export interface ProcessorHooks {
  afterSmtpAccepted?: (emailId: string) => Promise<void> | void;
}

export function createEmailProcessor(hooks: ProcessorHooks = {}) {
  return async function processEmailJob(
    job: Job<EmailJobData>,
    token?: string,
  ): Promise<ProcessOutcome> {
    const { emailId } = job.data;
    const attempt = job.attemptsMade + 1;
    const maxAttempts = job.opts.attempts ?? 1;
    const log = baseLog.child({ emailId, jobId: job.id, attempt, maxAttempts });

    const email = await prisma.scheduledEmail.findUnique({
      where: { id: emailId },
      include: { senderAccount: true },
    });

    // ── 1. Is there still something to do? ────────────────────
    if (!email) {
      log.warn('email row no longer exists, dropping job');
      return { outcome: 'skipped', reason: 'not_found' };
    }
    if (email.status === EmailStatus.SENT) {
      log.info('already sent, not sending again');
      return { outcome: 'skipped', reason: 'already_sent' };
    }
    if (email.status === EmailStatus.FAILED) {
      return { outcome: 'skipped', reason: 'already_failed' };
    }
    if (email.status === EmailStatus.PROCESSING) {
      // Only a crash (or a stalled worker) leaves a row PROCESSING when its job starts.
      const recovered = await recoverInterruptedSend(email, job, token, log);
      if (recovered) return recovered;
      // Otherwise it was reset to SCHEDULED and we continue normally.
    }

    // ── 2. Is it due? ─────────────────────────────────────────
    // The row's scheduledAt wins over the job's delay (e.g. it was rescheduled).
    const dueAt = email.scheduledAt.getTime();
    if (dueAt > Date.now() + EARLY_TOLERANCE_MS) {
      await job.moveToDelayed(dueAt, token);
      throw new DelayedError();
    }

    // ── 3. Can this sender still send? ────────────────────────
    if (!email.senderAccount.isActive) {
      await markFailed(email.id, 'Sender account was deactivated before sending', false);
      throw new UnrecoverableError('Sender account deactivated');
    }

    // ── 3b. Per-sender throttle: hourly limit + minimum gap (atomic, Redis) ──
    const limits = effectiveLimits(email.senderAccount);
    const slot = await acquireSendSlot({
      senderId: email.senderAccountId,
      emailId: email.id,
      ...limits,
    });
    if (!slot.granted) {
      // Not this email's turn yet. It already OWNS the slot returned, so it is rescheduled
      // exactly once to that time (no retry loop, no failure, no attempt consumed).
      await prisma.scheduledEmail.updateMany({
        where: { id: email.id, status: EmailStatus.SCHEDULED },
        data: {
          scheduledAt: new Date(slot.slotAt),
          ...(slot.reason === 'hourly_limit' ? { rescheduleCount: { increment: 1 } } : {}),
        },
      });
      if (slot.reason === 'hourly_limit') {
        log.warn(
          {
            slotAt: new Date(slot.slotAt).toISOString(),
            deferredInWindow: slot.deferredInWindow,
            ...limits,
          },
          'hourly limit reached: email rescheduled',
        );
        // Never let alerting block or fail the email itself.
        await scheduleRateLimitAlert({
          userId: email.userId,
          senderId: email.senderAccountId,
          windowStart: slot.windowStart,
          windowMs: env.RATE_LIMIT_WINDOW_MS,
          hourlyLimit: limits.hourlyLimit,
          firstDeferredSlotAt: slot.slotAt,
        }).catch((err: unknown) => log.error({ err }, 'could not queue rate-limit alert'));
      }
      await job.moveToDelayed(slot.slotAt, token);
      throw new DelayedError();
    }

    // ── 4. Claim: SCHEDULED → PROCESSING (atomic) ─────────────
    const claimed = await prisma.scheduledEmail.updateMany({
      where: { id: email.id, status: EmailStatus.SCHEDULED },
      data: { status: EmailStatus.PROCESSING, lockedAt: new Date(), sendAttemptAt: null },
    });
    if (claimed.count === 0) {
      log.info('row was claimed or finished by someone else');
      return { outcome: 'skipped', reason: 'claimed_elsewhere' };
    }
    await markCampaignRunning(email.campaignId);

    // ── 5. Record intent, then hand to SMTP ───────────────────
    await prisma.scheduledEmail.update({
      where: { id: email.id },
      data: { sendAttemptAt: new Date() },
    });

    let result: { messageId: string; previewUrl: string | null };
    try {
      result = await sendViaSmtp(email.senderAccount, {
        emailId: email.id,
        idempotencyKey: email.idempotencyKey,
        recipient: email.recipient,
        subject: email.subject,
        body: email.body,
      });
    } catch (err) {
      return handleSendFailure(email, err, attempt, maxAttempts, log);
    }

    // ── 6. Success: marker first (second store), then the authoritative DB write ──
    await writeSentMarker(email.id, {
      messageId: result.messageId,
      previewUrl: result.previewUrl,
      acceptedAt: new Date().toISOString(),
    });
    await hooks.afterSmtpAccepted?.(email.id);

    try {
      await retry(() =>
        prisma.scheduledEmail.update({
          where: { id: email.id },
          data: {
            status: EmailStatus.SENT,
            sentAt: new Date(),
            providerMessageId: result.messageId,
            previewUrl: result.previewUrl,
            errorMessage: null,
            lockedAt: null,
          },
        }),
      );
    } catch (dbErr) {
      // The email IS delivered. Never retry the job (that could resend). The Redis marker
      // lets the next look at this row (reconciliation → job → recovery) repair it to SENT.
      log.error(
        { err: dbErr, messageId: result.messageId },
        'CRITICAL: SMTP accepted the email but the SENT status could not be saved',
      );
      throw new UnrecoverableError('Sent, but status update failed; will be repaired from marker');
    }

    await deleteSentMarker(email.id);
    await refreshCampaignCompletion(email.campaignId);
    log.info({ messageId: result.messageId, previewUrl: result.previewUrl }, 'email sent');
    return { outcome: 'sent', messageId: result.messageId };
  };
}

// ─────────────────────────────────────────────────────────────

async function handleSendFailure(
  email: EmailWithSender,
  err: unknown,
  attempt: number,
  maxAttempts: number,
  log: typeof baseLog,
): Promise<never> {
  const { kind, message } = classifySmtpError(err);

  if (kind === 'ambiguous') {
    log.error({ err: message }, 'connection lost after message was sent: outcome unknown');
    await markFailed(
      email.id,
      `Delivery outcome unknown (connection lost after sending the message): ${message}. ` +
        'Not retried automatically to avoid a duplicate.',
      true,
    );
    throw new UnrecoverableError(message);
  }

  if (kind === 'permanent' || attempt >= maxAttempts) {
    const reason =
      kind === 'permanent' ? 'Permanent SMTP error' : `Gave up after ${attempt} attempts`;
    log.warn({ err: message, kind }, 'email failed permanently');
    await markFailed(email.id, `${reason}: ${message}`, true);
    throw new UnrecoverableError(message);
  }

  // Transient: the message was NOT accepted. Release the claim so the retry can re-claim it.
  log.warn({ err: message }, 'transient SMTP error, will retry with backoff');
  await prisma.scheduledEmail.updateMany({
    where: { id: email.id, status: EmailStatus.PROCESSING },
    data: {
      status: EmailStatus.SCHEDULED,
      lockedAt: null,
      sendAttemptAt: null,
      retryCount: { increment: 1 },
      errorMessage: message,
    },
  });
  throw err instanceof Error ? err : new Error(message); // BullMQ schedules the backoff retry
}

/**
 * A row is PROCESSING when its job starts only if a previous run was interrupted.
 * Returns a terminal outcome, or null after resetting the row to SCHEDULED (safe to send).
 */
async function recoverInterruptedSend(
  email: EmailWithSender,
  job: Job<EmailJobData>,
  token: string | undefined,
  log: typeof baseLog,
): Promise<ProcessOutcome | null> {
  // a) SMTP accepted it before the crash (write-ahead marker) → repair, don't resend.
  const marker = await readSentMarker(email.id);
  if (marker) {
    await prisma.scheduledEmail.updateMany({
      where: { id: email.id, status: EmailStatus.PROCESSING },
      data: {
        status: EmailStatus.SENT,
        sentAt: new Date(marker.acceptedAt),
        providerMessageId: marker.messageId,
        previewUrl: marker.previewUrl,
        errorMessage: null,
        lockedAt: null,
      },
    });
    await deleteSentMarker(email.id);
    await refreshCampaignCompletion(email.campaignId);
    log.warn({ messageId: marker.messageId }, 'repaired row to SENT from SMTP-accepted marker');
    return { outcome: 'repaired_sent', messageId: marker.messageId };
  }

  // b) Claimed very recently: another worker may still be mid-send (e.g. a stalled but
  //    alive process). Check again once the lease has expired.
  const leaseEnds = (email.lockedAt?.getTime() ?? 0) + env.SENDING_LEASE_MS;
  if (Date.now() < leaseEnds) {
    log.info({ leaseEnds: new Date(leaseEnds).toISOString() }, 'row is leased, re-checking later');
    await job.moveToDelayed(leaseEnds, token);
    throw new DelayedError();
  }

  // c) Never handed to SMTP → nothing was sent → safe to send now.
  if (!email.sendAttemptAt) {
    await prisma.scheduledEmail.updateMany({
      where: { id: email.id, status: EmailStatus.PROCESSING },
      data: { status: EmailStatus.SCHEDULED, lockedAt: null },
    });
    log.warn('previous attempt stopped before SMTP; sending now');
    return null;
  }

  // d) Handed to SMTP, no record of the result → may or may not have been delivered.
  //    At-most-once: mark FAILED for review instead of risking a duplicate.
  await markFailed(
    email.id,
    'Delivery outcome unknown: the worker stopped after handing the message to SMTP. ' +
      'Not retried automatically to avoid a duplicate.',
    false,
  );
  log.error('interrupted after SMTP hand-off: marked FAILED (outcome unknown)');
  throw new UnrecoverableError('Delivery outcome unknown after interruption');
}

async function markFailed(emailId: string, message: string, countAttempt: boolean): Promise<void> {
  const email = await prisma.scheduledEmail.update({
    where: { id: emailId },
    data: {
      status: EmailStatus.FAILED,
      errorMessage: message.slice(0, 1000),
      lockedAt: null,
      ...(countAttempt ? { retryCount: { increment: 1 } } : {}),
    },
    select: { campaignId: true },
  });
  await refreshCampaignCompletion(email.campaignId);
}

/** Retries a DB write a few times (Postgres blip) — used only after SMTP success. */
async function retry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 200 * 2 ** i));
    }
  }
  throw lastErr;
}
