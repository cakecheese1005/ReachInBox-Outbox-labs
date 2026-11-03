// Test-only helpers. Never imported by application code.
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { elastic } from '../lib/elasticsearch.js';
import { encryptSecret } from '../lib/crypto.js';
import { closeTransporters } from '../lib/smtp.js';
import { closeEmailQueue, getEmailQueue } from '../queue/email.queue.js';
import { closeNotificationQueue } from '../queue/notification.queue.js';
import { upsertGoogleUser } from '../modules/auth/user.service.js';
import { createSessionToken } from '../modules/auth/tokens.js';
import { SESSION_COOKIE } from '../modules/auth/cookies.js';

/** Port of the in-process test SMTP server (matches ETHEREAL_PORT in vitest.config.ts). */
export const TEST_SMTP_PORT = 2526;

export async function resetDatabase(): Promise<void> {
  if (!process.env.DATABASE_URL?.includes('_test')) {
    throw new Error('Refusing to wipe a non-test database');
  }
  await prisma.$executeRawUnsafe('TRUNCATE "User" CASCADE');
  await redis.flushdb(); // Redis DB 15 (see vitest.config.ts) — also removes all queue keys
}

/** Removes every job in the test queue (used to simulate Redis losing data). */
export async function wipeQueue(): Promise<void> {
  await getEmailQueue().obliterate({ force: true });
}

/**
 * Integration-test fixture: puts a user row in the TEST database through the same upsert the
 * OAuth callback uses, then issues a real signed session for it. This skips only the browser
 * round-trip to Google, which can't run in an automated test.
 */
export async function createUserWithSession(label: string) {
  const user = await upsertGoogleUser({
    googleId: `test-google-sub-${label}`,
    email: `${label}@test.local`,
    name: `Test ${label}`,
    avatarUrl: null,
  });
  const { token, expiresAt } = await createSessionToken(user.id);
  return { user, token, expiresAt, cookie: `${SESSION_COOKIE}=${token}` };
}

/** A sender pointing at the in-process test SMTP server. */
export function createSender(
  userId: string,
  email: string,
  overrides: { isActive?: boolean } = {},
) {
  return prisma.senderAccount.create({
    data: {
      userId,
      email,
      displayName: `Sender ${email}`,
      hourlyLimit: 1000,
      minDelayMs: 0,
      smtpHost: '127.0.0.1',
      smtpPort: TEST_SMTP_PORT,
      smtpUser: email,
      smtpPassEnc: encryptSecret('test-smtp-password'),
      ...overrides,
    },
  });
}

/** Stores a Slack integration pointing at the fake Slack server (as a completed OAuth would). */
export function connectFakeSlack(userId: string, overrides: { isConnected?: boolean } = {}) {
  return prisma.slackIntegration.create({
    data: {
      userId,
      workspaceId: 'T0TEST',
      workspaceName: 'Test Workspace',
      accessTokenEnc: encryptSecret(`xoxb-fixture-${userId.slice(0, 8)}`),
      webhookUrlEnc: encryptSecret('http://127.0.0.1:2599/webhook/T0TEST'),
      channelId: 'C0ALERTS',
      channelName: '#alerts',
      scopes: 'chat:write,chat:write.public,incoming-webhook',
      ...overrides,
    },
  });
}

/** Waits until the current rate-limit window has at least `minRemainingMs` left. */
export async function atWindowStart(windowMs: number, maxIntoWindowMs = 150): Promise<number> {
  for (;;) {
    const into = Date.now() % windowMs;
    if (into < maxIntoWindowMs) return Date.now() - into;
    await new Promise((r) => setTimeout(r, Math.min(windowMs - into + 5, 500)));
  }
}

/** Polls until `check` returns a truthy value (tests only). */
export async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  { timeoutMs = 10_000, intervalMs = 50, label = 'condition' } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function closeConnections(): Promise<void> {
  closeTransporters();
  await closeEmailQueue();
  await closeNotificationQueue();
  await prisma.$disconnect();
  await redis.quit();
  await elastic.close();
}
