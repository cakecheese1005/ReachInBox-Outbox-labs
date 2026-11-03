# Frontend (apps/web)

React 19 + Vite + TypeScript (strict) + Tailwind v4 + React Router 7. Forms use
react-hook-form + zod; CSV parsing uses PapaParse. All data comes from the real API, with no
dummy records anywhere.

> **Design status.** The Figma file couldn't be opened from the build environment (Figma
> blocks automated fetching and no browser was available). The layout follows the Outbox Labs
> structure as best reconstructed:
>
> - light left sidebar: user card, green **Compose** button, "Core" section with counts
> - header with search
> - status chips
> - compose as a full page
>
> Colors, spacing and type live as tokens in `src/index.css` (`@theme`), so matching the exact
> Figma values is a one-file change.

## Routes

| Path               | Page                                  | Notes                                                               |
| ------------------ | ------------------------------------- | ------------------------------------------------------------------- |
| `/login`           | Google sign-in                        | Shows OAuth errors (`?error=`) and "session expired" (`?expired=1`) |
| `/dashboard`       | redirect                              | Backend lands here after login. `?slack=…` goes to `/settings`      |
| `/scheduled`       | Scheduled emails (incl. "Sending")    | `?page=N`                                                           |
| `/sent`, `/failed` | Sent / failed emails                  | Failed shows the failure reason                                     |
| `/search`          | Search with status and sender filters | `?q=&status=&sender=&page=`. Backend endpoint pending               |
| `/compose`         | Compose & schedule                    | Lazy-loaded                                                         |
| `/settings`        | Sender accounts + Slack integration   | Lazy-loaded                                                         |
| `/status`          | Dependency health (public)            | From Phase 1                                                        |

Every route except `/login` and `/status` sits behind `ProtectedRoute`.

## Structure

```
src/
  api/endpoints.ts          typed calls for every backend endpoint (single place)
  lib/api.ts                axios instance (cookies) + 401 → "session expired" hook
  lib/useApiQuery.ts        loading/error/data, abortable, keeps previous page while loading
  lib/errors.ts             normalizes API / network errors for the UI
  components/ui/            Button, Dialog (<dialog>), Field, Pagination, StatusBadge, states, icons
  components/toast/         ToastProvider + useToast (aria-live)
  components/layout/        AppLayout (sidebar, header, mobile drawer, shared counts)
  features/auth/            AuthProvider, ProtectedRoute
  features/emails/          EmailListPage, EmailTable, EmailDetailDrawer, dashboard context
  features/compose/         ComposePage, RecipientInput, recipients.ts (+tests), schema, estimate (+tests)
  features/search/          SearchPage
  features/senders/         AddSenderForm
  features/slack/           SlackIntegrationCard
```

## Backend API dependencies

| Used by        | Endpoint                                                                                         | Status                 |
| -------------- | ------------------------------------------------------------------------------------------------ | ---------------------- |
| Auth           | `GET /auth/me`, `GET /auth/google?returnTo=`, `POST /auth/logout`                                | ✅ exists              |
| Tables, counts | `GET /api/emails/{scheduled,sent,failed}?page&pageSize`                                          | ✅ exists              |
| Detail drawer  | `GET /api/emails/:id`                                                                            | ✅ exists              |
| Compose        | `POST /api/emails/schedule` + `Idempotency-Key`                                                  | ✅ exists              |
| Senders        | `GET /api/senders`, `POST /api/senders`                                                          | ✅ exists              |
| Slack          | `GET/DELETE /api/integrations/slack`, `POST …/connect`, `POST …/test`                            | ✅ exists              |
| **Search**     | **`GET /api/search/emails?q&status&senderAccountId&page&pageSize` → `Paginated<EmailListItem>`** | ❌ **not implemented** |

**Search.** The Elasticsearch endpoint doesn't exist yet. The frontend is wired to the
contract above, which mirrors the list endpoints so the same table renders the results. Today
the API answers `404`, and the page shows "Search isn't available yet". It never shows fake or
client-filtered results. **When the backend endpoint lands, check its path, params and
response shape against this contract.**

## Behaviour notes

- **Sessions.** Auth is the API's httpOnly cookie; the frontend never sees a token. Any `/api`
  401 mid-session (expired or revoked) redirects to `/login?expired=1` and keeps `returnTo`.
- **Idempotent scheduling.** One `Idempotency-Key` per version of the form. Retrying an
  unchanged form after a timeout or 503 reuses the key, so the API replays instead of creating
  a second campaign. Any edit makes a new key.
- **Recipients.** Validated with the same `z.email()` rule as the API, lowercased and
  de-duplicated:
  - **CSV:** uses the `email` column if there is a header, otherwise scans every cell. Invalid
    rows are listed with row numbers; malformed quoting becomes a warning.
  - **TXT / pasted text:** split on newlines, commas, semicolons and spaces.
    `Name <email>` is understood.
  - **Rejected:** empty files and non-text files.
  - **Limits:** at most 5,000 recipients (the API's default limit), and **100 or more requires a
    confirmation dialog** with an estimated last-send time.
- **Estimate.** Uses the API planner's formula with the stricter of the campaign settings and
  the sender's enforced limits. It warns when the sender caps the requested hourly rate.
- **Loading / empty / error.** Every data view has all three. Errors offer **Try again**.
  Pagination keeps the previous page visible while the next one loads.
- **Accessibility.**
  - Labelled controls, with errors linked through `aria-describedby`.
  - Native `<dialog>` for modals: focus is trapped and Esc closes.
  - `aria-live` toasts and counts, visible keyboard focus.
  - On mobile the table becomes a card list and the sidebar becomes a drawer.

## Verification (what was actually run)

```bash
npm run typecheck -w @reachinbox/web   # clean
npx eslint .                           # 0 errors, 1 warning (react-hook-form vs React Compiler, informational)
npm run test -w @reachinbox/web        # 29 unit tests: recipient parsing + schedule estimate
npm run build -w @reachinbox/web       # ok; compose/search/settings are separate chunks
```

**Browser run.** I ran a Playwright check of 34 behaviours against the real stack:

- built API and worker on the test database
- Vite dev server
- a real session cookie
- data created through the API, including genuine SMTP failures from a closed port

The run covered:

- login redirect and `returnTo`
- Google button target
- OAuth error message
- `/dashboard` redirect
- user card
- API-backed counts
- all three tables with their columns
- pagination via URL
- detail drawer, closed with Esc
- network-error state and retry
- compose validation
- CSV parsing report (duplicates, invalid rows)
- paste parsing and chip removal
- bound checks
- successful scheduling, with toast and redirect
- large-batch confirmation
- counts refreshing
- the search "unavailable" state, with `q` kept in the URL
- settings
- mobile cards and drawer
- 401 → "session expired"
- logout clearing the cookie

**Not verified:**

- the real Google round-trip, which can't run without your credentials and browser
- real Slack
- search results, because the endpoint is missing
- pixel-level match with Figma

## Manual check

```bash
npm run infra:up && npm run db:migrate
npm run dev            # api + worker + web
```

1. Go to <http://localhost:5173>. You're redirected to `/login`. **Continue with Google** should
   bring you back to Scheduled, with your name, email and photo in the sidebar.
2. **Senders & Slack → Add sender.** The server verifies Ethereal SMTP, which takes a few seconds.
3. **Compose:**
   1. Upload a CSV with an `email` column, including a duplicate and an invalid row. The
      report lists them.
   2. Pick **Now** and **Schedule**. A toast confirms and the Scheduled list updates.
   3. Upload 100 or more addresses to see the confirmation dialog.
4. Watch emails move to **Sent**. Open one, then **Open in Ethereal**.
5. Delete the `ri_session` cookie in devtools and click **Refresh**. You should land on
   `/login` with "Your session expired".
6. **Search** shows "Search isn't available yet" until the backend endpoint exists.
