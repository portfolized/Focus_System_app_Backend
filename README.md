# Focus System — backend (Node.js + Express + Prisma)

The one backend for the product. The **website** and the **Flutter app** both use this API and the same database.

```bash
npm install                 # also runs `prisma generate`
cp .env.example .env        # set DATABASE_URL / DIRECT_URL (Neon) and AUTH_SECRET
npx prisma migrate deploy   # creates the tables in the Postgres database
npm run dev                 # http://localhost:4000  (auto-reloads)
npm run test:api            # 52 end-to-end API checks against the running server
```

## Layout

```
prisma/schema.prisma      database schema (PostgreSQL on Neon): User, Goal, Task, Subtask, PomoLog, StreakDay, FocusState
prisma/migrations/        SQL migrations
src/server.ts             entry: exports the app (Vercel) or listens on PORT (local)
src/create-app.ts         Express app: helmet, CORS, JSON, cookies, routes, error handler
src/config.ts             environment variables
src/routes/               auth, tasks (+ subtasks), goals, focus + bootstrap + settings, import
src/lib/                  auth (bcrypt + JWT), focus timer engine, XP/streaks, zod validation, DTOs
src/shared/               types + pure helpers (same as the website's src/lib/shared)
scripts/api-smoke-test.mjs
```

## Auth

- `POST /api/auth/register` / `login` return `{ user, token }` **and** set an httpOnly `fs_session` cookie.
- The app sends `Authorization: Bearer <token>`; the website relies on the cookie (its `/api/*` is proxied here).
- Tokens are JWT (HS256, 30 days). Changing the password or "sign out everywhere" bumps `tokenVersion`,
  which invalidates every existing token.
- Clients send `X-Timezone` so "today" and the no-past-dates rules follow the user's local day.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | — (required) | Neon **pooled** Postgres URL (host contains `-pooler`) |
| `DIRECT_URL` | — (required) | Neon **direct** Postgres URL, used by migrations |
| `AUTH_SECRET` | — (required) | JWT signing secret, ≥ 32 chars |
| `PORT` | `4000` | HTTP port (listens on all interfaces so phones on your Wi-Fi can connect) |
| `CORS_ORIGINS` | `http://localhost:3000` | Browser origins allowed to call the API with cookies |
| `PUBLIC_API_URL` | Vercel production URL, else `http://localhost:PORT` | Public address of this API (Google OAuth redirect) |
| `WEBSITE_URL` | `http://localhost:3000` | Where the browser lands after connecting Google Calendar |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | — (optional) | Google Calendar sync. Without them the feature shows as unavailable |
| `GOOGLE_REDIRECT_URI` | `<PUBLIC_API_URL>/api/integrations/google/callback` | Must match the OAuth client in Google Cloud |

### Google Calendar sync

1. Google Cloud Console → enable the **Google Calendar API**.
2. OAuth consent screen: scopes `calendar.events`, `openid`, `email`; add the privacy policy URL.
3. Create an OAuth 2.0 client (**Web application**) with the authorised redirect URI
   `https://<api host>/api/integrations/google/callback` (and the localhost one for development).
4. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `WEBSITE_URL` (and `PUBLIC_API_URL` if not on Vercel).

How connecting works: `POST /google/url` returns the Google sign-in URL with a signed `state`; Google
redirects to `/google/callback`, which exchanges the code and hands the result back to the browser as a
short-lived signed **ticket** (website: `/settings?google=pending&ticket=…`, app: the `/google/done` page
linking to `focussystem://google?ticket=…`). The signed-in client then calls `POST /google/complete { ticket }`,
and the server only accepts a ticket for the user who started the flow — a sign-in link started by someone
else can never attach a calendar to their account. State and tickets are signed with a key of their own and
are rejected as session tokens.

Refresh tokens are stored encrypted (AES-256-GCM, key derived from `AUTH_SECRET`). Dated tasks become
events (timed when they have a start time, all-day otherwise) on create / edit / complete / delete;
`POST /api/integrations/google/sync` pushes everything upcoming, `.../import` pulls the next days of events
in as tasks. Events we created carry an extended property so an import never duplicates them; imported
events are only *linked* (`Task.googleImported`) and are never edited or deleted from here. If the user
revokes access in their Google account, the next refresh drops the connection and Settings offers a reconnect.

Testing without Google: `scripts/mock-google.mjs` stands in for the OAuth and Calendar endpoints. Start the
API with `GOOGLE_MOCK_BASE=http://127.0.0.1:4599 GOOGLE_CLIENT_ID=x GOOGLE_CLIENT_SECRET=x` and run
`GOOGLE_MOCK_PORT=4599 npm run test:api -- http://localhost:4000`; the smoke test then drives connect →
sync → import → disconnect → revoked-token end to end.

### Focus hub endpoints

- `PATCH /api/settings { guard }` — Focus Guard rules (see `GuardConfig` in `src/shared/types.ts`). With strict
  mode on and a focus session running, a change that loosens the guard is refused (400).
- `POST /api/wellbeing/screen-time` / `POST /api/wellbeing/reels` — the Android app reports per-app screen time and
  Reel Score counters (a day is replaced whole). `GET /api/wellbeing` and `bootstrap.wellbeing` return the last 30 days
  with the top 15 apps per day plus one "Other apps" row, so bootstrap stays small.
- `GET/POST/PATCH/DELETE /api/integrations/google…` — see above.

### Finance tracker

All amounts are **integers in minor units** (cents) of the user's currency (`PATCH /api/settings { currency: "USD" }`).

- `GET /api/finance?month=YYYY-MM` → `FinanceSummaryDTO`: accounts with balances, budgets, the month's transactions and
  the numbers (net worth, income, spending, savings rate, daily average, projected spend, by-category with last month
  and budget, 12-month trend, daily totals, top expenses). Computed on the server so web and app agree.
- `POST/PATCH/DELETE /api/finance/accounts[/:id]` — `{ name, type: cash|bank|card|savings|investment|loan, openingBalance }`.
- `POST/PATCH/DELETE /api/finance/transactions[/:id]` — `{ kind: income|expense|transfer, amount > 0, category, note,
  date, accountId?, toAccountId? }` (a transfer needs both accounts).
- `GET /api/finance/transactions?month&q&kind&category&accountId&limit` — search; `GET /api/finance/export` — CSV.
- `PUT /api/finance/budgets { category, monthlyLimit }`, `DELETE /api/finance/budgets/:id`.

### AI suggestions (Claude)

Optional. Set `ANTHROPIC_API_KEY` (in `.env` locally, in the Vercel project for production) to turn on:

- `GET /api/ai` → `{ enabled, model }`. The website and app hide the AI buttons when `enabled` is false.
- `POST /api/ai/suggest-tasks { goalId?, hint? }` → `{ suggestions: [{ title, sessions, eisenhower }] }`: next tasks for a
  goal (or for today), based on its open / finished tasks. Nothing is saved; the client adds the ones the user picks.
- `POST /api/ai/breakdown { title, notes?, existing? }` → `{ steps }`: splits a task into subtasks.
- `POST /api/ai/plan-day { note? }` → `{ picks: [{ taskId, why }], newTasks }`: a morning plan.
- `GET /api/ai/coach?period=day|week` → `{ line }`: one encouraging line from the user's own numbers.
- `POST /api/ai/chat { messages: [{ role, content }] }` → `{ reply, actions, remembered }`: the "Ask AI" assistant, a small
  tool-using agent (`src/lib/assistant.ts`). It reads tasks, goals, focus stats, the timer and money through tools, and
  proposes **actions** (`AiAction`: create/update/delete task, create goal with tasks, log money, set budget, start
  focus, start a break). Nothing is written until the user taps an action; the client then sends its `requests` through
  the normal endpoints. It keeps a **memory** of lasting facts about the user (`User.aiMemory`) to personalise answers.
- `POST /api/ai/quick-add { text, schedule? }` → `{ summary, actions }`: a spoken or typed brain dump becomes separate
  tasks (with time slots around existing tasks when `schedule`) plus money entries.
- `GET /api/ai/insights` → `{ insights }`: 3-5 observations from the user's numbers.
- `POST /api/ai/plan-goal { goalId, deadline?, perWeek?, note? }` → `{ summary, actions }`: a goal broken into dated tasks.
- `GET /api/ai/memory`, `DELETE /api/ai/memory[/:id]`: what the assistant remembers.

It uses the small, fast **Claude Haiku 5.5** (`claude-haiku-5-5`) at low effort; override with `ANTHROPIC_MODEL`.
Each user gets `AI_HOURLY_LIMIT` (default 60) requests per hour per server instance.

## Production (Vercel)

Vercel project `focus-system-api` with Root Directory `backend`. Every push to `main` deploys automatically
(zero-config Express: `src/server.ts` default-exports the app; the output is CommonJS so it loads however Vercel
packages the function). Environment variables (Production): `DATABASE_URL`, `DIRECT_URL`, `AUTH_SECRET`, `CORS_ORIGINS`,
`WEBSITE_URL`, for calendar sync `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and for AI suggestions `ANTHROPIC_API_KEY`.

**Database migrations are applied manually** before pushing a schema change (`GET /api/health?deep=1` returns 503 if the
database is behind):

```bash
npx prisma migrate dev --name <change>   # create the migration locally
npx prisma migrate deploy                # apply it to Neon (uses DIRECT_URL from .env)
```

The full endpoint list is in the [root README](../README.md#api).
