// API-level tests for scheduling, listing and senders. No worker runs here, so every job
// stays in Redis exactly as the API left it.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../../app.js';
import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { getEmailQueue } from '../../queue/email.queue.js';
import { HOUR_MS } from './schedule-plan.js';
import {
  TEST_SMTP_PORT,
  closeConnections,
  createSender,
  createUserWithSession,
  resetDatabase,
  wipeQueue,
} from '../../test/helpers.js';
import { TestSmtpServer } from '../../test/smtp-server.js';

const app = createApp();
const smtp = new TestSmtpServer(TEST_SMTP_PORT);
const WEB = env.WEB_BASE_URL;

beforeAll(() => smtp.start());
beforeEach(async () => {
  smtp.reset();
  await resetDatabase();
});
afterAll(async () => {
  await closeConnections(); // closes pooled SMTP connections first, so the server can stop
  await smtp.stop();
});

async function setup(label = 'alice') {
  const session = await createUserWithSession(label);
  const sender = await createSender(session.user.id, `${label}-sender@test.local`);
  return { ...session, sender };
}

function schedule(cookie: string, body: object, key: string = randomUUID()) {
  return request(app)
    .post('/api/emails/schedule')
    .set('Cookie', cookie)
    .set('Origin', WEB)
    .set('Idempotency-Key', key)
    .send(body);
}

const inOneHour = () => new Date(Date.now() + HOUR_MS).toISOString();
const baseBody = (senderAccountId: string, recipients = ['a@example.com', 'b@example.com']) => ({
  senderAccountId,
  subject: 'Hello',
  body: 'Hi there',
  recipients,
  startAt: inOneHour(),
  delayBetweenEmailsSeconds: 2,
  hourlyLimit: 100,
});

// ─────────────────────────────────────────────────────────────
describe('POST /api/emails/schedule', () => {
  it('creates one row and one delayed job per recipient, job id = row id', async () => {
    const { cookie, sender, user } = await setup();
    const res = await schedule(
      cookie,
      baseBody(sender.id, ['a@example.com', 'B@Example.com', 'c@example.com']),
    ).expect(201);

    expect(res.body.replayed).toBe(false);
    expect(res.body.scheduledCount).toBe(3);
    const rows = await prisma.scheduledEmail.findMany({ orderBy: { scheduledAt: 'asc' } });
    expect(rows.map((r) => r.recipient)).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
    ]);
    expect(rows.every((r) => r.status === 'SCHEDULED' && r.userId === user.id)).toBe(true);
    // 2s spacing
    expect(rows[1]!.scheduledAt.getTime() - rows[0]!.scheduledAt.getTime()).toBe(2_000);

    const queue = getEmailQueue();
    expect(await queue.getDelayedCount()).toBe(3);
    for (const row of rows) {
      const job = await queue.getJob(row.id);
      expect(job?.data).toEqual({ emailId: row.id });
      expect(await job!.getState()).toBe('delayed');
      // Delay was computed from the row's scheduledAt (allow test runtime slack).
      expect(Math.abs(job!.timestamp + job!.delay - row.scheduledAt.getTime())).toBeLessThan(2_000);
    }
  });

  it('deduplicates recipients (case-insensitive) and reports how many were removed', async () => {
    const { cookie, sender } = await setup();
    const res = await schedule(
      cookie,
      baseBody(sender.id, ['x@a.io', 'X@A.io', ' x@a.io ', 'y@a.io']),
    ).expect(201);
    expect(res.body.scheduledCount).toBe(2);
    expect(res.body.duplicatesRemoved).toBe(2);
    expect(await prisma.scheduledEmail.count()).toBe(2);
  });

  it('applies the hourly limit when planning send times', async () => {
    const { cookie, sender } = await setup();
    await schedule(cookie, {
      ...baseBody(sender.id, ['1@a.io', '2@a.io', '3@a.io']),
      delayBetweenEmailsSeconds: 0,
      hourlyLimit: 2,
    }).expect(201);
    const t = (await prisma.scheduledEmail.findMany({ orderBy: { scheduledAt: 'asc' } })).map((r) =>
      r.scheduledAt.getTime(),
    );
    expect(t[1]! - t[0]!).toBe(0);
    expect(t[2]! - t[0]!).toBe(HOUR_MS);
  });

  it('1000 recipients → 1000 rows and 1000 individual jobs', async () => {
    const { cookie, sender } = await setup();
    const recipients = Array.from({ length: 1000 }, (_, i) => `user${i}@example.com`);
    const started = Date.now();
    const res = await schedule(cookie, {
      ...baseBody(sender.id, recipients),
      hourlyLimit: 10_000,
    }).expect(201);
    const elapsed = Date.now() - started;

    expect(res.body.scheduledCount).toBe(1000);
    expect(await prisma.scheduledEmail.count()).toBe(1000);
    expect(await getEmailQueue().getDelayedCount()).toBe(1000);
    const ids = new Set(
      (await prisma.scheduledEmail.findMany({ select: { id: true } })).map((r) => r.id),
    );
    const jobIds = new Set((await getEmailQueue().getDelayed(0, 999)).map((j) => j.id));
    expect(jobIds).toEqual(ids);
    console.info(`  scheduled 1000 emails in ${elapsed} ms`);
  });

  describe('idempotency', () => {
    it('same key + same payload → replay: same campaign, no new rows or jobs', async () => {
      const { cookie, sender } = await setup();
      const body = baseBody(sender.id);
      const key = randomUUID();
      const first = await schedule(cookie, body, key).expect(201);
      const second = await schedule(cookie, body, key).expect(200);

      expect(second.body.replayed).toBe(true);
      expect(second.body.campaign.id).toBe(first.body.campaign.id);
      expect(await prisma.emailCampaign.count()).toBe(1);
      expect(await prisma.scheduledEmail.count()).toBe(2);
      expect(await getEmailQueue().getDelayedCount()).toBe(2);
    });

    it('same key + different payload → 409', async () => {
      const { cookie, sender } = await setup();
      const key = randomUUID();
      await schedule(cookie, baseBody(sender.id), key).expect(201);
      const res = await schedule(
        cookie,
        { ...baseBody(sender.id), subject: 'Changed' },
        key,
      ).expect(409);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('5 concurrent submissions with one key → exactly one campaign', async () => {
      const { cookie, sender } = await setup();
      const body = baseBody(sender.id);
      const key = randomUUID();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => schedule(cookie, body, key)),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
      expect(new Set(results.map((r) => r.body.campaign.id)).size).toBe(1);
      expect(await prisma.scheduledEmail.count()).toBe(2);
      expect(await getEmailQueue().getDelayedCount()).toBe(2);
    });

    it('keys are per user: two users may use the same key', async () => {
      const a = await setup('alice');
      const b = await setup('bob');
      const key = randomUUID();
      await schedule(a.cookie, baseBody(a.sender.id), key).expect(201);
      await schedule(b.cookie, baseBody(b.sender.id), key).expect(201);
    });

    it('a different key is a different campaign (an intentional re-send)', async () => {
      const { cookie, sender } = await setup();
      await schedule(cookie, baseBody(sender.id)).expect(201);
      await schedule(cookie, baseBody(sender.id)).expect(201);
      expect(await prisma.emailCampaign.count()).toBe(2);
    });

    it('enqueue failure → 503 with rows kept; retry with the same key queues them', async () => {
      const { cookie, sender } = await setup();
      const key = randomUUID();
      const body = baseBody(sender.id); // a real client resends the identical body
      const spy = vi
        .spyOn(getEmailQueue(), 'addBulk')
        .mockRejectedValueOnce(new Error('Redis down'));

      const failed = await schedule(cookie, body, key).expect(503);
      expect(failed.body.error.code).toBe('QUEUE_UNAVAILABLE');
      expect(await prisma.scheduledEmail.count()).toBe(2); // committed
      expect(await getEmailQueue().getDelayedCount()).toBe(0); // not queued
      spy.mockRestore();

      const retried = await schedule(cookie, body, key).expect(200);
      expect(retried.body.campaign.id).toBe(failed.body.error.details.campaignId);
      expect(await getEmailQueue().getDelayedCount()).toBe(2);
    });

    it('replay also heals jobs lost from Redis', async () => {
      const { cookie, sender } = await setup();
      const key = randomUUID();
      const body = baseBody(sender.id);
      await schedule(cookie, body, key).expect(201);
      await wipeQueue();
      await schedule(cookie, body, key).expect(200);
      expect(await getEmailQueue().getDelayedCount()).toBe(2);
    });
  });

  describe('validation & ownership', () => {
    it('requires an Idempotency-Key header', async () => {
      const { cookie, sender } = await setup();
      const res = await request(app)
        .post('/api/emails/schedule')
        .set('Cookie', cookie)
        .set('Origin', WEB)
        .send(baseBody(sender.id))
        .expect(400);
      expect(res.body.error.details[0].message).toMatch(/Idempotency-Key/);
    });

    it.each([
      ['invalid recipient', { recipients: ['not-an-email'] }],
      ['empty recipients', { recipients: [] }],
      ['startAt without timezone', { startAt: '2026-11-02T10:00:00' }],
      [
        'startAt > 1 year away',
        { startAt: new Date(Date.now() + 400 * 24 * HOUR_MS).toISOString() },
      ],
      ['negative delay', { delayBetweenEmailsSeconds: -1 }],
      ['fractional delay', { delayBetweenEmailsSeconds: 1.5 }],
      ['hourlyLimit 0', { hourlyLimit: 0 }],
      ['empty subject', { subject: '   ' }],
      ['smuggled userId', { userId: randomUUID() }],
    ])('rejects %s with 400', async (_label, patch) => {
      const { cookie, sender } = await setup();
      const res = await schedule(cookie, { ...baseBody(sender.id), ...patch }).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(await prisma.scheduledEmail.count()).toBe(0);
    });

    it('cannot schedule with another user’s sender (404)', async () => {
      const alice = await setup('alice');
      const bob = await setup('bob');
      const res = await schedule(alice.cookie, baseBody(bob.sender.id)).expect(404);
      expect(res.body.error.code).toBe('SENDER_NOT_FOUND');
    });

    it('cannot schedule with a deactivated sender (409)', async () => {
      const { cookie, user } = await createUserWithSession('carol');
      const sender = await createSender(user.id, 'off@test.local', { isActive: false });
      const res = await schedule(cookie, baseBody(sender.id)).expect(409);
      expect(res.body.error.code).toBe('SENDER_INACTIVE');
    });

    it('requires authentication', async () => {
      await request(app).post('/api/emails/schedule').set('Origin', WEB).send({}).expect(401);
    });

    it('past startAt means "as soon as possible"', async () => {
      const { cookie, sender } = await setup();
      await schedule(cookie, { ...baseBody(sender.id), startAt: '2020-01-01T00:00:00Z' }).expect(
        201,
      );
      const first = await prisma.scheduledEmail.findFirstOrThrow({
        orderBy: { scheduledAt: 'asc' },
      });
      expect(Math.abs(first.scheduledAt.getTime() - Date.now())).toBeLessThan(5_000);
    });
  });
});

// ─────────────────────────────────────────────────────────────
describe('GET /api/emails (lists & detail)', () => {
  async function seed() {
    const alice = await setup('alice');
    const bob = await setup('bob');
    await schedule(
      alice.cookie,
      baseBody(alice.sender.id, ['a1@x.io', 'a2@x.io', 'a3@x.io', 'a4@x.io', 'a5@x.io']),
    ).expect(201);
    await schedule(bob.cookie, baseBody(bob.sender.id, ['b1@x.io'])).expect(201);
    const rows = await prisma.scheduledEmail.findMany({
      where: { userId: alice.user.id },
      orderBy: { scheduledAt: 'asc' },
    });
    // Put alice's emails into different states.
    await prisma.scheduledEmail.update({
      where: { id: rows[0]!.id },
      data: { status: 'SENT', sentAt: new Date(Date.now() - 60_000) },
    });
    await prisma.scheduledEmail.update({
      where: { id: rows[1]!.id },
      data: { status: 'SENT', sentAt: new Date() },
    });
    await prisma.scheduledEmail.update({
      where: { id: rows[2]!.id },
      data: { status: 'FAILED', errorMessage: 'x' },
    });
    return { alice, bob, rows };
  }

  it('splits emails by view and never shows other users’ emails', async () => {
    const { alice } = await seed();
    const get = (path: string) => request(app).get(path).set('Cookie', alice.cookie).expect(200);

    const scheduled = await get('/api/emails/scheduled');
    const sent = await get('/api/emails/sent');
    const failed = await get('/api/emails/failed');
    expect(scheduled.body.total).toBe(2);
    expect(sent.body.total).toBe(2);
    expect(failed.body.total).toBe(1);
    const all = [...scheduled.body.items, ...sent.body.items, ...failed.body.items];
    expect(all.every((e: { recipient: string }) => e.recipient.startsWith('a'))).toBe(true);
    // ?view= form is equivalent
    expect((await get('/api/emails?view=sent')).body.total).toBe(2);
  });

  it('defaults: scheduled = soonest first, sent = most recent first', async () => {
    const { alice } = await seed();
    const scheduled = await request(app).get('/api/emails/scheduled').set('Cookie', alice.cookie);
    const s = scheduled.body.items.map((e: { scheduledAt: string }) => e.scheduledAt);
    expect(s).toEqual([...s].sort());
    const sent = await request(app).get('/api/emails/sent').set('Cookie', alice.cookie);
    const t = sent.body.items.map((e: { sentAt: string }) => e.sentAt);
    expect(t).toEqual([...t].sort().reverse());
  });

  it('paginates with stable totals and supports explicit sorting', async () => {
    const alice = await setup('alice');
    const recipients = Array.from({ length: 7 }, (_, i) => `p${i}@x.io`);
    await schedule(alice.cookie, baseBody(alice.sender.id, recipients)).expect(201);
    const page = (n: number) =>
      request(app)
        .get(`/api/emails/scheduled?page=${n}&pageSize=3&sortBy=recipient&order=desc`)
        .set('Cookie', alice.cookie)
        .expect(200);

    const [p1, p2, p3] = await Promise.all([page(1), page(2), page(3)]);
    expect(p1.body).toMatchObject({ page: 1, pageSize: 3, total: 7, totalPages: 3 });
    expect(p3.body.items).toHaveLength(1);
    const order = [...p1.body.items, ...p2.body.items, ...p3.body.items].map(
      (e: { recipient: string }) => e.recipient,
    );
    expect(order).toEqual([...recipients].sort().reverse());
    expect(p1.body.items[0]).not.toHaveProperty('body'); // list stays light
  });

  it.each(['pageSize=1000', 'page=0', 'sortBy=password', 'order=sideways', 'userId=abc'])(
    'rejects bad query %s',
    async (qs) => {
      const alice = await setup('alice');
      await request(app).get(`/api/emails/sent?${qs}`).set('Cookie', alice.cookie).expect(400);
    },
  );

  it('detail: full email for the owner, 404 for anyone else', async () => {
    const { alice, bob, rows } = await seed();
    const res = await request(app)
      .get(`/api/emails/${rows[0]!.id}`)
      .set('Cookie', alice.cookie)
      .expect(200);
    expect(res.body).toMatchObject({ id: rows[0]!.id, body: 'Hi there', status: 'SENT' });
    expect(res.body.campaign.delayBetweenEmailsSeconds).toBe(2);
    expect(res.body.sender.email).toBe('alice-sender@test.local');
    expect(JSON.stringify(res.body)).not.toMatch(/smtp/i);

    await request(app).get(`/api/emails/${rows[0]!.id}`).set('Cookie', bob.cookie).expect(404);
    await request(app).get('/api/emails/not-a-uuid').set('Cookie', alice.cookie).expect(400);
  });
});

// ─────────────────────────────────────────────────────────────
describe('/api/senders', () => {
  const post = (cookie: string, body: object) =>
    request(app).post('/api/senders').set('Cookie', cookie).set('Origin', WEB).send(body);

  it('creates a sender with default SMTP credentials after verifying them', async () => {
    const { cookie } = await createUserWithSession('alice');
    const res = await post(cookie, { email: 'Me@Test.Local', displayName: 'Me' }).expect(201);
    expect(res.body.sender).toMatchObject({
      email: 'me@test.local',
      hourlyLimit: env.MAX_EMAILS_PER_HOUR_PER_SENDER,
      isActive: true,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/smtp|pass/i);
    const row = await prisma.senderAccount.findFirstOrThrow();
    expect(row.smtpPassEnc).not.toContain('test-smtp-password'); // encrypted at rest
  });

  it('rejects SMTP hosts outside the allowlist and bad credentials', async () => {
    const { cookie } = await createUserWithSession('alice');
    const smtpBase = { port: TEST_SMTP_PORT, user: 'u' };
    const host = await post(cookie, {
      email: 'a@b.io',
      displayName: 'A',
      smtp: { ...smtpBase, host: 'internal.corp', pass: 'x' },
    }).expect(422);
    expect(host.body.error.code).toBe('SMTP_HOST_NOT_ALLOWED');
    const creds = await post(cookie, {
      email: 'a@b.io',
      displayName: 'A',
      smtp: { ...smtpBase, host: '127.0.0.1', pass: 'wrong-password' },
    }).expect(422);
    expect(creds.body.error.code).toBe('SMTP_VERIFY_FAILED');
    expect(await prisma.senderAccount.count()).toBe(0);
  });

  it('rejects duplicates and lets only the owner update', async () => {
    const alice = await createUserWithSession('alice');
    const bob = await createUserWithSession('bob');
    const created = await post(alice.cookie, { email: 'dup@test.local', displayName: 'D' }).expect(
      201,
    );
    await post(alice.cookie, { email: 'dup@test.local', displayName: 'D' }).expect(409);

    const id = created.body.sender.id;
    const patch = (cookie: string, body: object) =>
      request(app).patch(`/api/senders/${id}`).set('Cookie', cookie).set('Origin', WEB).send(body);
    await patch(bob.cookie, { isActive: false }).expect(404);
    const res = await patch(alice.cookie, { isActive: false, hourlyLimit: 10 }).expect(200);
    expect(res.body.sender).toMatchObject({ isActive: false, hourlyLimit: 10 });
    await patch(alice.cookie, {}).expect(400);
  });
});
