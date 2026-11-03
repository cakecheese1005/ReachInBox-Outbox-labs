// API process entry point.
import { env } from './config/env.js';
import { createApp } from './app.js';
import { createLogger } from './lib/logger.js';
import { disconnectPrisma } from './lib/prisma.js';
import { closeRedis } from './lib/redis.js';
import { closeElastic } from './lib/elasticsearch.js';
import { installShutdownHandlers, onShutdown } from './lib/shutdown.js';
import { checkAll } from './lib/health.js';
import { closeEmailQueue } from './queue/email.queue.js';
import { closeNotificationQueue } from './queue/notification.queue.js';
import { reconcileQueue } from './queue/reconcile.js';

const log = createLogger('api');

installShutdownHandlers();

// Registered first → closed last (shutdown runs closers in reverse).
onShutdown('elasticsearch', closeElastic);
onShutdown('redis', () => closeRedis());
onShutdown('postgres', disconnectPrisma);
onShutdown('email-queue', closeEmailQueue);
onShutdown('notification-queue', closeNotificationQueue); // opened by Bull Board

const server = createApp().listen(env.API_PORT, () => {
  log.info({ port: env.API_PORT, url: env.API_BASE_URL }, 'API listening');

  // Report dependency state on boot, but don't exit: /health/ready exposes it,
  // and Redis/ES clients reconnect on their own when the service comes up.
  void checkAll().then((deps) => {
    for (const d of deps) {
      const level = d.status === 'up' ? 'info' : 'warn';
      log[level]({ dep: d.name, status: d.status, error: d.error }, 'dependency check');
    }
  });

  // If a previous API process died between committing emails and enqueueing them,
  // this re-enqueues those rows. Idempotent (jobId = email id).
  void reconcileQueue('api-startup').catch((err) =>
    log.error({ err }, 'startup queue reconciliation failed'),
  );
});

server.on('error', (err: NodeJS.ErrnoException) => {
  log.fatal({ err: err.message, port: env.API_PORT }, 'HTTP server failed to start');
  process.exit(1);
});

// Registered last → closed first: stop accepting requests, let in-flight ones finish.
onShutdown(
  'http-server',
  () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeIdleConnections(); // drop idle keep-alive sockets so close() can complete
    }),
);
