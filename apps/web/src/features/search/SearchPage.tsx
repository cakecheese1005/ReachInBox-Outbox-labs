// Search across recipient, subject and body.
// Backend status: GET /api/search/emails does NOT exist yet (Elasticsearch phase). This page is
// wired to its expected contract (see api/endpoints.ts). Until the endpoint ships, the API
// answers 404 and this page says so — it never shows fake or locally-filtered results.
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { EmailListView } from '@reachinbox/shared';
import { SEARCH_ENDPOINT, listSenders, searchEmails } from '@/api/endpoints';
import { inputClass } from '@/components/ui/field-styles';
import { AlertIcon, SearchIcon } from '@/components/ui/icons';
import { Pagination } from '@/components/ui/Pagination';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/states';
import { EmailDetailDrawer } from '@/features/emails/EmailDetailDrawer';
import { EmailTable } from '@/features/emails/EmailTable';
import { useDashboard } from '@/features/emails/dashboard-context';
import { pluralize } from '@/lib/format';
import { useApiQuery } from '@/lib/useApiQuery';
import { useDebouncedValue } from '@/lib/useDebouncedValue';

const PAGE_SIZE = 20;
const MIN_QUERY = 2;
const STATUSES: { value: '' | EmailListView; label: string }[] = [
  { value: '', label: 'All statuses' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'sent', label: 'Sent' },
  { value: 'failed', label: 'Failed' },
];

export function SearchPage() {
  const [params, setParams] = useSearchParams();
  const { dataVersion } = useDashboard();
  const [text, setText] = useState(params.get('q') ?? '');
  const status = (params.get('status') ?? '') as '' | EmailListView;
  const senderAccountId = params.get('sender') ?? '';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const [openId, setOpenId] = useState<string | null>(null);

  const q = useDebouncedValue(text.trim(), 350);

  const update = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    if (!('page' in patch)) next.delete('page'); // new criteria → back to page 1
    setParams(next, { replace: true });
  };

  // Keep ?q= in sync with the debounced input (shareable URLs, back button).
  const urlQ = params.get('q') ?? '';
  useEffect(() => {
    if (q === urlQ) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (q) next.set('q', q);
        else next.delete('q');
        next.delete('page');
        return next;
      },
      { replace: true },
    );
  }, [q, urlQ, setParams]);

  const senders = useApiQuery('search-senders', (signal) => listSenders(signal));
  const enabled = q.length >= MIN_QUERY;
  const results = useApiQuery(
    enabled ? `search:${q}:${status}:${senderAccountId}:${page}:${dataVersion}` : null,
    (signal) =>
      searchEmails(
        {
          q,
          page,
          pageSize: PAGE_SIZE,
          ...(status ? { status } : {}),
          ...(senderAccountId ? { senderAccountId } : {}),
        },
        signal,
      ),
  );

  const unavailable = results.error?.status === 404;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex flex-col gap-3 rounded-xl border border-line bg-white p-4 shadow-sm md:flex-row md:items-end">
        <div className="flex-1">
          <label htmlFor="search-q" className="mb-1.5 block text-sm font-medium text-ink-700">
            Search
          </label>
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" />
            <input
              id="search-q"
              type="search"
              autoFocus
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Recipient, subject or message text"
              className={`${inputClass()} pl-9`}
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3 md:w-[26rem]">
          <div>
            <label
              htmlFor="search-status"
              className="mb-1.5 block text-sm font-medium text-ink-700"
            >
              Status
            </label>
            <select
              id="search-status"
              value={status}
              onChange={(e) => update({ status: e.target.value })}
              className={inputClass()}
            >
              {STATUSES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label
              htmlFor="search-sender"
              className="mb-1.5 block text-sm font-medium text-ink-700"
            >
              Sender
            </label>
            <select
              id="search-sender"
              value={senderAccountId}
              onChange={(e) => update({ sender: e.target.value })}
              className={inputClass()}
              disabled={!senders.data}
            >
              <option value="">All senders</option>
              {senders.data?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.email}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      <section
        className="overflow-hidden rounded-xl border border-line bg-white shadow-sm"
        aria-live="polite"
      >
        {!enabled ? (
          <EmptyState
            icon={<SearchIcon />}
            title="Search your emails"
            description={`Type at least ${MIN_QUERY} characters to search recipients, subjects and message bodies.`}
          />
        ) : results.isLoading ? (
          <LoadingState label="Searching…" />
        ) : unavailable ? (
          <EmptyState
            icon={<AlertIcon />}
            title="Search isn’t available yet"
            description={
              <>
                The backend search endpoint <code className="text-xs">GET {SEARCH_ENDPOINT}</code>{' '}
                is not implemented yet (Elasticsearch phase). Results will appear here once it is.
              </>
            }
          />
        ) : results.error ? (
          <ErrorState error={results.error} onRetry={results.refetch} title="Search failed" />
        ) : results.data && results.data.items.length === 0 ? (
          <EmptyState
            icon={<SearchIcon />}
            title="No matches"
            description={`Nothing matches “${q}” with these filters.`}
          />
        ) : results.data ? (
          <>
            <p className="border-b border-line px-4 py-3 text-sm text-ink-500">
              {pluralize(results.data.total, 'result')} for “{q}”
            </p>
            <EmailTable
              items={results.data.items}
              variant="search"
              onOpen={setOpenId}
              busy={results.isFetching}
            />
            <Pagination
              page={results.data.page}
              pageSize={results.data.pageSize}
              total={results.data.total}
              totalPages={results.data.totalPages}
              onPageChange={(p) => update({ page: String(p) })}
              disabled={results.isFetching}
            />
          </>
        ) : null}
      </section>

      <EmailDetailDrawer emailId={openId} onClose={() => setOpenId(null)} />
    </div>
  );
}
