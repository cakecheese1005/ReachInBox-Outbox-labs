// Client-side validation. Bounds mirror the API's schedule.schema.ts, so a form that passes
// here passes there (the API still validates everything independently).
import { z } from 'zod';
import { MAX_RECIPIENTS } from './recipients';

const YEAR_MS = 365 * 24 * 3600 * 1000;
/** "Send now" picked a minute ago is still fine: the API treats past times as ASAP. */
const PAST_GRACE_MS = 2 * 60 * 1000;

export const composeSchema = z.object({
  senderAccountId: z.string().min(1, 'Select a sender account'),
  subject: z
    .string()
    .trim()
    .min(1, 'Subject is required')
    .max(300, 'Subject must be 300 characters or fewer'),
  body: z
    .string()
    .refine((v) => v.trim().length > 0, 'Email body is required')
    .refine((v) => v.length <= 10_000, 'Body must be 10,000 characters or fewer'),
  recipients: z
    .array(z.string())
    .min(1, 'Add at least one valid recipient')
    .max(MAX_RECIPIENTS, `At most ${MAX_RECIPIENTS.toLocaleString()} recipients per campaign`),
  /** datetime-local value: "YYYY-MM-DDTHH:mm" in the browser's time zone. */
  startAt: z.string().superRefine((v, ctx) => {
    const t = new Date(v).getTime();
    if (!v || Number.isNaN(t))
      ctx.addIssue({ code: 'custom', message: 'Pick a valid start date and time' });
    else if (t < Date.now() - PAST_GRACE_MS)
      ctx.addIssue({ code: 'custom', message: 'Start time is in the past' });
    else if (t > Date.now() + YEAR_MS)
      ctx.addIssue({ code: 'custom', message: 'Start time must be within one year' });
  }),
  delayBetweenEmailsSeconds: z
    .number({ error: 'Enter the delay in seconds' })
    .int('Use whole seconds')
    .min(0, 'Delay cannot be negative')
    .max(3600, 'Delay can be at most 3600 seconds (1 hour)'),
  hourlyLimit: z
    .number({ error: 'Enter an hourly limit' })
    .int('Use a whole number')
    .min(1, 'At least 1 email per hour')
    .max(10_000, 'At most 10,000 emails per hour'),
});

export type ComposeValues = z.infer<typeof composeSchema>;

/** Date → value for <input type="datetime-local"> (local time, minute precision). */
export function toLocalInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function startPresets(now = new Date()) {
  const at = (days: number, hours: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(hours, 0, 0, 0);
    return d;
  };
  return [
    { label: 'Now', date: now },
    { label: 'In 15 min', date: new Date(now.getTime() + 15 * 60_000) },
    { label: 'In 1 hour', date: new Date(now.getTime() + 60 * 60_000) },
    { label: 'Tomorrow 9 AM', date: at(1, 9) },
    { label: 'Tomorrow 2 PM', date: at(1, 14) },
  ];
}
