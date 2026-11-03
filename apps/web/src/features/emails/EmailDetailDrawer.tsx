// Side sheet with one email's full detail (GET /api/emails/:id).
import type { ReactNode } from 'react';
import { getEmail } from '@/api/endpoints';
import { Dialog } from '@/components/ui/Dialog';
import { ExternalIcon } from '@/components/ui/icons';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { ErrorState, LoadingState } from '@/components/ui/states';
import { formatDuration, formatFull, formatRelative } from '@/lib/format';
import { useApiQuery } from '@/lib/useApiQuery';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[8.5rem_1fr] gap-3 py-2 text-sm">
      <dt className="text-ink-500">{label}</dt>
      <dd className="min-w-0 break-words text-ink-900">{children}</dd>
    </div>
  );
}

export function EmailDetailDrawer({
  emailId,
  onClose,
}: {
  emailId: string | null;
  onClose: () => void;
}) {
  const query = useApiQuery(emailId ? `email:${emailId}` : null, (signal) =>
    getEmail(emailId!, signal),
  );
  const email = query.data?.id === emailId ? query.data : undefined;

  return (
    <Dialog open={emailId !== null} onClose={onClose} title="Email details" variant="side">
      {query.error ? (
        <ErrorState
          error={query.error}
          title={query.error.status === 404 ? 'Email not found' : 'Could not load email'}
          onRetry={query.error.status === 404 ? undefined : query.refetch}
        />
      ) : !email ? (
        <LoadingState />
      ) : (
        <div className="space-y-6">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge status={email.status} />
              {email.rescheduleCount > 0 && (
                <span className="text-xs text-ink-500">
                  rescheduled {email.rescheduleCount}× by the sender’s hourly limit
                </span>
              )}
            </div>
            <h3 className="mt-3 text-lg font-semibold text-ink-900">{email.subject}</h3>
          </div>

          <dl className="divide-y divide-line border-y border-line">
            <Row label="To">{email.recipient}</Row>
            <Row label="From">
              {email.sender.displayName} &lt;{email.sender.email}&gt;
            </Row>
            <Row label="Scheduled for">
              {formatFull(email.scheduledAt)}
              {email.status === 'SCHEDULED' && (
                <span className="block text-xs text-ink-500">
                  {formatRelative(email.scheduledAt)}
                </span>
              )}
            </Row>
            {email.sentAt && <Row label="Sent at">{formatFull(email.sentAt)}</Row>}
            {email.retryCount > 0 && <Row label="SMTP retries">{email.retryCount}</Row>}
            {email.errorMessage && (
              <Row label={email.status === 'FAILED' ? 'Failure reason' : 'Last error'}>
                <span className="text-red-700">{email.errorMessage}</span>
              </Row>
            )}
            {email.providerMessageId && (
              <Row label="Message-ID">
                <code className="text-xs">{email.providerMessageId}</code>
              </Row>
            )}
            <Row label="Campaign">
              {email.campaign.totalRecipients.toLocaleString()} recipients ·{' '}
              {email.campaign.hourlyLimit}/h ·{' '}
              {email.campaign.delayBetweenEmailsSeconds > 0
                ? `${formatDuration(email.campaign.delayBetweenEmailsSeconds * 1000)} apart`
                : 'no delay'}{' '}
              · {email.campaign.status.toLowerCase()}
            </Row>
          </dl>

          {email.previewUrl && (
            <a
              href={email.previewUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-brand-700 hover:underline"
            >
              Open in Ethereal
              <ExternalIcon className="h-4 w-4" />
            </a>
          )}

          <section>
            <h4 className="mb-2 text-sm font-medium text-ink-700">Message</h4>
            <div className="whitespace-pre-wrap rounded-lg border border-line bg-canvas p-4 text-sm text-ink-900">
              {email.body}
            </div>
          </section>
        </div>
      )}
    </Dialog>
  );
}
