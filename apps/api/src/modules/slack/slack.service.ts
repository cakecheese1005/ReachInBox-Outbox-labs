// Slack integration: OAuth connect/disconnect, status, and message delivery for one user.
//
// OAuth state: Slack requires an HTTPS redirect URL, which in local dev means a tunnel on a
// DIFFERENT host than the API, so our cookies aren't sent with the callback. The state is
// therefore a 256-bit random nonce stored server-side in Redis, mapped to the user who started
// the flow, valid 10 minutes, and consumed with GETDEL (single use). The callback trusts only
// that mapping, never a user id from the URL.
import { randomBytes } from 'node:crypto';
import type { SlackStatusDto } from '@reachinbox/shared';
import { env, slackConfigured, slackRedirectUri } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';
import { decryptSecret, encryptSecret } from '../../lib/crypto.js';
import { createLogger } from '../../lib/logger.js';
import {
  SlackApiError,
  exchangeSlackCode,
  postSlackMessage,
  postSlackWebhook,
  revokeSlackToken,
  type SlackMessage,
} from '../../lib/slack.js';
import { AppError } from '../../middleware/errors.js';

const log = createLogger('slack');

/** chat:write + chat:write.public → post to the chosen public channel without joining it;
 *  incoming-webhook → the installer picks a channel, and we get a fallback URL for it. */
export const SLACK_BOT_SCOPES = ['chat:write', 'chat:write.public', 'incoming-webhook'];

const STATE_TTL_SEC = 600;
const stateKey = (nonce: string) => `slack:oauth-state:${nonce}`;

function assertConfigured(): void {
  if (!slackConfigured) {
    throw new AppError(503, 'SLACK_NOT_CONFIGURED', 'Slack is not configured on this server');
  }
}

// ── Connect ─────────────────────────────────────────────────

export async function createSlackAuthorizeUrl(userId: string): Promise<string> {
  assertConfigured();
  const nonce = randomBytes(32).toString('base64url');
  await redis.set(stateKey(nonce), userId, 'EX', STATE_TTL_SEC);
  const url = new URL(env.SLACK_AUTHORIZE_URL);
  url.searchParams.set('client_id', env.SLACK_CLIENT_ID!);
  url.searchParams.set('scope', SLACK_BOT_SCOPES.join(','));
  url.searchParams.set('redirect_uri', slackRedirectUri);
  url.searchParams.set('state', nonce);
  return url.toString();
}

export type SlackCallbackResult =
  | { ok: true; userId: string; workspaceName: string | null }
  | { ok: false; reason: 'access_denied' | 'invalid_state' | 'oauth_failed' | 'not_configured' };

export async function completeSlackOAuth(query: {
  code?: unknown;
  state?: unknown;
  error?: unknown;
}): Promise<SlackCallbackResult> {
  if (!slackConfigured) return { ok: false, reason: 'not_configured' };

  // Consume the state FIRST (even on error) so it can never be replayed.
  const nonce = typeof query.state === 'string' ? query.state : '';
  const userId =
    nonce && /^[\w-]{20,100}$/.test(nonce) ? await redis.getdel(stateKey(nonce)) : null;

  if (typeof query.error === 'string') return { ok: false, reason: 'access_denied' };
  if (!userId) return { ok: false, reason: 'invalid_state' };
  if (typeof query.code !== 'string' || !query.code) return { ok: false, reason: 'oauth_failed' };

  // The user may have been deleted during the 10-minute window.
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) return { ok: false, reason: 'invalid_state' };

  let result;
  try {
    result = await exchangeSlackCode(query.code, slackRedirectUri);
  } catch (err) {
    log.warn({ err: (err as Error).message, userId }, 'slack oauth exchange failed');
    return { ok: false, reason: 'oauth_failed' };
  }

  const data = {
    workspaceId: result.team.id,
    workspaceName: result.team.name,
    accessTokenEnc: encryptSecret(result.accessToken),
    webhookUrlEnc: result.webhook ? encryptSecret(result.webhook.url) : null,
    botUserId: result.botUserId,
    channelId: result.webhook?.channelId ?? null,
    channelName: result.webhook?.channelName ?? null,
    scopes: result.scopes,
    isConnected: true,
    disconnectedReason: null,
    lastError: null,
  };
  // Reconnect replaces the previous workspace/token for this user (userId is UNIQUE).
  await prisma.slackIntegration.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
  log.info({ userId, workspaceId: result.team.id, channel: data.channelName }, 'slack connected');
  return { ok: true, userId, workspaceName: result.team.name };
}

// ── Status / disconnect ─────────────────────────────────────

export async function getSlackStatus(userId: string): Promise<SlackStatusDto> {
  const row = await prisma.slackIntegration.findUnique({ where: { userId } });
  return {
    configured: slackConfigured,
    connected: Boolean(row?.isConnected),
    workspaceName: row?.workspaceName ?? null,
    channelName: row?.channelName ?? null,
    connectedAt: row?.createdAt.toISOString() ?? null,
    disconnectedReason: row && !row.isConnected ? row.disconnectedReason : null,
    lastNotifiedAt: row?.lastNotifiedAt?.toISOString() ?? null,
    lastError: row?.lastError ?? null,
  };
}

export async function disconnectSlack(userId: string): Promise<void> {
  const row = await prisma.slackIntegration.findUnique({ where: { userId } });
  if (!row) return;
  // Revoke at Slack first (best effort: an already-revoked token is fine), then forget it.
  try {
    await revokeSlackToken(decryptSecret(row.accessTokenEnc));
  } catch (err) {
    log.info({ userId, err: (err as Error).message }, 'slack revoke failed (ignored)');
  }
  await prisma.slackIntegration.delete({ where: { userId } });
  log.info({ userId }, 'slack disconnected');
}

// ── Delivery ────────────────────────────────────────────────

export type DeliveryResult =
  | { delivered: true; via: 'chat.postMessage' | 'webhook' }
  | { delivered: false; reason: 'not_connected' | 'no_channel' };

/**
 * Sends a message to the user's connected channel.
 *  - not connected → { delivered:false } (callers treat it as "nothing to do", no retry)
 *  - auth error (token revoked…) → integration marked disconnected, error rethrown as permanent
 *  - channel error → falls back to the incoming webhook
 *  - retryable error → rethrown so the queue retries with backoff
 */
export async function deliverSlackMessage(
  userId: string,
  message: SlackMessage,
): Promise<DeliveryResult> {
  const row = await prisma.slackIntegration.findUnique({ where: { userId } });
  if (!row || !row.isConnected) return { delivered: false, reason: 'not_connected' };
  if (!row.channelId && !row.webhookUrlEnc) return { delivered: false, reason: 'no_channel' };

  try {
    let via: 'chat.postMessage' | 'webhook';
    try {
      if (!row.channelId)
        throw new SlackApiError('chat.postMessage', 'channel_not_found', 'channel');
      await postSlackMessage(decryptSecret(row.accessTokenEnc), row.channelId, message);
      via = 'chat.postMessage';
    } catch (err) {
      if (!(err instanceof SlackApiError && err.kind === 'channel' && row.webhookUrlEnc)) throw err;
      log.info({ userId, code: err.code }, 'bot cannot post to channel, using incoming webhook');
      await postSlackWebhook(decryptSecret(row.webhookUrlEnc), message);
      via = 'webhook';
    }
    await prisma.slackIntegration.update({
      where: { userId },
      data: { lastNotifiedAt: new Date(), lastError: null },
    });
    return { delivered: true, via };
  } catch (err) {
    const e =
      err instanceof SlackApiError ? err : new SlackApiError('unknown', String(err), 'retryable');
    await prisma.slackIntegration
      .update({
        where: { userId },
        data:
          e.kind === 'auth'
            ? { isConnected: false, disconnectedReason: e.code, lastError: e.message }
            : { lastError: e.message },
      })
      .catch(() => undefined);
    if (e.kind === 'auth')
      log.warn({ userId, code: e.code }, 'slack token no longer valid: marked disconnected');
    throw e;
  }
}

export async function sendSlackTestMessage(userId: string): Promise<DeliveryResult> {
  assertConfigured();
  try {
    const result = await deliverSlackMessage(userId, {
      text: '✅ ReachInbox is connected. Rate-limit alerts for your senders will appear here.',
    });
    if (!result.delivered) {
      throw new AppError(409, 'SLACK_NOT_CONNECTED', 'Connect Slack before sending a test message');
    }
    return result;
  } catch (err) {
    if (err instanceof SlackApiError) {
      throw new AppError(502, 'SLACK_API_ERROR', err.message, { code: err.code, kind: err.kind });
    }
    throw err;
  }
}
