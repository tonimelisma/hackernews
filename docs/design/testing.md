# Testing Guide

## Running Tests

CI runs both full suites once per tree ([ADR 0012](../adr/0012-ci-tests-each-tree-once.md)).
Locally, run only the tests you wrote or touched (one file, or `-t "name"`); reproduce a CI
failure with only the failing test.

```bash
# Backend tests only (from repo root — no credentials or network needed)
npm test

# Frontend tests only
cd hackernews-frontend && npm test

# Both (from repo root)
npm test && cd hackernews-frontend && npm test && cd ..
```

## Test Architecture

### Backend (Jest + In-Memory SQLite + supertest)

| File | Type | Tests | What it covers |
|------|------|-------|----------------|
| `tests/unit/middleware.test.js` | Unit | 4 | `unknownEndpoint` (404), `errorHandler` (generic 500 body, a 4xx kept as `bad request`, logs the error) |
| `tests/unit/config.test.js` | Unit | 1 | `limitResults` constant |
| `tests/unit/hackernewsService.test.js` | Unit+DB | 20 | HN API functions (axios mocked): compact JSON with a 10 s timeout on every request, one summary line for failed items; SQLite operations, ctx tracking, updateStories summary (fetched/changed/unchanged), an unchanged story only gets its refresh time (a temp trigger counts rewrites), deleted stories' null score, getAllStoryIds dedup |
| `tests/unit/database.test.js` | Unit | 7 | getDb/setDb, runMigrations creates tables/indexes/schema_migrations, idempotent; on a temp file: the production pragmas, WAL truncated after migrations, statements timed, `[db] opened` line |
| `tests/unit/dbLogger.test.js` | Unit | 5 | createDbContext: read/write totals across tables, default count, the exact `[db]` line |
| `tests/unit/slowQueries.test.js` | Unit | 7 | Statements over 200 ms logged with time, rows and plan (fake clock); `run`/`get`/`all` timed; once a minute per SQL, five lines a minute, suppressed count, old entries forgotten; SQL flattened and truncated |
| `tests/unit/metrics.test.js` | Unit | 5 | `[resources]` line from injected `resourceUsage`/`memoryUsage` (512-byte blocks, µs CPU, deltas), slow-query count per window; `[http]` p50/p95/max per route, bounded samples, unmatched paths grouped as `404` |
| `tests/unit/migrator.test.js` | Unit | 21 | ensureMigrationsTable, runMigrations (order, skip, auto-create, tables, timestamps, duration logged), migration 002 sqlite_stat1, migration 003 adds password columns while preserving existing users/hidden and rolls back cleanly, migration 004 leaves exactly the score and `(time, score, updated)` indexes, keeps stories, rolls back; migration 005 drops `kids`, keeps every story's other values, rolls back to an empty column; rollback, status |
| `tests/unit/dockerfile.test.js` | Unit | 6 | Every base image pinned by digest; runtime image copies migrations/ (migration system) and scripts/users.js (account admin CLI) but not all of scripts/ (dev tooling), plus bin/routes/services/util; `/data` belongs to `node` and the image runs as `USER node` |
| `tests/unit/compose.test.js` | Unit | 13 | Local compose runs the published image under the runtime contract (no build, uid 1000, no capabilities, health check of `/healthz` in both compose files and the smoke test, timeout ≥ 10 s, capped logs); CI builds amd64 + arm64 natively, smoke-tests every image before release, tags `:<sha>` + `:latest` with provenance + SBOM, signs and verifies with cosign, publishes only from main; no workflow uses ssh/scp, dispatch triggers, secrets beyond `GITHUB_TOKEN`, or actions outside `actions/` `docker/` `sigstore/`; `id-token` only in `release`; every action SHA-pinned; an already-tested tree skips the test jobs but a main push still builds, checks and signs its image |
| `tests/unit/ciTestedTree.test.js` | Unit | 1 | Runs `tests/ci_tested_tree_test.sh`: `script/ci-tested-tree` skips a tree with a `ci-passed-<tree>` artifact, runs an untested one, and never skips a scheduled run |
| `tests/unit/cloudSetup.test.js` | Unit | 6 | Dependabot never proposes a Node major alone; `.claude/settings.json` runs `scripts/cloud-setup.sh` at SessionStart (timeout ≤ 600 s); the script is a silent no-op unless `CLAUDE_CODE_REMOTE=true`; `.node-version` matches CI and the Dockerfile; `seed-preview.js` refuses the real DB and seeds millisecond story times the Day query returns |
| `tests/unit/auth.test.js` | Unit | 26 | scrypt hash format/default params, verify correct/wrong/tampered/malformed, per-hash salt, username and new-password validation |
| `tests/integration/storyService.test.js` | Integration | 26 | storyService queries, upsertHidden never creates users, query caps, hiddenIds mutation guard, the plan of every timespan as `getStories` runs it (captured with `queryPlansDuring`), paging a time window with hidden stories |
| `tests/integration/api.test.js` | Integration | 53 | Full HTTP request/response via supertest: local-password login (success, wrong password, unknown user, no-password user, 400 validation incl. old HN payload, no credential logging, per-IP rate limit), sessions (pre-migration cookie stays valid, cookie upgraded to `tv`, simultaneous sessions, revoke-sessions, deleted user), `/healthz` (200 with no statement run, 503 with the database closed), `/api` request timing |
| `tests/integration/users.test.js` | Integration | 24 | userService, `auth.verifyCredentials`, and the `scripts/users.js` CLI (`list`, `add`, `set-password` keeps sessions + history, `revoke-sessions`, validation and usage errors) via its exported `run()` |
| `tests/integration/worker.test.js` | Integration | 17 | syncOnce() direct tests, compound staleness queries, batch limits, no ANALYZE or VACUUM, the staleness plan reads only the covering index, the `[job]` line, `startWorker()` (start and interval, no overlap, recovery after a throw, stop), utility functions, empty getAllStoryIds |
| **Total** | | **242** | |

### Frontend (Vitest + React Testing Library)

| File | Type | Tests | What it covers |
|------|------|-------|----------------|
| `src/App.test.jsx` | Component | 25 | App rendering, timespan, auth-first loading, login payload `{ username, password }`, per-status login errors (401/429/other), invite-only copy, login button disable, re-fetch on login, hide button visibility, timespan persistence |
| `src/components/StoryList.test.jsx` | Component | 2 | List rendering (react-virtuoso mocked) |
| `src/components/Story.test.jsx` | Component | 12 | Story card: title, author, score, time, favicon, hide, URL safety, hide button conditional |
| `src/hooks/useTheme.test.js` | Hook | 4 | Theme detection, live changes, cleanup |
| `src/services/storyService.test.js` | Unit | 3 | Axios calls for stories/addHidden |
| `src/services/loginService.test.js` | Unit | 4 | Axios calls for login, logout, getMe |
| **Total** | | **50** | |

## Key Technical Details

### Query plans as the code runs them

`queryPlansDuring(fn)` in `tests/setup.js` records every statement `fn` runs on the shared
connection and returns each with its `EXPLAIN QUERY PLAN`, so plan tests check the SQL the code
really sends rather than a copy of it.

### In-Memory SQLite for Tests

Backend tests use `better-sqlite3` with `:memory:` databases instead of disk-based SQLite files. The test setup creates a fresh in-memory database before tests and cleans it between tests:

```js
// tests/setup.js
const Database = require("better-sqlite3");
const { setDb } = require("../services/database");
const { runMigrations } = require("../services/migrator");

const connect = async () => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  const db = new Database(":memory:");
  setDb(db);
  runMigrations(db);
};

const clearDatabase = async () => {
  const { getDb } = require("../services/database");
  const db = getDb();
  db.exec("DELETE FROM hidden; DELETE FROM users; DELETE FROM stories;");
};
```

This means:
- **No credentials needed** — pure in-memory database
- **No network needed** — tests run offline
- **Fast** — tests complete in ~3 seconds
- **Isolated** — each test starts with a clean database

### Test Setup

`tests/setup.js` provides:
- `connect()` — suppresses console output, creates in-memory SQLite database
- `clearDatabase()` — truncates all tables between tests
- `closeDatabase()` — restores console output

Each test file imports setup and uses:
```js
beforeAll(async () => await db.connect());
afterEach(async () => {
  await db.clearDatabase();
});
afterAll(async () => await db.closeDatabase());
```

### JWT Signing in API Tests

Auth uses `jose` (pure-JS, works on all modern Node versions), so the API tests sign and verify real HS256 JWTs — no mocking needed. `createToken(username, claims)` in `tests/integration/api.test.js` builds a `SignJWT` with the test `SECRET`; with no claims it mints the pre-migration shape (`{ username }`, no `tv`) so the session-continuity tests exercise exactly what old browsers hold. Authenticated routes also require the user row, so tests seed one with `seedLegacyUser()` (no password) or `seedUser()` (password), and the "365d expiration" test decodes the cookie token with `jwtVerify` to assert `exp - iat === 365 * 24 * 60 * 60`. Auth tokens are sent via `Cookie` header (`.set("Cookie", "token=...")`) matching the HTTP-only cookie auth flow.

`jose` v6 is ESM-only. Plain Node 24 `require()`s it natively, but Jest's own module runtime can only load ESM from a CommonJS `require` when the VM modules API is enabled. So `npm test` and `npm run test:coverage` set `NODE_OPTIONS='--experimental-vm-modules --disable-warning=ExperimentalWarning'`; running `npx jest` directly without that flag fails `api.test.js` with "Must use import to load ES Module".

### Passwords and Rate Limiting in Tests

- Seeded users are hashed with low-cost scrypt parameters (`{ N: 1024, r: 8, p: 1 }`); `verifyPassword` reads the parameters back out of the stored hash, so these verify exactly like production hashes while keeping the suite fast.
- The login rate limiter is keyed per client IP and the app trusts one proxy hop, so the `login()` helper sends a unique `X-Forwarded-For` per call. The rate-limit test pins one IP to hit 429 and checks a different IP is unaffected — it no longer has to run last.
- The `scripts/users.js` CLI is tested through its exported `run(args, { readPassword, log, error })` with scripted password answers; `main()` is guarded by `require.main === module`.

### Worker Testing Strategy

`worker.js` exports `syncOnce()` (a single sync cycle) and `startWorker()` (the loop `bin/www` starts). `startWorker()` is tested with Jest fake timers and an injected `sync`: a cycle at start and per interval, no overlap, recovery after a throw, `stop()`. Tests import `syncOnce()` directly and mock `services/hackernews` to verify bootstrap, incremental sync, and score update logic. Stale-story detection tests seed the SQLite database directly and verify that queries return the correct results.

## Mock Strategy

### Backend

| Module | Mock Type | Reason |
|--------|-----------|--------|
| `better-sqlite3` | In-memory `:memory:` via `setDb()` | Fast, isolated test database |
| `axios` | `jest.mock("axios")` | Avoid real HTTP calls to HN API |
| `services/hackernews` | `jest.mock()` | Isolate worker tests from HN service |
| `console.log` | `jest.spyOn` | Suppress noise from production code |

### Frontend

| Module | Mock Type | Reason |
|--------|-----------|--------|
| `axios` | `vi.mock("axios")` | Avoid real HTTP calls |
| `dayjs` | `vi.mock("dayjs")` | Consistent time output |
| `./services/storyService` | `vi.mock()` | Isolate App component from API |
| `./services/loginService` | `vi.mock()` | Isolate App component from API (login, logout, getMe) |
| `react-virtuoso` | `vi.mock()` | Render all items synchronously in tests (jsdom lacks DOM measurements) |
| `./Story` | `vi.mock()` | Isolate StoryList from Story rendering |
| `window.matchMedia` | `Object.defineProperty` in `setupTests.js` | jsdom lacks matchMedia; needed for `useTheme` hook |
| `localStorage` | `vi.stubGlobal()` in `setupTests.js` | Node.js 22+ experimental localStorage conflicts with jsdom |

## Code Coverage

Coverage is collected via Jest (backend) and Vitest + v8 (frontend).

```bash
# Backend coverage
npm run test:coverage

# Frontend coverage
cd hackernews-frontend && npm run test:coverage
```

Both generate `text`, `text-summary`, and `lcov` reports. The `coverage/` directories are gitignored.

CI uploads coverage artifacts (14-day retention) via `actions/upload-artifact` (SHA-pinned).

## Regression Tests for Fixed Bugs

| Test File | Test Name | Original Bug |
|-----------|-----------|--------------|
| `storyService.test.js` | "does not mutate hiddenIds array" | `getStories` mutated caller's hiddenIds via `.sort()` |
| `storyService.test.js` | "returns empty array when user does not exist" | `getHidden` null pointer crash |
| `api.test.js` | "returns 400 for overlong username" | No length limit on username |
| `api.test.js` | "returns 400 for unsanitary username" | Overly restrictive username validation |
| `App.test.jsx` | "disables login button while login is in flight" | Double login POST from rapid button clicks |
| `App.test.jsx` | "re-fetches stories after login" | Stories not reflecting server-side hidden filtering after login |
| `App.test.jsx` | "waits for login state before fetching stories" | Articles loading before `/me` resolves and showing the wrong logged-out state |
| `api.test.js` | "keeps a pre-migration cookie (no tv claim) valid everywhere" | Replacing HN-proxied login must not log out existing sessions or lose hidden history |
| `users.test.js` | "sets a first password on a legacy account, keeping sessions and history" | Same, for the production rollout step |
| `migrator.test.js` | "preserves pre-existing users and hidden history" | Migration 003 must not alter existing account rows |
| `api.test.js` | "returns 401 for an existing user who has no password yet" | Password-less pre-migration rows must not be loggable-into |
| `dockerfile.test.js` | "copies the account admin CLI into the runtime image" | Admin CLI missing from runtime image (same class of bug as the migrations/ COPY) |
| `compose.test.js` | "runs the CI-built image from GHCR instead of building" | A build on the running machine saturated its disk (2026-09-29); images are built in CI only |
| `compose.test.js` | "never deploys to or reaches into anything but the registry" / "checks every image against the runtime contract before it can be released" | The repo publishes a signed image at arm's length; CI never reaches a host |
| `dockerfile.test.js` | "pins every base image by digest" | Clean builds: the same commit rebuilds on the same base |
| `dockerfile.test.js` | "gives /data to the node user and runs as node" | Fresh volume root-owned: app crashed as uid 1000 with `SQLITE_READONLY_DIRECTORY` (2026-11-21) |
| `compose.test.js` | "gives the health check at least 10 s before timing out" | Healthy app marked unhealthy: 3 × 5 s timeouts under disk contention (2026-09-29) |
| `compose.test.js` | "caps container log size" | Unbounded json-file container logs (42 MB after four weeks) |
| `hackernewsService.test.js` | "asks for compact JSON with a timeout on every request" | A request with no timeout could stall the sync for good; `?print=pretty` inflated every response |
| `hackernewsService.test.js` | "logs one line for all the items that failed" | An HN outage logged one full axios error object per item |
| `worker.test.js` | "skips a cycle while the previous one still runs, and logs it" | `setInterval` started a new cycle every 15 minutes even while the last one hung |
| `api.test.js` | "returns 400 for a malformed JSON body" / `middleware.test.js` "responds 500 with a generic message, not the internal one" | A malformed body answered 500 with the parser's message; internal messages reached clients |
| `hackernewsService.test.js` | "stores a deleted or flagged story's missing score as null" | Worker `updateStories` mishandling deleted/flagged stories with no score |
| `storyService.test.js` | "plans every timespan on its index, reading story rows only for the page returned" | The health check's "Day, limit 1" read every story row of the last day (2026-11-29) |
| `worker.test.js` | "runs neither ANALYZE nor VACUUM" / "finds stale stories from the (time, score, updated) index alone" | Idle disk reads: `ANALYZE` read every index each cycle and stat4 flipped the staleness query onto a non-covering index (2026-11-29) |
| `hackernewsService.test.js` | "only marks an unchanged story refreshed, without rewriting its data" | Every refresh rewrote the row, its comment ids and its score-index entry, changed or not |
| `api.test.js` | "answers 200 without running a single database statement" | Health check ran the Day story query, timed out under disk contention, Docker marked the app unhealthy 7 times a day (2026-11-29) |

## Image Smoke Test (runtime contract)

`scripts/image-smoke.sh <image>` runs an image the way a careful host would: `--user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp`, a fresh volume on `/data`, `DISABLE_WORKER=true`. It requires `/healthz` 200 within 60 s, the stories API to answer 200, `/data/hackernews.db` owned by uid 1000, every file in `migrations/` recorded in `schema_migrations`, `node scripts/users.js list` to succeed, and exit code 0 after `docker stop` (SIGTERM). Its `EXIT` trap removes the container and volume, even on failure, and confirms it. CI runs it on both platforms for every PR and, on main, on the exact pushed digest before anything is tagged. Verified 2026-11-23: passes on a local build; fails (`SQLITE_CANTOPEN`, "container exited") when `/data` is root-owned.

In a cloud session, `docker build` needs the proxy's CA inside the build (`/root/.ccr/README.md`); build from a scratch copy of the repo that adds it, never by changing the real Dockerfile.

## Looking at the Running App (screenshots)

`scripts/preview.sh [out-dir]` builds the frontend, seeds a throwaway SQLite DB (temp dir) with six sample stories and a test account `claude-preview` with a random password, starts `bin/www` on port 3100 with `DISABLE_WORKER=true`, logs in with `curl`, and saves `logged-out.png`, `logged-in.png` and `logged-in-dark.png` (default `./preview-shots/`, gitignored). Its `EXIT` trap stops the server and deletes the temp dir — and with it the test account — on success, failure or Ctrl-C, then confirms the removal (`[preview] cleaned up: …`). `PREVIEW_HOLD=1` keeps the server up for manual checks and prints the session cookie.

`scripts/screenshot.sh <url> <out.png> [--cookie token=<jwt>] [--dark] [--width N] [--height N] [--wait ms] [--until-gone css]` takes one screenshot through the Chrome DevTools protocol (`scripts/screenshot.js`, Node's built-in `WebSocket`, no Puppeteer). Chrome comes from `$CHROME_PATH`, `/usr/bin/google-chrome` (cloud VM) or Google Chrome's app bundle on macOS. It waits for the load event, network idle and no `.spinner-border` on the page (the app's loading spinners; change with `--until-gone`), so slow machines don't capture a half-loaded page. It prints page exceptions and `console.error` lines to stderr. Open the PNG with the Read tool to look at it.
