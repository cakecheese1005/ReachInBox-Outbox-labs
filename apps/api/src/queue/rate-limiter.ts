// Per-sender throttling: hourly cap + minimum gap between sends, enforced atomically in Redis.
//
// ── Model: slot reservation (not "reject and retry") ──────────────────────────────────────
// Every send needs a SLOT: a moment in time that is
//   (a) ≥ now,
//   (b) ≥ the sender's previous slot + minimum gap        → minimum delay
//   (c) inside a fixed window whose counter is below limit → hourly limit
//
// One Lua script finds the earliest such slot and CLAIMS it (increments that window's counter,
// advances the sender's "next free" time). If the slot is now, the email sends now. If it's in
// the future, the slot is RESERVED for this email, and the job sleeps (BullMQ delayed) until
// exactly that moment. When it wakes up it presents the reservation and is let through without
// competing again. Consequences:
//   • No thundering herd at the top of the hour: each deferred email already owns a distinct slot.
//   • FIFO per sender: slots are handed out in the order emails reach the gate.
//   • No retry loops: one script call + one delayed move per deferral, then the job is dormant.
//
// ── Why Lua ───────────────────────────────────────────────────────────────────────────────
// Redis runs a script atomically: no other command (from any worker process) interleaves, so
// "read counter → compare → increment → advance next slot" can't race. The clock is Redis's
// own TIME, so workers on machines with skewed clocks still agree on "now".
//
// ── Keys (all share the {senderId} hash tag, so they'd live on one Redis Cluster slot) ──────
//   rl:{sid}:w:<windowStartMs>       INCR counter for one fixed window, expires when the next window ends
//   rl:{sid}:next                    earliest time the next slot may be handed out
//   rl:{sid}:res:<emailId>           reserved slot for one deferred email
//   rl:{sid}:deferred:<windowStart>  how many emails were pushed out of this window (for Slack)
import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { redis } from '../lib/redis.js';

const ACQUIRE_LUA = `
local nextKey, resKey = KEYS[1], KEYS[2]
local limit    = tonumber(ARGV[1])
local gap      = tonumber(ARGV[2])
local win      = tonumber(ARGV[3])
local tol      = tonumber(ARGV[4])
local cPrefix  = ARGV[5]
local dPrefix  = ARGV[6]
local now
if ARGV[7] ~= '' then
  now = tonumber(ARGV[7])                      -- tests inject a clock
else
  local t = redis.call('TIME')                 -- one clock for every worker
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end

-- 1. This email already holds a reserved slot?
local reserved = redis.call('GET', resKey)
if reserved then
  local slot = tonumber(reserved)
  if slot <= now  then
    redis.call('DEL', resKey)
    return {1, slot, 0, now, 0}                -- GRANTED: its slot has arrived (already counted)
  end
  return {0, slot, 1, now, 0}                  -- WAIT: still early for its own slot
end

-- 2. Is the CURRENT window already full? Then anything that has to wait now is waiting
--    because of the hourly limit (directly, or queued behind emails the limit pushed out).
local nowWindow = now - (now % win)
local limitHit = tonumber(redis.call('GET', cPrefix .. nowWindow) or '0') >= limit

-- 3. Earliest candidate: now, or after the sender's previous slot + gap; skip full windows.
local slot = math.max(now, tonumber(redis.call('GET', nextKey) or '0'))
local w = slot - (slot % win)
local skipped = 0
while tonumber(redis.call('GET', cPrefix .. w) or '0') >= limit do
  skipped = skipped + 1
  if skipped > 10000 then return redis.error_reply('rate limiter: no capacity in 10000 windows') end
  w = w + win
  slot = w                                     -- first moment of the next window
end

-- 4. Claim it. TTLs are RELATIVE to this script's now, so expiry never depends on a second clock.
local cKey = cPrefix .. w
redis.call('INCR', cKey)
redis.call('PEXPIRE', cKey, w + 2 * win - now)
redis.call('SET', nextKey, slot + gap, 'PX', slot + gap + win - now)

if slot <= now + tol then
  return {1, slot, 0, now, 0}                  -- GRANTED now
end

redis.call('SET', resKey, slot, 'PX', slot + win - now)

if limitHit then
  -- Count deferrals per current window: one Slack alert per sender per window reports them.
  local dKey = dPrefix .. nowWindow
  local deferred = redis.call('INCR', dKey)
  redis.call('PEXPIRE', dKey, nowWindow + 3 * win - now)
  return {0, slot, 3, now, deferred}           -- DEFERRED: hourly limit
end
return {0, slot, 2, now, 0}                    -- DEFERRED: minimum gap / queued behind earlier slots
`;

type AcquireCommand = (
  nextKey: string,
  resKey: string,
  limit: number,
  gap: number,
  windowMs: number,
  toleranceMs: number,
  counterPrefix: string,
  deferredPrefix: string,
  now: string,
) => Promise<[number, number, number, number, number]>;

const defined = new WeakSet<Redis>();
function ensureCommand(client: Redis): Redis & { rlAcquire: AcquireCommand } {
  if (!defined.has(client)) {
    // defineCommand → EVALSHA with automatic fallback to EVAL (script cache misses after restarts).
    client.defineCommand('rlAcquire', { numberOfKeys: 2, lua: ACQUIRE_LUA });
    defined.add(client);
  }
  return client as Redis & { rlAcquire: AcquireCommand };
}

/** Slots this close to "now" count as now (absorbs BullMQ's millisecond scheduling jitter). */
export const SLOT_TOLERANCE_MS = 25;

export const rateLimitKeys = (senderId: string) => {
  const tag = `rl:{${senderId}}`;
  return {
    next: `${tag}:next`,
    reservation: (emailId: string) => `${tag}:res:${emailId}`,
    windowPrefix: `${tag}:w:`,
    window: (windowStart: number) => `${tag}:w:${windowStart}`,
    deferredPrefix: `${tag}:deferred:`,
    deferred: (windowStart: number) => `${tag}:deferred:${windowStart}`,
  };
};

export type SlotDecision =
  | { granted: true; slotAt: number; now: number }
  | {
      granted: false;
      slotAt: number;
      now: number;
      /** why it must wait until slotAt */
      reason: 'reserved' | 'min_delay' | 'hourly_limit';
      /** hourly_limit only: emails deferred from the current window so far (incl. this one) */
      deferredInWindow: number;
      /** start of the window the deferral happened in */
      windowStart: number;
    };

export interface SenderLimits {
  hourlyLimit: number;
  minDelayMs: number;
}

/** Sender's own settings, capped by the system-wide env limits. */
export function effectiveLimits(sender: SenderLimits): SenderLimits {
  return {
    hourlyLimit: Math.min(sender.hourlyLimit, env.MAX_EMAILS_PER_HOUR_PER_SENDER),
    minDelayMs: Math.max(
      sender.minDelayMs,
      Math.round(env.MIN_DELAY_BETWEEN_EMAILS_SECONDS * 1000),
    ),
  };
}

export interface AcquireOptions extends SenderLimits {
  senderId: string;
  emailId: string;
  windowMs?: number;
  /** Test hook: use this instead of Redis TIME. */
  now?: number;
  client?: Redis;
}

/** Atomically reserve the next send slot for this email. */
export async function acquireSendSlot(opts: AcquireOptions): Promise<SlotDecision> {
  const client = ensureCommand(opts.client ?? redis);
  const keys = rateLimitKeys(opts.senderId);
  const windowMs = opts.windowMs ?? env.RATE_LIMIT_WINDOW_MS;

  const [granted, slotAt, reasonCode, now, deferred] = await client.rlAcquire(
    keys.next,
    keys.reservation(opts.emailId),
    opts.hourlyLimit,
    opts.minDelayMs,
    windowMs,
    SLOT_TOLERANCE_MS,
    keys.windowPrefix,
    keys.deferredPrefix,
    opts.now === undefined ? '' : String(opts.now),
  );

  if (granted === 1) return { granted: true, slotAt, now };
  const reason = reasonCode === 1 ? 'reserved' : reasonCode === 3 ? 'hourly_limit' : 'min_delay';
  return {
    granted: false,
    slotAt,
    now,
    reason,
    deferredInWindow: deferred,
    windowStart: now - (now % windowMs),
  };
}

/** Read-only view of a sender's window (for Slack messages and the dashboard). */
export async function getWindowUsage(
  senderId: string,
  at: number,
  windowMs = env.RATE_LIMIT_WINDOW_MS,
) {
  const keys = rateLimitKeys(senderId);
  const windowStart = at - (at % windowMs);
  const [used, deferred, next] = await redis.mget(
    keys.window(windowStart),
    keys.deferred(windowStart),
    keys.next,
  );
  return {
    windowStart,
    windowEnd: windowStart + windowMs,
    used: Number(used ?? 0),
    deferred: Number(deferred ?? 0),
    nextFreeAt: next ? Number(next) : null,
  };
}
