import type { AuthUser } from '@reachinbox/shared';

export type { AuthUser };

export interface AuthContext {
  user: AuthUser;
  session: { jti: string; expiresAt: Date };
}

/** Verified identity extracted from Google's ID token. */
export interface GoogleProfile {
  googleId: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

// Make `req.auth` known to TypeScript everywhere.
declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthContext;
  }
}
