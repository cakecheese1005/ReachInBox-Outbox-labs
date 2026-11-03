// Graceful shutdown shared by the API and worker processes.
//
// Each process registers "closers" as it opens resources. On SIGINT/SIGTERM (or a fatal error)
// they run in REVERSE registration order: things opened last (HTTP server, queue workers)
// stop first, then the connections they depend on (Postgres, Redis, Elasticsearch).
// A hard timeout guarantees the process exits even if a closer hangs.
import { env } from '../config/env.js';
import { createLogger } from './logger.js';

const log = createLogger('shutdown');

type Closer = { name: string; close: () => Promise<void> | void };

const closers: Closer[] = [];
let shuttingDown = false;

export function onShutdown(name: string, close: Closer['close']): void {
  closers.push({ name, close });
}

export function isShuttingDown(): boolean {
  return shuttingDown;
}

export async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return; // second Ctrl+C or overlapping signals
  shuttingDown = true;
  log.info({ reason }, 'graceful shutdown started');

  const forceExit = setTimeout(() => {
    log.error({ timeoutMs: env.SHUTDOWN_TIMEOUT_MS }, 'shutdown timed out, forcing exit');
    process.exit(1);
  }, env.SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  for (const { name, close } of [...closers].reverse()) {
    try {
      await close();
      log.info({ resource: name }, 'closed');
    } catch (err) {
      exitCode = 1;
      log.error({ resource: name, err }, 'failed to close cleanly');
    }
  }

  clearTimeout(forceExit);
  log.info({ exitCode }, 'shutdown complete');
  process.exit(exitCode);
}

/** Wire process signals and fatal-error handlers. Call once per process entry point. */
export function installShutdownHandlers(): void {
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  process.on('unhandledRejection', (err) => {
    log.fatal({ err }, 'unhandled promise rejection');
    void shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (err) => {
    log.fatal({ err }, 'uncaught exception');
    void shutdown('uncaughtException', 1);
  });
}
