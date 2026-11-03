import { Navigate, useLocation } from 'react-router-dom';

/**
 * The backend redirects to /dashboard after Google login and to /dashboard?slack=… after the
 * Slack OAuth callback. Keep that URL working and route it to the right page.
 */
export function DashboardRedirect() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  return <Navigate to={params.has('slack') ? `/settings${search}` : '/scheduled'} replace />;
}
