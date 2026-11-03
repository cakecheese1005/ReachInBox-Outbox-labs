import { z } from 'zod';
import { env } from '../../config/env.js';

const MAX_FUTURE_MS = 365 * 24 * 3600 * 1000;

export const scheduleEmailsSchema = z
  .object({
    senderAccountId: z.uuid(),
    subject: z.string().trim().min(1).max(300),
    body: z.string().min(1).max(10_000),
    recipients: z
      .array(z.string().trim().toLowerCase().pipe(z.email()))
      .min(1)
      .max(env.MAX_RECIPIENTS_PER_REQUEST),
    // Must carry a timezone offset (or Z) so "10:00" is never ambiguous.
    startAt: z.iso.datetime({ offset: true }),
    delayBetweenEmailsSeconds: z.number().int().min(0).max(3600),
    hourlyLimit: z.number().int().min(1).max(10_000),
  })
  .strict() // unknown fields (e.g. a smuggled "userId") are rejected, not ignored
  .refine((v) => new Date(v.startAt).getTime() - Date.now() <= MAX_FUTURE_MS, {
    path: ['startAt'],
    message: 'must be within one year',
  });

export type ScheduleEmailsInput = z.infer<typeof scheduleEmailsSchema>;

/** Client-generated, e.g. a UUID per form submission. */
export const idempotencyKeySchema = z
  .string({ error: 'Idempotency-Key header is required' })
  .regex(/^[A-Za-z0-9_-]{8,128}$/, 'Idempotency-Key must be 8–128 chars of A-Z a-z 0-9 _ -');
