// Bull Board: access control + it shows the EXISTING queues with real job states.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { getEmailQueue } from '../queue/email.queue.js';
import { revokeSession, verifySessionToken } from '../modules/auth/tokens.js';
import {
  closeConnections,
  createSender,
  createUserWithSession,
  resetDatabase,
} from '../test/helpers.js';

const app = createApp();
const BOARD = env.BULL_BOARD_PATH;

beforeEach(() => resetDatabase());
afterAll(() => closeConnections());

describe('Bull Board access control', () => {
  it('no session: API calls get 401 JSON', async () => {
    const res = await request(app).get(`${BOARD}/api/queues`).set('Accept', 'application/json');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('no session: a browser is redirected to the login page, not shown the board', async () => {
    const res = await request(app).get(`${BOARD}/`).set('Accept', 'text/html');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${env.WEB_BASE_URL}/login`);
  });

  it('static assets and nested pages are protected too', async () => {
    for (const path of [`${BOARD}/queue/${env.EMAIL_QUEUE_NAME}`, `${BOARD}/static/js/x.js`]) {
      const res = await request(app).get(path).set('Accept', 'application/json');
      expect(res.status, path).toBe(401);
    }
  });

  it('garbage or revoked session → 401', async () => {
    const garbage = await request(app)
      .get(`${BOARD}/api/queues`)
      .set('Cookie', 'ri_session=not-a-jwt');
    expect(garbage.status).toBe(401);

    const { cookie, token } = await createUserWithSession('revoked');
    const claims = await verifySessionToken(token);
    await revokeSession(claims.jti, claims.expiresAt);
    const revoked = await request(app).get(`${BOARD}/api/queues`).set('Cookie', cookie);
    expect(revoked.status).toBe(401);
  });

  it('signed in: the UI loads', async () => {
    const { cookie } = await createUserWithSession('admin');
    const res = await request(app)
      .get(`${BOARD}/`)
      .set('Cookie', cookie)
      .set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).toContain('ReachInbox queues');
  });
});

describe('Bull Board data', () => {
  it('lists exactly the existing queues, read-only, with real job states', async () => {
    const { cookie, user } = await createUserWithSession('watcher');
    const sender = await createSender(user.id, 'board-sender@test.local');
    const res = await request(app)
      .post('/api/emails/schedule')
      .set('Cookie', cookie)
      .set('Origin', env.WEB_BASE_URL)
      .set('Idempotency-Key', randomUUID())
      .send({
        senderAccountId: sender.id,
        subject: 'Board',
        body: 'x',
        recipients: ['one@example.com', 'two@example.com', 'three@example.com'],
        startAt: new Date(Date.now() + 3600_000).toISOString(),
        delayBetweenEmailsSeconds: 2,
        hourlyLimit: 100,
      });
    expect(res.status).toBe(201);

    const board = await request(app).get(`${BOARD}/api/queues`).set('Cookie', cookie);
    expect(board.status).toBe(200);
    const queues = board.body.queues as Array<{
      name: string;
      readOnlyMode: boolean;
      counts: Record<string, number>;
    }>;
    expect(queues.map((q) => q.name).sort()).toEqual(
      [env.EMAIL_QUEUE_NAME, env.NOTIFICATION_QUEUE_NAME].sort(),
    );
    const email = queues.find((q) => q.name === env.EMAIL_QUEUE_NAME)!;
    expect(email.readOnlyMode).toBe(true);
    expect(email.counts.delayed).toBe(3);
    // Same counts BullMQ itself reports: the board reads the real queue, not a copy.
    expect((await getEmailQueue().getJobCounts('delayed')).delayed).toBe(3);
  });

  it('read-only: job actions are refused even for a signed-in user', async () => {
    const { cookie } = await createUserWithSession('poker');
    const res = await request(app)
      .put(`${BOARD}/api/queues/${env.EMAIL_QUEUE_NAME}/retry/failed`)
      .set('Cookie', cookie)
      .set('Origin', env.WEB_BASE_URL);
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('cross-site mutating requests are rejected before auth (CSRF)', async () => {
    const { cookie } = await createUserWithSession('csrf');
    const res = await request(app)
      .put(`${BOARD}/api/queues/${env.EMAIL_QUEUE_NAME}/clean/delayed`)
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
  });
});
