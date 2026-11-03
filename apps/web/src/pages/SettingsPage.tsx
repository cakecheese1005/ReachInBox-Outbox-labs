// Sender accounts + Slack integration.
import { useState } from 'react';
import { listSenders } from '@/api/endpoints';
import { Button } from '@/components/ui/Button';
import { PlusIcon } from '@/components/ui/icons';
import { ErrorState, LoadingState } from '@/components/ui/states';
import { AddSenderForm } from '@/features/senders/AddSenderForm';
import { SlackIntegrationCard } from '@/features/slack/SlackIntegrationCard';
import { formatDuration } from '@/lib/format';
import { useApiQuery } from '@/lib/useApiQuery';

export function SettingsPage() {
  const [version, setVersion] = useState(0);
  const [adding, setAdding] = useState(false);
  const senders = useApiQuery(`settings-senders:${version}`, (signal) => listSenders(signal));

  return (
    <div className="mx-auto max-w-4xl space-y-8">
      <section className="rounded-xl border border-line bg-white shadow-sm">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <h2 className="font-semibold text-ink-900">Sender accounts</h2>
            <p className="mt-0.5 text-sm text-ink-500">
              Each sender has its own hourly limit and minimum gap between emails.
            </p>
          </div>
          {!adding && (
            <Button
              size="sm"
              variant="primary"
              icon={<PlusIcon className="h-4 w-4" />}
              onClick={() => setAdding(true)}
            >
              Add sender
            </Button>
          )}
        </header>
        {adding && (
          <div className="border-b border-line p-5">
            <AddSenderForm
              onCancel={() => setAdding(false)}
              onCreated={() => {
                setAdding(false);
                setVersion((v) => v + 1);
              }}
            />
          </div>
        )}
        {senders.isLoading ? (
          <LoadingState />
        ) : senders.error ? (
          <ErrorState
            error={senders.error}
            onRetry={senders.refetch}
            title="Could not load senders"
          />
        ) : senders.data && senders.data.length === 0 ? (
          <p className="px-5 py-6 text-sm text-ink-500">No sender accounts yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {senders.data?.map((s) => (
              <li
                key={s.id}
                className="flex flex-wrap items-center justify-between gap-3 px-5 py-3"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-ink-900">{s.displayName}</p>
                  <p className="truncate text-sm text-ink-500">{s.email}</p>
                </div>
                <div className="flex items-center gap-3 text-sm text-ink-500">
                  <span>
                    ≤ {s.effectiveHourlyLimit}/h · {formatDuration(s.effectiveMinDelayMs)} gap
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                      s.isActive ? 'bg-brand-50 text-brand-700' : 'bg-canvas text-ink-500'
                    }`}
                  >
                    {s.isActive ? 'Active' : 'Inactive'}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <SlackIntegrationCard />
    </div>
  );
}
