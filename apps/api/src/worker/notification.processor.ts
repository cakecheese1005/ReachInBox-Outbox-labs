// Turns one rate-limit event into one Slack message.
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { createLogger } from '../lib/logger.js';
import { createRedisConnection, redis } from '../lib/redis.js';
import { SlackApiError, type SlackMessage } from '../lib/slack.js';
import { deliverSlackMessage } from '../modules/slack/slack.service.js';
import { getWindowUsage } from '../queue/rate-limiter.js';
import type { RateLimitAlertData } from '../queue/notification.queue.js';

const log = createLogger('notifier');

export type AlertOutcome =
  | { outcome: 'sent'; via: string; deferred: number }
  | { outcome: 'skipped'; reason: 'not_connected' | 'no_channel' | 'already_sent' | 'sender_gone' };

/** Second line of de-duplication, after the deterministic jobId. */
const sentKey = (d: RateLimitAlertData) => `slack:alert-sent:${d.senderId}:${d.windowStart}`;

const fmt = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z').replace('T', ' ');
const windowLabel = (ms: number) =>
  ms % 3_600_000 === 0 ? 'hour' : `${Math.round(ms / 1000)}-second window`;

export function buildRateLimitMessage(input: {
  senderEmail: string;
  senderName: string;
  hourlyLimit: number;
  windowStart: number;
  windowEnd: number;
  deferred: number;
  resumesAt: number;
  lastSlotAt: number | null;
  windowMs: number;
}): SlackMessage {
  const unit = windowLabel(input.windowMs);
  const range =
    input.lastSlotAt && input.lastSlotAt > input.resumesAt
      ? `${fmt(input.resumesAt)} → ~${fmt(input.lastSlotAt)}`
      : fmt(input.resumesAt);
  const text =
    `⏸️ Rate limit reached for ${input.senderName} <${input.senderEmail}>: ` +
    `${input.hourlyLimit} emails per ${unit}. ${input.deferred} email(s) deferred; ` +
    `sending resumes at ${fmt(input.resumesAt)}.`;
  return {
    text,
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: '⏸️ Sending limit reached', emoji: true },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Sender*\n${input.senderName}\n\`${input.senderEmail}\`` },
          { type: 'mrkdwn', text: `*Limit*\n${input.hourlyLimit} emails per ${unit}` },
          { type: 'mrkdwn', text: `*Deferred emails*\n${input.deferred}` },
          { type: 'mrkdwn', text: `*Next eligible window*\n${fmt(input.windowEnd)}` },
        ],
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text:
              `Window ${fmt(input.windowStart)} – ${fmt(input.windowEnd)}. ` +
              `Deferred emails are rescheduled automatically (not dropped): ${range}.`,
          },
        ],
      },
    ],
  };
}

export async function processRateLimitAlert(job: Job<RateLimitAlertData>): Promise<AlertOutcome> {
  const d = job.data;
  if (await redis.exists(sentKey(d))) return { outcome: 'skipped', reason: 'already_sent' };

  const sender = await prisma.senderAccount.findUnique({
    where: { id: d.senderId },
    select: { email: true, displayName: true },
  });
  if (!sender) return { outcome: 'skipped', reason: 'sender_gone' };

  const usage = await getWindowUsage(d.senderId, d.windowStart, d.windowMs);
  const message = buildRateLimitMessage({
    senderEmail: sender.email,
    senderName: sender.displayName,
    hourlyLimit: d.hourlyLimit,
    windowStart: usage.windowStart,
    windowEnd: usage.windowEnd,
    deferred: Math.max(usage.deferred, 1),
    resumesAt: d.firstDeferredSlotAt,
    lastSlotAt: usage.nextFreeAt,
    windowMs: d.windowMs,
  });

  try {
    const result = await deliverSlackMessage(d.userId, message);
    if (!result.delivered) {
      log.info(
        { userId: d.userId, senderId: d.senderId, reason: result.reason },
        'no Slack alert: integration missing',
      );
      return { outcome: 'skipped', reason: result.reason };
    }
    await redis.set(sentKey(d), '1', 'PX', 3 * d.windowMs);
    log.info(
      { senderId: d.senderId, deferred: usage.deferred, via: result.via },
      'rate-limit alert sent to Slack',
    );
    return { outcome: 'sent', via: result.via, deferred: usage.deferred };
  } catch (err) {
    if (err instanceof SlackApiError && err.kind !== 'retryable') {
      // Token revoked, webhook gone, bad request… retrying can't help.
      throw new UnrecoverableError(err.message);
    }
    throw err; // retryable: BullMQ backs off and tries again
  }
}

export function createNotificationWorker(opts: { concurrency?: number } = {}) {
  const connection = createRedisConnection('notify-worker', { maxRetriesPerRequest: null });
  const worker = new Worker<RateLimitAlertData, AlertOutcome>(
    env.NOTIFICATION_QUEUE_NAME,
    processRateLimitAlert,
    { connection, concurrency: opts.concurrency ?? 2 },
  );
  worker.on('failed', (job, err) =>
    log.warn(
      { jobId: job?.id, attempts: job?.attemptsMade, err: err.message },
      'rate-limit alert failed',
    ),
  );
  worker.on('error', (err) => log.error({ err: err.message }, 'notification worker error'));
  return {
    worker,
    async close() {
      await worker.close();
      if (connection.status !== 'end') await connection.quit().catch(() => undefined);
    },
  };
}
