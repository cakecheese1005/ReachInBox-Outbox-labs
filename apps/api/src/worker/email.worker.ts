// Builds the BullMQ Worker for the email queue.
import { Worker, type Job } from 'bullmq';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { createLogger } from '../lib/logger.js';
import { createRedisConnection } from '../lib/redis.js';
import { EmailStatus } from '../generated/prisma/client.js';
import type { EmailJobData } from '../queue/email.queue.js';
import {
  createEmailProcessor,
  type ProcessOutcome,
  type ProcessorHooks,
} from './email.processor.js';
import { refreshCampaignCompletion } from './campaign-status.js';

const log = createLogger('worker');

export interface EmailWorkerOptions {
  concurrency?: number;
  hooks?: ProcessorHooks;
  /** BullMQ lock length; a crashed worker's job is re-dispatched after roughly this long. */
  lockDuration?: number;
  stalledInterval?: number;
}

export function createEmailWorker(opts: EmailWorkerOptions = {}) {
  // Workers use blocking Redis commands: BullMQ requires maxRetriesPerRequest = null.
  const connection = createRedisConnection('worker', { maxRetriesPerRequest: null });

  const worker = new Worker<EmailJobData, ProcessOutcome>(
    env.EMAIL_QUEUE_NAME,
    createEmailProcessor(opts.hooks),
    {
      connection,
      concurrency: opts.concurrency ?? env.WORKER_CONCURRENCY,
      lockDuration: opts.lockDuration ?? 30_000,
      ...(opts.stalledInterval ? { stalledInterval: opts.stalledInterval } : {}),
      // A job whose worker died is retried once by BullMQ's stall detection; the processor's
      // recovery logic decides whether resending is safe.
      maxStalledCount: 1,
    },
  );

  worker.on('failed', (job, err) => void onJobFailed(job, err));
  worker.on('error', (err) => log.error({ err: err.message }, 'worker error'));

  return {
    worker,
    async close() {
      await worker.close(); // waits for in-flight jobs to finish
      if (connection.status !== 'end') await connection.quit().catch(() => undefined);
    },
  };
}

/**
 * Backstop for failures that bypass the processor's own bookkeeping. BullMQ fails a job
 * WITHOUT running our code when it stalls more than maxStalledCount times (repeated worker
 * crashes). Make sure the row doesn't stay pending forever.
 */
async function onJobFailed(job: Job<EmailJobData> | undefined, err: Error): Promise<void> {
  if (!job) return;
  const finalAttempt = job.attemptsMade >= (job.opts.attempts ?? 1);
  const stalled = /stalled/i.test(err.message);
  if (!stalled && !(finalAttempt && err.name !== 'UnrecoverableError')) return;

  try {
    const row = await prisma.scheduledEmail.findUnique({
      where: { id: job.data.emailId },
      select: { status: true, sendAttemptAt: true, campaignId: true },
    });
    if (!row || row.status === EmailStatus.SENT || row.status === EmailStatus.FAILED) return;
    await prisma.scheduledEmail.updateMany({
      where: {
        id: job.data.emailId,
        status: { in: [EmailStatus.SCHEDULED, EmailStatus.PROCESSING] },
      },
      data: {
        status: EmailStatus.FAILED,
        lockedAt: null,
        errorMessage: (row.sendAttemptAt
          ? `Delivery outcome unknown: ${err.message}`
          : `Job failed: ${err.message}`
        ).slice(0, 1000),
      },
    });
    await refreshCampaignCompletion(row.campaignId);
    log.warn(
      { emailId: job.data.emailId, err: err.message },
      'marked FAILED from failed-job event',
    );
  } catch (e) {
    log.error({ err: e, emailId: job.data.emailId }, 'could not record job failure');
  }
}
