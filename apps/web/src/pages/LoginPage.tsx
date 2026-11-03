// Google sign-in. The button navigates to the API, which runs the OAuth flow and sets the
// httpOnly session cookie; the app never sees a token.
import { Navigate, useSearchParams } from 'react-router-dom';
import { LOGIN_ERROR_MESSAGES, type LoginErrorCode } from '@reachinbox/shared';
import { useAuth } from '@/features/auth/auth-context';
import { Logo } from '@/components/layout/Logo';
import { ClockIcon, SendIcon, AlertIcon } from '@/components/ui/icons';

function isLoginError(v: string | null): v is LoginErrorCode {
  return v !== null && v in LOGIN_ERROR_MESSAGES;
}

/** Only same-app paths (the API sanitizes too; this keeps the UI from bouncing elsewhere). */
const safeReturnTo = (v: string | null) =>
  v && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/login') ? v : '/dashboard';

export function LoginPage() {
  const { state, login } = useAuth();
  const [params] = useSearchParams();
  const error = params.get('error');
  const expired = params.get('expired') === '1';
  const returnTo = safeReturnTo(params.get('returnTo'));

  if (state.status === 'authenticated') return <Navigate to={returnTo} replace />;

  return (
    <main className="grid min-h-screen bg-canvas lg:grid-cols-2">
      <section className="flex flex-col justify-center px-6 py-12 sm:px-12">
        <div className="mx-auto w-full max-w-sm">
          <Logo />
          <h1 className="mt-10 text-2xl font-semibold tracking-tight text-ink-900">Welcome back</h1>
          <p className="mt-2 text-sm text-ink-500">
            Sign in to schedule campaigns and track every email you send.
          </p>

          {expired && !error && (
            <p
              role="status"
              className="mt-6 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800"
            >
              Your session expired. Please sign in again.
            </p>
          )}
          {isLoginError(error) && (
            <p role="alert" className="mt-6 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
              {LOGIN_ERROR_MESSAGES[error]}
            </p>
          )}

          <button
            type="button"
            onClick={() => login(returnTo)}
            disabled={state.status === 'loading'}
            className="mt-8 flex h-11 w-full items-center justify-center gap-3 rounded-lg border border-line bg-white px-4 text-sm font-medium text-ink-700 shadow-sm hover:bg-canvas disabled:opacity-50"
          >
            <svg aria-hidden="true" viewBox="0 0 48 48" className="h-5 w-5">
              <path
                fill="#FFC107"
                d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"
              />
              <path
                fill="#FF3D00"
                d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
              />
              <path
                fill="#4CAF50"
                d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"
              />
              <path
                fill="#1976D2"
                d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"
              />
            </svg>
            Continue with Google
          </button>
          <p className="mt-4 text-xs text-ink-400">
            You’ll be redirected to Google and back. We only read your name, email and photo.
          </p>
        </div>
      </section>

      <aside className="hidden flex-col justify-center gap-6 border-l border-line bg-white px-16 lg:flex">
        {[
          {
            Icon: ClockIcon,
            title: 'Schedule at scale',
            text: 'One delayed job per recipient, persisted across restarts.',
          },
          {
            Icon: SendIcon,
            title: 'Per-sender throttling',
            text: 'Hourly limits and minimum gaps, enforced atomically.',
          },
          {
            Icon: AlertIcon,
            title: 'Slack alerts',
            text: 'Know the moment a sender hits its limit.',
          },
        ].map(({ Icon, title, text }) => (
          <div key={title} className="flex max-w-sm gap-4">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-brand-50 text-brand-700">
              <Icon />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-ink-900">{title}</h2>
              <p className="mt-0.5 text-sm text-ink-500">{text}</p>
            </div>
          </div>
        ))}
      </aside>
    </main>
  );
}
