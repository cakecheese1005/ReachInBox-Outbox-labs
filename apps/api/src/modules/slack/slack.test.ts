// Slack OAuth + delivery. The API talks real HTTP to a local fake Slack (src/test/fake-slack.ts).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { UnrecoverableError, type Job } from 'bullmq';
import { createApp } from '../../app.js';
import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import { decryptSecret, encryptSecret } from '../../lib/crypto.js';
import {
  closeConnections,
  connectFakeSlack,
  createUserWithSession,
  resetDatabase,
  waitFor,
} from '../../test/helpers.js';
import { FAKE_SLACK, FakeSlack } from '../../test/fake-slack.js';
import {
  getNotificationQueue,
  scheduleRateLimitAlert,
  type RateLimitAlertData,
} from '../../queue/notification.queue.js';
import {
  createNotificationWorker,
  processRateLimitAlert,
} from '../../worker/notification.processor.js';

const app = createApp();
const slack = new FakeSlack(2599);
const WEB = env.WEB_BASE_URL;

beforeAll(() => slack.start());
beforeEach(async () => {
  slack.reset();
  await resetDatabase();
});
afterAll(async () => {
  await closeConnections();
  await slack.stop();
});

async function startConnect(cookie: string) {
  const res = await request(app)
    .post('/api/integrations/slack/connect')
    .set('Cookie', cookie)
    .set('Origin', WEB)
    .expect(200);
  return new URL(res.body.authorizeUrl as string);
}

const callback = (qs: string) => request(app).get(`/auth/slack/callback?${qs}`);
const redirectOf = (res: request.Response) => new URL(res.headers.location!);

// ─────────────────────────────────────────────────────────────
describe('Slack OAuth', () => {
  it('connect → authorize URL with client id, scopes, HTTPS redirect URI and a stored state', async () => {
    const { cookie, user } = await createUserWithSession('alice');
    const url = await startConnect(cookie);
    expect(url.origin + url.pathname).toBe('http://127.0.0.1:2599/oauth/v2/authorize');
    expect(url.searchParams.get('client_id')).toBe(FAKE_SLACK.clientId);
    expect(url.searchParams.get('scope')).toBe('chat:write,chat:write.public,incoming-webhook');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://tunnel.example.test/auth/slack/callback',
    );
    const state = url.searchParams.get('state')!;
    expect(state.length).toBeGreaterThanOrEqual(43); // 256-bit
    expect(await redis.get(`slack:oauth-state:${state}`)).toBe(user.id);
    expect(await redis.ttl(`slack:oauth-state:${state}`)).toBeLessThanOrEqual(600);
  });

  it('requires a session and a same-origin request to start', async () => {
    await request(app).post('/api/integrations/slack/connect').set('Origin', WEB).expect(401);
    const { cookie } = await createUserWithSession('alice');
    await request(app)
      .post('/api/integrations/slack/connect')
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example')
      .expect(403);
  });

  it('callback with a valid state stores the workspace for THAT user, token encrypted, never exposed', async () => {
    const { cookie, user } = await createUserWithSession('alice');
    const state = (await startConnect(cookie)).searchParams.get('state')!;

    const res = await callback(`code=${FAKE_SLACK.goodCode}&state=${state}`).expect(302);
    expect(redirectOf(res).toString()).toBe(`${WEB}/dashboard?slack=connected`);

    // Exchange used Basic auth + the same redirect_uri (fake verifies the client secret).
    const exchange = slack.callsTo('oauth.v2.access')[0]!;
    expect(exchange.body).toMatchObject({
      code: FAKE_SLACK.goodCode,
      redirect_uri: 'https://tunnel.example.test/auth/slack/callback',
    });

    const row = await prisma.slackIntegration.findUniqueOrThrow({ where: { userId: user.id } });
    expect(row).toMatchObject({
      workspaceId: FAKE_SLACK.teamId,
      channelId: FAKE_SLACK.channelId,
      isConnected: true,
    });
    expect(row.accessTokenEnc).not.toContain('xoxb');
    expect(decryptSecret(row.accessTokenEnc)).toMatch(/^xoxb-fake-/);
    expect(row.webhookUrlEnc && decryptSecret(row.webhookUrlEnc)).toContain('/webhook/');

    const status = await request(app)
      .get('/api/integrations/slack')
      .set('Cookie', cookie)
      .expect(200);
    expect(status.body).toMatchObject({
      configured: true,
      connected: true,
      workspaceName: FAKE_SLACK.teamName,
      channelName: FAKE_SLACK.channelName,
    });
    expect(JSON.stringify(status.body)).not.toMatch(/xoxb|token|webhook/i);
  });

  it('state is single-use: replaying the callback fails', async () => {
    const { cookie } = await createUserWithSession('alice');
    const state = (await startConnect(cookie)).searchParams.get('state')!;
    await callback(`code=${FAKE_SLACK.goodCode}&state=${state}`).expect(302);
    const replay = await callback(`code=${FAKE_SLACK.goodCode}&state=${state}`).expect(302);
    expect(redirectOf(replay).searchParams.get('reason')).toBe('invalid_state');
    expect(slack.callsTo('oauth.v2.access')).toHaveLength(1);
  });

  it.each([
    ['unknown state', `code=${FAKE_SLACK.goodCode}&state=${'x'.repeat(43)}`],
    ['missing state', `code=${FAKE_SLACK.goodCode}`],
    ['malformed state', `code=${FAKE_SLACK.goodCode}&state=../../etc`],
  ])('%s → invalid_state, nothing stored, no token exchange', async (_l, qs) => {
    const res = await callback(qs).expect(302);
    expect(redirectOf(res).searchParams.get('reason')).toBe('invalid_state');
    expect(await prisma.slackIntegration.count()).toBe(0);
    expect(slack.callsTo('oauth.v2.access')).toHaveLength(0);
  });

  it('user cancels on Slack → access_denied, and the state is consumed', async () => {
    const { cookie } = await createUserWithSession('alice');
    const state = (await startConnect(cookie)).searchParams.get('state')!;
    const res = await callback(`error=access_denied&state=${state}`).expect(302);
    expect(redirectOf(res).searchParams.get('reason')).toBe('access_denied');
    expect(await redis.exists(`slack:oauth-state:${state}`)).toBe(0);
  });

  it('Slack rejects the code → oauth_failed, nothing stored', async () => {
    const { cookie } = await createUserWithSession('alice');
    const state = (await startConnect(cookie)).searchParams.get('state')!;
    const res = await callback(`code=bad-code&state=${state}`).expect(302);
    expect(redirectOf(res).searchParams.get('reason')).toBe('oauth_failed');
    expect(await prisma.slackIntegration.count()).toBe(0);
  });

  it('disconnect revokes the token at Slack and deletes it; reconnect works', async () => {
    const { cookie, user } = await createUserWithSession('alice');
    let state = (await startConnect(cookie)).searchParams.get('state')!;
    await callback(`code=${FAKE_SLACK.goodCode}&state=${state}`);
    const firstToken = decryptSecret(
      (await prisma.slackIntegration.findFirstOrThrow()).accessTokenEnc,
    );

    await request(app)
      .delete('/api/integrations/slack')
      .set('Cookie', cookie)
      .set('Origin', WEB)
      .expect(204);
    expect(slack.callsTo('auth.revoke')[0]!.token).toBe(firstToken);
    expect(await prisma.slackIntegration.count()).toBe(0);
    expect(
      (await request(app).get('/api/integrations/slack').set('Cookie', cookie)).body.connected,
    ).toBe(false);

    state = (await startConnect(cookie)).searchParams.get('state')!;
    await callback(`code=${FAKE_SLACK.goodCode}&state=${state}`);
    const row = await prisma.slackIntegration.findUniqueOrThrow({ where: { userId: user.id } });
    expect(decryptSecret(row.accessTokenEnc)).not.toBe(firstToken);
  });

  it('reconnecting after a revoked token clears the disconnected state', async () => {
    const { cookie, user } = await createUserWithSession('alice');
    await connectFakeSlack(user.id, { isConnected: false });
    await prisma.slackIntegration.update({
      where: { userId: user.id },
      data: { disconnectedReason: 'token_revoked' },
    });
    const before = await request(app).get('/api/integrations/slack').set('Cookie', cookie);
    expect(before.body).toMatchObject({ connected: false, disconnectedReason: 'token_revoked' });

    const state = (await startConnect(cookie)).searchParams.get('state')!;
    await callback(`code=${FAKE_SLACK.goodCode}&state=${state}`);
    const after = await request(app).get('/api/integrations/slack').set('Cookie', cookie);
    expect(after.body).toMatchObject({ connected: true, disconnectedReason: null });
  });

  it('one user cannot see or remove another user’s Slack', async () => {
    const alice = await createUserWithSession('alice');
    const bob = await createUserWithSession('bob');
    await connectFakeSlack(alice.user.id);
    expect(
      (await request(app).get('/api/integrations/slack').set('Cookie', bob.cookie)).body.connected,
    ).toBe(false);
    await request(app)
      .delete('/api/integrations/slack')
      .set('Cookie', bob.cookie)
      .set('Origin', WEB)
      .expect(204);
    expect(await prisma.slackIntegration.count()).toBe(1);
  });

  it('test message endpoint posts to the connected channel', async () => {
    const { cookie, user } = await createUserWithSession('alice');
    await connectFakeSlack(user.id);
    const res = await request(app)
      .post('/api/integrations/slack/test')
      .set('Cookie', cookie)
      .set('Origin', WEB)
      .expect(200);
    expect(res.body).toEqual({ delivered: true, via: 'chat.postMessage' });
    expect(slack.callsTo('chat.postMessage')[0]!.body.channel).toBe(FAKE_SLACK.channelId);

    const other = await createUserWithSession('bob');
    const notConnected = await request(app)
      .post('/api/integrations/slack/test')
      .set('Cookie', other.cookie)
      .set('Origin', WEB)
      .expect(409);
    expect(notConnected.body.error.code).toBe('SLACK_NOT_CONNECTED');
  });
});

// ─────────────────────────────────────────────────────────────
describe('rate-limit alert delivery', () => {
  async function alertFor(opts: { connect?: boolean } = {}) {
    const { user } = await createUserWithSession(`u${randomUUID().slice(0, 6)}`);
    const sender = await prisma.senderAccount.create({
      data: {
        userId: user.id,
        email: 'outreach@sender.test',
        displayName: 'Outreach Team',
        hourlyLimit: 100,
        minDelayMs: 0,
        smtpHost: '127.0.0.1',
        smtpPort: 2526,
        smtpUser: 'u',
        smtpPassEnc: encryptSecret('x'),
      },
    });
    if (opts.connect !== false) await connectFakeSlack(user.id);
    const HOUR = 3_600_000; // render as a real hour in the message
    const windowStart = Date.now() - (Date.now() % HOUR);
    const data: RateLimitAlertData = {
      userId: user.id,
      senderId: sender.id,
      windowStart,
      windowMs: HOUR,
      hourlyLimit: 100,
      firstDeferredSlotAt: windowStart + HOUR,
    };
    await redis.set(`rl:{${sender.id}}:deferred:${windowStart}`, '5');
    return {
      user,
      sender,
      data,
      job: { data, attemptsMade: 0 } as unknown as Job<RateLimitAlertData>,
    };
  }

  it('message contains sender identity, limit, deferred count and next window', async () => {
    const { job, data } = await alertFor();
    await processRateLimitAlert(job);
    const post = slack.callsTo('chat.postMessage')[0]!;
    const text = String(post.body.text);
    expect(text).toContain('Outreach Team <outreach@sender.test>');
    expect(text).toContain('100 emails per hour');
    expect(text).toContain('5 email(s) deferred');
    expect(text).toContain(new Date(data.firstDeferredSlotAt).toISOString().slice(11, 19));
    const blocks = JSON.stringify(post.body.blocks);
    expect(blocks).toContain('Next eligible window');
    expect(blocks).toContain('Deferred emails*\\n5');
  });

  it('a second run for the same window is skipped (second dedup layer)', async () => {
    const { job } = await alertFor();
    expect(await processRateLimitAlert(job)).toMatchObject({ outcome: 'sent' });
    expect(await processRateLimitAlert(job)).toEqual({
      outcome: 'skipped',
      reason: 'already_sent',
    });
    expect(slack.callsTo('chat.postMessage')).toHaveLength(1);
  });

  it('no Slack integration → skipped, no HTTP calls', async () => {
    const { job } = await alertFor({ connect: false });
    expect(await processRateLimitAlert(job)).toEqual({
      outcome: 'skipped',
      reason: 'not_connected',
    });
    expect(slack.calls).toHaveLength(0);
  });

  it('token revoked → integration marked disconnected, no retry', async () => {
    const { job, user } = await alertFor();
    slack.scriptPostMessage({ status: 200, body: { ok: false, error: 'token_revoked' } });
    await expect(processRateLimitAlert(job)).rejects.toBeInstanceOf(UnrecoverableError);
    const row = await prisma.slackIntegration.findUniqueOrThrow({ where: { userId: user.id } });
    expect(row).toMatchObject({ isConnected: false, disconnectedReason: 'token_revoked' });
    // later alerts don't even call Slack
    const again = {
      ...job,
      data: { ...job.data, windowStart: job.data.windowStart + 1 },
    } as Job<RateLimitAlertData>;
    expect(await processRateLimitAlert(again)).toEqual({
      outcome: 'skipped',
      reason: 'not_connected',
    });
    expect(slack.callsTo('chat.postMessage')).toHaveLength(1);
  });

  it('bot not in channel → falls back to the incoming webhook', async () => {
    const { job } = await alertFor();
    slack.scriptPostMessage({ status: 200, body: { ok: false, error: 'not_in_channel' } });
    expect(await processRateLimitAlert(job)).toMatchObject({ outcome: 'sent', via: 'webhook' });
    expect(String(slack.callsTo('webhook')[0]!.body.text)).toContain('deferred');
  });

  it('Slack outage (500, then 429) → retried by the queue with backoff, delivered once', async () => {
    const { data } = await alertFor();
    slack.scriptPostMessage({ status: 500 }, { status: 429, retryAfter: 1 });
    const w = createNotificationWorker();
    try {
      await scheduleRateLimitAlert(data);
      const job = await waitFor(
        async () => (await getNotificationQueue().getJobs(['completed']))[0],
        { timeoutMs: 10_000, label: 'alert completed after retries' },
      );
      expect(job.attemptsMade).toBe(3);
      expect(job.returnvalue).toMatchObject({ outcome: 'sent' });
      expect(slack.callsTo('chat.postMessage')).toHaveLength(3);
    } finally {
      await w.close();
    }
  });

  it('non-retryable Slack error (e.g. invalid_blocks) → recorded, not retried', async () => {
    const { job, user } = await alertFor();
    slack.scriptPostMessage({ status: 200, body: { ok: false, error: 'invalid_blocks' } });
    await expect(processRateLimitAlert(job)).rejects.toBeInstanceOf(UnrecoverableError);
    const row = await prisma.slackIntegration.findUniqueOrThrow({ where: { userId: user.id } });
    expect(row.isConnected).toBe(true); // not an auth problem
    expect(row.lastError).toContain('invalid_blocks');
  });
});
