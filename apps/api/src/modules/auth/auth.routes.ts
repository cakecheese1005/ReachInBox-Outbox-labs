// Routes: GET /auth/google, GET /auth/google/callback, GET /auth/me, POST /auth/logout
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { createLogger } from '../../lib/logger.js';
import {
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_TTL_MS,
  SESSION_COOKIE,
  clearOAuthStateCookieOptions,
  clearSessionCookieOptions,
  oauthStateCookieOptions,
  sessionCookieOptions,
} from './cookies.js';
import {
  OAuthError,
  buildGoogleAuthUrl,
  exchangeCodeForProfile,
  generatePkcePair,
} from './google.js';
import {
  createSessionToken,
  revokeSession,
  signOAuthState,
  verifyOAuthState,
  verifySessionToken,
} from './tokens.js';
import { upsertGoogleUser } from './user.service.js';
import { getAuth, requireAuth, requireSameOrigin } from './auth.middleware.js';

const log = createLogger('auth');

export const authRouter = Router();

const DEFAULT_RETURN_TO = '/dashboard';

/**
 * Only same-app relative paths are allowed after login. Blocks open redirects like
 * `?returnTo=https://evil.com` or protocol-relative `//evil.com`.
 */
export function sanitizeReturnTo(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_RETURN_TO;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\'))
    return DEFAULT_RETURN_TO;
  if (value.length > 200 || /[\r\n]/.test(value)) return DEFAULT_RETURN_TO;
  return value;
}

type LoginErrorCode = 'access_denied' | 'invalid_state' | 'oauth_failed' | 'email_unverified';

function redirectToLoginWithError(res: Response, code: LoginErrorCode): void {
  res.redirect(302, `${env.WEB_BASE_URL}/login?error=${code}`);
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

// ── 1. Start login ───────────────────────────────────────────
authRouter.get('/google', async (req, res) => {
  const state = randomBytes(32).toString('base64url');
  const { codeVerifier, codeChallenge } = await generatePkcePair();
  if (!codeChallenge) throw new Error('PKCE challenge generation failed');

  const stateToken = await signOAuthState(
    { state, codeVerifier, returnTo: sanitizeReturnTo(req.query.returnTo) },
    OAUTH_STATE_TTL_MS,
  );

  res.cookie(OAUTH_STATE_COOKIE, stateToken, oauthStateCookieOptions());
  res.redirect(302, buildGoogleAuthUrl(state, codeChallenge));
});

// ── 2. Google redirects back here ────────────────────────────
const callbackQuery = z.object({ code: z.string().min(1), state: z.string().min(1) });

authRouter.get('/google/callback', async (req, res) => {
  // One-time use: always clear the state cookie, whatever happens next.
  const stateToken: unknown = req.cookies?.[OAUTH_STATE_COOKIE];
  res.clearCookie(OAUTH_STATE_COOKIE, clearOAuthStateCookieOptions());

  // User clicked "Cancel" on Google's consent screen (or Google reported an error).
  if (typeof req.query.error === 'string') {
    log.info({ error: req.query.error }, 'google returned an error');
    return redirectToLoginWithError(res, 'access_denied');
  }

  const query = callbackQuery.safeParse(req.query);
  if (!query.success || typeof stateToken !== 'string') {
    return redirectToLoginWithError(res, 'invalid_state');
  }

  // CSRF check: the state Google echoed back must match the one we stored for this browser.
  let saved;
  try {
    saved = await verifyOAuthState(stateToken);
  } catch {
    return redirectToLoginWithError(res, 'invalid_state');
  }
  if (!safeEqual(saved.state, query.data.state)) {
    log.warn('oauth state mismatch');
    return redirectToLoginWithError(res, 'invalid_state');
  }

  try {
    const profile = await exchangeCodeForProfile(query.data.code, saved.codeVerifier);
    const user = await upsertGoogleUser(profile);
    const { token, expiresAt } = await createSessionToken(user.id);

    res.cookie(SESSION_COOKIE, token, sessionCookieOptions(expiresAt.getTime() - Date.now()));
    log.info({ userId: user.id }, 'user signed in');
    return res.redirect(302, `${env.WEB_BASE_URL}${saved.returnTo}`);
  } catch (err) {
    if (err instanceof OAuthError) {
      log.warn({ code: err.code, reason: err.message }, 'google login failed');
      return redirectToLoginWithError(res, err.code);
    }
    log.error({ err }, 'unexpected error during google callback');
    return redirectToLoginWithError(res, 'oauth_failed');
  }
});

// ── 3. Who am I? (used by the frontend on load) ──────────────
authRouter.get('/me', requireAuth, (req, res) => {
  const { user, session } = getAuth(req);
  res.json({ user, sessionExpiresAt: session.expiresAt.toISOString() });
});

// ── 4. Logout ────────────────────────────────────────────────
// Idempotent: always clears the cookie; revokes the token if it was still valid.
authRouter.post('/logout', requireSameOrigin, async (req, res) => {
  const token: unknown = req.cookies?.[SESSION_COOKIE];
  if (typeof token === 'string' && token) {
    try {
      const { jti, expiresAt, userId } = await verifySessionToken(token);
      await revokeSession(jti, expiresAt);
      log.info({ userId }, 'user signed out');
    } catch {
      // Already invalid/expired — nothing to revoke.
    }
  }
  res.clearCookie(SESSION_COOKIE, clearSessionCookieOptions());
  res.status(204).end();
});
