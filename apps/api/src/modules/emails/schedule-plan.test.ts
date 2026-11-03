import { describe, expect, it } from 'vitest';
import { HOUR_MS, dedupeRecipients, planSendTimes } from './schedule-plan.js';

const start = new Date('2026-11-02T10:00:00.000Z');
const offsets = (times: Date[]) => times.map((t) => t.getTime() - start.getTime());

describe('planSendTimes', () => {
  it('spaces emails by the delay when the hourly limit is never reached', () => {
    expect(offsets(planSendTimes(4, start, 2_000, 100))).toEqual([0, 2_000, 4_000, 6_000]);
  });

  it('starts a new hour window after `hourlyLimit` emails', () => {
    // limit 2/h, delay 60s → 0, 60s | 1h, 1h+60s | 2h
    expect(offsets(planSendTimes(5, start, 60_000, 2))).toEqual([
      0,
      60_000,
      HOUR_MS,
      HOUR_MS + 60_000,
      2 * HOUR_MS,
    ]);
  });

  it('lets the delay win when limit × delay already exceeds an hour', () => {
    // 10/h with a 10-min delay can only ever send 6/h, so the limit never binds.
    expect(offsets(planSendTimes(12, start, 600_000, 10))).toEqual(
      Array.from({ length: 12 }, (_, i) => i * 600_000),
    );
  });

  it('with zero delay sends each window as a burst at the top of the window', () => {
    expect(offsets(planSendTimes(5, start, 0, 2))).toEqual([0, 0, HOUR_MS, HOUR_MS, 2 * HOUR_MS]);
  });

  it('never exceeds the hourly limit in any rolling window starting at an email', () => {
    const times = planSendTimes(500, start, 1_000, 37).map((t) => t.getTime());
    for (let i = 0; i < times.length; i++) {
      const inWindow = times.filter((t) => t >= times[i]! && t < times[i]! + HOUR_MS).length;
      expect(inWindow).toBeLessThanOrEqual(37);
    }
  });
});

describe('dedupeRecipients', () => {
  it('keeps first occurrence order and counts duplicates', () => {
    expect(dedupeRecipients(['a@x.io', 'b@x.io', 'a@x.io'])).toEqual({
      unique: ['a@x.io', 'b@x.io'],
      duplicates: 1,
    });
  });
});
