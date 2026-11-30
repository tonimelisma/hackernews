# Architecture

How the code is built and why. Decisions behind the structure are in [adr/](adr/); the API, schema
and test setup are detailed in [design/](design/).

## System Overview

HackerNews aggregator with a single Node.js process and a SQLite database, shipped as a signed multi-arch Docker image (see [release.md](release.md)).

| Component | Runtime | Entry Point | Purpose |
|-----------|---------|-------------|---------|
| Web Server | Node.js/Express | `bin/www` → `app.js` | REST API + static frontend |
| Background Worker | Integrated (`startWorker()`) | `worker.js:syncOnce()` | Sync stories from HN, update scores |
| Frontend | React (Vite) | `hackernews-frontend/src/index.jsx` | SPA served as static files |
| Database | SQLite (better-sqlite3) | `services/database.js` | Stories, users, hidden |

## Release & Runtime Contract

CI never deploys and reaches nothing but the registry. A release is a signed, multi-arch image that CI publishes on every green `main` commit; hosts pull it however they like (production is documented in a private repository, [ADR 0013](adr/0013-production-documented-in-private-ops-repo.md)). Tags, signature verification, provenance and the runtime contract (uid 1000, read-only root, writes only to `/data` and `/tmp`, port 3000, health check, env, admin CLI, backup) are in [release.md](release.md).

```
ci.yml flow:
  tested (script/ci-tested-tree: did this exact tree already pass CI gate?)
  workflows (actionlint)
  backend-tests (lint + jest + npm audit --omit=dev)     skipped for a tested tree
  frontend-tests (vitest + build + npm audit)            skipped for a tested tree
       ↓ all pass or skipped
  image ×2 (linux/amd64 on ubuntu-24.04, linux/arm64 on ubuntu-24.04-arm):
        PR:     build → scripts/image-smoke.sh
        main:   build → push by digest (+ provenance, SBOM) → pull → scripts/image-smoke.sh
        skipped on a PR whose tree already passed; never skipped on a main push
       ↓ both pass (main only)
  release: index of both digests → tags :<sha> and :latest → cosign sign (keyless) → cosign verify
  CI gate: every job passed or skipped → uploads ci-passed-<tree>, the proof `tested` looks for
```

Each tree is tested once ([ADR 0012](adr/0012-ci-tests-each-tree-once.md)): a description edit, a
re-run or the push of a squash merge whose tree the PR tested skips the test jobs. The weekly run
skips nothing.

### Local Docker Testing

```bash
# Build and run locally from source
SECRET=anysecret docker compose -f docker-compose.dev.yml up --build

# Or run the published image under the runtime contract (uid 1000, no capabilities)
# (scripts/image-smoke.sh <image> checks any image against the contract)
SECRET=anysecret docker compose up

# Test it
curl "http://localhost:3000/api/v1/stories?timespan=Day&limit=3"

# Tear down
docker compose -f docker-compose.dev.yml down
```

### Dockerfile Details

Multi-stage build:
Both stages use `node:24-alpine` pinned by digest (Dependabot proposes digest/minor updates; a Node major moves `.node-version`, CI and the Dockerfile together).

1. **Builder stage** (python3/make/g++ for native modules):
   - `npm pkg delete scripts.prepare` to skip husky in Docker
   - `npm ci --omit=dev` for backend deps
   - `npm ci` for frontend deps
   - Frontend build (`vite build` → `hackernews-frontend/build/`)
   - Creates an empty `/data` (the schema comes from the migrations on first start)
2. **Runtime stage** (+ wget + sqlite3):
   - Copies `node_modules`, frontend build and the empty `/data`, which belongs to `node` and the image runs as `USER node` (guarded by `tests/unit/dockerfile.test.js`)
   - Copies only the app source files needed at runtime (`bin`, `routes`, `services`, `util`, `migrations`, plus `scripts/users.js` and `scripts/migrate.js` — not all of `scripts/`, which is dev tooling; guarded by `tests/unit/dockerfile.test.js`)
   - Real data lives in a volume mounted over `/data`

## Process Diagram

```
┌──────────────┐     ┌───────────────┐     ┌──────────┐
│   Frontend   │────▶│  Express API  │────▶│  SQLite  │
│  (React SPA) │     │  /api/v1/*    │     │   (WAL)  │
└──────────────┘     └───────────────┘     └──────────┘
                            ▲                    ▲
                     ┌──────┴────────┐          │
                     │  setInterval  │          │
                     │  (15 min)     │──────────┘
                     │  syncOnce()   │──────▶ HN API
                     └───────────────┘
```

## Directory Structure

```
hackernews/
├── app.js                          # Express app (/healthz, middleware, routes, static)
├── bin/www                         # HTTP server bootstrap + SECRET validation + worker init
├── worker.js                       # Background sync worker (syncOnce, startWorker: the 15-minute loop)
├── package.json                    # Backend dependencies + scripts
│
├── routes/
│   └── api.js                      # All API endpoints (/stories, /hidden, /login)
│
├── services/
│   ├── database.js                 # SQLite singleton (getDb runs migrations, setDb for tests)
│   ├── migrator.js                 # Database migration runner (runMigrations, rollback, status)
│   ├── storyService.js             # Story + hidden-story queries
│   ├── userService.js              # users table: get/create/setPasswordHash/revokeSessions/list
│   ├── auth.js                     # scrypt password hashing + credential verification
│   └── hackernews.js               # HN API client + story import/update
│
├── migrations/
│   ├── 001-initial-schema.js       # Initial tables: stories, users, hidden + indexes
│   ├── 002-analyze-statistics.js   # ANALYZE — query-planner stats shipped with the schema
│   ├── 003-local-passwords.js      # users.password_hash, token_version, created_at
│   ├── 004-story-time-score-index.js # one (time, score, updated) index for time windows and staleness
│   └── 005-drop-story-kids.js      # drops stories.kids (comment ids nothing read)
│
├── util/
│   ├── config.js                   # dotenv config (limitResults)
│   ├── dbLogger.js                 # Per-request DB operation & cache analytics logging
│   ├── metrics.js                  # Per-minute [resources] and [http] lines, request timing middleware
│   ├── slowQueries.js              # [slow-query] lines: statements over 200 ms with their plan
│   └── middleware.js               # unknownEndpoint (404) + errorHandler (500)
│
├── hackernews-frontend/            # React Vite project
│   ├── package.json                # Frontend dependencies
│   ├── index.html                  # Vite entry HTML (project root, not public/)
│   ├── vite.config.js              # Vite + Vitest config
│   ├── public/                     # Static assets (copied to build/)
│   ├── build/                      # Production build output (gitignored)
│   └── src/
│       ├── index.jsx               # createRoot entry point (React 19)
│       ├── App.jsx                 # Main component: stories, auth, timespan filtering, optimistic hide, timespan persistence
│       ├── App.css                 # Styles
│       ├── hooks/
│       │   └── useTheme.js        # System dark/light mode detection (prefers-color-scheme)
│       ├── components/
│       │   ├── Story.jsx           # Single story card (favicon, title, author, score, time, hide)
│       │   └── StoryList.jsx       # Virtualized story list (react-virtuoso) with hidden filtering
│       └── services/
│           ├── storyService.js     # Axios client for /stories, /hidden
│           └── loginService.js     # Axios client for /login, /logout, /me
│
├── tests/                          # Backend test suites
│   ├── setup.js                    # Console suppression + in-memory SQLite setup
│   ├── unit/                       # Pure unit tests
│   └── integration/                # Tests with in-memory SQLite + supertest
│
├── scripts/                        # Utility scripts
│   ├── migrate.js                  # CLI: node scripts/migrate.js [up|rollback|status]
│   ├── users.js                    # CLI: node scripts/users.js [list|add|set-password|revoke-sessions]
│   ├── cloud-setup.sh              # SessionStart hook: Node 24 + npm ci in Claude Code cloud sessions only
│   ├── image-smoke.sh              # Check an image against the runtime contract (CI runs it on every build)
│   ├── preview.sh                  # Run the app on a seeded throwaway DB and screenshot it, then clean up
│   ├── seed-preview.js             # Seeds preview.sh's throwaway DB (sample stories + test account)
│   └── screenshot.sh / screenshot.js # Headless-Chrome screenshot over the DevTools protocol
│
├── docs/                           # Requirements, architecture, ADRs, design notes, lessons (docs/index.md)
│
├── Dockerfile                     # Multi-stage Docker build (node:24-alpine)
├── docker-compose.yml             # Local only: the CI image under the runtime contract
├── docker-compose.dev.yml         # Local dev: builds from source, app on port 3000
├── .dockerignore                  # Files excluded from Docker build
├── .github/workflows/ci.yml      # CI: actionlint, tests, multi-arch image build + contract smoke test, signed release to GHCR
├── .github/dependabot.yml        # Weekly updates for action SHAs and the base-image digest
├── .husky/pre-commit              # Pre-commit hook (lint-staged → ESLint)
├── eslint.config.js               # ESLint flat config (backend)
├── CLAUDE.md                       # Process, invariants and Definition of Done (AGENTS.md links to it)
└── jest.config.js                  # Backend Jest configuration
```

## Data Flow

### Story Fetch (Frontend → Backend → SQLite)
1. Frontend waits for `GET /api/v1/me` to settle, then calls `GET /api/v1/stories?timespan=Day`
2. `routes/api.js` parses timespan, limit, skip
3. `storyService.getStories()` runs SQL against SQLite with forced `INDEXED BY` hints: Day–Month pick the page from the `(time, score, updated)` index and read only its rows (see [design/database.md](design/database.md))
4. SQL query handles everything in one step: time filter + hidden exclusion + score sort + pagination
5. If authenticated, hidden story IDs are excluded via `WHERE id NOT IN (...)` in the SQL query
6. Response: JSON array of stories

### Background Worker (startWorker → HN API → SQLite)
1. `bin/www:onListening()` calls `startWorker()` from `worker.js`: a `syncOnce()` at start and every 15 minutes; a cycle still running when the next is due is skipped with a `[job] sync skipped` line, and a cycle that throws is logged and the loop goes on
2. `syncOnce()` from `worker.js`:
   - Fetch ~1200 unique story IDs from HN API (`newstories` + `topstories` + `beststories`); every request times out after 10 s, and failed items are summed up in one `[hn]` line
   - Check which IDs are missing from SQLite via `checkStoryExists()`
   - Add missing stories via `INSERT OR REPLACE`
   - Update scores for stale stories, tiered by age: 1h/6h/48h, batch limit 500; the staleness query reads only the `(time, score, updated)` index, and a story that came back unchanged only gets its `updated` time moved
   - Log one `[job]` line with what it did and what it cost (see [Observability](#observability))
3. All writes happen in SQLite transactions for performance
4. Graceful shutdown: SIGTERM/SIGINT stop the worker loop, close server and DB

### Static File Serving
Express serves the Vite build output from `hackernews-frontend/build/` with a two-tier caching strategy:
- **`/assets/*`** (hashed filenames): `Cache-Control: public, max-age=31536000, immutable`
- **`index.html`**: `Cache-Control: no-cache`

### Authentication (Frontend → Backend → JWT Cookie)
1. Frontend POSTs `{ username, password }` to `/api/v1/login` (rate limited per client IP)
2. `auth.verifyCredentials()` looks up the user and checks the password against its scrypt hash; unknown users and users without a password are hashed against a dummy so timing is uniform
3. Success → issue JWT `{ username, tv: token_version }` (365d expiry) as HTTP-only cookie; failure → `401`. Login never creates users — accounts come only from `scripts/users.js`
4. Cookie (`token`) sent automatically with all `/api` requests (httpOnly, secure in prod, sameSite=strict)
5. On page load, frontend calls `GET /me` before fetching stories to check login state — this also refreshes the JWT+cookie (rolling expiry)
6. Protected routes (`/hidden`, `/me`) and the optional auth on `/stories` verify the JWT, then require the user row to exist with `token_version` equal to the token's `tv` (missing `tv` = 0, for pre-migration cookies)
7. Logout: `POST /logout` clears this browser's cookie only; other browsers stay logged in. `scripts/users.js revoke-sessions` bumps `token_version` to log out every browser

Each `/login` response includes `X-Login-Request-Id` for browser-to-server log correlation. Login outcomes are logged as `[login] requestId=… outcome=…` lines, intentionally omitting passwords, tokens, and usernames.

Why accounts are local rather than Hacker News logins: [ADR 0003](adr/0003-local-password-accounts.md).

## Observability

Everything is in the logs, on by default, at most a few lines a minute:

| Line | When | What it says |
|------|------|--------------|
| `[db] opened size=…MB pages=… freePages=… pageSize=… cache=16MiB` | once, at start | database size and free pages, the page cache |
| `Migration <name> applied in N ms` | each migration applied | how long the start was held up |
| `[db] migrations applied=N walTruncated=…KB in N ms` | at start, when migrations ran | the WAL space a table-rewriting migration used, given back |
| `[resources] window=60s fsRead=…KB fsWrite=…KB cpuUser=…ms cpuSys=…ms majorFaults=… slowQueries=… rss=…MB(±…) heap=… external=… total: …` | every minute (`bin/www`) | what the process cost the machine that minute. `fsRead` counts bytes the kernel had to fetch from storage for this process, including page faults; `majorFaults` separates reads caused by memory pressure (re-reading the binary, swap-ins) from file reads |
| `[http] window=60s requests=… p50=… p95=… max=… routes: GET /api/v1/stories n=… p50=… max=…; …` | each minute with `/api` traffic | response times; unmatched paths share one `404` entry |
| `[job] sync ids=… missing=… added=… stale=month:…,week:…,day:… fetched=… changed=… unchanged=… rowsRead=… rowsWritten=… ms=… fsRead=…KB fsWrite=…KB cpu=…ms` | each worker cycle | what the cycle did and cost |
| `[http] client error status=… type=… METHOD /path` | a request rejected as a client error (malformed JSON) | which route got bad input; never the body |
| `[hn] story lists failed: …` / `[hn] items requested=… failed=… first=<id>: …` | when the Hacker News API fails | one line per failed list fetch or per batch of items |
| `[slow-query] ms=… rows=… sql="…" plan="…" [suppressed=N]` | a statement over 200 ms | the statement and its `EXPLAIN QUERY PLAN`; each SQL at most once a minute, five lines a minute |

Every statement on the production connection is timed by `util/slowQueries.js`, which wraps
`db.prepare` in `services/database.js` (`run`, `get`, `all`). `/healthz` is not logged by `morgan`,
so a 30 s health check does not fill the log.

## Environment Variables

### Backend

| Variable | Required | Description |
|----------|----------|-------------|
| `NODE_ENV` | No | `"production"` for production, `"ci"` for CI tests |
| `SECRET` | Yes | JWT signing secret. Validated on startup in `bin/www` — server exits if missing |
| `PORT` | No | HTTP listen port (default: 3000) |
| `SQLITE_PATH` | No | Path to SQLite database file (default: `./data/hackernews.db`) |
| `DISABLE_WORKER` | No | `true` skips the background HN sync in `bin/www` (used by `scripts/preview.sh`; never set in production) |

### Config Constants (`util/config.js`)

| Constant | Value | Description |
|----------|-------|-------------|
| `limitResults` | 500 | Max stories per API response |

### Frontend (`hackernews-frontend/src/services/`)

The frontend uses relative URLs (`/api/v1/`) for all API calls. In development, Vite's proxy (`vite.config.js`) forwards `/api` requests to the backend on port 3001.

## Constraints the code relies on

- **Database access** ([ADR 0001](adr/0001-sqlite-single-file-database.md)): `getDb()` opens
  SQLite lazily with WAL and foreign keys and runs pending migrations
  ([ADR 0006](adr/0006-versioned-migrations-on-startup.md)); `setDb()` injects `:memory:`
  databases for tests, and `clearDatabase()` in `tests/setup.js` empties every table between
  tests.
- **One query per story page**: `getStories()` filters by time, excludes hidden IDs, sorts by score
  and paginates in one statement, with a forced index per timespan; Day–Month choose the page's
  ids from the `(time, score, updated)` index and read only those rows
  ([ADR 0011](adr/0011-read-budget-forced-covering-plans.md)). There is no client-side sorting or
  cache.
- **Worker**: `worker.js` exports `syncOnce()` (one cycle) and `startWorker()` (the one loop,
  which `bin/www` starts): a cycle at start and every 15 minutes, never two at once. A cycle fetches about 1200 unique IDs and
  updates at most 500 stale stories per tier. Nothing runs `ANALYZE` or `VACUUM` on a timer
  ([ADR 0011](adr/0011-read-budget-forced-covering-plans.md)).
- **Health**: `GET /healthz` checks that the database connection is open and runs no statement;
  it is outside `/api` and the request log.
- **Errors**: route handlers answer their own failures with `500 {"error":"internal server error"}`;
  `errorHandler` in `util/middleware.js` does the same for anything else, except that a 4xx set by
  middleware (a malformed JSON body) keeps its status with `{"error":"bad request"}` and is logged
  as one `[http] client error status=… type=… METHOD /path` line, because the error object holds
  the raw body (on `/login`, a password). Internal messages are logged, never sent.
- **Input validation**: `/stories` maps unknown timespans to All; `/login` accepts only
  `{ username, password }` passing `auth.isValidUsername()` and a 1–1024 character password;
  `/hidden` takes a non-negative integer.
- **Sessions** ([ADR 0003](adr/0003-local-password-accounts.md),
  [ADR 0004](adr/0004-jose-for-jwt.md)): a JWT `{ username, tv }` in an httpOnly cookie; every
  authenticated request loads the user row and compares `tv` with `token_version`; a missing `tv`
  is 0. `GET /me` re-issues the cookie, so active users stay logged in; tokens survive releases as
  long as `SECRET` stays the same.
- **Hidden stories** ([ADR 0007](adr/0007-hidden-stories-server-side.md)): server-side only;
  `getHidden` returns `[]` for unknown users; the client removes a story optimistically and
  restores it if the POST fails.
- **Frontend**: `StoryList` renders through `<Virtuoso useWindowScroll>`; the timespan is saved in
  `localStorage` (`timespan`, `{ value, timestamp }`) and restored when under 3 hours old; the
  theme follows `prefers-color-scheme` through Bootstrap's `data-bs-theme`, set before first paint
  by an inline script allowed by its CSP hash ([ADR 0009](adr/0009-csp-script-hash.md)).
- **Static files**: `index.html` with `Cache-Control: no-cache`; hashed `/assets/*` with
  `max-age=1y, immutable`.
- **Logging**: `console.error` for errors, `console.log` for operational lines; per-request
  `[db]` lines from `util/dbLogger.js`; `[login] requestId=… outcome=…` lines without usernames,
  passwords or tokens; the observability lines below. `tests/setup.js` silences the console in
  tests.
- **Release** ([ADR 0002](adr/0002-signed-image-release-at-arms-length.md)): CI deploys nothing
  and holds no host credentials; this repository holds no host facts
  ([ADR 0013](adr/0013-production-documented-in-private-ops-repo.md)). The signing identity is `ci.yml` on `refs/heads/main`; changing the
  workflow path or the branch name is coordinated with every host that verifies it.
- **Footprint** ([ADR 0008](adr/0008-zero-budget-small-machine.md)): $0 running cost, sized for a
  1 GB, 0.25 vCPU machine on a slow disk.
