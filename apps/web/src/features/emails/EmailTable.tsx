// One table for every email list. Columns follow the view; on small screens rows become cards.
import type { EmailListItem, EmailListView } from '@reachinbox/shared';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { formatDateTime, formatRelative } from '@/lib/format';

export type TableVariant = EmailListView | 'search';

interface Column {
  header: string;
  className?: string;
  render: (e: EmailListItem) => React.ReactNode;
}

const recipientCell = (e: EmailListItem) => (
  <div className="min-w-0">
    <p className="truncate font-medium text-ink-900">{e.recipient}</p>
    <p className="truncate text-xs text-ink-500">from {e.sender.email}</p>
  </div>
);

const timeCell = (iso: string | null, showRelative: boolean) => (
  <div className="whitespace-nowrap">
    <p className="text-ink-900">{formatDateTime(iso)}</p>
    {showRelative && iso && <p className="text-xs text-ink-500">{formatRelative(iso)}</p>}
  </div>
);

const statusCell = (e: EmailListItem) => (
  <div className="flex flex-wrap items-center gap-1.5">
    <StatusBadge status={e.status} />
    {e.rescheduleCount > 0 && e.status !== 'SENT' && (
      <span
        className="rounded-full bg-canvas px-2 py-0.5 text-xs text-ink-500 ring-1 ring-inset ring-line"
        title="Moved to a later slot by the sender's hourly limit"
      >
        Rate-limited
      </span>
    )}
  </div>
);

function columnsFor(variant: TableVariant, onOpen: (id: string) => void): Column[] {
  const subject: Column = {
    header: 'Subject',
    render: (e) => (
      <button
        type="button"
        onClick={(ev) => {
          ev.stopPropagation();
          onOpen(e.id);
        }}
        className="block max-w-full truncate text-left font-medium text-ink-900 hover:text-brand-700 hover:underline"
      >
        {e.subject}
      </button>
    ),
  };
  const recipient: Column = { header: 'Recipient', render: recipientCell };
  const status: Column = { header: 'Status', className: 'w-36', render: statusCell };

  switch (variant) {
    case 'scheduled':
      return [
        recipient,
        subject,
        {
          header: 'Scheduled time',
          className: 'w-52',
          render: (e) => timeCell(e.scheduledAt, true),
        },
        status,
      ];
    case 'sent':
      return [
        recipient,
        subject,
        { header: 'Sent time', className: 'w-52', render: (e) => timeCell(e.sentAt, false) },
        status,
      ];
    case 'failed':
      return [
        recipient,
        subject,
        {
          header: 'Failure reason',
          render: (e) => (
            <p className="line-clamp-2 text-red-700" title={e.errorMessage ?? undefined}>
              {e.errorMessage ?? 'Unknown error'}
            </p>
          ),
        },
        status,
      ];
    case 'search':
      return [
        recipient,
        subject,
        {
          header: 'Time',
          className: 'w-52',
          render: (e) => timeCell(e.sentAt ?? e.scheduledAt, false),
        },
        status,
      ];
  }
}

export function EmailTable({
  items,
  variant,
  onOpen,
  busy,
}: {
  items: EmailListItem[];
  variant: TableVariant;
  onOpen: (id: string) => void;
  busy?: boolean;
}) {
  const columns = columnsFor(variant, onOpen);

  return (
    <div aria-busy={busy || undefined} className={busy ? 'opacity-60 transition-opacity' : ''}>
      {/* Desktop */}
      <table className="hidden w-full table-fixed text-left text-sm md:table">
        <thead className="border-b border-line bg-canvas text-xs font-medium uppercase tracking-wide text-ink-500">
          <tr>
            {columns.map((c) => (
              <th key={c.header} scope="col" className={`px-4 py-3 ${c.className ?? ''}`}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {items.map((e) => (
            <tr
              key={e.id}
              onClick={() => onOpen(e.id)}
              className="cursor-pointer align-top hover:bg-canvas"
            >
              {columns.map((c) => (
                <td key={c.header} className="px-4 py-3">
                  {c.render(e)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>

      {/* Mobile */}
      <ul className="divide-y divide-line md:hidden">
        {items.map((e) => (
          <li key={e.id}>
            <button
              type="button"
              onClick={() => onOpen(e.id)}
              className="block w-full px-4 py-3 text-left hover:bg-canvas"
            >
              <div className="flex items-start justify-between gap-3">
                <p className="min-w-0 truncate text-sm font-medium text-ink-900">{e.recipient}</p>
                <StatusBadge status={e.status} />
              </div>
              <p className="mt-1 truncate text-sm text-ink-700">{e.subject}</p>
              <p className="mt-1 text-xs text-ink-500">
                {variant === 'failed'
                  ? (e.errorMessage ?? 'Unknown error')
                  : formatDateTime(variant === 'sent' ? e.sentAt : (e.sentAt ?? e.scheduledAt))}
              </p>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
