// Throttling end-to-end: real BullMQ workers + Postgres + Redis + SMTP server + fake Slack HTTP.
// The rate-limit window is scaled to RATE_LIMIT_WINDOW_MS = 4 s (vitest.config.ts), so
// "hourly limit" below means "per 4-second window". Logic and code paths are identical.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { encryptSecret } from '../lib/crypto.js';
import { getEmailQueue } from '../queue/email.queue.js';
import { getNotificationQueue, scheduleRateLimitAlert } from '../queue/notification.queue.js';
import { scheduleEmails } from '../modules/emails/schedule.service.js';
import {
  TEST_SMTP_PORT,
  atWindowStart,
  closeConnections,
  connectFakeSlack,
  createUserWithSession,
  resetDatabase,
  sleep,
  waitFor,
} from '../test/helpers.js';
import { TestSmtpServer } from '../test/smtp-server.js';
import { FakeSlack } from '../test/fake-slack.js';
import { createEmailWorker } from './email.worker.js';
import { createNotificationWorker } from './notification.processor.js';

const WIN = env.RATE_LIMIT_WINDOW_MS;
const smtp = new TestSmtpServer(TEST_SMTP_PORT);
const slack = new FakeSlack(2599);
const closers: Array<() => Promise<void>> = [];

function startEmailWorker(concurrency = 10) {
  const w = createEmailWorker({ concurrency, lockDuration: 5_000, stalledInterval: 2_000 });
  closers.push(() => w.close());
  return w;
}
function startNotificationWorker() {
  const w = createNotificationWorker();
  closers.push(() => w.close());
  return w;
}

beforeAll(async () => {
  await smtp.start();
  await slack.start();
});
beforeEach(async () => {
  smtp.reset();
  slack.reset();
  await resetDatabase();
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
afterAll(async () => {
  await closeConnections();
  await smtp.stop();
  await slack.stop();
});

async function seed(opts: {
  limit: number;
  minDelayMs?: number;
  recipients: number;
  slack?: boolean;
}) {
  const { user } = await createUserWithSession(`u${randomUUID().slice(0, 8)}`);
  const sender = await prisma.senderAccount.create({
    data: {
      userId: user.id,
      email: 'outreach@sender.test',
      displayName: 'Outreach Team',
      hourlyLimit: opts.limit,
      minDelayMs: opts.minDelayMs ?? 0,
      smtpHost: '127.0.0.1',
      smtpPort: TEST_SMTP_PORT,
      smtpUser: 'outreach',
      smtpPassEnc: encryptSecret('x'),
    },
  });
  if (opts.slack !== false) await connectFakeSlack(user.id);
  return { user, sender };
}

async function scheduleNow(userId: string, senderId: string, count: number, prefix = 'r') {
  const { response } = await scheduleEmails(
    userId,
    {
      senderAccountId: senderId,
      subject: 'Hi',
      body: 'Body',
      recipients: Array.from({ length: count }, (_, i) => `${prefix}${i}@example.com`),
      startAt: new Date().toISOString(),
      delayBetweenEmailsSeconds: 0,
      hourlyLimit: 10_000, // campaign plan doesn't throttle: the per-sender gate must
    },
    randomUUID(),
  );
  return response.campaign.id;
}

const countByStatus = async (status: 'SENT' | 'FAILED' | 'SCHEDULED') =>
  prisma.scheduledEmail.count({ where: { status } });

// ─────────────────────────────────────────────────────────────
describe('105 emails, limit 100 per window (the worked example, time-scaled)', () => {
  it('sends 100, reschedules 5 to the next window, sends them there, one Slack alert', async () => {
    const { user, sender } = await seed({ limit: 100, recipients: 105 });
    const W = await atWindowStart(WIN);
    await scheduleNow(user.id, sender.id, 105);
    startEmailWorker(20);
    startNotificationWorker();

    // Phase 1: within window W exactly 100 are released, 5 are pushed to W+1.
    await waitFor(
      async () => (await prisma.scheduledEmail.count({ where: { rescheduleCount: 1 } })) === 5,
      {
        label: '5 deferred',
      },
    );
    const deferred = await prisma.scheduledEmail.findMany({ where: { rescheduleCount: 1 } });
    for (const e of deferred) {
      expect(e.status).toBe('SCHEDULED'); // rescheduled, not failed
      expect(e.scheduledAt.getTime()).toBe(W + WIN); // next window start (gap 0)
      expect(await getEmailQueue().getJobState(e.id)).toBe('delayed');
    }

    // Phase 2: all 105 end up SENT, the deferred ones only after the window rolled over.
    await waitFor(async () => (await countByStatus('SENT')) === 105, {
      timeoutMs: 15_000,
      label: '105 sent',
    });
    expect(await countByStatus('FAILED')).toBe(0);
    const deferredRecipients = new Set(deferred.map((d) => d.recipient));
    const late = smtp.messages.filter((m) => deferredRecipients.has(m.to[0]!));
    expect(late).toHaveLength(5);
    expect(late.every((m) => m.startedAt >= W + WIN)).toBe(true);
    expect(new Set(smtp.messages.map((m) => m.to[0])).size).toBe(105); // each once

    // Exactly one Slack message, with the numbers.
    await waitFor(async () => slack.callsTo('chat.postMessage').length >= 1, {
      label: 'slack alert',
    });
    await sleep(500);
    const posts = slack.callsTo('chat.postMessage');
    expect(posts).toHaveLength(1);
    const text = String(posts[0]!.body.text);
    expect(text).toContain('Outreach Team <outreach@sender.test>');
    expect(text).toContain('100 emails per 4-second window');
    expect(text).toContain('5 email(s) deferred');
    expect(text).toContain(new Date(W + WIN).toISOString().replace('.000Z', 'Z').replace('T', ' '));
    expect(posts[0]!.body.channel).toBe('C0ALERTS');
  }, 30_000);
});

// ─────────────────────────────────────────────────────────────
describe('no dropped jobs, no failures caused by rate limiting', () => {
  it('7 emails at 3/window with 3 job attempts: all sent across 3 windows, none failed', async () => {
    const { user, sender } = await seed({ limit: 3, recipients: 7, slack: false });
    await atWindowStart(WIN);
    await scheduleNow(user.id, sender.id, 7);
    startEmailWorker(5);

    await waitFor(async () => (await countByStatus('SENT')) === 7, {
      timeoutMs: 20_000,
      label: '7 sent',
    });
    expect(await countByStatus('FAILED')).toBe(0);

    // ≤ 3 per window
    const perWindow = new Map<number, number>();
    for (const m of smtp.messages) {
      const w = m.startedAt - (m.startedAt % WIN);
      perWindow.set(w, (perWindow.get(w) ?? 0) + 1);
    }
    expect([...perWindow.values()].sort()).toEqual([1, 3, 3]);

    const rows = await prisma.scheduledEmail.findMany();
    expect(rows.every((r) => r.retryCount === 0)).toBe(true); // throttling is not a failure
    expect(rows.every((r) => r.rescheduleCount <= 1)).toBe(true); // rescheduled once, to its slot
    for (const r of rows) {
      const job = await getEmailQueue().getJob(r.id);
      expect(job!.attemptsMade).toBe(1); // deferrals don't consume attempts
    }
  }, 30_000);
});

// ─────────────────────────────────────────────────────────────
describe('minimum delay between sends (per sender, multiple workers)', () => {
  it('two worker processes still keep ≥ 400 ms between sends of one sender', async () => {
    const { user, sender } = await seed({
      limit: 1000,
      minDelayMs: 400,
      recipients: 6,
      slack: false,
    });
    await scheduleNow(user.id, sender.id, 6);
    startEmailWorker(3);
    startEmailWorker(3); // second "instance" competing for the same queue

    await waitFor(async () => (await countByStatus('SENT')) === 6, {
      timeoutMs: 15_000,
      label: '6 sent',
    });
    // sendAttemptAt is written by the worker immediately before the SMTP hand-off.
    // (Timestamps at the SMTP server are skewed by connection setup: the first send pays a
    // cold TCP+AUTH handshake, later ones reuse the pooled connection.)
    const starts = (await prisma.scheduledEmail.findMany())
      .map((r) => r.sendAttemptAt!.getTime())
      .sort((a, b) => a - b);
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(400 - 25); // 25 ms = SLOT_TOLERANCE_MS
    }
    // The slots themselves are exact: first email + k × 400 ms
    const slots = (await prisma.scheduledEmail.findMany({ orderBy: { scheduledAt: 'asc' } })).map(
      (r) => r.scheduledAt.getTime(),
    );
    for (let i = 2; i < slots.length; i++) expect(slots[i]! - slots[i - 1]!).toBe(400);
    expect(await prisma.scheduledEmail.count({ where: { rescheduleCount: { gt: 0 } } })).toBe(0); // gap ≠ limit
  }, 20_000);

  it('different senders are throttled independently (per-sender, not global)', async () => {
    const a = await seed({ limit: 1000, minDelayMs: 1000, recipients: 3, slack: false });
    const b = await seed({ limit: 1000, minDelayMs: 1000, recipients: 3, slack: false });
    await prisma.senderAccount.update({
      where: { id: b.sender.id },
      data: { email: 'other@sender.test' },
    });
    const started = Date.now();
    await scheduleNow(a.user.id, a.sender.id, 3, 'a');
    await scheduleNow(b.user.id, b.sender.id, 3, 'b');
    startEmailWorker(6);
    await waitFor(async () => (await countByStatus('SENT')) === 6, {
      timeoutMs: 15_000,
      label: '6 sent',
    });
    // 3 per sender at 1 s spacing ≈ 2 s total, not 5 s as a global 1 s gap would give.
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 20_000);
});

// ─────────────────────────────────────────────────────────────
describe('Slack alert de-duplication', () => {
  it('19 deferrals in one window → one Slack message reporting 19', async () => {
    const { user, sender } = await seed({ limit: 1, recipients: 20 });
    await atWindowStart(WIN);
    await scheduleNow(user.id, sender.id, 20);
    startEmailWorker(10);
    startNotificationWorker();

    await waitFor(
      async () => (await prisma.scheduledEmail.count({ where: { rescheduleCount: 1 } })) === 19,
      {
        label: '19 deferred',
      },
    );
    await waitFor(async () => slack.callsTo('chat.postMessage').length >= 1, { label: 'alert' });
    await sleep(1_500); // longer than the debounce: no second message appears
    const posts = slack.callsTo('chat.postMessage');
    expect(posts).toHaveLength(1);
    expect(String(posts[0]!.body.text)).toContain('19 email(s) deferred');
    expect(
      await getNotificationQueue().getJobCounts('delayed', 'wait', 'active', 'completed'),
    ).toMatchObject({
      completed: 1,
    });
  }, 20_000);

  it('500 concurrent alert requests for one window collapse into one job', async () => {
    const data = {
      userId: randomUUID(),
      senderId: randomUUID(),
      windowStart: 1_000_000,
      windowMs: WIN,
      hourlyLimit: 10,
      firstDeferredSlotAt: 1_004_000,
    };
    await Promise.all(Array.from({ length: 500 }, () => scheduleRateLimitAlert(data)));
    const counts = await getNotificationQueue().getJobCounts('delayed', 'wait');
    expect((counts.delayed ?? 0) + (counts.wait ?? 0)).toBe(1);
    // a different window is a different event
    await scheduleRateLimitAlert({ ...data, windowStart: 1_004_000 });
    expect((await getNotificationQueue().getJobCounts('delayed')).delayed).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────
describe('missing Slack integration', () => {
  it('emails are still rescheduled and sent; the alert is skipped without errors or retries', async () => {
    const { user, sender } = await seed({ limit: 1, recipients: 3, slack: false });
    await atWindowStart(WIN);
    await scheduleNow(user.id, sender.id, 3);
    startEmailWorker(5);
    startNotificationWorker();

    const alert = await waitFor(
      async () => {
        const jobs = await getNotificationQueue().getJobs(['completed']);
        return jobs[0];
      },
      { label: 'alert job completed' },
    );
    expect(alert.returnvalue).toEqual({ outcome: 'skipped', reason: 'not_connected' });
    expect(alert.attemptsMade).toBe(1);
    expect(slack.calls).toHaveLength(0);
    expect(await prisma.scheduledEmail.count({ where: { rescheduleCount: 1 } })).toBe(2);
    expect(await countByStatus('FAILED')).toBe(0);
  }, 20_000);
});

// ─────────────────────────────────────────────────────────────
describe('worker concurrency', () => {
  async function runWithConcurrency(concurrency: number) {
    smtp.reset();
    smtp.delayData(300); // every send takes ≥ 300 ms, so in-flight sends overlap
    // One email per sender: each sender's SMTP pool allows only 2 connections, which would
    // otherwise cap parallelism below the worker's concurrency.
    for (let s = 0; s < 12; s++) {
      const { user, sender } = await seed({ limit: 1000, recipients: 1, slack: false });
      await scheduleNow(user.id, sender.id, 1, `c${concurrency}s${s}-`);
    }
    const w = startEmailWorker(concurrency);
    await waitFor(async () => (await countByStatus('SENT')) === 12, {
      timeoutMs: 15_000,
      label: '12 sent',
    });
    await closers.pop()!();
    return { max: smtp.maxActive, configured: w.worker.concurrency };
  }

  it('never runs more than WORKER_CONCURRENCY sends at once', async () => {
    const two = await runWithConcurrency(2);
    expect(two).toEqual({ max: 2, configured: 2 });
    await resetDatabase();
    const six = await runWithConcurrency(6);
    expect(six).toEqual({ max: 6, configured: 6 });
  }, 30_000);

  it('defaults to the WORKER_CONCURRENCY env value', async () => {
    const w = createEmailWorker();
    closers.push(() => w.close());
    expect(w.worker.concurrency).toBe(env.WORKER_CONCURRENCY);
    expect(env.WORKER_CONCURRENCY).toBe(5); // from vitest.config.ts
  });
});
