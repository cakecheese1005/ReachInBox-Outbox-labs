// Email scheduling API contracts shared by the API and web app.

export type EmailStatus = 'SCHEDULED' | 'PROCESSING' | 'SENT' | 'FAILED';
export type CampaignStatus = 'SCHEDULED' | 'RUNNING' | 'COMPLETED' | 'CANCELLED';

/** POST /api/emails/schedule (send with an `Idempotency-Key` header). */
export interface ScheduleEmailsRequest {
  senderAccountId: string;
  subject: string;
  body: string;
  recipients: string[];
  /** ISO 8601 with timezone, e.g. 2026-11-02T10:00:00Z. Past times mean "as soon as possible". */
  startAt: string;
  delayBetweenEmailsSeconds: number;
  hourlyLimit: number;
}

export interface CampaignSummary {
  id: string;
  status: CampaignStatus;
  senderAccountId: string;
  subject: string;
  startAt: string;
  delayBetweenEmailsSeconds: number;
  hourlyLimit: number;
  totalRecipients: number;
  createdAt: string;
}

export interface ScheduleEmailsResponse {
  campaign: CampaignSummary;
  scheduledCount: number;
  duplicatesRemoved: number;
  firstScheduledAt: string | null;
  lastScheduledAt: string | null;
  /** true when this response replays an earlier request with the same Idempotency-Key. */
  replayed: boolean;
}

export interface SenderRef {
  id: string;
  email: string;
  displayName: string;
}

export interface EmailListItem {
  id: string;
  campaignId: string;
  recipient: string;
  subject: string;
  status: EmailStatus;
  scheduledAt: string;
  sentAt: string | null;
  retryCount: number;
  rescheduleCount: number;
  errorMessage: string | null;
  previewUrl: string | null;
  createdAt: string;
  updatedAt: string;
  sender: SenderRef;
}

export interface EmailDetail extends EmailListItem {
  body: string;
  providerMessageId: string | null;
  campaign: {
    id: string;
    status: CampaignStatus;
    totalRecipients: number;
    hourlyLimit: number;
    delayBetweenEmailsSeconds: number;
    startAt: string;
  };
}

export interface Paginated<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export const EMAIL_LIST_VIEWS = ['scheduled', 'sent', 'failed'] as const;
export type EmailListView = (typeof EMAIL_LIST_VIEWS)[number];

export const EMAIL_SORT_FIELDS = [
  'scheduledAt',
  'sentAt',
  'createdAt',
  'updatedAt',
  'recipient',
] as const;
export type EmailSortField = (typeof EMAIL_SORT_FIELDS)[number];

export interface SenderAccountDto {
  id: string;
  email: string;
  displayName: string;
  hourlyLimit: number;
  minDelayMs: number;
  /** What the worker actually enforces: min(hourlyLimit, MAX_EMAILS_PER_HOUR_PER_SENDER). */
  effectiveHourlyLimit: number;
  /** max(minDelayMs, MIN_DELAY_BETWEEN_EMAILS_SECONDS × 1000). */
  effectiveMinDelayMs: number;
  isActive: boolean;
  createdAt: string;
}

/** GET /api/integrations/slack — never contains tokens. */
export interface SlackStatusDto {
  /** Server has SLACK_CLIENT_ID/SECRET. */
  configured: boolean;
  connected: boolean;
  workspaceName: string | null;
  channelName: string | null;
  connectedAt: string | null;
  /** Set when Slack revoked the token; the user must reconnect. */
  disconnectedReason: string | null;
  lastNotifiedAt: string | null;
  lastError: string | null;
}

export const SLACK_CALLBACK_ERRORS = {
  access_denied: 'Slack connection was cancelled.',
  invalid_state: 'The Slack connection link expired or was already used. Please try again.',
  oauth_failed: 'Slack rejected the connection. Please try again.',
  not_configured: 'Slack is not configured on the server.',
} as const;
