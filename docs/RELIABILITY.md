# Bull Board, reliability and integration testing (Phase 7)

## Bull Board

**Where:** `GET {API_BASE_URL}{BULL_BOARD_PATH}`. By default that's <http://localhost:4000/admin/queues>.
The dashboard sidebar also has a **Queue monitor** link to it.

| Aspect     | Behaviour                                                                                                                                                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Queues     | The **existing** `email-send` (`EMAIL_QUEUE_NAME`) and `notifications` (`NOTIFICATION_QUEUE_NAME`) queues, through the same `getEmailQueue()` / `getNotificationQueue()` singletons the API already uses. No new queue and no new Redis keyspace.                        |
| States     | latest, active, waiting, delayed (with "will run at"), completed, failed, prioritized                                                                                                                                                                                    |
| Auth       | The normal session cookie (`requireAuth`), so a revoked, expired or garbage cookie is refused. A browser without a session is redirected to `/login`. API/XHR calls get `401`. Static assets are protected too.                                                          |
| CSRF       | `requireSameOrigin`, the same as `/api`                                                                                                                                                                                                                                  |
| Read-only  | **On purpose.** Postgres is the source of truth. Deleting or promoting a job by hand would desync the row and its job. "Retry" on a failed job does nothing, because the worker skips rows that aren't `SCHEDULED`. Schedule through the API and use the board to watch. |
| Data shown | Job data is only `{ emailId }`, so no email bodies or recipient lists. **Any** signed-in user can see queue-wide job ids and timings. That's acceptable for this single-tenant demo. For a multi-tenant deployment, restrict it to an admin allow-list.                  |
| Shutdown   | The API now also closes the notification queue connection that the board opens.                                                                                                                                                                                          |

Code: `apps/api/src/admin/bull-board.ts`, mounted in `app.ts`. Tests: `src/admin/bull-board.test.ts`.

## Bug found and fixed

**A Redis outage turned every authenticated request into `500 INTERNAL_ERROR`.**

- **Cause:** `requireAuth` checks the session revocation list in Redis. While Redis was down,
  ioredis threw `MaxRetriesPerRequestError`, and the error handler treated it as a bug.
- **Fix:** Redis and Postgres connectivity errors now return `503 DEPENDENCY_UNAVAILABLE` with
  `Retry-After: 5`. Real bugs are still a 500. The change is in `middleware/errors.ts`, with a
  regression test in `errors.test.ts`.
- **Not changed:** scheduling, auth logic and OAuth.

## Scenario results

There are two layers of evidence:

- **vitest suites** (`npm test`): in-process, deterministic. Restarts are simulated by closing
  and recreating workers and queues.
- **Live harness** (`scripts/reliability/`): the **built** API and worker run as real OS
  processes. They're killed with `kill -9` and `SIGTERM`, and a private `redis-server` is
  stopped, restarted and wiped. Everything runs against the test database and a local SMTP
  sink, so **no email leaves the machine**.

Numbers below come from the live runs on 3 Nov 2026.

| #   | Scenario                     | Live result                                                                                                                                                                                                                                                                                                                          | Automated test                                              |
| --- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| 1   | One email 2 minutes ahead    | Delayed job due in 119.8 s. Sent 0.18 s after `scheduledAt`.                                                                                                                                                                                                                                                                         | worker: "respects scheduled time"                           |
| 2   | 10 emails, min-delay spacing | Requested 0 s, sender minimum 2 s. Gaps were 1.91–2.09 s, 10 sent, 0 duplicates.                                                                                                                                                                                                                                                     | rate-limit: "≥ 400 ms between sends" (2 worker processes)   |
| 3   | 1,000 emails                 | 1,000 rows and 1,000 delayed jobs in 0.72 s. **Worker `kill -9` after 362 sends.** Result: 999 SENT, **1 FAILED** ("outcome unknown", see below), 0 duplicates. Of the jobs in flight when it was killed, 2 were repaired to SENT from the SMTP-accepted marker without resending.                                                   | emails.api: "1000 recipients → 1000 rows and 1000 jobs"     |
| 4   | API restart                  | API `kill -9` right after scheduling, then restarted. Startup reconciliation scanned 8 rows and enqueued 0 (no duplicates). All 5 emails SENT once.                                                                                                                                                                                  | emails.api: "replay also heals jobs lost from Redis"        |
| 5   | Worker restart               | `kill -9` with 15 emails at 2 s spacing: 5 sent before the kill, none while it was down, 15/15 after the restart, 0 duplicates. `SIGTERM`: exited in 0.2 s, no `PROCESSING` rows left behind, 6/6 sent after the restart.                                                                                                            | worker: "stop → restart → sent", "graceful shutdown waits…" |
| 6   | Redis restart                | Redis stopped with 9 delayed jobs: health went to 503 and new schedule requests got a 503 (after the fix). On restart, 9 jobs came back from AOF and a retry with the same key gave 201. All sent on time, 0 duplicates. **Redis restarted empty:** the reconnect reconciliation re-enqueued 8 of 8 from Postgres and all were sent. | worker: "Redis lost the jobs → reconciliation re-enqueues"  |
| 7   | Duplicate requests           | 5 concurrent identical requests with one key gave one 201 and four 200 replays: same campaign, 2 rows. Same key with a different body gave `409 IDEMPOTENCY_KEY_REUSED`.                                                                                                                                                             | emails.api idempotency suite (7 tests)                      |
| 8   | Hourly limit defers          | Time-scaled to 3 per 20 s window, 7 emails: sent as 3 + 3 + 1 across 3 windows, `rescheduleCount=1`, `retryCount=0`. **0 dropped, 0 failed.**                                                                                                                                                                                        | rate-limit: "105 emails, limit 100", "7 emails at 3/window" |
| 9   | Deferred emails processed    | Same run: all 7 SENT. The deferred ones went at the start of the next window.                                                                                                                                                                                                                                                        | same                                                        |
| 10  | Slack on deferral            | **Against the local fake Slack only:** one `chat.postMessage` for the window ("3 emails per 20-second window. 4 email(s) deferred; sending resumes at …"). **A real Slack workspace has not been verified with a real rate-limit alert yet.**                                                                                        | slack.test (8), rate-limit dedup (2)                        |
| 11  | Ethereal SMTP                | Not run here: there's no internet access from the sandbox. The SMTP path was exercised against the local SMTP server, and the sender-creation test verifies credentials over SMTP. **Run it once with your Ethereal account.**                                                                                                       | smtp.test, worker suite                                     |
| 12  | ES indexing & search         | **Not testable: Elasticsearch indexing and search are not implemented in this repo** (see README).                                                                                                                                                                                                                                   | –                                                           |
| 13  | Bull Board access control    | No session: browser 302 → `/login`, API 401. Session: 200, both queues shown. After logout the same cookie gets 401. Read-only actions are refused. Cross-site PUT gets 403.                                                                                                                                                         | bull-board.test (8)                                         |
| 14  | Unauthorized                 | `/api/*` 401. Cross-origin mutation 403. Another user's sender or email 404.                                                                                                                                                                                                                                                         | auth.test, emails.api                                       |
| 15  | Malformed input              | API returns 400 for an invalid address (`recipients.1`), an empty list, malformed JSON (`BAD_JSON`), a negative delay and a bad date. **0 rows created.** CSV parsing (bad quoting, invalid rows, duplicates, BOM, empty and non-text files) happens in the browser.                                                                 | web: recipients.test (CSV); emails.api validation           |

### Reliability checks

| Check                 | Result                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No duplicate sends    | 0 duplicates across about 1,070 live sends, including runs with 6 worker processes running at once (an accidental first run).                                      |
| Atomic rate limiting  | Lua slot reservation. 200 concurrent acquires from 8 connections never exceeded the limit.                                                                         |
| DB/BullMQ consistency | Postgres is the truth. Reconciliation runs on API start, worker start and Redis reconnect, and re-enqueues pending rows with `jobId = row id`, so it's idempotent. |
| Retries               | Transient SMTP errors use exponential backoff for `EMAIL_JOB_ATTEMPTS`. Permanent errors (5xx) fail immediately with the SMTP message stored in `errorMessage`.    |
| Graceful shutdown     | `SIGTERM` waits for in-flight sends, then closes HTTP, the queues, Redis and Postgres in that order. Both processes logged `shutdown complete`.                    |
| Connection leaks      | After all restarts: Postgres had 1–2 connections and the private Redis had 10 clients (the same as a fresh start).                                                 |
| Unhandled exceptions  | None. The only error-level lines were the expected `ECONNREFUSED` while Redis was down, and the deliberate "outcome unknown" from the `kill -9` test.              |

### Known limitation (by design): at-most-once in the crash window

If the worker is killed **after** handing a message to SMTP but **before** recording the
result, nobody knows whether the email was delivered. The row is marked
`FAILED: Delivery outcome unknown…` once `SENDING_LEASE_MS` (120 s) expires, and it's **not**
retried, to avoid sending twice.

In the 1,000-email crash test this happened to 1 email. The local sink confirms it was not
actually delivered. Resending it is a deliberate user action: create a new campaign.

## Running the live harness yourself

Requirements:

- `psql` and `redis-server` on your PATH
- the `reachinbox_test` database migrated (the same one `npm test` uses)
- a build: `npm run build -w @reachinbox/api`

The harness starts its own Redis on **port 6391** and never touches your dev Redis or dev
database.

```bash
bash scripts/reliability/suite-a.sh   # 2, 4, 5, 6, 7   (~5 min)
bash scripts/reliability/suite-b.sh   # 1, 7, 8–10, 13–15 (~2.5 min, fake Slack)
bash scripts/reliability/suite-c.sh   # 3: 1,000 emails + worker crash (~2.5 min)
```

Logs go to `scripts/reliability/.run/` (gitignored).
