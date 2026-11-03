// Google OAuth 2.0 / OpenID Connect (authorization code flow + PKCE).
// Uses Google's official client library; no Passport, so every step is visible here.
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import { env } from '../../config/env.js';
import type { GoogleProfile } from './auth.types.js';

export const GOOGLE_REDIRECT_URI = `${env.API_BASE_URL}/auth/google/callback`;

// openid + email + profile is the minimum needed to identify the user.
const SCOPES = ['openid', 'email', 'profile'];

const client = new OAuth2Client({
  clientId: env.GOOGLE_CLIENT_ID,
  clientSecret: env.GOOGLE_CLIENT_SECRET,
  redirectUri: GOOGLE_REDIRECT_URI,
});

/** Thrown for any reason the Google login can't be completed; `code` goes to the frontend. */
export class OAuthError extends Error {
  constructor(
    public readonly code: 'oauth_failed' | 'email_unverified',
    message: string,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

/** PKCE pair: the verifier stays on our side, only its SHA-256 challenge goes to Google. */
export function generatePkcePair() {
  return client.generateCodeVerifierAsync();
}

export function buildGoogleAuthUrl(state: string, codeChallenge: string): string {
  return client.generateAuthUrl({
    scope: SCOPES,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: CodeChallengeMethod.S256,
    access_type: 'online', // we only need identity, never a refresh token
    prompt: 'select_account',
  });
}

/**
 * Exchanges the authorization code (server-to-server, with our client secret and the PKCE
 * verifier) and verifies the returned ID token: signature against Google's keys,
 * issuer, audience = our client ID, and expiry.
 */
export async function exchangeCodeForProfile(
  code: string,
  codeVerifier: string,
): Promise<GoogleProfile> {
  let idToken: string | null | undefined;
  try {
    const { tokens } = await client.getToken({
      code,
      codeVerifier,
      redirect_uri: GOOGLE_REDIRECT_URI,
    });
    idToken = tokens.id_token;
  } catch (err) {
    throw new OAuthError('oauth_failed', `Token exchange failed: ${(err as Error).message}`);
  }
  if (!idToken) throw new OAuthError('oauth_failed', 'Google returned no ID token');

  const ticket = await client
    .verifyIdToken({ idToken, audience: env.GOOGLE_CLIENT_ID })
    .catch((err: Error) => {
      throw new OAuthError('oauth_failed', `ID token verification failed: ${err.message}`);
    });

  const payload = ticket.getPayload();
  if (!payload?.sub || !payload.email) {
    throw new OAuthError('oauth_failed', 'ID token missing sub or email');
  }
  if (payload.email_verified !== true) {
    throw new OAuthError('email_unverified', 'Google account email is not verified');
  }

  return {
    googleId: payload.sub,
    email: payload.email.toLowerCase(),
    name: payload.name ?? payload.email,
    avatarUrl: payload.picture ?? null,
  };
}
