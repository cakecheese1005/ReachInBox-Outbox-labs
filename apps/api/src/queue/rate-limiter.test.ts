// Rate limiter semantics, against REAL Redis. `now` is injected so window boundaries are exact.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { redis } from '../lib/redis.js';
import {
  acquireSendSlot,
  effectiveLimits,
  rateLimitKeys,
  type SlotDecision,
} from './rate-limiter.js';

const HOUR = 3_600_000;
const W = Date.UTC(2026, 10, 2, 10, 0, 0); // 10:00:00 UTC, a window boundary
const sid = () => randomUUID();
const email = () => randomUUID();

beforeEach(async () => {
  await redis.flushdb();
});
afterAll(async () => {
  await redis.quit();
});

const acquire = (
  senderId: string,
  now: number,
  opts: Partial<{ limit: number; gap: number; emailId: string; client: Redis }> = {},
) =>
  acquireSendSlot({
    senderId,
    emailId: opts.emailId ?? email(),
    hourlyLimit: opts.limit ?? 100,
    minDelayMs: opts.gap ?? 0,
    windowMs: HOUR,
    now,
    ...(opts.client ? { client: opts.client } : {}),
  });

describe('hourly limit (fixed window, UTC clock hours)', () => {
  it('grants exactly `limit` sends in a window, then defers to the next window', async () => {
    const s = sid();
    const results: SlotDecision[] = [];
    for (let i = 0; i < 5; i++) results.push(await acquire(s, W + 1000, { limit: 3 }));

    expect(results.map((r) => r.granted)).toEqual([true, true, true, false, false]);
    for (const r of results.slice(3)) {
      expect(r).toMatchObject({ granted: false, reason: 'hourly_limit', slotAt: W + HOUR });
    }
    expect(Number(await redis.get(rateLimitKeys(s).window(W)))).toBe(3);
    // deferred emails already OWN their slots in the next window
    expect(Number(await redis.get(rateLimitKeys(s).window(W + HOUR)))).toBe(2);
  });

  it('counter key expires two windows after it starts (clear reset, no unbounded growth)', async () => {
    const s = sid();
    await acquire(s, W + 1000);
    // TTL = until the end of the NEXT window, measured from the script's clock (W + 1s)
    const ttl = await redis.pttl(rateLimitKeys(s).window(W));
    expect(ttl).toBeGreaterThan(2 * HOUR - 1000 - 500);
    expect(ttl).toBeLessThanOrEqual(2 * HOUR - 1000);
  });

  it('resets at the top of the hour: the next window starts from zero', async () => {
    const s = sid();
    for (let i = 0; i < 3; i++) await acquire(s, W + 1000, { limit: 3 });
    expect((await acquire(s, W + HOUR - 1000, { limit: 3 })).granted).toBe(false); // 10:59:59
    // The 4th above reserved 11:00:00, so 11:00 has 1 used; 2 more fit.
    expect((await acquire(s, W + HOUR + 10, { limit: 3 })).granted).toBe(true);
    expect((await acquire(s, W + HOUR + 20, { limit: 3 })).granted).toBe(true);
    expect((await acquire(s, W + HOUR + 30, { limit: 3 })).granted).toBe(false);
  });

  it('documents the fixed-window trade-off: up to 2×limit across a boundary', async () => {
    const s = sid();
    const late = await Promise.all([1, 2, 3].map(() => acquire(s, W + HOUR - 500, { limit: 3 })));
    const early = await Promise.all([1, 2, 3].map(() => acquire(s, W + HOUR + 500, { limit: 3 })));
    // 6 sends within one second of each other, but never more than 3 in one clock hour.
    expect([...late, ...early].every((r) => r.granted)).toBe(true);
  });

  it('skips several full windows when reservations already fill them', async () => {
    const s = sid();
    const decisions: SlotDecision[] = [];
    for (let i = 0; i < 7; i++) decisions.push(await acquire(s, W, { limit: 2 }));
    expect(decisions.map((d) => d.slotAt)).toEqual([
      W,
      W,
      W + HOUR,
      W + HOUR,
      W + 2 * HOUR,
      W + 2 * HOUR,
      W + 3 * HOUR,
    ]);
  });

  it('is per sender: one sender at its limit does not affect another', async () => {
    const a = sid();
    const b = sid();
    await acquire(a, W, { limit: 1 });
    expect((await acquire(a, W, { limit: 1 })).granted).toBe(false);
    expect((await acquire(b, W, { limit: 1 })).granted).toBe(true);
  });

  it('counts deferrals per current window (feeds the Slack alert)', async () => {
    const s = sid();
    const ds = [];
    for (let i = 0; i < 6; i++) ds.push(await acquire(s, W + 5, { limit: 2 }));
    const deferred = ds.filter((d) => !d.granted);
    expect(deferred.map((d) => !d.granted && d.deferredInWindow)).toEqual([1, 2, 3, 4]);
    expect(deferred.every((d) => !d.granted && d.windowStart === W)).toBe(true);
  });
});

describe('atomicity under concurrency', () => {
  it('200 concurrent acquires from 8 separate Redis connections never exceed the limit', async () => {
    const s = sid();
    // Separate connections behave like separate worker processes.
    const clients = Array.from({ length: 8 }, () => new Redis(process.env.REDIS_URL!));
    try {
      const results = await Promise.all(
        Array.from({ length: 200 }, (_, i) =>
          acquire(s, W + 1000, { limit: 50, client: clients[i % 8]! }),
        ),
      );
      expect(results.filter((r) => r.granted)).toHaveLength(50);

      // Every deferred email got a slot; per window exactly 50 slots are handed out.
      const perWindow = new Map<number, number>();
      for (const r of results) {
        const w = r.slotAt - (r.slotAt % HOUR);
        perWindow.set(w, (perWindow.get(w) ?? 0) + 1);
      }
      expect([...perWindow.entries()].sort()).toEqual([
        [W, 50],
        [W + HOUR, 50],
        [W + 2 * HOUR, 50],
        [W + 3 * HOUR, 50],
      ]);
      for (const [w, n] of perWindow) {
        expect(Number(await redis.get(rateLimitKeys(s).window(w)))).toBe(n);
      }
    } finally {
      await Promise.all(clients.map((c) => c.quit()));
    }
  });

  it('min delay holds across concurrent callers: slots are unique and evenly spaced', async () => {
    const s = sid();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => acquire(s, W, { gap: 2000 })),
    );
    const slots = results.map((r) => r.slotAt).sort((a, b) => a - b);
    expect(slots).toEqual(Array.from({ length: 20 }, (_, i) => W + i * 2000));
    expect(results.filter((r) => r.granted)).toHaveLength(1);
    expect(results.filter((r) => !r.granted && r.reason === 'min_delay')).toHaveLength(19);
  });
});

describe('reservations (deferred emails keep their slot)', () => {
  it('an early wake-up waits for its own slot without consuming another', async () => {
    const s = sid();
    const e = email();
    await acquire(s, W, { gap: 2000 }); // someone else takes W
    const first = await acquire(s, W, { gap: 2000, emailId: e });
    expect(first).toMatchObject({ granted: false, slotAt: W + 2000, reason: 'min_delay' });

    const early = await acquire(s, W + 1000, { gap: 2000, emailId: e });
    expect(early).toMatchObject({ granted: false, slotAt: W + 2000, reason: 'reserved' });

    const onTime = await acquire(s, W + 2000, { gap: 2000, emailId: e });
    expect(onTime).toMatchObject({ granted: true, slotAt: W + 2000 });
    expect(await redis.exists(rateLimitKeys(s).reservation(e))).toBe(0);
    // counted once (when reserved), not again on redemption
    expect(Number(await redis.get(rateLimitKeys(s).window(W)))).toBe(2);
  });

  it('preserves arrival order for a sender (FIFO slots)', async () => {
    const s = sid();
    const ids = Array.from({ length: 6 }, () => email());
    const slots = [];
    for (const id of ids)
      slots.push((await acquire(s, W, { limit: 2, gap: 1000, emailId: id })).slotAt);
    expect(slots).toEqual([...slots].sort((a, b) => a - b));
    expect(new Set(slots).size).toBe(6);
  });

  it('a new email queues behind already-reserved ones instead of jumping ahead', async () => {
    const s = sid();
    for (let i = 0; i < 4; i++) await acquire(s, W, { limit: 2 }); // 2 now, 2 reserved at W+1h
    const late = await acquire(s, W + 60_000, { limit: 2 }); // arrives later, same window
    expect(late).toMatchObject({ granted: false, slotAt: W + 2 * HOUR });
  });
});

describe('effectiveLimits', () => {
  it('caps by env: min(hourly), max(gap)', () => {
    // vitest env: MAX_EMAILS_PER_HOUR_PER_SENDER=100000, MIN_DELAY_BETWEEN_EMAILS_SECONDS=0
    expect(effectiveLimits({ hourlyLimit: 100, minDelayMs: 2000 })).toEqual({
      hourlyLimit: 100,
      minDelayMs: 2000,
    });
    expect(effectiveLimits({ hourlyLimit: 10 ** 9, minDelayMs: 0 })).toEqual({
      hourlyLimit: 100000,
      minDelayMs: 0,
    });
  });
});

describe('Redis TIME is the clock when none is injected', () => {
  it('uses server time', async () => {
    const s = sid();
    const before = Date.now();
    const r = await acquireSendSlot({
      senderId: s,
      emailId: email(),
      hourlyLimit: 10,
      minDelayMs: 0,
    });
    expect(r.granted).toBe(true);
    expect(Math.abs(r.now - before)).toBeLessThan(2000);
  });
});
