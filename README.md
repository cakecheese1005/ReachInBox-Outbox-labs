# ReachInbox Scheduler

Full-stack email scheduler built with BullMQ delayed jobs (no cron), with per-sender rate
limiting, Google login, Slack alerts, Elasticsearch search, and a live queue dashboard.

> **Status: Phase 7 (Bull Board + reliability testing) complete.** Elasticsearch search is still
> pending. See the [checklist](#requirements-checklist) and [docs/RELIABILITY.md](docs/RELIABILITY.md).

## Repository layout

```
reachinbox-scheduler/
├── apps/
│   ├── api/                 # Express + TypeScript. Two entry points, one codebase:
│   │   ├── prisma/          #   schema.prisma (models from Phase 2)
│   │   ├── prisma.config.ts #   Prisma 7 config (reads DATABASE_URL from root .env)
│   │   └── src/
│   │       ├── config/env.ts      # Zod-validated env — fails fast on bad config
│   │       ├── lib/               # prisma, redis, elasticsearch, logger, health, shutdown
│   │       ├── middleware/        # centralized error handling
│   │       ├── routes/            # /health routes
│   │       ├── app.ts             # Express app factory
│   │       ├── server.ts          # ▶ API process
│   │       └── worker.ts          # ▶ Worker process (BullMQ processors from Phase 3)
│   └── web/                 # React 19 + Vite + TypeScript + Tailwind v4 + React Router
├── packages/
│   └── shared/              # Types shared by api and web (compiled to dist/)
├── docker-compose.yml       # PostgreSQL 16, Redis 7, Elasticsearch 9
└── .env.example             # every variable the project uses, documented
```

The API and worker share code but run as **separate processes**, so each can be restarted or
scaled on its own.

## Prerequisites

| Tool                    | Version | Notes                                                      |
| ----------------------- | ------- | ---------------------------------------------------------- |
| Node.js                 | ≥ 22    | `nvm use` reads `.nvmrc`                                   |
| npm                     | ≥ 10    | npm workspaces                                             |
| Docker + Docker Compose | v2      | Docker Desktop: allocate **at least 4 GB RAM** (see below) |

### Elasticsearch memory requirements

Elasticsearch is a JVM application and is by far the heaviest service here.

| Setting        | Default | Meaning                                                                  |
| -------------- | ------- | ------------------------------------------------------------------------ |
| `ES_HEAP`      | `1g`    | JVM heap (`-Xms` = `-Xmx`, so it's allocated up front)                   |
| `ES_MEM_LIMIT` | `2g`    | Hard container memory cap. Keep it about 2× the heap for off-heap memory |

- **Total for the stack:** about 2.5 GB (ES 2 GB + Postgres and Redis about 300 MB).
- **Low-RAM machines (8 GB):** set `ES_HEAP=512m` and `ES_MEM_LIMIT=1g` in `.env`. That's
  enough for this project's data volume.
- **Docker Desktop (macOS/Windows):** Settings → Resources → Memory must be **≥ 4 GB**,
  otherwise ES gets OOM-killed (exit code 137).
- **Linux hosts:** ES may refuse to start with `max virtual memory areas vm.max_map_count
[65530] is too low`. Fix it with:
  ```bash
  sudo sysctl -w vm.max_map_count=262144                                   # until reboot
  echo 'vm.max_map_count=262144' | sudo tee /etc/sysctl.d/99-elastic.conf  # permanent
  ```
- **Security is disabled** (`xpack.security.enabled=false`) and disk watermarks are off. These
  settings are for **local development only**.

## Setup

### 1. Google OAuth client (one-time)

1. [Google Cloud Console](https://console.cloud.google.com/) → create or select a project.
2. **APIs & Services → OAuth consent screen**: user type _External_, add your app name and
   support email. While the app is in _Testing_, add your Google account under **Test users**.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**, type
   **Web application**:
   - Authorized JavaScript origins: `http://localhost:5173`
   - Authorized redirect URIs: `http://localhost:4000/auth/google/callback`
4. Copy the client ID and secret into `.env` (next step).

### 2. Install, configure, migrate, run

```bash
npm install                       # also runs `prisma generate`
cp .env.example .env

# Generate the two required secrets and paste them into .env
node -e "console.log('JWT_SECRET=' + require('crypto').randomBytes(48).toString('hex'))"
node -e "console.log('ENCRYPTION_KEY=' + require('crypto').randomBytes(32).toString('base64'))"
# …and set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET from step 1

npm run ethereal:create           # prints ETHEREAL_* lines: paste them into .env

npm run infra:up                  # PostgreSQL, Redis, Elasticsearch
npm run infra:ps                  # wait for 3 × healthy (ES ~30–60 s)

npm run db:migrate                # applies prisma/migrations (prisma migrate dev)

npm run dev                       # shared (watch) + api + worker + web
```

Open http://localhost:5173 → **Continue with Google** → you land on `/dashboard`.
`http://localhost:5173/status` shows dependency health.

To schedule and watch emails before the Phase 8 UI exists, follow the
[manual verification guide](docs/SCHEDULING.md#manual-verification-guide).

### Database commands

| Command                                    | When                                                                                         |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `npm run db:migrate`                       | Dev: apply pending migrations; after a schema edit, creates a new one (`-- --name <change>`) |
| `npm run db:deploy -w @reachinbox/api`     | CI/production: apply committed migrations only, never generate                               |
| `npm run db:studio`                        | Browse data                                                                                  |
| `npx prisma migrate reset` (in `apps/api`) | Dev only: drop everything and re-apply all migrations                                        |

### Running processes individually

```bash
npm run dev:api       # API with hot reload (tsx watch)
npm run dev:worker    # worker with hot reload
npm run dev:web       # Vite dev server
```

### Production build

```bash
npm run build         # shared → api (tsc) → web (vite)
npm run start:api     # node apps/api/dist/server.js
npm run start:worker  # node apps/api/dist/worker.js
```

## Scripts (repo root)

| Script                                     | What it does                                      |
| ------------------------------------------ | ------------------------------------------------- |
| `infra:up` / `infra:down`                  | Start / stop containers (data is kept in volumes) |
| `infra:ps` / `infra:logs`                  | Container health / follow logs                    |
| `dev`                                      | All processes concurrently, color-coded output    |
| `dev:api` / `dev:worker` / `dev:web`       | One process each                                  |
| `build`                                    | Production build of all workspaces                |
| `start:api` / `start:worker`               | Run the compiled API / worker                     |
| `typecheck` / `lint` / `format`            | Strict TS check, ESLint, Prettier                 |
| `db:generate` / `db:migrate` / `db:studio` | Prisma client, migrations, data browser           |

To wipe all data: `docker compose down -v` (removes the named volumes).

## Health checks

| Endpoint                    | Purpose                                        | Status codes |
| --------------------------- | ---------------------------------------------- | ------------ |
| `GET /health`               | Liveness: process is up. No dependency calls.  | 200          |
| `GET /health/ready`         | Readiness: checks all dependencies in parallel | 200 / 503    |
| `GET /health/postgres`      | `SELECT 1` through Prisma                      | 200 / 503    |
| `GET /health/redis`         | `PING`                                         | 200 / 503    |
| `GET /health/elasticsearch` | Cluster health (`yellow` counts as healthy)    | 200 / 503    |

- Each probe has its own timeout (`HEALTHCHECK_TIMEOUT_MS`), so one hanging dependency can't
  block the others.
- **Liveness and readiness are separate on purpose.** An orchestrator should restart the
  process only when liveness fails. When readiness fails, it should stop sending traffic until
  the dependency recovers. Restarting the API won't fix a down database.
- Docker health checks: `pg_isready`, `redis-cli ping`, and ES `_cluster/health?wait_for_status=yellow`.

## Database schema (Phase 2)

```
User 1─* SenderAccount 1─* EmailCampaign 1─* ScheduledEmail
  │                                              ▲
  ├──────────────── 1─* ─────────────────────────┘  (denormalized userId)
  └─ 1─1 SlackIntegration
```

| Model              | Purpose                       | Key constraints / indexes                                                                                                    |
| ------------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `User`             | Google-authenticated person   | `googleId` UNIQUE (Google `sub` is the identity, email can change)                                                           |
| `SenderAccount`    | Ethereal mailbox + its limits | UNIQUE(`userId`, `email`); SMTP password encrypted                                                                           |
| `EmailCampaign`    | One compose & schedule action | UNIQUE(`userId`, `idempotencyKey`) stops double-submitted forms                                                              |
| `ScheduledEmail`   | One email to one recipient    | `idempotencyKey` UNIQUE = sha256(campaignId:recipient); indexes for dashboard tabs, campaign progress, worker reconciliation |
| `SlackIntegration` | Connected Slack workspace     | `userId` UNIQUE (one per user); token encrypted                                                                              |

- **Delete rules:** deleting a user cascades to everything it owns. A sender with campaign
  history is protected by `ON DELETE RESTRICT`, so it gets deactivated (`isActive=false`)
  instead, and the sent-email history stays intact.
- **Email status:** `SCHEDULED → PROCESSING → SENT | FAILED`. A rate-limited email goes back to
  `SCHEDULED` with a later `scheduledAt` (`rescheduleCount++`), so it's never dropped.
  `lockedAt` is the processing lease used to avoid duplicate sends after a crash (Phase 3).
- **Transactions:** login is a single atomic `upsert`. Campaign creation (campaign row + N
  email rows) runs in one `$transaction` in Phase 3, so a campaign never exists half-written.
- **Secrets at rest:** AES-256-GCM (`lib/crypto.ts`), random IV per value, tamper detection
  through the auth tag.

## Authentication (Phase 2)

```
Browser             Web :5173            API :4000                       Google
   │ click "Continue"   │                    │                              │
   │──────────────────────────────────────▶ GET /auth/google               │
   │                                        │ state + PKCE verifier into a  │
   │                                        │ signed httpOnly cookie (10 min)
   │◀────────────── 302 to Google (state, code_challenge=S256) ─────────────│
   │──────────────────────────── user signs in ────────────────────────────▶│
   │◀────────────── 302 /auth/google/callback?code&state ───────────────────│
   │──────────────────────────────────────▶ verify state == cookie         │
   │                                        │── code + verifier + secret ──▶│
   │                                        │◀────────── ID token ──────────│
   │                                        │ verify ID token (sig, aud, exp,
   │                                        │ email_verified) → upsert User
   │◀── 302 WEB/dashboard + Set-Cookie ri_session (httpOnly JWT, 7d) ───────│
   │── GET /auth/me (cookie) ──────────────▶│ → { user }                    │
```

| Decision                                                                        | Why                                                                               |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Google's official `google-auth-library`, no Passport                            | Every step is explicit and easy to explain; no session-store coupling             |
| `state` checked with a timing-safe compare                                      | Blocks CSRF / login fixation on the callback                                      |
| PKCE (S256) in addition to the client secret                                    | A stolen authorization code is useless without the verifier                       |
| ID token verified server-side; `email_verified` required                        | The token's signature, audience and expiry come from Google, not from the browser |
| Session = HS256 JWT in an **httpOnly, SameSite=Lax** cookie (Secure over HTTPS) | Not readable by JavaScript (XSS can't steal it), not sent on cross-site POSTs     |
| `jti` denylist in Redis on logout (TTL = token's remaining life)                | Logout revokes the token server-side; a copied cookie stops working               |
| Separate JWT audiences for session vs OAuth state                               | One kind of token can't be replayed as the other                                  |
| `Origin` check on state-changing requests                                       | CSRF defense in depth on top of SameSite                                          |
| `returnTo` limited to same-app relative paths                                   | No open redirect after login                                                      |
| `requireAuth` on the whole `/api` router; user id only from the token           | A client-supplied `userId` is ignored; another user's resource returns 404        |
| OAuth query strings not logged                                                  | Authorization codes never land in logs                                            |

For production behind HTTPS with the web and API on different sites, the cookie would need
`SameSite=None; Secure`, plus a CSRF token. The recommended setup is serving both from one
site (e.g. `app.example.com` and `api.example.com`) and keeping Lax.

## Scheduling engine (Phase 3)

Full design, failure analysis, API reference and manual test guide:
**[docs/SCHEDULING.md](docs/SCHEDULING.md)**.

- `POST /api/emails/schedule` (with an `Idempotency-Key` header) writes one `ScheduledEmail` row
  per recipient in **one transaction**, then adds **one BullMQ delayed job per row**, with
  `jobId = row id`.
- The **worker** (separate process, `WORKER_CONCURRENCY`) reads the row and checks its status,
  claims it with a conditional update (`SCHEDULED → PROCESSING`), sends through Nodemailer,
  then marks it `SENT`.
- **Retries:** transient SMTP errors are retried with exponential backoff; permanent ones fail
  immediately; anything exhausted ends `FAILED` in Postgres.
- **Crash recovery:** `sendAttemptAt` and a write-ahead "SMTP accepted" marker distinguish
  three cases: never sent (send now), sent but not recorded (repair to `SENT`), and outcome
  unknown (`FAILED`, never resent).
- **Reconciliation** rebuilds missing jobs from Postgres when the API starts, when the worker
  starts, and when Redis reconnects. It's event-driven, not cron.
- **Delivery guarantee:** at-most-once in the unavoidable SMTP ambiguity window. The
  [trade-off is documented](docs/SCHEDULING.md#exactly-once-delivery-what-we-guarantee-and-what-we-dont).
- **List endpoints** `GET /api/emails/{scheduled,sent,failed}` support pagination, sorting and
  filters. `GET /api/emails/:id` returns the detail. All of them are ownership-scoped.

## Throttling and Slack alerts (Phase 4)

Full design, the 105-emails-at-100/h walkthrough, window semantics and Slack setup:
**[docs/RATE_LIMITING.md](docs/RATE_LIMITING.md)**.

- **Per-sender gate** in one atomic Redis Lua script: `MAX_EMAILS_PER_HOUR_PER_SENDER` per
  fixed UTC-hour window, plus `MIN_DELAY_BETWEEN_EMAILS_SECONDS` between sends of one sender.
  It's safe across any number of workers and uses Redis `TIME` as the single clock.
- **Over the limit → slot reservation, not retry loops.** The email gets the earliest free
  slot (next window, FIFO). Its `scheduledAt` is updated and the BullMQ job is delayed to exactly
  that time. It never fails because of throttling and never consumes an attempt.
- **Slack OAuth 2.0:** connect, status, test and disconnect from the dashboard. State is a
  single-use Redis nonce and the token is AES-256-GCM encrypted, never sent to the browser.
- **One Slack message per sender per window** (`chat.postMessage`, webhook fallback). It reports
  the sender, limit, deferred count and next window. De-duplication uses a deterministic job id,
  a debounce and a sent marker. Revoked tokens mark the integration disconnected.

## Frontend (Phase 6)

Dashboard (Scheduled / Sent / Failed / Search), compose with CSV/TXT recipient upload, email
detail drawer, senders and Slack settings. Details, API dependencies and the verification log:
**[docs/FRONTEND.md](docs/FRONTEND.md)**. The search UI targets
`GET /api/search/emails`, **which the backend doesn't have yet**.

## Bull Board and reliability (Phase 7)

Open <http://localhost:4000/admin/queues> while signed in, or click **Queue monitor** in the
sidebar. It shows the existing `email-send` and `notifications` queues (waiting, active, delayed,
completed, failed) and is read-only. Without a session, the browser is sent to `/login`.

Results of all 15 integration scenarios, including restarts with `kill -9`, Redis restarts and
wipes, and 1,000 emails, are in [docs/RELIABILITY.md](docs/RELIABILITY.md). The live harness
that produced them is in `scripts/reliability/`.

## Tests

```bash
# One-time: create the test database and apply migrations to it
docker compose exec postgres createdb -U reachinbox reachinbox_test
cd apps/api && DATABASE_URL=postgresql://reachinbox:reachinbox@localhost:5432/reachinbox_test npx prisma migrate deploy && cd ../..

npm test
```

Integration tests run the real Express app and BullMQ worker against real Postgres
(`reachinbox_test`), Redis (DB 15) and an in-process SMTP server. Scheduling and worker coverage
is listed in [docs/SCHEDULING.md](docs/SCHEDULING.md#test-coverage). Auth tests cover state/CSRF rejection, PKCE parameters, forged/expired/
wrong-audience tokens, logout revocation and replay, cross-origin rejection, per-user data
scoping, the concurrent first-login race, and schema constraints. The browser round-trip to
Google can't be automated; test it manually (see the checklist above).

## Engineering notes (Phase 1)

- **Single `.env` at the repo root.** It's read by docker compose, the API/worker (`dotenv`
  with an explicit path), the Prisma CLI (`prisma.config.ts`), and Vite (`envDir`).
- **Env validation with Zod.** Every variable is parsed once at startup. A bad value prints
  every problem and exits with code 1. Later-phase secrets (Google, Slack, JWT) are
  _optional_ until their phase; empty values are treated as unset.
- **Graceful shutdown.** `lib/shutdown.ts` keeps a registry of closers that run in reverse
  order on SIGINT/SIGTERM:
  1. Stop the HTTP server: no new requests, in-flight ones finish.
  2. Close Prisma, Redis, and Elasticsearch.

  A hard timeout (`SHUTDOWN_TIMEOUT_MS`) guarantees the process exits. Phase 3 adds the
  BullMQ worker as the first closer, so active jobs finish before connections close.

- **Redis is configured for BullMQ now:** `appendonly yes` makes delayed jobs survive a Redis
  restart, and `maxmemory-policy noeviction` is required by BullMQ, because eviction would
  silently delete jobs.
- **Prisma 7** uses a driver adapter (`@prisma/adapter-pg`), and the client is generated into
  `src/generated/prisma` (git-ignored). Pinned to 7.10.1 because npm's `latest` tag currently
  points at an 8.0 release candidate.
- **TypeScript 6.0** (not 7): `typescript-eslint` doesn't support TS 7 yet.
- **ioredis 5.x** (not 6): matches what BullMQ 6 is tested against.

## Troubleshooting

| Symptom                                       | Fix                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `port is already allocated` on `infra:up`     | Change `POSTGRES_HOST_PORT` / `REDIS_HOST_PORT` / `ES_HOST_PORT` (and the matching URL) in `.env` |
| ES container exits with code 137              | Out of memory. Raise Docker's memory or lower `ES_HEAP` / `ES_MEM_LIMIT`                          |
| ES log: `vm.max_map_count ... too low`        | See [Linux hosts](#elasticsearch-memory-requirements)                                             |
| `/health/ready` is 503 right after `infra:up` | ES is still starting. Wait for `infra:ps` to show `healthy`                                       |
| `❌ Invalid environment configuration`        | The message lists each bad variable. Compare against `.env.example`                               |

## Requirements checklist

| #   | Requirement                                 | Phase | Status                                                                        |
| --- | ------------------------------------------- | ----- | ----------------------------------------------------------------------------- |
| –   | Monorepo, TS strict, ESLint, Prettier       | 1     | ✅ done                                                                       |
| –   | Docker Compose (volumes + health checks)    | 1     | ✅ done                                                                       |
| –   | Zod env validation, health checks, shutdown | 1     | ✅ done                                                                       |
| 13  | Real Google OAuth login                     | 2     | ✅ code + tests; manual Google round-trip pending your credentials            |
| 3   | Scheduled emails persisted in PostgreSQL    | 2–3   | ✅ one row per recipient, one transaction                                     |
| 5   | Idempotency / no duplicate sends            | 2–3   | ✅ Idempotency-Key, per-email key, jobId = row id, conditional claim          |
| 6   | Multiple senders                            | 2–3   | ✅ create/patch senders, SMTP verified                                        |
| 1–2 | BullMQ delayed jobs, no cron                | 3     | ✅ one delayed job per email                                                  |
| 4   | Survive API/worker restarts                 | 3     | ✅ tested incl. kill -9 and Redis wipe                                        |
| 7   | Configurable worker concurrency             | 3     | ✅ `WORKER_CONCURRENCY`                                                       |
| 12  | Send via Ethereal SMTP                      | 3     | ✅ code + local SMTP tests; live Ethereal pending your run                    |
| 8   | Minimum delay between sends                 | 4     | ✅ per sender, atomic, multi-worker tested                                    |
| 9   | Atomic Redis hourly limit per sender        | 4     | ✅ Lua, fixed UTC-hour window                                                 |
| 10  | Rate-limited jobs rescheduled, not dropped  | 4     | ✅ slot reservation + `scheduledAt` update                                    |
| 11  | Slack OAuth + rate-limit notifications      | 4     | ✅ code + tests vs local Slack fake; live Slack pending your app              |
| 14  | Elasticsearch indexing + search             | –     | ❌ backend endpoint not built; frontend wired to expected contract            |
| 15  | Bull Board live dashboard                   | 7     | ✅ `/admin/queues`, session-protected, read-only, existing queues             |
| 16  | Frontend (dashboard, compose, search UI)    | 6     | ✅ real API, 34-check browser run; Figma match unverified; search API pending |
