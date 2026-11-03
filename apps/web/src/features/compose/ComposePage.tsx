// Compose & schedule a campaign: POST /api/emails/schedule.
//
// Idempotency: one Idempotency-Key per *version of the form*. A retry of an unchanged form
// (double click, timeout, 503) reuses the key, so the API replays instead of creating a second
// campaign. Any edit generates a new key.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Link, useNavigate } from 'react-router-dom';
import type { ScheduleEmailsRequest } from '@reachinbox/shared';
import { listSenders, scheduleEmails } from '@/api/endpoints';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Field } from '@/components/ui/Field';
import { describedBy, inputClass } from '@/components/ui/field-styles';
import { ArrowLeftIcon, ClockIcon, PlusIcon, SendIcon } from '@/components/ui/icons';
import { ErrorState, LoadingState } from '@/components/ui/states';
import { useToast } from '@/components/toast/toast-context';
import { useDashboard } from '@/features/emails/dashboard-context';
import { AddSenderForm } from '@/features/senders/AddSenderForm';
import { toApiError, validationMessages, type ApiError } from '@/lib/errors';
import { formatDateTime, formatDuration, pluralize } from '@/lib/format';
import { useApiQuery } from '@/lib/useApiQuery';
import {
  composeSchema,
  startPresets,
  toLocalInputValue,
  type ComposeValues,
} from './compose-schema';
import { LARGE_BATCH_THRESHOLD } from './recipients';
import { RecipientInput } from './RecipientInput';
import { estimateSchedule } from './schedule-estimate';

const newKey = () => crypto.randomUUID();

export function ComposePage() {
  const toast = useToast();
  const navigate = useNavigate();
  const { invalidate } = useDashboard();
  const [sendersVersion, setSendersVersion] = useState(0);
  const sendersQuery = useApiQuery(`senders:${sendersVersion}`, (signal) => listSenders(signal));
  const [addingSender, setAddingSender] = useState(false);
  const [confirmValues, setConfirmValues] = useState<ComposeValues | null>(null);
  const [submitError, setSubmitError] = useState<ApiError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const idempotencyKey = useRef(newKey());

  const {
    register,
    control,
    handleSubmit,
    setValue,
    watch,
    formState: { errors },
  } = useForm<ComposeValues>({
    resolver: zodResolver(composeSchema),
    mode: 'onTouched',
    defaultValues: {
      senderAccountId: '',
      subject: '',
      body: '',
      recipients: [],
      startAt: toLocalInputValue(new Date()),
      delayBetweenEmailsSeconds: 2,
      hourlyLimit: 100,
    },
  });

  // Any change to the form → a new idempotency key (a changed request is a new request).
  useEffect(() => {
    const sub = watch(() => {
      idempotencyKey.current = newKey();
      setSubmitError(null);
    });
    return () => sub.unsubscribe();
  }, [watch]);

  const senders = useMemo(() => sendersQuery.data ?? [], [sendersQuery.data]);
  const activeSenders = senders.filter((s) => s.isActive);

  // Pre-select the only active sender.
  const senderId = watch('senderAccountId');
  useEffect(() => {
    if (!senderId && activeSenders.length === 1) setValue('senderAccountId', activeSenders[0]!.id);
  }, [activeSenders, senderId, setValue]);

  const [recipients, startAt, delay, hourly] = watch([
    'recipients',
    'startAt',
    'delayBetweenEmailsSeconds',
    'hourlyLimit',
  ]);
  const sender = senders.find((s) => s.id === senderId);
  const estimate =
    recipients.length > 0 && !Number.isNaN(new Date(startAt).getTime())
      ? estimateSchedule({
          count: recipients.length,
          startAt: new Date(startAt),
          delaySeconds: Number.isFinite(delay) ? delay : 0,
          hourlyLimit: Number.isFinite(hourly) && hourly > 0 ? hourly : 1,
          sender,
        })
      : null;

  async function submit(values: ComposeValues) {
    setSubmitting(true);
    setSubmitError(null);
    const payload: ScheduleEmailsRequest = {
      senderAccountId: values.senderAccountId,
      subject: values.subject.trim(),
      body: values.body,
      recipients: values.recipients,
      startAt: new Date(values.startAt).toISOString(),
      delayBetweenEmailsSeconds: values.delayBetweenEmailsSeconds,
      hourlyLimit: values.hourlyLimit,
    };
    try {
      const { data } = await scheduleEmails(payload, idempotencyKey.current);
      if (data.replayed) {
        toast.info(
          'Already scheduled',
          'This exact campaign was submitted before, so nothing was duplicated.',
        );
      } else {
        toast.success(
          `Scheduled ${pluralize(data.scheduledCount, 'email')}`,
          `First send ${formatDateTime(data.firstScheduledAt)}` +
            (data.duplicatesRemoved
              ? ` · ${pluralize(data.duplicatesRemoved, 'duplicate')} removed`
              : ''),
        );
      }
      idempotencyKey.current = newKey();
      setConfirmValues(null);
      invalidate();
      navigate('/scheduled');
    } catch (err) {
      const e = toApiError(err);
      // Keep the same key for retries unless the server says it belongs to another request.
      if (e.code === 'IDEMPOTENCY_KEY_REUSED') idempotencyKey.current = newKey();
      if (e.code === 'SENDER_NOT_FOUND' || e.code === 'SENDER_INACTIVE')
        setSendersVersion((v) => v + 1);
      setSubmitError(e);
      setConfirmValues(null);
      if (e.status !== 401) toast.error('Could not schedule emails', e.message);
    } finally {
      setSubmitting(false);
    }
  }

  const onValid = (values: ComposeValues) => {
    if (values.recipients.length >= LARGE_BATCH_THRESHOLD) setConfirmValues(values);
    else void submit(values);
  };

  if (sendersQuery.isLoading) return <LoadingState label="Loading sender accounts…" />;
  if (sendersQuery.error) {
    return (
      <ErrorState
        error={sendersQuery.error}
        onRetry={sendersQuery.refetch}
        title="Could not load senders"
      />
    );
  }

  const validationDetails = submitError ? validationMessages(submitError) : [];

  return (
    <div className="mx-auto max-w-3xl">
      <Link
        to="/scheduled"
        className="mb-4 inline-flex items-center gap-1.5 text-sm font-medium text-ink-500 hover:text-ink-900"
      >
        <ArrowLeftIcon className="h-4 w-4" />
        Back to dashboard
      </Link>

      <form
        noValidate
        onSubmit={(e) => void handleSubmit(onValid)(e)}
        className="divide-y divide-line rounded-xl border border-line bg-white shadow-sm"
        aria-label="Compose new email"
      >
        {/* From */}
        <section className="space-y-3 p-5">
          {activeSenders.length === 0 && !addingSender ? (
            <div className="rounded-lg border border-dashed border-line p-4 text-sm">
              <p className="font-medium text-ink-900">Add a sender account to get started</p>
              <p className="mt-1 text-ink-500">
                Emails are sent from a sender account with its own hourly limit.
              </p>
              <Button
                className="mt-3"
                size="sm"
                variant="primary"
                icon={<PlusIcon className="h-4 w-4" />}
                onClick={() => setAddingSender(true)}
              >
                Add sender
              </Button>
            </div>
          ) : (
            <Field
              id="sender"
              label="From"
              error={errors.senderAccountId?.message}
              hint={
                sender
                  ? `This sender sends at most ${sender.effectiveHourlyLimit}/hour, at least ${formatDuration(sender.effectiveMinDelayMs)} apart.`
                  : undefined
              }
            >
              <div className="flex gap-2">
                <select
                  id="sender"
                  className={inputClass(Boolean(errors.senderAccountId))}
                  {...describedBy('sender', errors.senderAccountId?.message, Boolean(sender))}
                  {...register('senderAccountId')}
                >
                  <option value="">Select a sender…</option>
                  {activeSenders.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.displayName} &lt;{s.email}&gt;
                    </option>
                  ))}
                </select>
                {!addingSender && (
                  <Button
                    size="md"
                    icon={<PlusIcon className="h-4 w-4" />}
                    onClick={() => setAddingSender(true)}
                    aria-label="Add sender"
                  >
                    <span className="hidden sm:inline">New</span>
                  </Button>
                )}
              </div>
            </Field>
          )}
          {addingSender && (
            <AddSenderForm
              onCancel={() => setAddingSender(false)}
              onCreated={(s) => {
                setAddingSender(false);
                setSendersVersion((v) => v + 1);
                setValue('senderAccountId', s.id, { shouldValidate: true });
              }}
            />
          )}
        </section>

        {/* To */}
        <section className="p-5">
          <span className="mb-1.5 block text-sm font-medium text-ink-700">
            <label htmlFor="recipients">To</label>
          </span>
          <Controller
            control={control}
            name="recipients"
            render={({ field }) => (
              <RecipientInput
                id="recipients"
                value={field.value}
                onChange={field.onChange}
                error={errors.recipients?.message}
              />
            )}
          />
        </section>

        {/* Subject + body */}
        <section className="space-y-4 p-5">
          <Field id="subject" label="Subject" error={errors.subject?.message}>
            <input
              id="subject"
              type="text"
              placeholder="Quick question about your Q4 plans"
              className={inputClass(Boolean(errors.subject))}
              {...describedBy('subject', errors.subject?.message)}
              {...register('subject')}
            />
          </Field>
          <Field id="body" label="Body" error={errors.body?.message} hint="Sent as plain text.">
            <textarea
              id="body"
              rows={10}
              placeholder="Hi there, …"
              className={`${inputClass(Boolean(errors.body))} resize-y leading-relaxed`}
              {...describedBy('body', errors.body?.message, true)}
              {...register('body')}
            />
          </Field>
        </section>

        {/* Timing */}
        <section className="space-y-4 p-5">
          <Field
            id="startAt"
            label="Start sending"
            error={errors.startAt?.message}
            hint="Your local time."
          >
            <div className="space-y-2">
              <input
                id="startAt"
                type="datetime-local"
                className={`${inputClass(Boolean(errors.startAt))} sm:max-w-xs`}
                {...describedBy('startAt', errors.startAt?.message, true)}
                {...register('startAt')}
              />
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick start times">
                {startPresets().map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() =>
                      setValue('startAt', toLocalInputValue(p.date), { shouldValidate: true })
                    }
                    className="rounded-full border border-line px-2.5 py-1 text-xs font-medium text-ink-700 hover:border-brand-500 hover:text-brand-700"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="delay"
              label="Delay between emails (seconds)"
              error={errors.delayBetweenEmailsSeconds?.message}
              hint="0–3600"
            >
              <input
                id="delay"
                type="number"
                inputMode="numeric"
                min={0}
                max={3600}
                step={1}
                className={inputClass(Boolean(errors.delayBetweenEmailsSeconds))}
                {...describedBy('delay', errors.delayBetweenEmailsSeconds?.message, true)}
                {...register('delayBetweenEmailsSeconds', { valueAsNumber: true })}
              />
            </Field>
            <Field
              id="hourly"
              label="Hourly limit"
              error={errors.hourlyLimit?.message}
              hint="1–10,000 emails per hour"
            >
              <input
                id="hourly"
                type="number"
                inputMode="numeric"
                min={1}
                max={10000}
                step={1}
                className={inputClass(Boolean(errors.hourlyLimit))}
                {...describedBy('hourly', errors.hourlyLimit?.message, true)}
                {...register('hourlyLimit', { valueAsNumber: true })}
              />
            </Field>
          </div>
          {estimate && <EstimateNote estimate={estimate} count={recipients.length} />}
        </section>

        {/* Submit */}
        <footer className="space-y-3 p-5">
          {submitError && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"
            >
              <p className="font-medium">{submitError.message}</p>
              {validationDetails.length > 0 && (
                <ul className="mt-1 list-inside list-disc">
                  {validationDetails.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              )}
              {(submitError.code === 'QUEUE_UNAVAILABLE' ||
                submitError.status === 0 ||
                submitError.status >= 500) && (
                <p className="mt-1">
                  Retrying is safe: the same request won’t create a duplicate campaign.
                </p>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-ink-500">
              {recipients.length > 0
                ? pluralize(recipients.length, 'recipient')
                : 'No recipients yet'}
            </p>
            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              icon={<SendIcon className="h-4 w-4" />}
              disabled={activeSenders.length === 0}
            >
              {submitError ? 'Retry scheduling' : 'Schedule'}
            </Button>
          </div>
        </footer>
      </form>

      <Dialog
        open={confirmValues !== null}
        onClose={() => !submitting && setConfirmValues(null)}
        title={`Schedule ${pluralize(confirmValues?.recipients.length ?? 0, 'email')}?`}
        description="This is a large batch. Please confirm the details."
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmValues(null)} disabled={submitting}>
              Go back
            </Button>
            <Button
              variant="primary"
              loading={submitting}
              onClick={() => confirmValues && void submit(confirmValues)}
            >
              Confirm and schedule
            </Button>
          </>
        }
      >
        {confirmValues && estimate && (
          <dl className="grid grid-cols-[9rem_1fr] gap-y-2 text-sm">
            <dt className="text-ink-500">From</dt>
            <dd>{sender ? `${sender.displayName} <${sender.email}>` : '—'}</dd>
            <dt className="text-ink-500">Subject</dt>
            <dd className="truncate">{confirmValues.subject}</dd>
            <dt className="text-ink-500">Recipients</dt>
            <dd>{confirmValues.recipients.length.toLocaleString()}</dd>
            <dt className="text-ink-500">First send</dt>
            <dd>{formatDateTime(estimate.firstAt.toISOString())}</dd>
            <dt className="text-ink-500">Last send (est.)</dt>
            <dd>
              {formatDateTime(estimate.lastAt.toISOString())}{' '}
              <span className="text-ink-500">(~{formatDuration(estimate.durationMs)})</span>
            </dd>
            <dt className="text-ink-500">Pacing</dt>
            <dd>
              ≤ {estimate.perHour}/hour, {formatDuration(estimate.gapMs)} apart
            </dd>
          </dl>
        )}
      </Dialog>
    </div>
  );
}

function EstimateNote({
  estimate,
  count,
}: {
  estimate: ReturnType<typeof estimateSchedule>;
  count: number;
}) {
  return (
    <div className="flex gap-3 rounded-lg bg-canvas p-3 text-sm text-ink-700">
      <ClockIcon className="mt-0.5 h-4 w-4 shrink-0 text-ink-400" />
      <p>
        {count === 1 ? (
          <>Sends {formatDateTime(estimate.firstAt.toISOString())}.</>
        ) : (
          <>
            {pluralize(count, 'email')} from {formatDateTime(estimate.firstAt.toISOString())} to
            about {formatDateTime(estimate.lastAt.toISOString())} (~
            {formatDuration(estimate.durationMs)}).
          </>
        )}
        {estimate.senderCapsRate && (
          <span className="mt-1 block text-amber-700">
            This sender allows {estimate.perHour}/hour, so extra emails are rescheduled
            automatically to later hours.
          </span>
        )}
      </p>
    </div>
  );
}
