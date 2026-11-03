// Read side: list + detail, always scoped to the signed-in user.
import { z } from 'zod';
import {
  EMAIL_SORT_FIELDS,
  type EmailDetail,
  type EmailListItem,
  type EmailListView,
  type Paginated,
} from '@reachinbox/shared';
import { prisma } from '../../lib/prisma.js';
import { AppError } from '../../middleware/errors.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { EmailStatus } from '../../generated/prisma/client.js';

/** Which statuses each dashboard tab shows. PROCESSING is still "pending" to the user. */
const VIEW_STATUSES: Record<EmailListView, EmailStatus[]> = {
  scheduled: [EmailStatus.SCHEDULED, EmailStatus.PROCESSING],
  sent: [EmailStatus.SENT],
  failed: [EmailStatus.FAILED],
};

/** Sensible default ordering per tab: next-up first, most-recent first. */
const VIEW_DEFAULT_SORT: Record<
  EmailListView,
  { sortBy: (typeof EMAIL_SORT_FIELDS)[number]; order: 'asc' | 'desc' }
> = {
  scheduled: { sortBy: 'scheduledAt', order: 'asc' },
  sent: { sortBy: 'sentAt', order: 'desc' },
  failed: { sortBy: 'updatedAt', order: 'desc' },
};

export const listQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
    sortBy: z.enum(EMAIL_SORT_FIELDS).optional(),
    order: z.enum(['asc', 'desc']).optional(),
    campaignId: z.uuid().optional(),
    senderAccountId: z.uuid().optional(),
  })
  .strict();
export type ListQuery = z.infer<typeof listQuerySchema>;

const listSelect = {
  id: true,
  campaignId: true,
  recipient: true,
  subject: true,
  status: true,
  scheduledAt: true,
  sentAt: true,
  retryCount: true,
  rescheduleCount: true,
  errorMessage: true,
  previewUrl: true,
  createdAt: true,
  updatedAt: true,
  senderAccount: { select: { id: true, email: true, displayName: true } },
} satisfies Prisma.ScheduledEmailSelect;

type ListRow = Prisma.ScheduledEmailGetPayload<{ select: typeof listSelect }>;

function toListItem(r: ListRow): EmailListItem {
  return {
    id: r.id,
    campaignId: r.campaignId,
    recipient: r.recipient,
    subject: r.subject,
    status: r.status,
    scheduledAt: r.scheduledAt.toISOString(),
    sentAt: r.sentAt?.toISOString() ?? null,
    retryCount: r.retryCount,
    rescheduleCount: r.rescheduleCount,
    errorMessage: r.errorMessage,
    previewUrl: r.previewUrl,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    sender: r.senderAccount,
  };
}

export async function listEmails(
  userId: string,
  view: EmailListView,
  q: ListQuery,
): Promise<Paginated<EmailListItem>> {
  const where: Prisma.ScheduledEmailWhereInput = {
    userId, // ownership: always part of the filter
    status: { in: VIEW_STATUSES[view] },
    ...(q.campaignId ? { campaignId: q.campaignId } : {}),
    ...(q.senderAccountId ? { senderAccountId: q.senderAccountId } : {}),
  };
  const sortBy = q.sortBy ?? VIEW_DEFAULT_SORT[view].sortBy;
  const order = q.order ?? VIEW_DEFAULT_SORT[view].order;

  const [total, rows] = await prisma.$transaction([
    prisma.scheduledEmail.count({ where }),
    prisma.scheduledEmail.findMany({
      where,
      select: listSelect,
      // id as tie-breaker keeps pages stable when many rows share a timestamp.
      orderBy: [{ [sortBy]: order }, { id: 'asc' }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
  ]);

  return {
    items: rows.map(toListItem),
    page: q.page,
    pageSize: q.pageSize,
    total,
    totalPages: Math.ceil(total / q.pageSize),
  };
}

export async function getEmailDetail(userId: string, emailId: string): Promise<EmailDetail> {
  const row = await prisma.scheduledEmail.findFirst({
    where: { id: emailId, userId }, // someone else's email → 404, same as missing
    select: {
      ...listSelect,
      body: true,
      providerMessageId: true,
      campaign: {
        select: {
          id: true,
          status: true,
          totalRecipients: true,
          hourlyLimit: true,
          delayBetweenMs: true,
          startAt: true,
        },
      },
    },
  });
  if (!row) throw new AppError(404, 'NOT_FOUND', 'Email not found');

  return {
    ...toListItem(row),
    body: row.body,
    providerMessageId: row.providerMessageId,
    campaign: {
      id: row.campaign.id,
      status: row.campaign.status,
      totalRecipients: row.campaign.totalRecipients,
      hourlyLimit: row.campaign.hourlyLimit,
      delayBetweenEmailsSeconds: row.campaign.delayBetweenMs / 1000,
      startAt: row.campaign.startAt.toISOString(),
    },
  };
}
