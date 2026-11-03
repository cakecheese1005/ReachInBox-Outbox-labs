import type { EmailStatus } from '@reachinbox/shared';
import { AlertIcon, CheckIcon, ClockIcon, SendIcon } from './icons';

const styles: Record<EmailStatus, { label: string; className: string; Icon: typeof ClockIcon }> = {
  SCHEDULED: {
    label: 'Scheduled',
    className: 'bg-amber-50 text-amber-700 ring-amber-200',
    Icon: ClockIcon,
  },
  PROCESSING: {
    label: 'Sending',
    className: 'bg-sky-50 text-sky-700 ring-sky-200',
    Icon: SendIcon,
  },
  SENT: { label: 'Sent', className: 'bg-brand-50 text-brand-700 ring-brand-200', Icon: CheckIcon },
  FAILED: { label: 'Failed', className: 'bg-red-50 text-red-700 ring-red-200', Icon: AlertIcon },
};

export function StatusBadge({ status }: { status: EmailStatus }) {
  const { label, className, Icon } = styles[status];
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${className}`}
    >
      <Icon className="h-3.5 w-3.5" />
      {label}
    </span>
  );
}
