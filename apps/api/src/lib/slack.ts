// Minimal client for the official Slack Web API (no SDK: every request is visible here).
// Base URL is configurable so tests can point it at a local fake; production uses slack.com.
import { env } from '../config/env.js';

/** How the caller should react to a failed Slack call. */
export type SlackErrorKind =
  | 'auth' // token revoked/invalid/missing scope → mark integration disconnected, don't retry
  | 'channel' // bot can't post to the channel → try the incoming webhook
  | 'retryable' // rate limited, Slack outage, network error → retry with backoff
  | 'permanent'; // anything else → record, don't retry

const AUTH_ERRORS = new Set([
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
  'account_inactive',
  'missing_scope',
  'no_permission',
  'team_access_not_granted',
  'ekm_access_denied',
  'org_login_required',
]);
const CHANNEL_ERRORS = new Set(['channel_not_found', 'not_in_channel', 'is_archived']);
const RETRYABLE_ERRORS = new Set([
  'ratelimited',
  'internal_error',
  'fatal_error',
  'service_unavailable',
  'request_timeout',
]);

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
    readonly kind: SlackErrorKind,
    readonly retryAfterSec?: number,
  ) {
    super(`Slack ${method} failed: ${code}`);
    this.name = 'SlackApiError';
  }
}

function classify(code: string): SlackErrorKind {
  if (AUTH_ERRORS.has(code)) return 'auth';
  if (CHANNEL_ERRORS.has(code)) return 'channel';
  if (RETRYABLE_ERRORS.has(code)) return 'retryable';
  return 'permanent';
}

interface SlackOk {
  ok: true;
  [k: string]: unknown;
}

async function request(
  method: string,
  init: { headers: Record<string, string>; body: string },
): Promise<SlackOk> {
  let res: Response;
  try {
    res = await fetch(`${env.SLACK_API_BASE_URL}/${method}`, {
      method: 'POST',
      ...init,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new SlackApiError(method, `network_error: ${(err as Error).message}`, 'retryable');
  }

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after') ?? '30');
    throw new SlackApiError(method, 'ratelimited', 'retryable', retryAfter);
  }
  if (res.status >= 500) throw new SlackApiError(method, `http_${res.status}`, 'retryable');

  const body = (await res.json().catch(() => ({ ok: false, error: 'invalid_json' }))) as
    SlackOk | { ok: false; error?: string };
  if (!body.ok) {
    const code = body.error ?? 'unknown_error';
    throw new SlackApiError(method, code, classify(code));
  }
  return body;
}

/** Web API call with a bot token (JSON body). */
function callWithToken(method: string, token: string, payload: object) {
  return request(method, {
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(payload),
  });
}

// ── OAuth ───────────────────────────────────────────────────

export interface SlackOAuthResult {
  accessToken: string;
  scopes: string;
  botUserId: string | null;
  team: { id: string; name: string | null };
  webhook: { url: string; channelId: string; channelName: string } | null;
}

/** Exchanges the temporary OAuth code (oauth.v2.access). Client secret goes in Basic auth. */
export async function exchangeSlackCode(
  code: string,
  redirectUri: string,
): Promise<SlackOAuthResult> {
  const basic = Buffer.from(`${env.SLACK_CLIENT_ID}:${env.SLACK_CLIENT_SECRET}`).toString('base64');
  const body = await request('oauth.v2.access', {
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ code, redirect_uri: redirectUri }).toString(),
  });

  const team = body.team as { id?: string; name?: string } | undefined;
  const hook = body.incoming_webhook as
    { url?: string; channel?: string; channel_id?: string } | undefined;
  if (typeof body.access_token !== 'string' || !team?.id) {
    throw new SlackApiError('oauth.v2.access', 'missing_token_or_team', 'permanent');
  }
  return {
    accessToken: body.access_token,
    scopes: typeof body.scope === 'string' ? body.scope : '',
    botUserId: typeof body.bot_user_id === 'string' ? body.bot_user_id : null,
    team: { id: team.id, name: team.name ?? null },
    webhook:
      hook?.url && hook.channel_id
        ? {
            url: hook.url,
            channelId: hook.channel_id,
            channelName: hook.channel ?? hook.channel_id,
          }
        : null,
  };
}

/** Best effort: tells Slack to invalidate the token (used on disconnect). */
export async function revokeSlackToken(token: string): Promise<void> {
  await callWithToken('auth.revoke', token, {});
}

// ── Messaging ───────────────────────────────────────────────

export interface SlackMessage {
  /** Plain-text fallback (notifications, screen readers). */
  text: string;
  blocks?: unknown[];
}

export async function postSlackMessage(
  token: string,
  channel: string,
  message: SlackMessage,
): Promise<{ ts: string; channel: string }> {
  const body = await callWithToken('chat.postMessage', token, {
    channel,
    text: message.text,
    blocks: message.blocks,
    unfurl_links: false,
  });
  return { ts: String(body.ts), channel: String(body.channel ?? channel) };
}

/** Incoming webhooks answer with plain text "ok" or an error code, not JSON. */
export async function postSlackWebhook(url: string, message: SlackMessage): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: message.text, blocks: message.blocks }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new SlackApiError('webhook', `network_error: ${(err as Error).message}`, 'retryable');
  }
  if (res.ok) return;
  const code = (await res.text().catch(() => '')).trim() || `http_${res.status}`;
  if (res.status === 429 || res.status >= 500)
    throw new SlackApiError('webhook', code, 'retryable');
  // 403/404/410: webhook removed, channel archived, app uninstalled
  throw new SlackApiError(
    'webhook',
    code,
    res.status === 404 || res.status === 410 ? 'auth' : 'permanent',
  );
}
