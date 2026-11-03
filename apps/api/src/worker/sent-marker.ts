// Write-ahead "SMTP accepted this message" marker in Redis.
//
// The dangerous window is: SMTP accepted the message → we crash, or Postgres is unreachable,
// before the row is marked SENT. Writing a marker to a SECOND store immediately after SMTP
// success means a later attempt can see "this was already sent" and repair the row to SENT
// instead of risking a resend. It narrows the window; it can't close it completely (Redis
// could be down at that same moment), which is why the processing lease below still exists.
import { redis } from '../lib/redis.js';

const key = (emailId: string) => `email:smtp-accepted:${emailId}`;
const TTL_SECONDS = 7 * 24 * 3600;

export interface SentMarker {
  messageId: string;
  previewUrl: string | null;
  acceptedAt: string;
}

export async function writeSentMarker(emailId: string, marker: SentMarker): Promise<boolean> {
  try {
    await redis.set(key(emailId), JSON.stringify(marker), 'EX', TTL_SECONDS);
    return true;
  } catch {
    return false; // best effort: never let marker failure turn a successful send into a retry
  }
}

export async function readSentMarker(emailId: string): Promise<SentMarker | null> {
  const raw = await redis.get(key(emailId));
  return raw ? (JSON.parse(raw) as SentMarker) : null;
}

export async function deleteSentMarker(emailId: string): Promise<void> {
  await redis.del(key(emailId)).catch(() => undefined);
}
