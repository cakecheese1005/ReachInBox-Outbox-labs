// Scheduled / Sent / Failed tabs. Page number lives in the URL (?page=2), so reload and the
// back button keep your place.
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { EmailListView } from '@reachinbox/shared';
import { listEmails } from '@/api/endpoints';
import { Button } from '@/components/ui/Button';
import { AlertIcon, CheckIcon, ClockIcon, PlusIcon, RefreshIcon } from '@/components/ui/icons';
import { Pagination } from '@/components/ui/Pagination';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/states';
import { pluralize } from '@/lib/format';
import { useApiQuery } from '@/lib/useApiQuery';
import { useDashboard } from './dashboard-context';
import { EmailDetailDrawer } from './EmailDetailDrawer';
import { EmailTable } from './EmailTable';

const PAGE_SIZE = 20;

const COPY: Record<
  EmailListView,
  { empty: string; emptyHint: string; Icon: typeof ClockIcon; summary: string }
> = {
  scheduled: {
    empty: 'No scheduled emails',
    emptyHint: 'Emails you schedule appear here until they are sent.',
    Icon: ClockIcon,
    summary: 'waiting to be sent',
  },
  sent: {
    empty: 'Nothing sent yet',
    emptyHint: 'Delivered emails show up here with their send time.',
    Icon: CheckIcon,
    summary: 'delivered',
  },
  failed: {
    empty: 'No failed emails',
    emptyHint: 'Emails that could not be delivered appear here with the reason.',
    Icon: AlertIcon,
    summary: 'could not be delivered',
  },
};

export function EmailListPage({ view }: { view: EmailListView }) {
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number(params.get('page')) || 1);
  const { dataVersion, invalidate } = useDashboard();
  const [openId, setOpenId] = useState<string | null>(null);

  const query = useApiQuery(`${view}:${page}:${dataVersion}`, (signal) =>
    listEmails(view, { page, pageSize: PAGE_SIZE }, signal),
  );
  const copy = COPY[view];

  const setPage = (p: number) => {
    const next = new URLSearchParams(params);
    if (p <= 1) next.delete('page');
    else next.set('page', String(p));
    setParams(next);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className="mx-auto max-w-6xl">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-ink-500" aria-live="polite">
          {query.data ? `${pluralize(query.data.total, 'email')} ${copy.summary}` : ' '}
        </p>
        <div className="flex gap-2">
          <Button
            size="sm"
            icon={<RefreshIcon className="h-4 w-4" />}
            onClick={invalidate}
            loading={query.isFetching && !query.isLoading}
          >
            Refresh
          </Button>
          <Link
            to="/compose"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-brand-600 px-3 text-sm font-medium text-white shadow-sm hover:bg-brand-700"
          >
            <PlusIcon className="h-4 w-4" />
            Compose new email
          </Link>
        </div>
      </div>

      <section className="overflow-hidden rounded-xl border border-line bg-white shadow-sm">
        {query.isLoading ? (
          <LoadingState label={`Loading ${view} emails…`} />
        ) : query.error ? (
          <ErrorState
            error={query.error}
            onRetry={invalidate} // also reloads the sidebar counts
            title={`Could not load ${view} emails`}
          />
        ) : query.data && query.data.items.length === 0 ? (
          page > 1 ? (
            <EmptyState
              title="This page is empty"
              action={<Button onClick={() => setPage(1)}>Back to page 1</Button>}
            />
          ) : (
            <EmptyState
              icon={<copy.Icon />}
              title={copy.empty}
              description={copy.emptyHint}
              action={
                view === 'scheduled' ? (
                  <Link
                    to="/compose"
                    className="text-sm font-medium text-brand-700 hover:underline"
                  >
                    Compose your first campaign →
                  </Link>
                ) : undefined
              }
            />
          )
        ) : query.data ? (
          <>
            <EmailTable
              items={query.data.items}
              variant={view}
              onOpen={setOpenId}
              busy={query.isFetching}
            />
            <Pagination
              page={query.data.page}
              pageSize={query.data.pageSize}
              total={query.data.total}
              totalPages={query.data.totalPages}
              onPageChange={setPage}
              disabled={query.isFetching}
            />
          </>
        ) : null}
      </section>

      <EmailDetailDrawer emailId={openId} onClose={() => setOpenId(null)} />
    </div>
  );
}
