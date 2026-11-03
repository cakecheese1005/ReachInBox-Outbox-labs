import { describe, expect, it } from 'vitest';
import { estimateSchedule, lastSendOffsetMs } from './schedule-estimate';

const HOUR = 3_600_000;

describe('lastSendOffsetMs (mirrors the API planner)', () => {
  it('spaces by gap when the hourly limit never binds', () => {
    expect(lastSendOffsetMs(4, 2000, 100)).toBe(6000);
  });
  it('105 emails at 100/h, no gap → last one starts the 2nd hour', () => {
    expect(lastSendOffsetMs(105, 0, 100)).toBe(HOUR);
  });
  it('single email starts immediately', () => {
    expect(lastSendOffsetMs(1, 5000, 1)).toBe(0);
  });
});

describe('estimateSchedule', () => {
  it('uses the stricter of campaign and sender limits and flags the cap', () => {
    const start = new Date(Date.now() + HOUR);
    const e = estimateSchedule({
      count: 201,
      startAt: start,
      delaySeconds: 0,
      hourlyLimit: 500,
      sender: { effectiveHourlyLimit: 100, effectiveMinDelayMs: 2000 },
    });
    expect(e.perHour).toBe(100);
    expect(e.gapMs).toBe(2000);
    expect(e.senderCapsRate).toBe(true);
    expect(e.lastAt.getTime() - e.firstAt.getTime()).toBe(2 * HOUR);
  });
});
