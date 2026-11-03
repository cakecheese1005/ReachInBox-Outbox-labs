/** The signed-in user as returned by the API. */
export interface AuthUser {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

/** GET /auth/me */
export interface MeResponse {
  user: AuthUser;
  sessionExpiresAt: string;
}

/** Values of `?error=` on /login after a failed Google sign-in. */
export const LOGIN_ERROR_MESSAGES = {
  access_denied: 'Google sign-in was cancelled.',
  invalid_state: 'Your sign-in session expired or was tampered with. Please try again.',
  oauth_failed: 'Google sign-in failed. Please try again.',
  email_unverified: 'Your Google account email is not verified.',
} as const;
export type LoginErrorCode = keyof typeof LOGIN_ERROR_MESSAGES;

/** Standard API error body. */
export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}
