// Signed tokens (JWT, HS256) for the session and for OAuth state.
//
// Both use the same secret but different `aud` (audience) claims, so a state token can never
// be accepted as a session and vice versa. `algorithms: ['HS256']` on verify blocks
// algorithm-confusion attacks (e.g. a token claiming alg "none").
import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { redis } from '../../lib/redis.js';

const secret = new TextEncoder().encode(env.JWT_SECRET);
const ISSUER = env.API_BASE_URL;
const SESSION_AUDIENCE = 'reachinbox:session';
const STATE_AUDIENCE = 'reachinbox:oauth-state';

// ── Session ──────────────────────────────────────────────────

export interface SessionClaims {
  userId: string;
  jti: string;
  expiresAt: Date;
}

export async function createSessionToken(
  userId: string,
): Promise<{ token: string; expiresAt: Date }> {
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setJti(randomUUID()) // unique id per session, used for revocation on logout
    .setIssuer(ISSUER)
    .setAudience(SESSION_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(env.JWT_EXPIRES_IN)
    .sign(secret);

  const { expiresAt } = await verifySessionToken(token);
  return { token, expiresAt };
}

/** Throws if the token is malformed, tampered with, expired, or for another audience. */
export async function verifySessionToken(token: string): Promise<SessionClaims> {
  const { payload } = await jwtVerify(token, secret, {
    algorithms: ['HS256'],
    issuer: ISSUER,
    audience: SESSION_AUDIENCE,
  });
  if (!payload.sub || !payload.jti || !payload.exp) throw new Error('Incomplete session token');
  return { userId: payload.sub, jti: payload.jti, expiresAt: new Date(payload.exp * 1000) };
}

// ── Revocation ───────────────────────────────────────────────
// JWTs are stateless, so logout alone can't invalidate a copied token. We keep a denylist
// of revoked token ids in Redis, each entry expiring when the token itself would have.

const revokedKey = (jti: string) => `auth:revoked:${jti}`;

export async function revokeSession(jti: string, expiresAt: Date): Promise<void> {
  const ttlSec = Math.ceil((expiresAt.getTime() - Date.now()) / 1000);
  if (ttlSec > 0) await redis.set(revokedKey(jti), '1', 'EX', ttlSec);
}

export async function isSessionRevoked(jti: string): Promise<boolean> {
  return (await redis.exists(revokedKey(jti))) === 1;
}

// ── OAuth state ──────────────────────────────────────────────
// Carries the CSRF `state`, the PKCE `codeVerifier` and where to send the user afterwards.
// It lives in an httpOnly cookie during the Google round-trip and is signed, so it
// can't be forged or edited by the browser.

const stateSchema = z.object({
  state: z.string().min(32),
  codeVerifier: z.string().min(43),
  returnTo: z.string().startsWith('/'),
});
export type OAuthState = z.infer<typeof stateSchema>;

export function signOAuthState(data: OAuthState, ttlMs: number): Promise<string> {
  return new SignJWT(data)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setAudience(STATE_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor((Date.now() + ttlMs) / 1000))
    .sign(secret);
}

export async function verifyOAuthState(token: string): Promise<OAuthState> {
  const { payload } = await jwtVerify(token, secret, {
    algorithms: ['HS256'],
    issuer: ISSUER,
    audience: STATE_AUDIENCE,
  });
  return stateSchema.parse(payload);
}
