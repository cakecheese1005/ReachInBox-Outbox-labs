import type { CookieOptions } from 'express';
import { env } from '../../config/env.js';

export const SESSION_COOKIE = 'ri_session';
export const OAUTH_STATE_COOKIE = 'ri_oauth_state';

/** Secure flag only over HTTPS; browsers drop Secure cookies set from http:// origins. */
const secure = env.API_BASE_URL.startsWith('https://');

/**
 * httpOnly  → page JavaScript (and therefore XSS) can't read the token.
 * sameSite=lax → not sent on cross-site POST/fetch (CSRF protection), but still sent on
 *                top-level navigations, which the OAuth redirect back from Google is.
 */
export function sessionCookieOptions(maxAgeMs: number): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: maxAgeMs };
}

export function clearSessionCookieOptions(): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'lax', path: '/' };
}

/** Scoped to the OAuth routes only, short-lived. */
export const OAUTH_STATE_PATH = '/auth/google';
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export function oauthStateCookieOptions(): CookieOptions {
  return { ...clearOAuthStateCookieOptions(), maxAge: OAUTH_STATE_TTL_MS };
}

/** clearCookie must repeat path/flags or the browser keeps the original cookie. */
export function clearOAuthStateCookieOptions(): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'lax', path: OAUTH_STATE_PATH };
}
