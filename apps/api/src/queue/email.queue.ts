// The email queue: one BullMQ job per ScheduledEmail row.
//
// - jobId = ScheduledEmail.id, so enqueueing the same email twice is a no-op in Redis
//   (BullMQ ignores an add whose jobId already exists).
// - The job payload is ONLY the email id. Everything else (recipient, body, status) is
//   re-read from PostgreSQL when the job runs, so Postgres stays the single source of truth.
// - Delays are absolute times converted to "ms from now" at enqueue time; jobs sit in
//   Redis's delayed set (persisted by AOF) until due. No cron, no polling.
import { Queue, type JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { createRedisConnection } from '../lib/redis.js';

export const EMAIL_JOB_NAME = 'send-email';

export interface EmailJobData {
  emailId: string;
}

export const emailJobOptions = {
  attempts: env.EMAIL_JOB_ATTEMPTS,
  // Transient SMTP failures retry after base, 2×base, 4×base, … ms.
  backoff: { type: 'exponential', delay: env.EMAIL_JOB_BACKOFF_MS },
  // Keep finished jobs visible in Bull Board for a while, then let Redis reclaim memory.
  // Once removed, a re-add with the same id WOULD run again, which is why the worker
  // re-checks the database status before every send.
  removeOnComplete: { age: 24 * 3600, count: 10_000 },
  removeOnFail: { age: 7 * 24 * 3600 },
} satisfies JobsOptions;

let queue: Queue<EmailJobData> | null = null;
let connection: Redis | null = null;

export function getEmailQueue(): Queue<EmailJobData> {
  if (!queue) {
    // Producer side: fail fast instead of buffering commands forever when Redis is down.
    connection = createRedisConnection('queue', { maxRetriesPerRequest: 1 });
    queue = new Queue<EmailJobData>(env.EMAIL_QUEUE_NAME, {
      connection,
      defaultJobOptions: emailJobOptions,
    });
  }
  return queue;
}

export async function closeEmailQueue(): Promise<void> {
  if (queue) await queue.close();
  if (connection && connection.status !== 'end') await connection.quit().catch(() => undefined);
  queue = null;
  connection = null;
}

export interface EnqueueableEmail {
  id: string;
  scheduledAt: Date;
}

const ENQUEUE_CHUNK = 500;

function toBulkJob(email: EnqueueableEmail, now: number) {
  return {
    name: EMAIL_JOB_NAME,
    data: { emailId: email.id },
    opts: {
      ...emailJobOptions,
      jobId: email.id,
      delay: Math.max(0, email.scheduledAt.getTime() - now),
    },
  };
}

/** Adds one delayed job per email (chunked). Idempotent thanks to jobId = email id. */
export async function enqueueEmails(emails: EnqueueableEmail[]): Promise<void> {
  const q = getEmailQueue();
  for (let i = 0; i < emails.length; i += ENQUEUE_CHUNK) {
    const now = Date.now();
    await q.addBulk(emails.slice(i, i + ENQUEUE_CHUNK).map((e) => toBulkJob(e, now)));
  }
}

/** Rejects if `promise` doesn't settle in time (keeps API requests bounded when Redis hangs). */
export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
