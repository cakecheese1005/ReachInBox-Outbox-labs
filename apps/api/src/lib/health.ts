// Dependency health probes. Each probe has its own timeout so one slow
// dependency can't hang the readiness endpoint.
import type { DependencyHealth, DependencyName } from '@reachinbox/shared';
import { env } from '../config/env.js';
import { prisma } from './prisma.js';
import { redis } from './redis.js';
import { elastic } from './elasticsearch.js';

type Probe = () => Promise<Record<string, unknown> | void>;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const probes: Record<DependencyName, Probe> = {
  postgres: async () => {
    await prisma.$queryRaw`SELECT 1`;
  },

  redis: async () => {
    const pong = await redis.ping();
    if (pong !== 'PONG') throw new Error(`unexpected PING reply: ${pong}`);
  },

  elasticsearch: async () => {
    const health = await elastic.cluster.health();
    // Single-node dev clusters are "yellow" (replicas can't be assigned) — that's healthy.
    if (health.status === 'red') throw new Error('cluster status is red');
    return { clusterStatus: health.status, nodes: health.number_of_nodes };
  },
};

export async function checkDependency(name: DependencyName): Promise<DependencyHealth> {
  const start = performance.now();
  try {
    const details = await withTimeout(probes[name](), env.HEALTHCHECK_TIMEOUT_MS);
    return {
      name,
      status: 'up',
      latencyMs: Math.round(performance.now() - start),
      ...(details ? { details } : {}),
    };
  } catch (err) {
    return {
      name,
      status: 'down',
      latencyMs: Math.round(performance.now() - start),
      // Prisma errors are multi-line; the last line holds the actual cause.
      error: (err instanceof Error ? err.message : String(err)).trim().split('\n').at(-1),
    };
  }
}

export function checkAll(): Promise<DependencyHealth[]> {
  return Promise.all((Object.keys(probes) as DependencyName[]).map(checkDependency));
}
