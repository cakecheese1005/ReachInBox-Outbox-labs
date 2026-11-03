import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { enqueueEmails, getEmailQueue } from '../queue/email.queue.js';
import { reconcileQueue } from '../queue/reconcile.js';
import { scheduleEmails } from '../modules/emails/schedule.service.js';
import {
  TEST_SMTP_PORT,
  closeConnections,
  createSender,
  createUserWithSession,
  resetDatabase,
  sleep,
  waitFor,
  wipeQueue,
} from '../test/helpers.js';
import { TestSmtpServer } from '../test/smtp-server.js';
import { createEmailWorker, type EmailWorkerOptions } from './email.worker.js';
import { createEmailProcessor } from './email.processor.js';
import type { Job } from 'bullmq';
import type { EmailJobData } from '../queue/email.queue.js';
import type { SentMarker } from './sent-marker.js';

const smtp = new TestSmtpServer(TEST_SMTP_PORT);
let running: ReturnType<typeof createEmailWorker> | null = null;

function startWorker(opts: EmailWorkerOptions = {}) {
  running = createEmailWorker({ lockDuration: 2_000, stalledInterval: 1_000, ...opts });
  return running;
}

beforeAll(() => smtp.start());
beforeEach(async () => {
  smtp.reset();
  await resetDatabase();
});
afterEach(async () => {
  await running?.close();
  running = null;
});
afterAll(async () => {
  await closeConnections(); // closes pooled SMTP connections first, so the server can stop
  await smtp.stop();
});

async function seedCampaign(
  recipients: string[],
  opts: { startAt?: Date; delaySec?: number } = {},
) {
  const { user } = await createUserWithSession(`u${randomUUID().slice(0, 8)}`);
  const sender = await createSender(user.id, `${user.id.slice(0, 8)}@sender.test`);
  const { response } = await scheduleEmails(
    user.id,
    {
      senderAccountId: sender.id,
      subject: 'Subject',
      body: 'Body',
      recipients,
      startAt: (opts.startAt ?? new Date()).toISOString(),
      delayBetweenEmailsSeconds: opts.delaySec ?? 0,
      hourlyLimit: 10_000,
    },
    randomUUID(),
  );
  const emails = await prisma.scheduledEmail.findMany({
    where: { campaignId: response.campaign.id },
    orderBy: { scheduledAt: 'asc' },
  });
  return { user, sender, campaignId: response.campaign.id, emails };
}

const statusOf = async (id: string) =>
  (await prisma.scheduledEmail.findUniqueOrThrow({ where: { id } })).status;

const waitForStatus = (id: string, status: string, timeoutMs = 10_000) =>
  waitFor(async () => (await statusOf(id)) === status, { timeoutMs, label: `${id} → ${status}` });

async function waitForAll(ids: string[], status: string, timeoutMs = 15_000) {
  await waitFor(
    async () =>
      (await prisma.scheduledEmail.count({
        where: { id: { in: ids }, status: status as never },
      })) === ids.length,
    { timeoutMs, label: `${ids.length} emails → ${status}` },
  );
}

/** Put a row into the state a crashed worker leaves behind and give it a fresh job. */
async function simulateInterrupted(
  emailId: string,
  opts: { lockedAgoMs: number; handedToSmtp: boolean },
) {
  await prisma.scheduledEmail.update({
    where: { id: emailId },
    data: {
      status: 'PROCESSING',
      lockedAt: new Date(Date.now() - opts.lockedAgoMs),
      sendAttemptAt: opts.handedToSmtp ? new Date(Date.now() - opts.lockedAgoMs) : null,
    },
  });
}

// ─────────────────────────────────────────────────────────────
describe('happy path', () => {
  it('sends every email once, records SENT + metadata, completes the campaign', async () => {
    const { emails, campaignId } = await seedCampaign(['a@x.io', 'b@x.io', 'c@x.io']);
    startWorker();
    await waitForAll(
      emails.map((e) => e.id),
      'SENT',
    );

    expect(smtp.messages).toHaveLength(3);
    expect(smtp.messages.flatMap((m) => m.to).sort()).toEqual(['a@x.io', 'b@x.io', 'c@x.io']);

    const rows = await prisma.scheduledEmail.findMany({ where: { campaignId } });
    for (const row of rows) {
      expect(row.sentAt).toBeInstanceOf(Date);
      expect(row.providerMessageId).toBe(`<${row.idempotencyKey}@reachinbox.local>`);
      expect(row.lockedAt).toBeNull();
      expect(row.retryCount).toBe(0);
      // the deterministic Message-ID actually went over the wire
      expect(smtp.messages.some((m) => m.messageId === row.providerMessageId)).toBe(true);
    }
    expect(
      (await prisma.emailCampaign.findUniqueOrThrow({ where: { id: campaignId } })).status,
    ).toBe('COMPLETED');
    expect(await redis.keys('email:smtp-accepted:*')).toEqual([]); // markers cleaned up
  });

  it('respects scheduled time: nothing is sent before startAt', async () => {
    const startAt = new Date(Date.now() + 1_500);
    const { emails } = await seedCampaign(['later@x.io'], { startAt });
    startWorker();
    await sleep(700);
    expect(smtp.messages).toHaveLength(0);
    await waitForStatus(emails[0]!.id, 'SENT');
    const row = await prisma.scheduledEmail.findUniqueOrThrow({ where: { id: emails[0]!.id } });
    expect(row.sentAt!.getTime()).toBeGreaterThanOrEqual(startAt.getTime() - 1_000);
  });

  it('honours the row’s scheduledAt even if the job fires earlier (rescheduled row)', async () => {
    const { emails } = await seedCampaign(['moved@x.io']);
    const newTime = new Date(Date.now() + 1_500);
    await prisma.scheduledEmail.update({
      where: { id: emails[0]!.id },
      data: { scheduledAt: newTime },
    });
    startWorker();
    await sleep(700);
    expect(smtp.messages).toHaveLength(0);
    expect(await getEmailQueue().getJobState(emails[0]!.id)).toBe('delayed');
    await waitForStatus(emails[0]!.id, 'SENT');
  });

  it('processes many emails with configured concurrency, each exactly once', async () => {
    const recipients = Array.from({ length: 30 }, (_, i) => `bulk${i}@x.io`);
    const { emails } = await seedCampaign(recipients);
    const w = startWorker({ concurrency: 5 });
    expect(w.worker.concurrency).toBe(5);
    await waitForAll(
      emails.map((e) => e.id),
      'SENT',
      20_000,
    );
    expect(smtp.messages).toHaveLength(30);
    expect(new Set(smtp.messages.flatMap((m) => m.to)).size).toBe(30);
  });
});

// ─────────────────────────────────────────────────────────────
describe('duplicate protection', () => {
  it('enqueueing the same email twice creates one job', async () => {
    const { emails } = await seedCampaign(['dup@x.io'], { startAt: new Date(Date.now() + 60_000) });
    await enqueueEmails([emails[0]!]);
    await enqueueEmails([emails[0]!]);
    expect(await getEmailQueue().getDelayedCount()).toBe(1);
  });

  it('concurrent runs for the same email (stalled/duplicate job) send exactly once', async () => {
    // BullMQ normally runs one job per id, but a stalled job can be re-dispatched while the
    // original worker is still alive. Run the processor 5× in parallel on one row.
    smtp.delayData(300); // keep every run in flight at the same time
    const { emails } = await seedCampaign(['race@x.io']);
    const process = createEmailProcessor();
    const fakeJob = (i: number) =>
      ({
        id: `race-${i}`,
        data: { emailId: emails[0]!.id },
        attemptsMade: 0,
        opts: { attempts: 3 },
        moveToDelayed: async () => undefined,
      }) as unknown as Job<EmailJobData>;

    const results = await Promise.all([0, 1, 2, 3, 4].map((i) => process(fakeJob(i))));
    const sent = results.filter((r) => r.outcome === 'sent');
    expect(sent).toHaveLength(1);
    expect(smtp.messages).toHaveLength(1);
    expect(await statusOf(emails[0]!.id)).toBe('SENT');
  });

  it('a job for an already-SENT email does not send again', async () => {
    const { emails } = await seedCampaign(['once@x.io']);
    startWorker();
    await waitForStatus(emails[0]!.id, 'SENT');
    expect(smtp.messages).toHaveLength(1);

    // Simulate the completed job being removed (removeOnComplete) and the same id re-added.
    const job = await getEmailQueue().getJob(emails[0]!.id);
    await waitFor(async () => (await job!.getState()) === 'completed', { label: 'job completed' });
    await job!.remove();
    await enqueueEmails([{ id: emails[0]!.id, scheduledAt: new Date() }]);

    const rerun = await waitFor(
      async () => {
        const j = await getEmailQueue().getJob(emails[0]!.id);
        return j && (await j.getState()) === 'completed' ? j : null;
      },
      { label: 'rerun completed' },
    );
    expect(rerun.returnvalue).toEqual({ outcome: 'skipped', reason: 'already_sent' });
    expect(smtp.messages).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────
describe('retries & failures', () => {
  it('transient 421 → retried with backoff → SENT once, retryCount recorded', async () => {
    smtp.failNext('mail', 421);
    const { emails } = await seedCampaign(['retry@x.io']);
    startWorker();
    await waitForStatus(emails[0]!.id, 'SENT');

    // Wait until BullMQ itself marks the job as completed.
    // The database can become SENT before BullMQ finishes updating attemptsMade.
    const completedJob = await waitFor(
      async () => {
        const job = await getEmailQueue().getJob(emails[0]!.id);
        if (!job) return null;

        const state = await job.getState();
        return state === 'completed' ? job : null;
      },
      { label: 'BullMQ retry job completed' },
    );

    const row = await prisma.scheduledEmail.findUniqueOrThrow({
      where: { id: emails[0]!.id },
    });

    expect(row.retryCount).toBe(1);
    expect(row.errorMessage).toBeNull();
    expect(smtp.messages).toHaveLength(1);

    // One failed attempt + one successful attempt.
    expect(completedJob.attemptsMade).toBe(2);
  });

  it('permanent 550 → FAILED immediately, no retries, nothing sent', async () => {
    smtp.failNext('rcpt', 550, Infinity);
    const { emails, campaignId } = await seedCampaign(['nobody@x.io']);
    startWorker();
    await waitForStatus(emails[0]!.id, 'FAILED');
    const row = await prisma.scheduledEmail.findUniqueOrThrow({ where: { id: emails[0]!.id } });
    expect(row.errorMessage).toMatch(/Permanent SMTP error.*550/);
    expect(row.retryCount).toBe(1);
    expect(smtp.messages).toHaveLength(0);
    const job = await waitFor(
      async () => {
        const j = await getEmailQueue().getJob(emails[0]!.id);
        return j && (await j.getState()) === 'failed' ? j : null;
      },
      { label: 'job failed' },
    );
    expect(job.attemptsMade).toBe(1);
    expect(
      (await prisma.emailCampaign.findUniqueOrThrow({ where: { id: campaignId } })).status,
    ).toBe('COMPLETED');
  });

  it('transient errors on every attempt → FAILED after EMAIL_JOB_ATTEMPTS (3)', async () => {
    smtp.failNext('mail', 451, Infinity);
    const { emails } = await seedCampaign(['flaky@x.io']);
    startWorker();
    await waitForStatus(emails[0]!.id, 'FAILED');
    const row = await prisma.scheduledEmail.findUniqueOrThrow({ where: { id: emails[0]!.id } });
    expect(row.errorMessage).toMatch(/Gave up after 3 attempts/);
    expect(row.retryCount).toBe(3);
    expect(smtp.messages).toHaveLength(0);
  });

  it('a 4xx after DATA (message refused) is safe to retry', async () => {
    smtp.failNext('data', 452);
    const { emails } = await seedCampaign(['data4xx@x.io']);
    startWorker();
    await waitForStatus(emails[0]!.id, 'SENT');
    expect(smtp.messages).toHaveLength(1);
  });

  it('deactivated sender → FAILED without sending', async () => {
    const { emails, sender } = await seedCampaign(['x@x.io']);
    await prisma.senderAccount.update({ where: { id: sender.id }, data: { isActive: false } });
    startWorker();
    await waitForStatus(emails[0]!.id, 'FAILED');
    expect(smtp.messages).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────
describe('crash recovery', () => {
  it('crashed BEFORE the SMTP hand-off → safe to send, sent once', async () => {
    const { emails } = await seedCampaign(['before@x.io']);
    await simulateInterrupted(emails[0]!.id, { lockedAgoMs: 60_000, handedToSmtp: false });
    startWorker();
    await waitForStatus(emails[0]!.id, 'SENT');
    expect(smtp.messages).toHaveLength(1);
  });

  it('crashed AFTER the SMTP hand-off with no record of the result → FAILED (outcome unknown), not resent', async () => {
    const { emails } = await seedCampaign(['after@x.io']);
    await simulateInterrupted(emails[0]!.id, { lockedAgoMs: 60_000, handedToSmtp: true });
    startWorker();
    await waitForStatus(emails[0]!.id, 'FAILED');
    const row = await prisma.scheduledEmail.findUniqueOrThrow({ where: { id: emails[0]!.id } });
    expect(row.errorMessage).toMatch(/outcome unknown/i);
    expect(smtp.messages).toHaveLength(0);
  });

  it('crashed after SMTP accepted (marker written) → repaired to SENT, not resent', async () => {
    const { emails } = await seedCampaign(['marker@x.io']);
    await simulateInterrupted(emails[0]!.id, { lockedAgoMs: 60_000, handedToSmtp: true });
    const marker: SentMarker = {
      messageId: '<from-marker@test>',
      previewUrl: null,
      acceptedAt: new Date().toISOString(),
    };
    await redis.set(`email:smtp-accepted:${emails[0]!.id}`, JSON.stringify(marker));
    startWorker();
    await waitForStatus(emails[0]!.id, 'SENT');
    const row = await prisma.scheduledEmail.findUniqueOrThrow({ where: { id: emails[0]!.id } });
    expect(row.providerMessageId).toBe('<from-marker@test>');
    expect(smtp.messages).toHaveLength(0);
  });

  it('a recently-claimed row is left alone until its lease expires', async () => {
    const { emails } = await seedCampaign(['leased@x.io']);
    await simulateInterrupted(emails[0]!.id, { lockedAgoMs: 0, handedToSmtp: false });
    const claimedAt = Date.now();
    startWorker();
    await sleep(300); // lease is 600 ms in tests
    expect(smtp.messages).toHaveLength(0);
    await waitForStatus(emails[0]!.id, 'SENT');
    const row = await prisma.scheduledEmail.findUniqueOrThrow({ where: { id: emails[0]!.id } });
    expect(row.sentAt!.getTime() - claimedAt).toBeGreaterThanOrEqual(600 - 50);
  });

  it('SMTP succeeded but saving SENT failed → next attempt repairs from the marker, ONE email delivered', async () => {
    const { emails } = await seedCampaign(['dbfail@x.io']);
    let crashed = false;
    startWorker({
      hooks: {
        // Simulate the process dying between "SMTP accepted" and the DB update.
        afterSmtpAccepted: () => {
          if (!crashed) {
            crashed = true;
            throw new Error('simulated crash before DB update');
          }
        },
      },
    });
    await waitForStatus(emails[0]!.id, 'SENT');
    expect(smtp.messages).toHaveLength(1);
    const row = await prisma.scheduledEmail.findUniqueOrThrow({ where: { id: emails[0]!.id } });
    expect(row.providerMessageId).toBe(`<${row.idempotencyKey}@reachinbox.local>`);
  });
});

// ─────────────────────────────────────────────────────────────
describe('persistence & restarts', () => {
  it('jobs live in Redis independent of any worker: stop → restart → sent', async () => {
    const { emails } = await seedCampaign(['restart@x.io'], {
      startAt: new Date(Date.now() + 800),
    });
    const first = startWorker();
    await first.close(); // worker "restarts" before the job is due
    running = null;
    expect(await getEmailQueue().getJobState(emails[0]!.id)).toBe('delayed');
    startWorker();
    await waitForStatus(emails[0]!.id, 'SENT');
    expect(smtp.messages).toHaveLength(1);
  });

  it('Redis lost the jobs → reconciliation re-enqueues from Postgres (idempotently)', async () => {
    const { emails } = await seedCampaign(['r1@x.io', 'r2@x.io', 'r3@x.io'], {
      startAt: new Date(Date.now() + 60_000),
    });
    await wipeQueue();
    expect(await getEmailQueue().getDelayedCount()).toBe(0);

    const first = await reconcileQueue('test');
    expect(first).toMatchObject({ scanned: 3, enqueued: 3 });
    const second = await reconcileQueue('test');
    expect(second).toMatchObject({ scanned: 3, enqueued: 0 });

    // delays were rebuilt from scheduledAt
    for (const e of emails) {
      const job = await getEmailQueue().getJob(e.id);
      expect(Math.abs(job!.timestamp + job!.delay - e.scheduledAt.getTime())).toBeLessThan(2_000);
    }
  });

  it('reconciliation replaces a finished job whose row is still pending', async () => {
    const { emails } = await seedCampaign(['stale@x.io']);
    startWorker();
    await waitForStatus(emails[0]!.id, 'SENT');
    await running!.close();
    running = null;
    // Pretend the row is pending again (e.g. a restored DB backup) while the job is "completed".
    await prisma.scheduledEmail.update({
      where: { id: emails[0]!.id },
      data: { status: 'SCHEDULED', sentAt: null },
    });
    const result = await reconcileQueue('test');
    expect(result).toMatchObject({ enqueued: 1, replacedFinishedJobs: 1 });
  });

  it('graceful shutdown waits for the in-flight send to finish', async () => {
    smtp.delayData(1_500);
    const { emails } = await seedCampaign(['inflight@x.io']);
    const w = startWorker();
    await waitForStatus(emails[0]!.id, 'PROCESSING');
    await w.close(); // must not resolve until the job has finished
    running = null;
    expect(await statusOf(emails[0]!.id)).toBe('SENT');
    expect(smtp.messages).toHaveLength(1);
  });
});
