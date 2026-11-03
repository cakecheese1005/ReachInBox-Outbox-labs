// Holds the signed-in user for the whole app.
// The session itself is an httpOnly cookie the browser sends automatically; this code never
// sees the token. "Am I signed in?" is answered by asking the API (GET /auth/me).
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import axios from 'axios';
import type { MeResponse } from '@reachinbox/shared';
import { api, API_BASE_URL, onUnauthorized } from '@/lib/api';
import { AuthContext, type AuthContextValue, type AuthState } from './auth-context';

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading', user: null });

  const refresh = useCallback(async () => {
    try {
      const { data } = await api.get<MeResponse>('/auth/me');
      setState({ status: 'authenticated', user: data.user });
    } catch (err) {
      // 401 = no/expired session. Network errors are also treated as signed out;
      // the login page still works and the user can retry.
      if (!(axios.isAxiosError(err) && err.response?.status === 401)) {
        console.warn('Session check failed', err);
      }
      setState({ status: 'unauthenticated', user: null });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial session check
    void refresh();
  }, [refresh]);

  // A 401 from any /api call mid-session = the cookie expired or was revoked.
  // ProtectedRoute then redirects to /login with a "session expired" message.
  useEffect(
    () =>
      onUnauthorized(() =>
        setState((s) =>
          s.status === 'authenticated'
            ? { status: 'unauthenticated', user: null, reason: 'expired' }
            : s,
        ),
      ),
    [],
  );

  const login = useCallback((returnTo = '/dashboard') => {
    window.location.assign(`${API_BASE_URL}/auth/google?returnTo=${encodeURIComponent(returnTo)}`);
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } finally {
      setState({ status: 'unauthenticated', user: null });
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ state, login, logout, refresh }),
    [state, login, logout, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
