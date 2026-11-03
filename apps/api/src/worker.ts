// Worker process entry point: consumes the email queue.
import { env } from './config/env.js';
import { createLogger } from './lib/logger.js';
import { disconnectPrisma } from './lib/prisma.js';
import { closeRedis, redis } from './lib/redis.js';
import { closeElastic } from './lib/elasticsearch.js';
import { closeTransporters } from './lib/smtp.js';
import { installShutdownHandlers, isShuttingDown, onShutdown } from './lib/shutdown.js';
import { checkAll } from './lib/health.js';
import { closeEmailQueue } from './queue/email.queue.js';
import { reconcileQueue } from './queue/reconcile.js';
import { createEmailWorker } from './worker/email.worker.js';
import { createNotificationWorker } from './worker/notification.processor.js';
import { closeNotificationQueue } from './queue/notification.queue.js';

const log = createLogger('worker');

installShutdownHandlers();

// Closers run in reverse: worker first (finishes in-flight jobs), connections last.
onShutdown('elasticsearch', closeElastic);
onShutdown('redis', () => closeRedis());
onShutdown('postgres', disconnectPrisma);
onShutdown('smtp-transporters', closeTransporters);
onShutdown('email-queue', closeEmailQueue);
onShutdown('notification-queue', closeNotificationQueue);

async function runReconcile(reason: string): Promise<void> {
  try {
    await reconcileQueue(reason);
  } catch (err) {
    log.error({ err, reason }, 'queue reconciliation failed');
  }
}

async function main(): Promise<void> {
  for (const d of await checkAll()) {
    const level = d.status === 'up' ? 'info' : 'warn';
    log[level]({ dep: d.name, status: d.status, error: d.error }, 'dependency check');
  }

  const notificationWorker = createNotificationWorker();
  onShutdown('notification-worker', () => notificationWorker.close());
  const emailWorker = createEmailWorker();
  onShutdown('bullmq-worker', () => emailWorker.close());

  log.info(
    {
      concurrency: env.WORKER_CONCURRENCY,
      queue: env.EMAIL_QUEUE_NAME,
      attempts: env.EMAIL_JOB_ATTEMPTS,
      maxPerHourPerSender: env.MAX_EMAILS_PER_HOUR_PER_SENDER,
      minDelaySeconds: env.MIN_DELAY_BETWEEN_EMAILS_SECONDS,
      rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,
    },
    'email worker started',
  );

  // Make Redis match Postgres once at startup…
  await runReconcile('worker-startup');

  // …and again whenever Redis comes back after an outage (it may have lost recent writes).
  // Event-driven, not a timer.
  let seenFirstReady = redis.status === 'ready';
  redis.on('ready', () => {
    if (!seenFirstReady) {
      seenFirstReady = true;
      return;
    }
    if (!isShuttingDown()) void runReconcile('redis-reconnected');
  });
}

void main().catch((err) => {
  log.fatal({ err }, 'worker failed to start');
  process.exit(1);
});
