// Slack connection panel: status, Connect (OAuth redirect), Send test, Disconnect.
// Tokens never reach the browser; this only ever sees the status DTO.
// Functional styling; the Figma design is applied in Phase 8.
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import axios from 'axios';
import { SLACK_CALLBACK_ERRORS, type SlackStatusDto } from '@reachinbox/shared';
import { api } from '@/lib/api';

type Banner = { kind: 'success' | 'error'; text: string } | null;

const apiError = (err: unknown) =>
  axios.isAxiosError(err)
    ? ((err.response?.data as { error?: { message?: string } } | undefined)?.error?.message ??
      err.message)
    : 'Something went wrong';

export function SlackIntegrationCard() {
  const [status, setStatus] = useState<SlackStatusDto | null>(null);
  const [busy, setBusy] = useState<null | 'connect' | 'test' | 'disconnect'>(null);
  const [banner, setBanner] = useState<Banner>(null);
  const [params, setParams] = useSearchParams();

  const load = useCallback(async () => {
    try {
      const { data } = await api.get<SlackStatusDto>('/api/integrations/slack');
      setStatus(data);
    } catch (err) {
      setBanner({ kind: 'error', text: apiError(err) });
    }
  }, []);

  // Result of the OAuth round-trip: /dashboard?slack=connected | ?slack=error&reason=…
  useEffect(() => {
    const result = params.get('slack');
    if (!result) return;
    const reason = params.get('reason') as keyof typeof SLACK_CALLBACK_ERRORS | null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-off read of the redirect result
    setBanner(
      result === 'connected'
        ? { kind: 'success', text: 'Slack connected. Rate-limit alerts will be posted there.' }
        : {
            kind: 'error',
            text: (reason && SLACK_CALLBACK_ERRORS[reason]) || 'Slack connection failed.',
          },
    );
    params.delete('slack');
    params.delete('reason');
    setParams(params, { replace: true });
  }, [params, setParams]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch on mount
    void load();
  }, [load]);

  async function connect() {
    setBusy('connect');
    try {
      const { data } = await api.post<{ authorizeUrl: string }>('/api/integrations/slack/connect');
      window.location.assign(data.authorizeUrl); // leaves the app → Slack → back to /dashboard
    } catch (err) {
      setBanner({ kind: 'error', text: apiError(err) });
      setBusy(null);
    }
  }

  async function sendTest() {
    setBusy('test');
    try {
      await api.post('/api/integrations/slack/test');
      setBanner({ kind: 'success', text: 'Test message sent. Check your Slack channel.' });
    } catch (err) {
      setBanner({ kind: 'error', text: apiError(err) });
    } finally {
      setBusy(null);
      void load();
    }
  }

  async function disconnect() {
    setBusy('disconnect');
    try {
      await api.delete('/api/integrations/slack');
      setBanner({ kind: 'success', text: 'Slack disconnected.' });
      await load();
    } catch (err) {
      setBanner({ kind: 'error', text: apiError(err) });
    } finally {
      setBusy(null);
    }
  }

  const btn =
    'rounded-md px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <section className="max-w-xl rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="font-semibold text-slate-900">Slack alerts</h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Get a message when a sender hits its hourly limit and emails are rescheduled.
          </p>
        </div>
        {status && (
          <span
            className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${
              status.connected ? 'bg-green-100 text-green-700' : 'bg-slate-100 text-slate-600'
            }`}
          >
            {status.connected ? 'Connected' : 'Not connected'}
          </span>
        )}
      </div>

      {banner && (
        <p
          role={banner.kind === 'error' ? 'alert' : 'status'}
          className={`mt-4 rounded-md px-3 py-2 text-sm ${
            banner.kind === 'error' ? 'bg-red-50 text-red-700' : 'bg-green-50 text-green-700'
          }`}
        >
          {banner.text}
        </p>
      )}

      {!status ? (
        <p className="mt-4 text-sm text-slate-500">Loading…</p>
      ) : !status.configured ? (
        <p className="mt-4 text-sm text-amber-700">
          Slack isn’t configured on the server (SLACK_CLIENT_ID / SLACK_CLIENT_SECRET).
        </p>
      ) : status.connected ? (
        <>
          <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-slate-500">Workspace</dt>
            <dd className="text-slate-900">{status.workspaceName ?? '—'}</dd>
            <dt className="text-slate-500">Channel</dt>
            <dd className="text-slate-900">{status.channelName ?? '—'}</dd>
            <dt className="text-slate-500">Last alert</dt>
            <dd className="text-slate-900">
              {status.lastNotifiedAt
                ? new Date(status.lastNotifiedAt).toLocaleString()
                : 'none yet'}
            </dd>
            {status.lastError && (
              <>
                <dt className="text-slate-500">Last error</dt>
                <dd className="text-red-700">{status.lastError}</dd>
              </>
            )}
          </dl>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={() => void sendTest()}
              disabled={busy !== null}
              className={`${btn} border border-slate-300 text-slate-700 hover:bg-slate-50`}
            >
              {busy === 'test' ? 'Sending…' : 'Send test message'}
            </button>
            <button
              type="button"
              onClick={() => void disconnect()}
              disabled={busy !== null}
              className={`${btn} border border-red-200 text-red-700 hover:bg-red-50`}
            >
              {busy === 'disconnect' ? 'Disconnecting…' : 'Disconnect'}
            </button>
          </div>
        </>
      ) : (
        <>
          {status.disconnectedReason && (
            <p className="mt-4 text-sm text-amber-700">
              Slack stopped accepting our token ({status.disconnectedReason}). Reconnect to resume
              alerts.
            </p>
          )}
          <button
            type="button"
            onClick={() => void connect()}
            disabled={busy !== null}
            className={`${btn} mt-4 bg-slate-900 text-white hover:bg-slate-800`}
          >
            {busy === 'connect'
              ? 'Redirecting…'
              : status.disconnectedReason
                ? 'Reconnect Slack'
                : 'Connect Slack'}
          </button>
        </>
      )}
    </section>
  );
}
