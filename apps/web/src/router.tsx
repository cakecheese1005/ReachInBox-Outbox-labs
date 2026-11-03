import { lazy } from 'react';
import { Navigate, createBrowserRouter } from 'react-router-dom';
import { DashboardRedirect } from './pages/DashboardRedirect';
import { ProtectedRoute } from './features/auth/ProtectedRoute';
import { AppLayout } from './components/layout/AppLayout';
import { EmailListPage } from './features/emails/EmailListPage';
import { LoginPage } from './pages/LoginPage';
import { SystemStatusPage } from './pages/SystemStatusPage';

// Heavier routes (form + CSV parsing libraries) load on demand; the email tables load eagerly.
const ComposePage = lazy(() =>
  import('./features/compose/ComposePage').then((m) => ({ default: m.ComposePage })),
);
const SearchPage = lazy(() =>
  import('./features/search/SearchPage').then((m) => ({ default: m.SearchPage })),
);
const SettingsPage = lazy(() =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })),
);

export const router = createBrowserRouter([
  { path: '/login', element: <LoginPage /> },
  { path: '/status', element: <SystemStatusPage /> },
  {
    element: <ProtectedRoute />,
    children: [
      {
        element: <AppLayout />,
        children: [
          { path: '/', element: <Navigate to="/scheduled" replace /> },
          { path: '/dashboard', element: <DashboardRedirect /> },
          { path: '/scheduled', element: <EmailListPage key="scheduled" view="scheduled" /> },
          { path: '/sent', element: <EmailListPage key="sent" view="sent" /> },
          { path: '/failed', element: <EmailListPage key="failed" view="failed" /> },
          { path: '/search', element: <SearchPage /> },
          { path: '/compose', element: <ComposePage /> },
          { path: '/settings', element: <SettingsPage /> },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/scheduled" replace /> },
]);
