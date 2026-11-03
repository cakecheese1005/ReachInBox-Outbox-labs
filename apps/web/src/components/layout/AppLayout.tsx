// Authenticated shell: sidebar (desktop) / drawer (mobile), header, page outlet.
// Also owns the sidebar counts so every page shares one fetch.
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { EMAIL_LIST_VIEWS } from '@reachinbox/shared';
import { useAuth } from '@/features/auth/auth-context';
import { listEmails } from '@/api/endpoints';
import { useApiQuery } from '@/lib/useApiQuery';
import {
  DashboardContext,
  type DashboardContextValue,
  type EmailCounts,
} from '@/features/emails/dashboard-context';
import { useToast } from '../toast/toast-context';
import { API_BASE_URL } from '@/lib/api';
import {
  AlertIcon,
  CheckIcon,
  ClockIcon,
  ExternalIcon,
  LogOutIcon,
  MenuIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  XIcon,
  InboxIcon,
} from '../ui/icons';
import { Logo } from './Logo';
import { LoadingState } from '../ui/states';

const NAV = [
  { to: '/scheduled', label: 'Scheduled', Icon: ClockIcon, count: 'scheduled' },
  { to: '/sent', label: 'Sent', Icon: CheckIcon, count: 'sent' },
  { to: '/failed', label: 'Failed', Icon: AlertIcon, count: 'failed' },
  { to: '/search', label: 'Search', Icon: SearchIcon },
] as const;

/** Sidebar/list refresh interval while emails are pending. */
const PENDING_POLL_MS = 15_000;

const TITLES: Record<string, string> = {
  '/scheduled': 'Scheduled emails',
  '/sent': 'Sent emails',
  '/failed': 'Failed emails',
  '/search': 'Search',
  '/compose': 'Compose new email',
  '/settings': 'Settings',
};

export function AppLayout() {
  const [dataVersion, setDataVersion] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const location = useLocation();

  /** Bumped on navigation: refreshes ONLY the counts (lists already refetch when they mount). */
  const [countsNonce, setCountsNonce] = useState(0);

  // Totals for the sidebar: pageSize=1 requests, refetched whenever data changes.
  const countsQuery = useApiQuery<EmailCounts>(
    `counts:${dataVersion}:${countsNonce}`,
    async (signal) => {
      const results = await Promise.all(
        EMAIL_LIST_VIEWS.map((v) => listEmails(v, { page: 1, pageSize: 1 }, signal)),
      );
      return Object.fromEntries(
        EMAIL_LIST_VIEWS.map((v, i) => [v, results[i]!.total]),
      ) as EmailCounts;
    },
  );

  const invalidate = useCallback(() => setDataVersion((v) => v + 1), []);
  const ctx = useMemo<DashboardContextValue>(
    () => ({ counts: countsQuery.data ?? null, dataVersion, invalidate }),
    [countsQuery.data, dataVersion, invalidate],
  );

  // On navigation: close the mobile drawer and refresh the sidebar counts, so they always
  // agree with the table you just opened. Skipped on first mount (counts are loading anyway).
  const lastPath = useRef(location.pathname);
  useEffect(() => {
    if (lastPath.current === location.pathname) return;
    lastPath.current = location.pathname;
    setDrawerOpen(false);
    setCountsNonce((n) => n + 1);
  }, [location.pathname]);

  // Emails are sent in the background by the worker, so poll while anything is pending
  // (SCHEDULED or PROCESSING). Stops as soon as nothing is pending; paused while the tab is hidden.
  const hasPending = (countsQuery.data?.scheduled ?? 0) > 0;
  useEffect(() => {
    if (!hasPending) return;
    const id = setInterval(() => {
      if (!document.hidden) invalidate();
    }, PENDING_POLL_MS);
    return () => clearInterval(id);
  }, [hasPending, invalidate]);

  // Coming back to the tab: show current numbers immediately.
  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden) invalidate();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [invalidate]);

  const title = TITLES[location.pathname] ?? 'ReachInbox';

  return (
    <DashboardContext.Provider value={ctx}>
      <div className="min-h-screen bg-white md:flex">
        {/* Desktop sidebar */}
        <aside className="hidden w-64 shrink-0 border-r border-line bg-canvas md:block">
          <div className="sticky top-0 flex h-screen flex-col">
            <SidebarContent counts={ctx.counts} />
          </div>
        </aside>

        {/* Mobile drawer */}
        {drawerOpen && (
          <div
            className="fixed inset-0 z-40 md:hidden"
            role="dialog"
            aria-modal="true"
            aria-label="Navigation"
          >
            <button
              type="button"
              className="absolute inset-0 bg-ink-900/40"
              aria-label="Close navigation"
              onClick={() => setDrawerOpen(false)}
            />
            <div className="relative flex h-full w-72 flex-col bg-canvas shadow-xl">
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                className="absolute right-3 top-4 rounded-md p-1 text-ink-500 hover:bg-white"
                aria-label="Close navigation"
              >
                <XIcon />
              </button>
              <SidebarContent counts={ctx.counts} />
            </div>
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          <Header title={title} onMenu={() => setDrawerOpen(true)} />
          <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8">
            <Suspense fallback={<LoadingState />}>
              <Outlet />
            </Suspense>
          </main>
        </div>
      </div>
    </DashboardContext.Provider>
  );
}

function SidebarContent({ counts }: { counts: EmailCounts | null }) {
  const { state, logout } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const user = state.status === 'authenticated' ? state.user : null;

  async function handleLogout() {
    await logout();
    toast.info('Signed out');
    navigate('/login', { replace: true });
  }

  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
      isActive ? 'bg-brand-50 text-brand-700' : 'text-ink-700 hover:bg-white'
    }`;

  return (
    <>
      <div className="px-5 pb-4 pt-5">
        <Logo />
      </div>

      {user && (
        <div className="mx-3 flex items-center gap-3 rounded-xl border border-line bg-white p-3">
          <UserAvatar name={user.name} avatarUrl={user.avatarUrl} size="h-9 w-9" />
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-ink-900">{user.name}</p>
            <p className="truncate text-xs text-ink-500">{user.email}</p>
          </div>
        </div>
      )}

      <div className="px-3 pt-4">
        <NavLink
          to="/compose"
          className="flex h-10 w-full items-center justify-center gap-2 rounded-lg border border-brand-600 bg-white text-sm font-semibold text-brand-700 shadow-sm hover:bg-brand-50"
        >
          <PlusIcon className="h-4 w-4" />
          Compose
        </NavLink>
      </div>

      <nav aria-label="Main" className="mt-6 flex-1 px-3">
        <p className="px-3 pb-2 text-xs font-semibold uppercase tracking-wider text-ink-400">
          Core
        </p>
        <ul className="space-y-1">
          {NAV.map((item) => (
            <li key={item.to}>
              <NavLink to={item.to} className={linkClass}>
                <item.Icon className="h-4 w-4" />
                <span className="flex-1">{item.label}</span>
                {'count' in item && counts && (
                  <span className="tabular-nums text-xs text-ink-500">
                    {counts[item.count].toLocaleString()}
                  </span>
                )}
              </NavLink>
            </li>
          ))}
        </ul>
        <p className="px-3 pb-2 pt-6 text-xs font-semibold uppercase tracking-wider text-ink-400">
          Account
        </p>
        <ul className="space-y-1">
          <li>
            <NavLink to="/settings" className={linkClass}>
              <SettingsIcon className="h-4 w-4" />
              Senders &amp; Slack
            </NavLink>
          </li>
          <li>
            {/* Served by the API (same session cookie); read-only queue monitor. */}
            <a
              href={`${API_BASE_URL}/admin/queues`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium text-ink-700 hover:bg-white"
            >
              <InboxIcon className="h-4 w-4" />
              <span className="flex-1">Queue monitor</span>
              <ExternalIcon className="h-3.5 w-3.5 text-ink-400" />
            </a>
          </li>
        </ul>
      </nav>

      <div className="border-t border-line p-3">
        <button
          type="button"
          onClick={() => void handleLogout()}
          className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium text-ink-700 hover:bg-white"
        >
          <LogOutIcon className="h-4 w-4" />
          Log out
        </button>
      </div>
    </>
  );
}

function Header({ title, onMenu }: { title: string; onMenu: () => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [q, setQ] = useState('');
  const { state, logout } = useAuth();
  const toast = useToast();
  const user = state.status === 'authenticated' ? state.user : null;

  async function handleLogout() {
    await logout();
    toast.info('Signed out');
    navigate('/login', { replace: true });
  }

  return (
    <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b border-line bg-white/90 px-4 backdrop-blur sm:px-6 lg:px-8">
      <button
        type="button"
        onClick={onMenu}
        className="rounded-md p-1.5 text-ink-700 hover:bg-canvas md:hidden"
        aria-label="Open navigation"
      >
        <MenuIcon />
      </button>
      <h1 className="min-w-0 truncate text-lg font-semibold">{title}</h1>

      {location.pathname !== '/search' && (
        <form
          role="search"
          className="ml-auto hidden w-full max-w-sm sm:block"
          onSubmit={(e) => {
            e.preventDefault();
            if (q.trim()) navigate(`/search?q=${encodeURIComponent(q.trim())}`);
          }}
        >
          <label htmlFor="global-search" className="sr-only">
            Search emails
          </label>
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" />
            <input
              id="global-search"
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search recipient, subject or body"
              className="h-10 w-full rounded-lg border border-line bg-canvas pl-9 pr-3 text-sm placeholder:text-ink-400 focus:border-brand-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-brand-100"
            />
          </div>
        </form>
      )}

      {user && (
        <div
          className={`flex shrink-0 items-center gap-3 ${location.pathname === '/search' ? 'ml-auto' : 'ml-auto sm:ml-3'}`}
        >
          <UserAvatar name={user.name} avatarUrl={user.avatarUrl} size="h-8 w-8" />
          <div className="hidden min-w-0 lg:block">
            <p className="max-w-[12rem] truncate text-sm font-semibold leading-tight text-ink-900">
              {user.name}
            </p>
            <p className="max-w-[12rem] truncate text-xs leading-tight text-ink-500">
              {user.email}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-line px-2.5 py-1.5 text-sm font-medium text-ink-700 hover:bg-canvas"
          >
            <LogOutIcon className="h-4 w-4" />
            <span className="hidden sm:inline">Log out</span>
            <span className="sr-only sm:hidden">Log out</span>
          </button>
        </div>
      )}
    </header>
  );
}

function UserAvatar({
  name,
  avatarUrl,
  size,
}: {
  name: string;
  avatarUrl: string | null;
  size: string;
}) {
  return avatarUrl ? (
    <img
      src={avatarUrl}
      alt=""
      referrerPolicy="no-referrer" // Google avatars reject localhost referrers
      className={`${size} shrink-0 rounded-full`}
    />
  ) : (
    <span
      className={`grid ${size} shrink-0 place-items-center rounded-full bg-brand-100 text-sm font-semibold text-brand-700`}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
