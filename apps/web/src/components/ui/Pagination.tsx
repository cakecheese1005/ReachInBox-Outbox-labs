import { Button } from './Button';
import { ChevronLeftIcon, ChevronRightIcon } from './icons';

interface Props {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  disabled?: boolean;
}

export function Pagination({ page, pageSize, total, totalPages, onPageChange, disabled }: Props) {
  if (total === 0) return null;
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);
  return (
    <nav
      aria-label="Pagination"
      className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3 text-sm text-ink-500"
    >
      <p>
        Showing <span className="font-medium text-ink-900">{from.toLocaleString()}</span>–
        <span className="font-medium text-ink-900">{to.toLocaleString()}</span> of{' '}
        <span className="font-medium text-ink-900">{total.toLocaleString()}</span>
      </p>
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          icon={<ChevronLeftIcon className="h-4 w-4" />}
          onClick={() => onPageChange(page - 1)}
          disabled={disabled || page <= 1}
          aria-label="Previous page"
        >
          <span className="hidden sm:inline">Previous</span>
        </Button>
        <span className="tabular-nums" aria-current="page">
          Page {page} of {Math.max(totalPages, 1)}
        </span>
        <Button
          size="sm"
          onClick={() => onPageChange(page + 1)}
          disabled={disabled || page >= totalPages}
          aria-label="Next page"
        >
          <span className="hidden sm:inline">Next</span>
          <ChevronRightIcon className="h-4 w-4" />
        </Button>
      </div>
    </nav>
  );
}
