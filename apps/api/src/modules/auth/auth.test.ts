import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { SignJWT } from 'jose';
import { createApp } from '../../app.js';
import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import {
  closeConnections,
  createSender,
  createUserWithSession,
  resetDatabase,
} from '../../test/helpers.js';
import { OAUTH_STATE_COOKIE, SESSION_COOKIE } from './cookies.js';
import { signOAuthState, verifyOAuthState } from './tokens.js';
import { sanitizeReturnTo } from './auth.routes.js';
import { upsertGoogleUser } from './user.service.js';

const app = createApp();
const WEB = env.WEB_BASE_URL;

/** Pull a cookie's raw Set-Cookie line out of a response. */
function setCookie(res: request.Response, name: string): string | undefined {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  return raw?.find((c) => c.startsWith(`${name}=`));
}
const cookieValue = (line: string) => line.split(';')[0]!.split('=').slice(1).join('=');

beforeEach(resetDatabase);
afterAll(closeConnections);

// ─────────────────────────────────────────────────────────────
describe('GET /auth/google (start login)', () => {
  it('redirects to Google with state, PKCE S256 and minimal scopes', async () => {
    const res = await request(app).get('/auth/google').expect(302);
    const url = new URL(res.headers.location!);

    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe(env.GOOGLE_CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(`${env.API_BASE_URL}/auth/google/callback`);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('openid email profile');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');

    // The signed cookie holds the same state, and a verifier whose SHA-256 is the challenge.
    const line = setCookie(res, OAUTH_STATE_COOKIE)!;
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/SameSite=Lax/i);
    expect(line).toMatch(/Path=\/auth\/google/);
    const saved = await verifyOAuthState(cookieValue(line));
    expect(saved.state).toBe(url.searchParams.get('state'));
    const challenge = createHash('sha256').update(saved.codeVerifier).digest('base64url');
    expect(challenge).toBe(url.searchParams.get('code_challenge'));
    expect(saved.returnTo).toBe('/dashboard');
  });

  it('keeps a safe returnTo and drops an external one', async () => {
    const ok = await request(app).get('/auth/google?returnTo=/dashboard/sent');
    const evil = await request(app).get('/auth/google?returnTo=https://evil.example');
    expect((await verifyOAuthState(cookieValue(setCookie(ok, OAUTH_STATE_COOKIE)!))).returnTo).toBe(
      '/dashboard/sent',
    );
    expect(
      (await verifyOAuthState(cookieValue(setCookie(evil, OAUTH_STATE_COOKIE)!))).returnTo,
    ).toBe('/dashboard');
  });

  it.each([
    ['//evil.example', '/dashboard'],
    ['/\\evil.example', '/dashboard'],
    ['javascript:alert(1)', '/dashboard'],
    ['/compose\r\nSet-Cookie: x=1', '/dashboard'],
    [undefined, '/dashboard'],
    ['/compose', '/compose'],
  ])('sanitizeReturnTo(%j) → %s', (input, expected) => {
    expect(sanitizeReturnTo(input)).toBe(expected);
  });
});

// ─────────────────────────────────────────────────────────────
describe('GET /auth/google/callback', () => {
  async function stateCookie(state = 'x'.repeat(43)) {
    const token = await signOAuthState(
      { state, codeVerifier: 'v'.repeat(43), returnTo: '/dashboard' },
      60_000,
    );
    return { state, cookie: `${OAUTH_STATE_COOKIE}=${token}` };
  }

  it('user cancelled at Google → login?error=access_denied, state cookie cleared', async () => {
    const res = await request(app).get('/auth/google/callback?error=access_denied').expect(302);
    expect(res.headers.location).toBe(`${WEB}/login?error=access_denied`);
    expect(setCookie(res, OAUTH_STATE_COOKIE)).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  it('missing state cookie → invalid_state', async () => {
    const res = await request(app).get('/auth/google/callback?code=abc&state=xyz').expect(302);
    expect(res.headers.location).toBe(`${WEB}/login?error=invalid_state`);
  });

  it('state mismatch (CSRF / login-fixation attempt) → invalid_state', async () => {
    const { cookie } = await stateCookie();
    const res = await request(app)
      .get(`/auth/google/callback?code=abc&state=${'y'.repeat(43)}`)
      .set('Cookie', cookie)
      .expect(302);
    expect(res.headers.location).toBe(`${WEB}/login?error=invalid_state`);
  });

  it('state cookie signed with a different secret → invalid_state', async () => {
    const forged = await new SignJWT({
      state: 'x'.repeat(43),
      codeVerifier: 'v'.repeat(43),
      returnTo: '/',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience('reachinbox:oauth-state')
      .setIssuer(env.API_BASE_URL)
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('an-attacker-controlled-secret-that-is-long-enough'));
    const res = await request(app)
      .get(`/auth/google/callback?code=abc&state=${'x'.repeat(43)}`)
      .set('Cookie', `${OAUTH_STATE_COOKIE}=${forged}`)
      .expect(302);
    expect(res.headers.location).toBe(`${WEB}/login?error=invalid_state`);
  });

  it('valid state but a code Google rejects → oauth_failed, no session, no user', async () => {
    const { state, cookie } = await stateCookie();
    const res = await request(app)
      .get(`/auth/google/callback?code=not-a-real-code&state=${state}`)
      .set('Cookie', cookie)
      .expect(302);
    expect(res.headers.location).toBe(`${WEB}/login?error=oauth_failed`);
    expect(setCookie(res, SESSION_COOKIE)).toBeUndefined();
    expect(await prisma.user.count()).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────
describe('session cookie & GET /auth/me', () => {
  it('no cookie → 401', async () => {
    const res = await request(app).get('/auth/me').expect(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('valid session → current user', async () => {
    const { user, cookie } = await createUserWithSession('alice');
    const res = await request(app).get('/auth/me').set('Cookie', cookie).expect(200);
    expect(res.body.user).toEqual({ ...user });
  });

  it('garbage token → 401 and the cookie is cleared', async () => {
    const res = await request(app)
      .get('/auth/me')
      .set('Cookie', `${SESSION_COOKIE}=garbage`)
      .expect(401);
    expect(setCookie(res, SESSION_COOKIE)).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  it('token signed with another secret → 401', async () => {
    const { user } = await createUserWithSession('mallory');
    const forged = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.id)
      .setJti('x')
      .setIssuer(env.API_BASE_URL)
      .setAudience('reachinbox:session')
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('an-attacker-controlled-secret-that-is-long-enough'));
    await request(app).get('/auth/me').set('Cookie', `${SESSION_COOKIE}=${forged}`).expect(401);
  });

  it('expired token → 401', async () => {
    const { user } = await createUserWithSession('bob');
    const expired = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.id)
      .setJti('x')
      .setIssuer(env.API_BASE_URL)
      .setAudience('reachinbox:session')
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(env.JWT_SECRET));
    await request(app).get('/auth/me').set('Cookie', `${SESSION_COOKIE}=${expired}`).expect(401);
  });

  it('an OAuth state token is not accepted as a session (audience separation)', async () => {
    const stateToken = await signOAuthState(
      { state: 'x'.repeat(43), codeVerifier: 'v'.repeat(43), returnTo: '/' },
      60_000,
    );
    await request(app).get('/auth/me').set('Cookie', `${SESSION_COOKIE}=${stateToken}`).expect(401);
  });

  it('session for a deleted user → 401', async () => {
    const { user, cookie } = await createUserWithSession('ghost');
    await prisma.user.delete({ where: { id: user.id } });
    await request(app).get('/auth/me').set('Cookie', cookie).expect(401);
  });
});

// ─────────────────────────────────────────────────────────────
describe('POST /auth/logout', () => {
  it('revokes the token server-side, so a copied cookie stops working', async () => {
    const { cookie, token } = await createUserWithSession('carol');
    await request(app).get('/auth/me').set('Cookie', cookie).expect(200);

    const res = await request(app)
      .post('/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', WEB)
      .expect(204);
    expect(setCookie(res, SESSION_COOKIE)).toMatch(/Expires=Thu, 01 Jan 1970/);

    // Replaying the old token (as an attacker with a stolen cookie would) is rejected.
    const replay = await request(app).get('/auth/me').set('Cookie', cookie).expect(401);
    expect(replay.body.error.message).toMatch(/signed out/);

    // Revocation entry expires with the token, so the denylist can't grow forever.
    const jti = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).jti;
    const ttl = await redis.ttl(`auth:revoked:${jti}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(7 * 24 * 3600);
  });

  it('is idempotent without a session', async () => {
    await request(app).post('/auth/logout').set('Origin', WEB).expect(204);
  });

  it('rejects a cross-site logout (CSRF)', async () => {
    const { cookie } = await createUserWithSession('dave');
    await request(app)
      .post('/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example')
      .expect(403);
    await request(app).get('/auth/me').set('Cookie', cookie).expect(200); // still signed in
  });
});

// ─────────────────────────────────────────────────────────────
describe('protected /api routes', () => {
  it('reject unauthenticated requests', async () => {
    await request(app).get('/api/senders').expect(401);
    await request(app).get('/api/anything-else').expect(401); // auth runs before 404
  });

  it('only return the signed-in user’s data, never secrets', async () => {
    const alice = await createUserWithSession('alice');
    const bob = await createUserWithSession('bob');
    await createSender(alice.user.id, 'alice-sender@ethereal.email');
    const bobsSender = await createSender(bob.user.id, 'bob-sender@ethereal.email');

    const res = await request(app).get('/api/senders').set('Cookie', alice.cookie).expect(200);
    expect(res.body.senders).toHaveLength(1);
    expect(res.body.senders[0].email).toBe('alice-sender@ethereal.email');
    expect(JSON.stringify(res.body)).not.toMatch(/smtpPass|smtpUser|smtpHost/);

    // Alice asking for Bob's sender by id gets 404, indistinguishable from "doesn't exist".
    await request(app).get(`/api/senders/${bobsSender.id}`).set('Cookie', alice.cookie).expect(404);
    await request(app).get(`/api/senders/${bobsSender.id}`).set('Cookie', bob.cookie).expect(200);
  });

  it('ignore a userId supplied by the client', async () => {
    const alice = await createUserWithSession('alice');
    const bob = await createUserWithSession('bob');
    await createSender(bob.user.id, 'bob-sender@ethereal.email');
    const res = await request(app)
      .get(`/api/senders?userId=${bob.user.id}`)
      .set('Cookie', alice.cookie)
      .expect(200);
    expect(res.body.senders).toHaveLength(0);
  });

  it('reject cross-origin state-changing requests before auth', async () => {
    const alice = await createUserWithSession('alice');
    await request(app)
      .post('/api/senders')
      .set('Cookie', alice.cookie)
      .set('Origin', 'https://evil.example')
      .expect(403);
  });

  it('validate route params', async () => {
    const alice = await createUserWithSession('alice');
    const res = await request(app)
      .get('/api/senders/not-a-uuid')
      .set('Cookie', alice.cookie)
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

// ─────────────────────────────────────────────────────────────
describe('user upsert & schema constraints', () => {
  const profile = {
    googleId: 'google-sub-123',
    email: 'eve@test.local',
    name: 'Eve',
    avatarUrl: null,
  };

  it('concurrent first logins for one Google account create exactly one user', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => upsertGoogleUser(profile)));
    expect(new Set(results.map((u) => u.id)).size).toBe(1);
    expect(await prisma.user.count({ where: { googleId: profile.googleId } })).toBe(1);
  });

  it('a returning login updates the profile and keeps the same id', async () => {
    const first = await upsertGoogleUser(profile);
    const second = await upsertGoogleUser({
      ...profile,
      name: 'Eve Renamed',
      avatarUrl: 'https://x/y.png',
    });
    expect(second.id).toBe(first.id);
    expect(second.name).toBe('Eve Renamed');
  });

  it('a sender with campaigns cannot be deleted (RESTRICT); deleting the user cascades', async () => {
    const { user } = await createUserWithSession('frank');
    const sender = await createSender(user.id, 'frank@ethereal.email');
    await prisma.emailCampaign.create({
      data: {
        userId: user.id,
        senderAccountId: sender.id,
        subject: 's',
        body: 'b',
        startAt: new Date(),
        delayBetweenMs: 0,
        totalRecipients: 0,
        hourlyLimit: 100,
      },
    });
    await expect(prisma.senderAccount.delete({ where: { id: sender.id } })).rejects.toMatchObject({
      code: 'P2003',
    });

    await prisma.user.delete({ where: { id: user.id } });
    expect(await prisma.senderAccount.count()).toBe(0);
    expect(await prisma.emailCampaign.count()).toBe(0);
  });

  it('a user cannot register the same sender mailbox twice', async () => {
    const { user } = await createUserWithSession('gina');
    await createSender(user.id, 'dup@ethereal.email');
    await expect(createSender(user.id, 'dup@ethereal.email')).rejects.toMatchObject({
      code: 'P2002',
    });
  });
});
