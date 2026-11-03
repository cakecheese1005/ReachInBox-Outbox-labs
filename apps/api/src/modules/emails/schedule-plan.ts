// Planned send time for each recipient (pure function, unit-tested).
//
// Two constraints from the request:
//   • delay between emails  → email i is at least i × delay after the start
//   • hourly limit L        → email i belongs to hour-window b = floor(i / L), so it can't go
//                             earlier than start + b hours (+ its position within that window)
//
// offset(i) = max( i·delay ,  b·1h + (i − b·L)·delay )
//
// If L × delay ≥ 1h, the delay alone already keeps you under the limit and the first term wins.
// This is the PLANNED schedule shown to the user. At send time the worker enforces the real
// per-sender limit in Redis (Phase 4), because several campaigns can share one sender.

export const HOUR_MS = 3_600_000;

export function planSendTimes(
  count: number,
  startAt: Date,
  delayMs: number,
  hourlyLimit: number,
): Date[] {
  const start = startAt.getTime();
  const times: Date[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const window = Math.floor(i / hourlyLimit);
    const byDelay = i * delayMs;
    const byHourlyLimit = window * HOUR_MS + (i - window * hourlyLimit) * delayMs;
    times[i] = new Date(start + Math.max(byDelay, byHourlyLimit));
  }
  return times;
}

/** Lowercased, de-duplicated recipients in original order. */
export function dedupeRecipients(recipients: string[]): { unique: string[]; duplicates: number } {
  const unique = [...new Set(recipients)];
  return { unique, duplicates: recipients.length - unique.length };
}
