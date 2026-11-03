// Client-side guard for dashboard pages. This is UX only: the real protection is the API,
// which rejects every /api request without a valid session cookie.
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from './auth-context';

export function ProtectedRoute() {
  const { state } = useAuth();
  const location = useLocation();

  if (state.status === 'loading') {
    return (
      <div className="grid min-h-screen place-items-center text-sm text-ink-500" role="status">
        Loading…
      </div>
    );
  }
  if (state.status === 'unauthenticated') {
    const params = new URLSearchParams({ returnTo: location.pathname + location.search });
    if (state.reason === 'expired') params.set('expired', '1');
    return <Navigate to={`/login?${params.toString()}`} replace />;
  }
  return <Outlet />;
}
