// Phase 1 smoke-test page: proves the web app, Tailwind, the shared package,
// CORS and the API readiness endpoint are wired together. Replaced in Phase 8.
import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import type { ReadinessResponse } from '@reachinbox/shared';
import { api } from '@/lib/api';

type State =
  | { kind: 'loading' }
  | { kind: 'ok'; data: ReadinessResponse }
  | { kind: 'error'; message: string };

export function SystemStatusPage() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  const load = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      // 503 still carries a valid body, so accept it instead of throwing.
      const res = await api.get<ReadinessResponse>('/health/ready', {
        validateStatus: (s) => s === 200 || s === 503,
      });
      setState({ kind: 'ok', data: res.data });
    } catch (err) {
      const message = axios.isAxiosError(err) ? err.message : 'Unknown error';
      setState({ kind: 'error', message: `API unreachable: ${message}` });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-off fetch on mount
    void load();
  }, [load]);

  return (
    <main className="min-h-screen bg-slate-50 p-8 font-sans text-slate-800">
      <div className="mx-auto max-w-xl rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="mb-4 flex items-center justify-between">
          <h1 className="text-lg font-semibold">System status</h1>
          <button
            onClick={() => void load()}
            className="rounded-md border border-slate-300 px-3 py-1 text-sm hover:bg-slate-100"
          >
            Refresh
          </button>
        </div>

        {state.kind === 'loading' && <p className="text-sm text-slate-500">Checking…</p>}
        {state.kind === 'error' && <p className="text-sm text-red-600">{state.message}</p>}
        {state.kind === 'ok' && (
          <ul className="divide-y divide-slate-100">
            {state.data.dependencies.map((d) => (
              <li key={d.name} className="flex items-center justify-between py-2 text-sm">
                <span className="capitalize">{d.name}</span>
                <span className="flex items-center gap-3">
                  <span className="text-slate-400">{d.latencyMs} ms</span>
                  <span
                    className={
                      d.status === 'up'
                        ? 'rounded bg-green-100 px-2 py-0.5 text-green-700'
                        : 'rounded bg-red-100 px-2 py-0.5 text-red-700'
                    }
                    title={d.error}
                  >
                    {d.status}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </main>
  );
}
