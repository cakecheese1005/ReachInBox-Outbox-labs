// Typed wrappers around the backend API. Contracts come from @reachinbox/shared and match
// apps/api/src/modules/*/routes.ts exactly. The ONE exception is search (bottom), whose
// backend endpoint does not exist yet.
import type {
  EmailDetail,
  EmailListItem,
  EmailListView,
  EmailSortField,
  Paginated,
  ScheduleEmailsRequest,
  ScheduleEmailsResponse,
  SenderAccountDto,
} from '@reachinbox/shared';
import { api } from '@/lib/api';

export interface ListParams {
  page: number;
  pageSize: number;
  sortBy?: EmailSortField;
  order?: 'asc' | 'desc';
  senderAccountId?: string;
}

/** GET /api/emails/{scheduled|sent|failed} — scheduled includes PROCESSING rows. */
export async function listEmails(view: EmailListView, params: ListParams, signal?: AbortSignal) {
  const { data } = await api.get<Paginated<EmailListItem>>(`/api/emails/${view}`, {
    params,
    signal,
  });
  return data;
}

/** GET /api/emails/:id — 404 for missing or someone else's email. */
export async function getEmail(id: string, signal?: AbortSignal) {
  const { data } = await api.get<EmailDetail>(`/api/emails/${id}`, { signal });
  return data;
}

/** POST /api/emails/schedule. Same key + same body = replay (200), never a duplicate campaign. */
export async function scheduleEmails(body: ScheduleEmailsRequest, idempotencyKey: string) {
  const { data, status } = await api.post<ScheduleEmailsResponse>('/api/emails/schedule', body, {
    headers: { 'Idempotency-Key': idempotencyKey },
    timeout: 60_000, // large batches insert thousands of rows
  });
  return { data, status };
}

/** GET /api/senders */
export async function listSenders(signal?: AbortSignal) {
  const { data } = await api.get<{ senders: SenderAccountDto[] }>('/api/senders', { signal });
  return data.senders;
}

export interface CreateSenderInput {
  email: string;
  displayName: string;
  hourlyLimit?: number;
  minDelayMs?: number;
}

/** POST /api/senders — uses the server's Ethereal credentials, verified before saving. */
export async function createSender(input: CreateSenderInput) {
  const { data } = await api.post<{ sender: SenderAccountDto }>('/api/senders', input, {
    timeout: 30_000, // SMTP verification round-trip
  });
  return data.sender;
}

// ── Search (UNVERIFIED CONTRACT) ─────────────────────────────
// The Elasticsearch search endpoint is not implemented in the backend yet. This is the
// contract the frontend expects; it mirrors the list endpoints so the same table renders it:
//
//   GET /api/search/emails?q=<text>&status=<scheduled|sent|failed>&senderAccountId=<uuid>
//                          &page=<n>&pageSize=<n>
//   200 → Paginated<EmailListItem>     (matches recipient, subject and body)
//
// Until it exists the API answers 404 NOT_FOUND, which the Search page shows as
// "search unavailable" — it never falls back to fake or client-side results.
export const SEARCH_ENDPOINT = '/api/search/emails';

export interface SearchParams {
  q: string;
  status?: EmailListView;
  senderAccountId?: string;
  page: number;
  pageSize: number;
}

export async function searchEmails(params: SearchParams, signal?: AbortSignal) {
  const { data } = await api.get<Paginated<EmailListItem>>(SEARCH_ENDPOINT, { params, signal });
  return data;
}
