// Rate-limit alerts go through their own BullMQ queue, so Slack being slow or down can never
// delay or fail an email job.
//
// De-duplication: one alert per (sender, rate-limit window).
//   jobId = "rate-limit-<senderId>-<windowStart>"
// Hundreds of deferred emails in the same window all try to add the same jobId; BullMQ keeps
// only the first. The job is delayed by SLACK_NOTIFY_DEBOUNCE_MS, so by the time it runs the
// deferral counter includes the whole burst, and one message reports the total.
import { Queue, type JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { createRedisConnection } from '../lib/redis.js';

export const RATE_LIMIT_ALERT_JOB = 'rate-limit-alert';

export interface RateLimitAlertData {
  userId: string;
  senderId: string;
  /** Window in which the limit was hit. */
  windowStart: number;
  windowMs: number;
  hourlyLimit: number;
  /** Slot of the first deferred email: when sending resumes. */
  firstDeferredSlotAt: number;
}

const alertJobOptions = {
  attempts: 6,
  // Slack outages / 429s: base, 2×base, 4×base…
  backoff: { type: 'exponential', delay: env.SLACK_NOTIFY_RETRY_BACKOFF_MS },
  // Keep the finished job (and therefore its jobId) at least until the window is over, so a
  // late deferral in the same window can't add a second alert.
  removeOnComplete: { age: Math.ceil((3 * env.RATE_LIMIT_WINDOW_MS) / 1000) },
  removeOnFail: { age: 7 * 24 * 3600 },
} satisfies JobsOptions;

let queue: Queue<RateLimitAlertData> | null = null;
let connection: Redis | null = null;

export function getNotificationQueue(): Queue<RateLimitAlertData> {
  if (!queue) {
    connection = createRedisConnection('notify-queue', { maxRetriesPerRequest: 1 });
    queue = new Queue<RateLimitAlertData>(env.NOTIFICATION_QUEUE_NAME, {
      connection,
      defaultJobOptions: alertJobOptions,
    });
  }
  return queue;
}

export async function closeNotificationQueue(): Promise<void> {
  if (queue) await queue.close();
  if (connection && connection.status !== 'end') await connection.quit().catch(() => undefined);
  queue = null;
  connection = null;
}

export const rateLimitAlertJobId = (senderId: string, windowStart: number) =>
  `rate-limit-${senderId}-${windowStart}`;

/** Idempotent: calling it 500 times for one window still yields one job. */
export async function scheduleRateLimitAlert(data: RateLimitAlertData): Promise<void> {
  await getNotificationQueue().add(RATE_LIMIT_ALERT_JOB, data, {
    jobId: rateLimitAlertJobId(data.senderId, data.windowStart),
    delay: env.SLACK_NOTIFY_DEBOUNCE_MS,
  });
}
