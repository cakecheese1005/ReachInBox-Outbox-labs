import type { Request, RequestHandler } from 'express';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/errors.js';
import { SESSION_COOKIE, clearSessionCookieOptions } from './cookies.js';
import { isSessionRevoked, verifySessionToken } from './tokens.js';
import { findAuthUserById } from './user.service.js';
import type { AuthContext } from './auth.types.js';

/**
 * Authenticates the request from the session cookie and attaches `req.auth`.
 * The user id ALWAYS comes from the verified token, never from params, query or body.
 */
export const requireAuth: RequestHandler = async (req, res, next) => {
  const token: unknown = req.cookies?.[SESSION_COOKIE];
  if (typeof token !== 'string' || token.length === 0) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Sign in required');
  }

  let claims;
  try {
    claims = await verifySessionToken(token);
  } catch {
    res.clearCookie(SESSION_COOKIE, clearSessionCookieOptions());
    throw new AppError(401, 'UNAUTHENTICATED', 'Session is invalid or expired');
  }

  if (await isSessionRevoked(claims.jti)) {
    res.clearCookie(SESSION_COOKIE, clearSessionCookieOptions());
    throw new AppError(401, 'UNAUTHENTICATED', 'Session has been signed out');
  }

  // The token can outlive the account (e.g. user deleted): confirm the user still exists.
  const user = await findAuthUserById(claims.userId);
  if (!user) {
    res.clearCookie(SESSION_COOKIE, clearSessionCookieOptions());
    throw new AppError(401, 'UNAUTHENTICATED', 'Account no longer exists');
  }

  req.auth = { user, session: { jti: claims.jti, expiresAt: claims.expiresAt } };
  next();
};

/** Read the authenticated context inside a handler mounted behind `requireAuth`. */
export function getAuth(req: Request): AuthContext {
  if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in required');
  return req.auth;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const allowedOrigins = new Set([
  new URL(env.WEB_BASE_URL).origin,
  new URL(env.API_BASE_URL).origin,
]);

/**
 * CSRF defense in depth (SameSite=Lax is the first layer): reject state-changing requests
 * whose Origin header is present and not ours. Browsers always send Origin on cross-site
 * POST/PUT/DELETE, so a forged request from another site is refused here.
 */
export const requireSameOrigin: RequestHandler = (req, _res, next) => {
  if (SAFE_METHODS.has(req.method)) return next();
  const origin = req.get('origin');
  if (origin && !allowedOrigins.has(origin)) {
    throw new AppError(403, 'FORBIDDEN_ORIGIN', 'Cross-origin request rejected');
  }
  next();
};
