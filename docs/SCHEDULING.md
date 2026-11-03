# Scheduling engine

How emails are scheduled, sent, retried and kept consistent across PostgreSQL and Redis.

## Contents

1. [Responsibilities](#responsibilities)
2. [Request path](#request-path)
3. [Email state machine](#email-state-machine)
4. [Worker pipeline](#worker-pipeline)
5. [Retries and error classification](#retries-and-error-classification)
6. [Failure scenarios](#failure-scenarios)
7. [Exactly-once delivery: what we guarantee and what we don't](#exactly-once-delivery-what-we-guarantee-and-what-we-dont)
8. [API reference](#api-reference)
9. [Configuration](#configuration)
10. [Ethereal setup](#ethereal-setup)
11. [Manual verification guide](#manual-verification-guide)
12. [Test coverage](#test-coverage)

---

## Responsibilities

| Store          | Owns                                                         | If it's lost                            |
| -------------- | ------------------------------------------------------------ | --------------------------------------- |
| **PostgreSQL** | Source of truth: every email, its status, timestamps, errors | Data loss (back it up)                  |
| **Redis**      | Execution: one delayed BullMQ job per pending email (AOF on) | Rebuilt from Postgres by reconciliation |

A BullMQ job carries **only the email id**. When it runs, the worker reads the row and decides
what to do from the row's current state. A job is a wake-up call, not an instruction to send.

No cron, no polling: each email is a BullMQ **delayed job** that Redis releases at its send
time. The only extra checks are reconciliation runs, and these are triggered by events
(process start, Redis reconnect), never by a timer.

## Request path

`POST /api/emails/schedule` (`modules/emails/schedule.service.ts`):

1. **Validate** with Zod. Unknown fields are rejected, so a smuggled `userId` gets a 400. Recipients
   are trimmed, lowercased, de-duplicated.
2. **Idempotency lookup** on `(userId, Idempotency-Key)`. On a hit with the same payload hash,
   the original campaign is replayed (HTTP 200). On a hit with a different payload, the request
   gets a 409.
3. **Ownership:** the sender must belong to the session's user (404 otherwise) and be active.
4. **Plan send times** (`schedule-plan.ts`):
   `offset(i) = max(i·delay, ⌊i/L⌋·1h + (i mod L)·delay)`.
   Spacing between emails and the hourly limit are both respected in the plan.
5. **One transaction:** the campaign row plus one `ScheduledEmail` row per recipient, inserted in
   chunks of 1000. Row ids are generated in the app, so the job ids are known without re-reading.
6. **After commit:** `addBulk` adds one delayed job per row, with `jobId = row.id` and
   `delay = scheduledAt − now`, in chunks of 500.

**Why DB first, queue second.** If jobs were enqueued first, a job could fire for a row that
isn't committed yet, or for a transaction that rolled back. With DB first, the only possible
inconsistency is a committed row without a job. That case is detectable and is repaired by
replay and reconciliation (below).

**1000 recipients:** 1000 rows plus 1000 independent jobs, never one job looping over
recipients. Each email retries, fails and gets rate-limited on its own.

## Email state machine

```
            claim (conditional UPDATE)            SMTP accepted
SCHEDULED ─────────────────────────────▶ PROCESSING ─────────────▶ SENT
    ▲                                        │
    │   transient error, attempts left       │
    └────────────────────────────────────────┤
                                             ├─ permanent error / attempts exhausted ─▶ FAILED
                                             └─ outcome unknown (see below) ─────────▶ FAILED
```

Every transition is a **conditional update**: `UPDATE … WHERE id = ? AND status = <expected>`.
If the row isn't in the expected state, zero rows change and the worker backs off. Two workers
therefore can't both claim one email, and a stale job can never touch a `SENT` row.

Supporting columns:

| Column                                      | Set when                          | Used for                                          |
| ------------------------------------------- | --------------------------------- | ------------------------------------------------- |
| `lockedAt`                                  | claimed (→ PROCESSING)            | Processing lease: is another worker on it?        |
| `sendAttemptAt`                             | just **before** the SMTP hand-off | Crash recovery: was the message ever transmitted? |
| `retryCount`                                | each failed SMTP attempt          | Visibility                                        |
| `sentAt`, `providerMessageId`, `previewUrl` | SENT                              | Dashboard and Ethereal preview link               |

Campaign status is derived from its emails: `SCHEDULED → RUNNING → COMPLETED`. The completion
check is a single `UPDATE … WHERE NOT EXISTS (pending emails)`, so concurrent workers can't race it.

## Worker pipeline

`worker/email.processor.ts`, per job:

1. **Load the row.** Missing → drop. `SENT` or `FAILED` → skip without sending.
   `PROCESSING` → a previous run was interrupted, so run crash recovery (below).
2. **Due?** If the row's `scheduledAt` is in the future (e.g. it was rescheduled), the job is
   moved back to delayed (`moveToDelayed` + `DelayedError`), so the row's time wins over the job's.
3. **Sender active?** If not, the email is marked `FAILED`.
4. **Per-sender throttle gate** (atomic Lua in Redis): hourly limit + minimum gap. If there's no slot
   now, the email is rescheduled to its reserved slot (`scheduledAt` updated, job delayed), and
   it stays `SCHEDULED`. See [RATE_LIMITING.md](RATE_LIMITING.md).
5. **Claim** `SCHEDULED → PROCESSING` with a conditional update. If 0 rows changed, someone
   else has it, so skip.
6. **Write `sendAttemptAt`**, then send through Nodemailer. The Message-ID is deterministic
   (`<idempotencyKey@reachinbox.local>`).
7. On success:
   1. Write a **"SMTP accepted" marker to Redis** (`email:smtp-accepted:<id>`, 7-day TTL).
   2. Mark the row `SENT` (the DB write is retried up to 4 times).
   3. Delete the marker.

**Concurrency:** `WORKER_CONCURRENCY` jobs per process. Run more worker processes to scale out;
the conditional claim keeps it safe.

**Graceful shutdown (SIGTERM/SIGINT):** `worker.close()` stops taking new jobs and **waits for
in-flight sends** to finish. After that, the SMTP pools, queue, Postgres, Redis and Elasticsearch
are closed in that order. `SHUTDOWN_TIMEOUT_MS` (30 s) is the hard stop.

## Retries and error classification

`lib/smtp.ts → classifySmtpError`:

| Class         | Examples                                                                             | Action                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| **transient** | 4xx replies (421, 451, 452); connection refused or timeout before the body was sent  | Row back to `SCHEDULED`, `retryCount++`, BullMQ retries with **exponential backoff** (`EMAIL_JOB_BACKOFF_MS` × 2ⁿ) |
| **permanent** | 5xx replies (550 bad mailbox, 535 auth); `EAUTH`, `EENVELOPE`                        | `FAILED` immediately, `UnrecoverableError` (no retries)                                                            |
| **ambiguous** | Connection lost **after the message body was sent**, before the server's final reply | `FAILED` "outcome unknown", not retried                                                                            |

When the attempts run out (`EMAIL_JOB_ATTEMPTS`), the email becomes `FAILED` with "Gave up
after N attempts". The `failed` event on the worker is a backstop: if BullMQ itself fails a job
without running our code (repeated stalls), the row is still moved out of the pending states.

## Failure scenarios

### The API restarts

- **Nothing scheduled is lost.** Rows are in Postgres and jobs are in Redis. The API holds no
  scheduling state in memory.
- **In-flight HTTP requests finish** before the process exits, because graceful shutdown closes
  the HTTP server first.
- **If the API crashed after committing the rows but before enqueueing**, the rows have no jobs.
  Two things repair this:
  - On startup, the API runs **reconciliation**, which finds pending rows without a live job
    and enqueues them.
  - The client's retry with the same `Idempotency-Key` replays the campaign and re-enqueues its
    pending emails.

  Re-enqueueing is a no-op for jobs that already exist, because `jobId = email id`.

### The worker restarts

- **Delayed and waiting jobs stay in Redis**, so nothing depends on the worker being up. When it
  comes back, due jobs run immediately and future jobs run at their time.
- **A graceful restart (SIGTERM)** finishes the in-flight sends first.
- **On startup, the worker also runs reconciliation.**
- **A crash (kill -9, OOM)** is the next scenario.

### A worker crashes during processing

BullMQ's lock on the active job expires (`lockDuration`, 30 s). Stall detection then hands the
job to a live worker; with `maxStalledCount: 1`, a second stall fails the job. The new run
finds the row in `PROCESSING` and decides from the row:

| Row state found                            | Meaning                                                | Action                                          |
| ------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------- |
| "SMTP accepted" marker exists in Redis     | Sent; crashed before saving `SENT`                     | **Repair to `SENT`** from the marker, no resend |
| `lockedAt` younger than `SENDING_LEASE_MS` | Another worker may still be on it                      | Re-check when the lease expires                 |
| `sendAttemptAt` is NULL                    | Crashed before the SMTP hand-off, nothing went out     | **Send now** (safe)                             |
| `sendAttemptAt` is set, no marker          | Crashed during or after the hand-off: may be delivered | **`FAILED` "outcome unknown"**, not resent      |

Verified live: `kill -9` while the SMTP server held the reply. The server had received the
message, and the row was marked "outcome unknown" instead of being sent a second time.

### Redis restarts

- **Clean restart:** with `appendonly yes` and `appendfsync everysec`, the delayed jobs reload
  from disk. BullMQ clients reconnect on their own.
- **Up to about 1 s of acknowledged writes can be lost** in a hard crash (the `everysec` trade-off).
- **Redis wiped:** reconciliation re-adds a job for every `SCHEDULED`/`PROCESSING` row, with its
  delay rebuilt from `scheduledAt`. It runs when:
  - the worker starts,
  - the API starts,
  - the worker's Redis connection becomes ready again after a disconnect (event-driven).
- **What Redis loss can cost:** the write-ahead "SMTP accepted" markers. That only matters if a
  crash in the same window also lost the `SENT` write. In that case the row ends up as
  "outcome unknown", not as a duplicate.

### A job is retried

The retry runs the same pipeline from step 1. The row went back to `SCHEDULED` on the transient
failure, so the conditional claim succeeds again. A retry can't send an email that's already
`SENT`, and a retry for a permanent failure never happens, because `UnrecoverableError` stops it.

### The same scheduling request is submitted twice

| Situation                                               | Result                                                                                                 |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Same `Idempotency-Key` and same body, sequentially      | 200 replay: same campaign id, no new rows or jobs                                                      |
| Same key and same body, **concurrently** (double-click) | Unique index `(userId, idempotencyKey)` lets one transaction commit; the others catch P2002 and replay |
| Same key, different body                                | 409 `IDEMPOTENCY_KEY_REUSED`                                                                           |
| A different key                                         | A new campaign. Different keys mean the user meant to send again                                       |
| The same recipient twice in one request                 | De-duplicated; `UNIQUE(idempotencyKey)` on `sha256(campaignId:recipient)` enforces it in the DB        |
| The same email enqueued twice                           | One job (`jobId = email id`)                                                                           |
| A job runs for an email that's already `SENT`           | Skipped (`already_sent`); the DB check runs before every send                                          |

## Exactly-once delivery: what we guarantee and what we don't

**Exactly-once delivery over SMTP is not achievable.** SMTP has no idempotency key and no
transaction that spans "server accepted" and "our database recorded it". There's always a moment
where the remote server has the message and we don't know it yet. A crash, a network drop or a
DB outage in that moment leaves only two options:

- **Retry:** at-least-once delivery, with a risk of duplicates.
- **Don't retry:** at-most-once delivery, with a risk that a delivered email gets reported as failed.

**This system chooses at-most-once for that window**, because a duplicate email to a prospect
is worse than one flagged for review. It also makes the window as small and as rare as
practical:

1. **Conditional claim plus status check before every send.** Stale or duplicate jobs can't resend.
2. **Deterministic job ids.** Duplicate enqueues collapse.
3. **`sendAttemptAt` written before the hand-off.** A crash _before_ SMTP is distinguished from
   one _after_, so the first case is retried safely.
4. **Write-ahead "SMTP accepted" marker in a second store (Redis).** If saving `SENT` to Postgres
   fails, the next look at the row repairs it to `SENT` instead of resending.
5. **Retrying the `SENT` write** before giving up on it.
6. **Error classification.** Only failures where the server clearly did _not_ accept the message
   are retried.
7. **Deterministic Message-ID.** In the rare case a duplicate were ever sent, receiving systems
   that de-duplicate by Message-ID would show it once.

**Remaining risk:** the process dies, or Redis and Postgres are both unreachable, in the
milliseconds after the SMTP server accepts the message. The email is then marked `FAILED`
"outcome unknown", with a clear message in the dashboard, even though it may have arrived.
Nothing is ever sent twice by the system's own retry logic.

## API reference

All endpoints need the session cookie; mutating endpoints also need a same-origin `Origin`.

### `POST /api/emails/schedule`

Headers: `Idempotency-Key: <8–128 chars [A-Za-z0-9_-]>` (required; one per form submission).

```json
{
  "senderAccountId": "uuid",
  "subject": "Hello",
  "body": "Hi there",
  "recipients": ["a@example.com", "b@example.com"],
  "startAt": "2026-11-02T10:00:00Z",
  "delayBetweenEmailsSeconds": 2,
  "hourlyLimit": 100
}
```

| Field                       | Rule                                                                    |
| --------------------------- | ----------------------------------------------------------------------- |
| `startAt`                   | ISO 8601 **with timezone**; ≤ 1 year ahead; past = send ASAP            |
| `recipients`                | 1 – `MAX_RECIPIENTS_PER_REQUEST`, valid emails, deduped                 |
| `delayBetweenEmailsSeconds` | integer 0–3600                                                          |
| `hourlyLimit`               | integer 1–10000 (planning; Phase 4 enforces it per sender at send time) |

Responses:

- **201** new campaign: `{ campaign, scheduledCount, duplicatesRemoved, firstScheduledAt, lastScheduledAt, replayed: false }`
- **200** replay (`replayed: true`)
- **400** validation
- **404** `SENDER_NOT_FOUND`
- **409** `SENDER_INACTIVE` or `IDEMPOTENCY_KEY_REUSED`
- **503** `QUEUE_UNAVAILABLE`: rows were saved but couldn't be queued; retry with the same key

### Lists

`GET /api/emails/scheduled` · `/sent` · `/failed` (or `GET /api/emails?view=…`)

| Query                           | Default         | Notes                                                       |
| ------------------------------- | --------------- | ----------------------------------------------------------- |
| `page`, `pageSize`              | 1, 20 (max 100) |                                                             |
| `sortBy`                        | per view        | `scheduledAt` `sentAt` `createdAt` `updatedAt` `recipient`  |
| `order`                         | per view        | scheduled: soonest first · sent / failed: most recent first |
| `campaignId`, `senderAccountId` | –               | optional filters                                            |

The scheduled view includes `PROCESSING` rows (still pending from the user's point of view).
Response: `{ items, page, pageSize, total, totalPages }`. Ties are broken by `id`, so pages are
stable. List items omit the body.

### Detail

`GET /api/emails/:id` returns the full email including body, sender and campaign settings.
Another user's email returns **404**, the same as a missing one.

### Senders

| Endpoint                 | Notes                                                                                                                                                                                                      |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/senders`       | Mine only; SMTP credentials are never returned                                                                                                                                                             |
| `POST /api/senders`      | `{ email, displayName, hourlyLimit?, minDelayMs?, smtp? }`. Uses `ETHEREAL_*` unless `smtp` is given; host must be in `SMTP_ALLOWED_HOSTS`; credentials are **verified** before saving; password encrypted |
| `PATCH /api/senders/:id` | `displayName`, `hourlyLimit`, `minDelayMs`, `isActive`                                                                                                                                                     |

## Configuration

| Variable                       | Default             | Purpose                                                                            |
| ------------------------------ | ------------------- | ---------------------------------------------------------------------------------- |
| `WORKER_CONCURRENCY`           | 5                   | Parallel jobs per worker process                                                   |
| `EMAIL_JOB_ATTEMPTS`           | 5                   | SMTP attempts for transient errors                                                 |
| `EMAIL_JOB_BACKOFF_MS`         | 10000               | Backoff base: 10 s, 20 s, 40 s, 80 s                                               |
| `SENDING_LEASE_MS`             | 120000              | Crash recovery waits this long before judging a `PROCESSING` row                   |
| `MAX_RECIPIENTS_PER_REQUEST`   | 5000                |                                                                                    |
| `EMAIL_QUEUE_NAME`             | email-send          |                                                                                    |
| `ETHEREAL_HOST/PORT/USER/PASS` | –                   | Default SMTP credentials for new senders                                           |
| `SMTP_ALLOWED_HOSTS`           | smtp.ethereal.email | Hosts a sender may point at (stops the server being used to reach arbitrary hosts) |
| `SHUTDOWN_TIMEOUT_MS`          | 30000               | Must exceed one SMTP send                                                          |

## Ethereal setup

[Ethereal](https://ethereal.email) is a fake SMTP service from the Nodemailer team. It accepts
mail over real SMTP and never delivers it; every message is viewable in a web inbox.

**Option A: script (recommended)**

```bash
npm run ethereal:create
```

This prints `ETHEREAL_HOST`, `ETHEREAL_PORT`, `ETHEREAL_USER` and `ETHEREAL_PASS`. Paste them into `.env`.

**Option B: website.** Go to <https://ethereal.email/create>, click **Create Ethereal Account**,
and copy the SMTP host, port, username and password.

**Viewing sent mail:**

- Log in at <https://ethereal.email/login> with the same user and password → **Messages**.
- Each sent email also stores a direct `previewUrl` (shown in the API and dashboard).

**Multiple senders:**

- `POST /api/senders` with just `{email, displayName}` reuses the default Ethereal account
  (same mailbox, different From identity).
- For truly separate mailboxes, create another account (`npm run ethereal:create` again) and
  pass it as `smtp: { host, port, user, pass }`.
- Rate limits are tracked per sender either way.

Ethereal accounts are disposable. If one stops working, create a new one.

## Manual verification guide

Prerequisites: `.env` complete (Google + Ethereal), `npm run infra:up`, `npm run db:migrate`,
and the API and worker running in **separate terminals** so each can be restarted on its own:

```bash
npm run dev:api        # terminal 1
npm run dev:worker     # terminal 2
```

Sign in at <http://localhost:5173>. Then, in the browser devtools console on that page (it
sends your session cookie automatically):

```js
const api = (path, opts = {}) =>
  fetch('http://localhost:4000' + path, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...opts.headers },
    ...opts,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

// 1. Create a sender (uses ETHEREAL_* from .env, verified against Ethereal)
const { body: s } = await api('/api/senders', {
  method: 'POST',
  body: JSON.stringify({ email: 'outreach@example.com', displayName: 'Outreach' }),
});
const senderId = s.sender.id;

// 2. Schedule 5 emails starting in 30 s, 5 s apart
const key = crypto.randomUUID();
const payload = JSON.stringify({
  senderAccountId: senderId,
  subject: 'Phase 3 test',
  body: 'Hello from the scheduler',
  recipients: ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com'],
  startAt: new Date(Date.now() + 30_000).toISOString(),
  delayBetweenEmailsSeconds: 5,
  hourlyLimit: 100,
});
const schedule = () =>
  api('/api/emails/schedule', {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: payload,
  });
console.log(await schedule()); // 201
console.log(await schedule()); // 200, replayed: true, same campaign id

// 3. Watch them move from scheduled to sent
setInterval(async () => {
  const [sch, sent] = await Promise.all([api('/api/emails/scheduled'), api('/api/emails/sent')]);
  console.log('scheduled', sch.body.total, 'sent', sent.body.total);
}, 5000);
```

| #   | Check                             | How                                                                                                 | Expected                                                                                                                                                  |
| --- | --------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Jobs exist before any worker runs | Stop the worker, schedule, then `docker compose exec redis redis-cli ZCARD bull:email-send:delayed` | equals the recipient count                                                                                                                                |
| 2   | Delivery                          | Watch the console; open a `previewUrl` from `/api/emails/sent` or Ethereal Messages                 | 5 emails, 5 s apart, each once                                                                                                                            |
| 3   | Double submit                     | Step 2's second call                                                                                | 200 + `replayed: true`, still 5 rows                                                                                                                      |
| 4   | Worker restart                    | Schedule a new batch 60 s out; Ctrl+C the worker; wait past `startAt`; start it again               | Overdue emails go out right away, once                                                                                                                    |
| 5   | Worker crash                      | During a batch: `kill -9 $(pgrep -f "src/worker.ts")`, restart                                      | Pending emails are sent. An email caught mid-send may show `FAILED` "Delivery outcome unknown" (by design) after ~30 s (lock expiry) + `SENDING_LEASE_MS` |
| 6   | API restart                       | Restart terminal 1 while a batch is pending                                                         | Batch is unaffected                                                                                                                                       |
| 7   | Redis restart                     | `docker compose restart redis` while a batch is delayed                                             | Jobs survive (AOF); emails go out on time                                                                                                                 |
| 8   | Redis wiped                       | Batch 5 min out → `docker compose exec redis redis-cli FLUSHALL` → restart the worker               | Worker log: `queue reconciliation finished … enqueued: N`; emails still go out                                                                            |
| 9   | Permanent failure                 | `PATCH /api/senders/:id {isActive:false}` before a batch is due                                     | Emails → `/api/emails/failed`, nothing sent                                                                                                               |
| 10  | Ownership                         | Sign in as a second Google account, `GET /api/emails/<id from account 1>`                           | 404                                                                                                                                                       |
| 11  | Concurrency                       | `WORKER_CONCURRENCY=1` vs `10`, 50 recipients with 0 s delay                                        | Worker log shows `concurrency`; throughput changes; no duplicates                                                                                         |

## Test coverage

`npm test` runs the integration tests against **real** PostgreSQL, Redis and an in-process
SMTP server (`smtp-server`). The worker speaks actual SMTP, and failures are injected at
specific protocol stages:

- **Scheduling:** rows and jobs 1:1 with `jobId = row id`; delays match `scheduledAt`; dedupe;
  hourly-limit planning; 1000 recipients → 1000 jobs.
- **Idempotency:** sequential replay; 5 concurrent submissions → 1 campaign; payload mismatch →
  409; per-user keys; enqueue failure → 503 then healed by retry; replay re-enqueues jobs lost
  from Redis.
- **Worker:** happy path; nothing sent before `startAt`; the row's time wins over the job's;
  30 emails at concurrency 5, each once; 5 parallel runs on one row → 1 send; a re-added job
  for a SENT row → skipped.
- **Retries:** 421 → retry → SENT; 550 → FAILED with no retry; 3 × 451 → FAILED after
  `EMAIL_JOB_ATTEMPTS`; 4xx after DATA → retry; inactive sender.
- **Crash recovery:** before the hand-off → sent; after the hand-off → outcome unknown;
  marker → repaired; lease respected; SMTP ok + DB write lost → repaired from the marker with
  1 delivery.
- **Persistence:** worker stop/start; Redis wipe → reconciliation (idempotent); a finished job
  replaced for a pending row; graceful shutdown waits for the in-flight send.
- **API:** validation (9 cases), ownership, pagination/sorting/filters, detail scoping, sender
  creation (SMTP verified, host allowlist, encrypted at rest).

Key safety checks were **mutation-tested**: removing the SENT guard, the conditional claim, the
`sendAttemptAt` distinction, the write-ahead marker, or deterministic job ids each makes at
least one test fail.

Live multi-process runs (built API and worker as separate OS processes):

- **Run 1:** 12 emails; worker `kill -9` mid-batch, API restart, Redis `FLUSHDB`, worker
  restart → **12 delivered, 12 unique**.
- **Run 2:** `kill -9` during an in-flight SMTP send → that email is `FAILED` (outcome unknown,
  and the server _had_ received it), the next email is sent; no duplicates.
- **Run 3:** Redis loses all jobs and drops connections while the worker is running →
  reconciliation on reconnect restores all 3 delayed jobs.
