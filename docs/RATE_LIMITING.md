# Throttling, rate limiting and Slack alerts

How the worker keeps every sender under its hourly limit and minimum gap, what happens to
emails over the limit, and how that turns into exactly one Slack message.

## Contents

1. [Configuration](#configuration)
2. [Per-sender vs global throttling](#per-sender-vs-global-throttling)
3. [The algorithm: slot reservation](#the-algorithm-slot-reservation)
4. [Window semantics: fixed window, and the trade-offs](#window-semantics-fixed-window-and-the-trade-offs)
5. [Worked example: 105 emails, limit 100 per hour](#worked-example-105-emails-limit-100-per-hour)
6. [Slack integration](#slack-integration)
7. [Failure handling](#failure-handling)
8. [Setup: Slack app and HTTPS tunnel](#setup-slack-app-and-https-tunnel)
9. [Manual verification](#manual-verification)
10. [Tests](#tests)

---

## Configuration

| Variable                           | Default | Meaning                                                                                   |
| ---------------------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `WORKER_CONCURRENCY`               | 5       | Jobs one worker process runs in parallel                                                  |
| `MAX_EMAILS_PER_HOUR_PER_SENDER`   | 100     | Hourly cap per sender, and the default for new senders                                    |
| `MIN_DELAY_BETWEEN_EMAILS_SECONDS` | 2       | Minimum gap between two sends from the same sender, and the default for new senders       |
| `RATE_LIMIT_WINDOW_MS`             | 3600000 | Window length. Keep it at 1 h; set it to e.g. 60000 **only to demo** the limit in minutes |
| `SLACK_NOTIFY_DEBOUNCE_MS`         | 15000   | How long to collect a burst of deferrals before posting one alert                         |
| `SLACK_NOTIFY_RETRY_BACKOFF_MS`    | 5000    | Retry backoff base for Slack outages and 429s                                             |

A sender can be **stricter, never looser** than the env values:

```
effective hourly limit = min(sender.hourlyLimit, MAX_EMAILS_PER_HOUR_PER_SENDER)
effective gap          = max(sender.minDelayMs, MIN_DELAY_BETWEEN_EMAILS_SECONDS × 1000)
```

`GET /api/senders` returns both the configured and the effective values. All of these are env
values: changing them needs a restart, not a code change.

**Concurrency vs throttling.** `WORKER_CONCURRENCY` is how many emails a worker process
handles at once _across all senders_. The per-sender gap and limit still apply on top of it,
so with a 2 s gap one sender sends at most 0.5 emails/s however high the concurrency is.
Concurrency is what lets 20 different senders send at the same time. Each sender's SMTP
connection pool is capped at 2 connections, which bounds per-sender parallelism even with no gap.

## Per-sender vs global throttling

|                          | **Per-sender** (implemented)                                                                                         | **Global**                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Limits                   | Each mailbox separately: `outreach@` and `sales@` each get 100/h                                                     | The whole system: e.g. 500/h total, whoever is sending                  |
| Protects                 | Each sender's reputation and the provider's per-mailbox caps (Gmail, Outlook, SES identities all limit _per sender_) | Shared infrastructure: one SMTP relay, an IP's reputation, a paid quota |
| Fairness                 | One busy sender can't slow anyone else down                                                                          | One big campaign can starve every other user                            |
| Where it lives           | Redis keys per sender (`rl:{senderId}:…`)                                                                            | One shared counter; BullMQ's built-in `limiter` does this per queue     |
| Why not BullMQ's limiter | It throttles the **whole queue**: when one sender is limited, every sender's jobs pause                              | –                                                                       |

Cold outreach is limited by the receiving side per sending mailbox, so the limit has to follow
the sender. A global cap could be added later as a second gate in the same Lua call; it isn't
needed here.

## The algorithm: slot reservation

Every send needs a **slot**: a moment in time that is

1. **≥ now**,
2. **≥ the sender's previous slot + gap** (minimum delay), and
3. **in a window whose counter is below the limit** (hourly limit).

`queue/rate-limiter.ts` runs one Lua script per job that **finds the earliest such slot and
claims it atomically**:

```
reserved slot for this email?  ── yes, and it's due ──▶ GRANT (already counted)
        │ no                    └─ yes, not due yet ──▶ WAIT until that slot
        ▼
slot = max(now, sender.next)
while counter(window(slot)) ≥ limit:  slot = start of next window
INCR counter(window(slot));  sender.next = slot + gap
slot ≤ now ?  GRANT  :  RESERVE slot for this email, DEFER until slot
```

The worker then does one of two things:

- **GRANT:** claim the row and send.
- **DEFER:** a single conditional `UPDATE` sets `scheduledAt = slot` (`rescheduleCount++` when
  the cause was the hourly limit). Then `job.moveToDelayed(slot)` + `DelayedError` make BullMQ
  park the job until exactly that moment.

**Why this is not "throw and retry every few seconds":**

- **No retry loop.** A deferred email is rescheduled **once**, to a slot it now owns. When it
  wakes up it shows its reservation and is let through. There's no polling and no repeated
  rejection.
- **No thundering herd** at 11:00:00. The 5 deferred emails don't all wake up and race for
  slots, because each already holds one.
- **No attempts consumed.** `DelayedError` doesn't count as a failure, so rate limiting can
  never cause `FAILED` (tested with 3 attempts and 7 emails over 3 windows).
- **FIFO per sender.** Slots are handed out in the order emails reach the gate, so ordering is
  kept. A new email for a busy sender queues _behind_ already-reserved ones; it doesn't jump ahead.
- **Atomic across any number of workers.** Redis runs the whole script without interleaving
  other commands. The clock is Redis `TIME`, so workers with skewed clocks still agree.

**Keys** (all share the `{senderId}` hash tag, so in a Redis Cluster they live on one slot):

| Key                                 | Holds                                       | Expires                     |
| ----------------------------------- | ------------------------------------------- | --------------------------- |
| `rl:{sid}:w:<windowStartMs>`        | `INCR` counter for one window               | end of the following window |
| `rl:{sid}:next`                     | earliest time of the next slot              | one window after that slot  |
| `rl:{sid}:res:<emailId>`            | reserved slot for one email                 | one window after the slot   |
| `rl:{sid}:deferred:<windowStartMs>` | emails deferred by the limit in this window | 3 windows                   |

All TTLs are **relative** (`PEXPIRE` / `PX`), computed from the script's own clock, so expiry
never depends on a second clock. An early version used absolute `PXAT`; a test with an injected
clock caught that every key expired the moment it was written.

## Window semantics: fixed window, and the trade-offs

**Fixed windows aligned to UTC clock hours:** `10:00:00.000–10:59:59.999` is one window and
`11:00:00.000` starts a fresh one. The counter key embeds the window start, so the reset is
exact and needs no cleanup job.

| Option                           | Pros                                                                                                                                                                                  | Cons                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Fixed window** (chosen)        | One `INCR` key per hour per sender. "100 per clock hour" is easy to explain and to display. The next eligible time is exact (the next window start), which slot reservation relies on | **Boundary burst:** up to 2×limit within a short span across a boundary (100 at 10:59, 100 at 11:00)                                 |
| Sliding log (ZSET of timestamps) | Exact "≤ 100 in **any** 60 minutes"                                                                                                                                                   | O(limit) memory per sender. Reserving future slots means simulating the log forward, which is much harder to make atomic and explain |
| Sliding-window counter           | Smooths the boundary with two counters                                                                                                                                                | Approximate. Its next-eligible time is fuzzy, which breaks exact reservations                                                        |
| Token bucket / GCRA              | Smooth rate, configurable burst                                                                                                                                                       | Models "x per second with burst", not "100 per hour" as a product limit                                                              |

**How bad is the boundary burst here?** The minimum gap bounds it. With a 2 s gap, a sender
can't send more than 30/min, so 100 + 100 around a boundary takes at least about 6.6 minutes,
not an instant. A test documents this behaviour explicitly
(`rate-limiter.test.ts › documents the fixed-window trade-off`).

**Counting rule:** a slot counts when it's **granted or reserved**, not when SMTP finishes. An
email that is granted and then hits a transient SMTP error has used its slot; its retry takes
a new one. Counting attempts rather than successful deliveries is the conservative choice for
provider limits.

## Worked example: 105 emails, limit 100 per hour

**Setup:**

- Sender `outreach@acme.io`, `MAX_EMAILS_PER_HOUR_PER_SENDER=100`, gap 0 (to keep the
  numbers simple).
- Slack connected to `#alerts`; `SLACK_NOTIFY_DEBOUNCE_MS=15000`.
- At **10:20:00 UTC** the user schedules 105 emails with `startAt` now and
  `delayBetweenEmailsSeconds: 0`.

| Time           | What happens                                                                                                                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 10:20:00.000   | API: 1 transaction creates 1 campaign + 105 `ScheduledEmail` rows (`SCHEDULED`). Then 105 BullMQ jobs, `jobId = row id`, delay 0                                                                                                                                                                                                |
| 10:20:00.0xx   | Workers pick up jobs (`WORKER_CONCURRENCY` at a time per process). Each job: load row → status `SCHEDULED` → **Lua gate**                                                                                                                                                                                                       |
| emails 1–100   | Window `10:00` counter goes 1 → 100. Each is **granted** → claimed `PROCESSING` → SMTP → `SENT`                                                                                                                                                                                                                                 |
| email 101      | Counter for `10:00` is 100 = limit, so the script skips to window `11:00` and **reserves 11:00:00.000** (counter `11:00` = 1). Deferred counter for `10:00` = 1. Worker: `scheduledAt = 11:00:00`, `rescheduleCount = 1`, `moveToDelayed(11:00:00)`. It also adds the alert job `rate-limit-<sender>-<10:00>` with a 15 s delay |
| emails 102–105 | Same: each reserves an `11:00` slot (counter `11:00` = 2…5, deferred = 2…5). Each tries to add the **same** alert `jobId`, and BullMQ ignores the duplicates                                                                                                                                                                    |
| 10:20:15       | The alert job runs. It reads deferred = **5** and posts **one** `chat.postMessage` (below)                                                                                                                                                                                                                                      |
| 10:20 → 10:59  | Nothing runs for those 5 emails: they are delayed jobs in Redis. Dashboard "Scheduled" tab shows them at 11:00:00                                                                                                                                                                                                               |
| 11:00:00.000   | BullMQ releases the 5 jobs. Each shows its **reservation**, is granted without competing, and is sent. Campaign → `COMPLETED`                                                                                                                                                                                                   |
| Result         | 100 sent in the 10:00 window, 5 sent at 11:00, 0 failed, 0 dropped, 0 duplicates, 1 Slack message                                                                                                                                                                                                                               |

The Slack message:

```
⏸️ Sending limit reached
Sender                     Limit
Outreach Team              100 emails per hour
outreach@acme.io
Deferred emails            Next eligible window
5                          2026-11-02 11:00:00Z
Window 10:00:00Z – 11:00:00Z. Deferred emails are rescheduled automatically (not dropped).
```

With the default 2 s gap the numbers change only in the details:

- The first 100 take about 200 s.
- The 5 deferred emails get **11:00:00, 11:00:02, 11:00:04, 11:00:06, 11:00:08**, because the
  gap also applies to reserved slots.

**This exact scenario runs as a test** with the window scaled to 4 s (`rate-limit.test.ts ›
105 emails, limit 100 per window`). It ran again live with the built API and **two separate
worker processes** sharing one sender, using a 10 s window. Result: 100 sent in window W; 5
deferred to exactly W + 10 s (3 by one worker, 2 by the other) and sent there; 1 Slack message
saying "5 email(s) deferred"; 105 unique deliveries.

**Two notes on the example:**

- **Why `hourlyLimit` in the request didn't spread them.** The request's `hourlyLimit` shapes the
  _planned_ schedule of one campaign (Phase 3). The per-sender gate enforces the sender's real
  limit across **all** campaigns at send time. In the example the campaign asked for more
  than the sender allows, so the gate deferred the overflow.
- **If the campaign had asked for 100/h:** the planner would already have scheduled email 101+
  at `startAt + 1h`, and the gate would just confirm it.

## Slack integration

### OAuth flow

```
Dashboard              API                         Redis                  Slack
   │ Connect Slack      │                            │                      │
   │── POST /api/integrations/slack/connect ────────▶│                      │
   │                    │ nonce (256-bit) → userId ──▶ SET EX 600           │
   │◀── { authorizeUrl } (client_id, scopes, redirect_uri, state=nonce) ───│
   │── browser goes to slack.com/oauth/v2/authorize ───────────────────────▶│
   │                       user picks a channel, approves                   │
   │◀── 302 https://<tunnel>/auth/slack/callback?code&state ────────────────│
   │── GET callback ───▶│ GETDEL nonce → userId (single use)                │
   │                    │── oauth.v2.access (Basic auth: id:secret) ───────▶│
   │                    │◀── bot token, team, incoming_webhook{channel, url} ─│
   │                    │ AES-256-GCM encrypt token + webhook URL, upsert per user
   │◀── 302 WEB/dashboard?slack=connected ─│                                │
```

- **State validation without cookies.** Slack only accepts **HTTPS** redirect URLs, so locally
  the callback arrives through a tunnel, on a different host than the API, and our cookies
  aren't sent. The `state` is therefore a server-side nonce:
  - random 256 bits
  - mapped in Redis to the user who clicked Connect
  - valid 10 minutes
  - consumed with `GETDEL`, so a replay fails

  The callback never takes a user id from the URL.

- **Residual risk.** An attacker who lures a victim into approving the _attacker's_ Connect link
  within 10 minutes would link the victim's workspace to the attacker's account. The only effect
  is that the attacker's own rate-limit alerts get posted into the victim's channel. The
  dashboard shows the connected workspace name.
- **Scopes:**
  - `chat:write`
  - `chat:write.public`: post to the chosen public channel without joining it
  - `incoming-webhook`: the installer picks the channel, and we get a fallback webhook URL
- **Tokens never leave the server.** Bot token and webhook URL are encrypted at rest.
  `GET /api/integrations/slack` returns only workspace, channel, timestamps and errors; a test
  asserts the response contains no `xoxb`, `token` or `webhook`.
- **Disconnect** calls `auth.revoke` (best effort), then deletes the row. **Reconnect** upserts per
  user and clears any `disconnectedReason`.

Endpoints: `GET /api/integrations/slack` · `POST …/connect` · `POST …/test` · `DELETE …` · `GET /auth/slack/callback`.

### Alerts and de-duplication

- **Separate queue.** Alerts run on their own BullMQ queue (`NOTIFICATION_QUEUE_NAME`), so Slack
  being slow or down can never delay or fail an email.
- **Layer 1, deterministic job id.** `jobId = rate-limit-<senderId>-<windowStart>`. One
  rate-limit event = one sender × one window. Hundreds of deferrals add the same id, and BullMQ
  keeps one (tested: 500 concurrent adds → 1 job). The finished job is retained for 3 windows,
  so late deferrals in that window still collide with it.
- **Layer 2, debounce.** The job runs `SLACK_NOTIFY_DEBOUNCE_MS` after the first deferral and reads
  the deferral counter then, so one message reports the whole burst ("19 email(s) deferred").
- **Layer 3, sent marker.** `slack:alert-sent:<sender>:<window>` is set after a successful post. A
  re-run of the same event (e.g. its job was removed and re-added) is skipped.
- **Result:** at most **one Slack message per sender per window**.

## Failure handling

| Situation                                                                                         | Behaviour                                                                                                                                             |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack not configured or not connected                                                             | Alert job completes as `skipped: not_connected`. No HTTP calls, no retries. Emails unaffected                                                         |
| Token revoked / invalid (`token_revoked`, `invalid_auth`, `account_inactive`, `missing_scope`, …) | Integration marked `isConnected=false`, `disconnectedReason=<code>`. Alert not retried. Later alerts are skipped. Dashboard shows **Reconnect Slack** |
| Bot can't post (`not_in_channel`, `channel_not_found`, `is_archived`)                             | Falls back to the incoming-webhook URL for the chosen channel                                                                                         |
| Slack outage (HTTP 5xx, network) or `429`                                                         | Retried by BullMQ with exponential backoff (6 attempts)                                                                                               |
| Other API errors (`invalid_blocks`, …)                                                            | Recorded in `lastError` (shown on dashboard); not retried                                                                                             |
| OAuth: user cancels / bad code / expired or replayed state                                        | Redirect to `/dashboard?slack=error&reason=access_denied\|oauth_failed\|invalid_state`; nothing stored                                                |
| Redis loses the rate-limit keys                                                                   | Counters and reservations reset. Reconciliation re-enqueues jobs at their DB `scheduledAt`. That window may send more than the limit once             |
| A reserved email's job is lost                                                                    | Its slot stays counted (a wasted slot, never an extra send). Reconciliation re-enqueues it at its `scheduledAt` and the reservation is honoured       |
| Crash between reserving and the DB update                                                         | The job is re-run, finds its reservation (`WAIT`), and the DB update happens then                                                                     |

## Setup: Slack app and HTTPS tunnel

1. **Create the app.** Go to <https://api.slack.com/apps> → **Create New App** → _From scratch_ →
   pick a dev workspace.
2. **Tunnel.** Slack requires HTTPS redirect URLs, so expose the local API:
   ```bash
   cloudflared tunnel --url http://localhost:4000      # or: ngrok http 4000
   # → https://<random>.trycloudflare.com
   ```
3. **OAuth & Permissions.**
   - Redirect URL: `https://<random>.trycloudflare.com/auth/slack/callback`
   - Bot Token Scopes: `chat:write`, `chat:write.public`, `incoming-webhook`
4. **Credentials.** In **Basic Information**, copy the Client ID and Client Secret into `.env`:
   ```
   SLACK_CLIENT_ID=...
   SLACK_CLIENT_SECRET=...
   SLACK_REDIRECT_URI=https://<random>.trycloudflare.com/auth/slack/callback
   ```
5. **Connect.** Restart API and worker. On the dashboard click **Connect Slack**, choose a
   channel, then approve. You return to `/dashboard?slack=connected`. Click **Send test message**.

Only the callback goes through the tunnel. The app itself stays on `http://localhost:5173`,
and the callback doesn't need cookies.

## Manual verification

To watch the full cycle in minutes rather than an hour, set these in `.env` **for the demo only**:

```
RATE_LIMIT_WINDOW_MS=60000
SLACK_NOTIFY_DEBOUNCE_MS=5000
```

Restart API and worker, then in the browser console on the dashboard (the helper is from
[SCHEDULING.md](SCHEDULING.md#manual-verification-guide)):

```js
// sender limited to 5 per window, 1 s gap
const { body: s } = await api('/api/senders', {
  method: 'POST',
  body: JSON.stringify({
    email: 'demo@example.com',
    displayName: 'Demo',
    hourlyLimit: 5,
    minDelayMs: 1000,
  }),
});
await api('/api/emails/schedule', {
  method: 'POST',
  headers: { 'Idempotency-Key': crypto.randomUUID() },
  body: JSON.stringify({
    senderAccountId: s.sender.id,
    subject: 'Throttle demo',
    body: 'Hi',
    recipients: Array.from({ length: 8 }, (_, i) => `t${i}@example.com`),
    startAt: new Date().toISOString(),
    delayBetweenEmailsSeconds: 0,
    hourlyLimit: 1000,
  }),
});
```

| Check       | Expected                                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------------------- |
| Sends 1–5   | ~1 s apart (min gap)                                                                                              |
| Emails 6–8  | `/api/emails/scheduled` shows `rescheduleCount: 1` and `scheduledAt` = next minute start, +1 s, +2 s              |
| Slack       | One message ~5 s later: "5 emails per 60-second window. 3 email(s) deferred"                                      |
| Next minute | 6–8 are sent; nothing `FAILED`                                                                                    |
| Worker log  | `hourly limit reached: email rescheduled` × 3, no retries                                                         |
| Revoke      | Remove the app from the workspace and trigger the limit again → dashboard shows "Reconnect Slack (token_revoked)" |
| Redis       | `docker compose exec redis redis-cli --scan --pattern 'rl:*'` shows the window counter, `next`, reservations      |

Put `RATE_LIMIT_WINDOW_MS` back to `3600000` afterwards.

## Tests

| File                                                                                    | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queue/rate-limiter.test.ts` (real Redis, injected clock)                               | Limit per window; reset at the boundary; TTLs; boundary-burst trade-off; skipping several full windows; per-sender isolation; deferral counting; **200 concurrent acquires over 8 separate Redis connections never exceed the limit**; min gap unique and evenly spaced under concurrency; reservations (early wake-up waits, redeemed once, counted once); FIFO; a newcomer queues behind reservations; `effectiveLimits`; Redis `TIME` clock                                                                         |
| `worker/rate-limit.test.ts` (real workers, SMTP, fake Slack HTTP; window scaled to 4 s) | **105 emails / 100 limit**: 5 rescheduled to next window start, delivered there, 1 Slack message with the numbers; **no failures** (7 emails at 3/window with 3 attempts: all sent, `attemptsMade = 1`, ≤ 3 per window); **min gap across two worker instances**; per-sender independence; **dedup** (19 deferrals → 1 message; 500 concurrent adds → 1 job); **missing integration**; **concurrency** (peak in-flight SMTP sends = 2 and 6; default = env)                                                            |
| `modules/slack/slack.test.ts`                                                           | OAuth: authorize URL; auth and same-origin required; callback stores per user with encrypted token; status never exposes tokens; state single-use, unknown or malformed rejected; `access_denied`; bad code; disconnect revokes and deletes; reconnect; revoked → reconnect clears; cross-user isolation; test message. Delivery: message content; second-run skip; not connected; **token revoked → disconnected, no retry**; webhook fallback; **500 + 429 → retried, delivered once**; non-retryable error recorded |

**Mutation check.** Each of these breaks makes at least one test fail:

- off-by-one in the limit compare
- ignoring reservations
- not advancing the min-gap pointer
- ignoring the gate in the worker
- replacing reschedule with throw-and-retry
- a non-deterministic alert job id
- retrying auth errors
