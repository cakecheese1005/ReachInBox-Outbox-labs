// Centralized HTTP client. Every API call in the app goes through this instance.
import axios from 'axios';

export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:4000';

export const api = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true, // send the httpOnly session cookie
  timeout: 10_000,
});

// ── Session expiry ────────────────────────────────────────────
// Any /api call answered with 401 means the session cookie expired or was revoked.
// AuthProvider subscribes and sends the user back to the login page. /auth/* calls are
// excluded: /auth/me returning 401 is the normal "not signed in" answer.
type Listener = () => void;
const unauthorizedListeners = new Set<Listener>();

export function onUnauthorized(listener: Listener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

api.interceptors.response.use(undefined, (error: unknown) => {
  if (
    axios.isAxiosError(error) &&
    error.response?.status === 401 &&
    !error.config?.url?.startsWith('/auth/')
  ) {
    for (const listener of unauthorizedListeners) listener();
  }
  return Promise.reject(error);
});
