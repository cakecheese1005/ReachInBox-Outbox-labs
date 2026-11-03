import { createContext, useContext } from 'react';
import type { AuthUser } from '@reachinbox/shared';

export type AuthState =
  | { status: 'loading'; user: null }
  | { status: 'authenticated'; user: AuthUser }
  | {
      status: 'unauthenticated';
      user: null;
      /** set when an API call hit 401 mid-session */ reason?: 'expired';
    };

export interface AuthContextValue {
  state: AuthState;
  /** Full-page redirect to the API, which redirects to Google. */
  login: (returnTo?: string) => void;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
