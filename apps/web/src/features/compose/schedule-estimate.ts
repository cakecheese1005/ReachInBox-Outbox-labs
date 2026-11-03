// Estimate of when the last email goes out, for the review step. Same formula as the API's
// schedule planner (offset(i) = max(i·gap, ⌊i/L⌋·1h + (i mod L)·gap)), using the stricter of
// the campaign's settings and the sender's enforced limits. It's an estimate: other campaigns
// on the same sender share its hourly budget.
import type { SenderAccountDto } from '@reachinbox/shared';

const HOUR = 3_600_000;

export function lastSendOffsetMs(count: number, gapMs: number, perHour: number): number {
  if (count <= 1) return 0;
  const i = count - 1;
  const window = Math.floor(i / perHour);
  return Math.max(i * gapMs, window * HOUR + (i - window * perHour) * gapMs);
}

export function estimateSchedule(input: {
  count: number;
  startAt: Date;
  delaySeconds: number;
  hourlyLimit: number;
  sender: Pick<SenderAccountDto, 'effectiveHourlyLimit' | 'effectiveMinDelayMs'> | undefined;
}) {
  const perHour = Math.min(input.hourlyLimit, input.sender?.effectiveHourlyLimit ?? Infinity);
  const gapMs = Math.max(input.delaySeconds * 1000, input.sender?.effectiveMinDelayMs ?? 0);
  const start = Math.max(input.startAt.getTime(), Date.now());
  const durationMs = lastSendOffsetMs(input.count, gapMs, perHour);
  return {
    perHour,
    gapMs,
    firstAt: new Date(start),
    lastAt: new Date(start + durationMs),
    durationMs,
    /** campaign asks for more per hour than the sender allows */
    senderCapsRate: input.sender ? input.hourlyLimit > input.sender.effectiveHourlyLimit : false,
  };
}
