import { Redis, type RedisOptions } from 'ioredis';
import { env } from '../config/env.js';
import { createLogger } from './logger.js';

const log = createLogger('redis');

/**
 * Creates a named Redis connection.
 * BullMQ (Phase 3) needs its own connections with different options
 * (e.g. `maxRetriesPerRequest: null` for workers), so we expose a factory
 * rather than a single shared client.
 */
export function createRedisConnection(name: string, options: RedisOptions = {}): Redis {
  const client = new Redis(env.REDIS_URL, {
    connectionName: `reachinbox:${name}`,
    // Back off up to 5s between reconnect attempts; ioredis retries forever.
    retryStrategy: (times) => Math.min(times * 200, 5_000),
    ...options,
  });

  // Without an 'error' listener ioredis prints "Unhandled error event" on every retry.
  let lastError = '';
  client.on('error', (err: Error) => {
    if (err.message !== lastError) log.error({ conn: name, err: err.message }, 'redis error');
    lastError = err.message;
  });
  client.on('ready', () => {
    lastError = '';
    log.info({ conn: name }, 'redis connected');
  });

  return client;
}

/** General-purpose client (health checks now; rate-limit counters later). */
export const redis = createRedisConnection('main', { maxRetriesPerRequest: 2 });

/** QUIT lets in-flight commands finish; fall back to disconnect if Redis is unreachable. */
export async function closeRedis(client: Redis = redis): Promise<void> {
  if (client.status === 'end') return;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}
