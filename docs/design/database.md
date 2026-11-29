# Database — SQLite

## Overview

The app uses SQLite via `better-sqlite3` with WAL mode enabled for concurrent read/write support. The database file location is configurable via `SQLITE_PATH` environment variable (default: `./data/hackernews.db`).

Schema is managed via numbered migration files in `migrations/`. On first database use, `services/database.js` calls `runMigrations()` from `services/migrator.js`, which runs any pending migrations and tracks them in the `schema_migrations` table. CLI: `node scripts/migrate.js [up|rollback|status]`.

## Schema

### Stories

```sql
CREATE TABLE IF NOT EXISTS stories (
  id INTEGER PRIMARY KEY,
  by TEXT,
  descendants INTEGER,
  score INTEGER,
  time INTEGER NOT NULL,
  title TEXT,
  url TEXT,
  updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stories_score ON stories(score DESC);
-- migration 004 replaced idx_stories_time (time DESC) and idx_stories_time_updated (time, updated)
CREATE INDEX idx_stories_time_score_updated ON stories(time, score, updated);
```

Migration 005 dropped `kids`, the API's comment ids: nothing read them, and because they came
before `score`, `time`, `title` and `url` in each row, reading those walked the overflow pages of
stories with many comments. `DROP COLUMN` rewrote each row in place; the file kept its size and
the pages it freed are reused by new rows.

| Column | Type | Description |
|--------|------|-------------|
| `id` | INTEGER PRIMARY KEY | HN story ID (natural numeric order) |
| `by` | TEXT | Author username |
| `descendants` | INTEGER | Comment count |
| `score` | INTEGER | HN score (upvotes) |
| `time` | INTEGER NOT NULL | Story timestamp (epoch milliseconds) |
| `title` | TEXT | Story title |
| `url` | TEXT | Link URL (NULL for self-posts like Ask HN) |
| `updated` | INTEGER NOT NULL | Last sync timestamp (epoch milliseconds) |

### Users

```sql
CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY
);
-- migration 003-local-passwords
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN created_at INTEGER;
```

| Column | Type | Description |
|--------|------|-------------|
| `username` | TEXT PRIMARY KEY | Account name (case-sensitive). Accounts that predate local passwords keep their original HN username, which is also the key of their `hidden` rows |
| `password_hash` | TEXT | `scrypt$N$r$p$<salt b64>$<key b64>`, or NULL = cannot log in until set via `scripts/users.js set-password` |
| `token_version` | INTEGER NOT NULL DEFAULT 0 | Must equal the session JWT's `tv` claim (missing `tv` = 0). Bumped by `scripts/users.js revoke-sessions` to log out every browser |
| `created_at` | INTEGER | Account creation (epoch ms); NULL for pre-migration accounts |

Rows are created only by `scripts/users.js add` — neither login nor hiding a story creates users.

### Hidden

```sql
CREATE TABLE IF NOT EXISTS hidden (
  username TEXT NOT NULL,
  story_id INTEGER NOT NULL,
  added_at INTEGER DEFAULT (unixepoch() * 1000),
  PRIMARY KEY (username, story_id)
);
CREATE INDEX IF NOT EXISTS idx_hidden_username ON hidden(username);
```

| Column | Type | Description |
|--------|------|-------------|
| `username` | TEXT NOT NULL | Owning account's `users.username` |
| `story_id` | INTEGER NOT NULL | Hidden story ID |
| `added_at` | INTEGER | Timestamp when hidden (epoch milliseconds) |

### Schema Migrations

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
```

| Column | Type | Description |
|--------|------|-------------|
| `version` | INTEGER PRIMARY KEY | Migration number (e.g., 1 for 001-initial-schema) |
| `name` | TEXT NOT NULL | Migration filename without extension |
| `applied_at` | TEXT NOT NULL | ISO 8601 timestamp when migration was applied |

## Indexes

| Index | Columns | Purpose |
|-------|---------|---------|
| `idx_stories_score` | `score DESC` | `ORDER BY score DESC` for Year and All |
| `idx_stories_time_score_updated` | `time, score, updated` | Day/Week/Month pages and the worker's staleness query, both from the index alone; a refresh touches one entry, next to the old one |
| `idx_hidden_username` | `username` | Fast hidden story lookups per user |

## Query plans ([ADR 0011](../adr/0011-read-budget-forced-covering-plans.md))

`getStories` runs `WHERE time > ? ORDER BY score DESC LIMIT ? OFFSET ?`. No index serves both a
range on `time` and an order on `score`, so every plan that matters is forced with `INDEXED BY`
and tested with `EXPLAIN QUERY PLAN`:

- **Day / Week / Month:** the page's ids come from `idx_stories_time_score_updated` alone: the
  window is a range of the index, each entry carries the score, and the sort runs over index
  entries; then only the rows of that page are read by primary key. Before, the time-only index
  meant reading every story row in the window to learn its score (the health check's "Day, limit
  1" read about 400 rows).
- **Year / All:** walk `idx_stories_score` from the top and stop at `LIMIT` matches. Year matches
  about 89% of rows; a time-index plan reads and sorts the whole window (**14–17 s** measured on
  prod).
- **Worker staleness:** `idx_stories_time_score_updated` covers `time > ? AND updated < ?`; with
  `sqlite_stat4` samples the unforced planner chose the time-only index and read every row of the
  month (5 MB a cycle on an 87 MB database).

Nothing runs `ANALYZE` after migration 002: a full `ANALYZE` read every index (12 MB of 87 MB)
every cycle, and its estimates are what flipped the staleness plan. `VACUUM` does not run either.

## Connection Management

| Component | Behavior |
|-----------|----------|
| `services/database.js` | Lazy singleton — `getDb()` opens SQLite on first call, sets the pragmas below, wraps `prepare` with the slow-statement log, runs pending migrations (then truncates the WAL if any ran), logs `[db] opened size=…` |
| `services/database.js:setDb()` | Allows tests to inject an in-memory `:memory:` database |
| `services/database.js:initSchema()` | Wrapper around `runMigrations()` for backward compatibility with test setup |
| `services/migrator.js` | Reads `migrations/*.js`, runs pending `up()` in transactions, tracks in `schema_migrations` |
| `scripts/migrate.js` | CLI: `node scripts/migrate.js [up\|rollback\|status]` |
| `scripts/users.js` | CLI: `node scripts/users.js [list\|add\|set-password\|revoke-sessions]` (opens the DB via `getDb()`, so pending migrations run first) |

### Pragmas (set by `getDb()`)

| Pragma | Value | Why |
|--------|-------|-----|
| `journal_mode` | `WAL` | readers never wait for the worker's writes |
| `synchronous` | `NORMAL` | safe with WAL; one fsync per checkpoint, not per commit |
| `cache_size` | `-16384` (16 MiB) | holds the working set between requests: the recent part of the time index, recent story rows, the top of the score index |
| `mmap_size` | `0` | mapped pages are evicted with the OS file cache; the private cache is what keeps pages |
| `temp_store` | `MEMORY` | sorts (at most a month of index entries) never touch a temp file |
| `foreign_keys` | `ON` | |

## Query Patterns

### `getStories(timespan, limit, skip)` — `storyService.js`

Single SQL query handles everything:

```sql
-- Day / Week / Month: the page from the index, then its rows
SELECT id, by, descendants, score, time, title, url
FROM stories
WHERE id IN (
  SELECT id FROM stories INDEXED BY idx_stories_time_score_updated
  WHERE time > ? AND id NOT IN (...)
  ORDER BY score DESC
  LIMIT ? OFFSET ?)
ORDER BY score DESC

-- Year (with time > ?) and All (without)
SELECT id, by, descendants, score, time, title, url
FROM stories INDEXED BY idx_stories_score
WHERE time > ? AND id NOT IN (...)
ORDER BY score DESC
LIMIT ? OFFSET ?
```

This single query replaces the previous Firestore approach which required: L1 check → L2 cache check → Firestore query → client-side sort → Day-merge → hidden filter → slice.

### `getHidden(username)` — `storyService.js`

```sql
SELECT story_id FROM hidden WHERE username = ?
```

Concurrent requests for the same user are deduplicated via an in-flight promise (`hiddenPending`); no TTL cache.

### Worker — stale story detection

```sql
SELECT id FROM stories INDEXED BY idx_stories_time_score_updated
WHERE time > ? AND updated < ? ORDER BY updated ASC LIMIT ?
```

Runs every 15 minutes with three staleness tiers:
- **Daily stories** (last 24h): stale after 1h
- **Weekly stories** (last 7 days): stale after 6h
- **Monthly stories** (last 28 days): stale after 48h

Each query is capped at `WORKER_BATCH_LIMIT=500`.

### Worker — find latest story

```sql
SELECT id FROM stories ORDER BY id DESC LIMIT 1
```

### `upsertHidden` — `storyService.js`

```sql
INSERT OR REPLACE INTO hidden (username, story_id) VALUES (?, ?);
```

Naturally idempotent — hiding the same story twice is a no-op. Only reachable with a valid session, so the user row always exists.

### Session check — `userService.getUser` (every authenticated request)

```sql
SELECT username, password_hash, token_version, created_at FROM users WHERE username = ?
```

Primary-key lookup; the route compares `token_version` to the JWT's `tv`.

### Story import/update — `hackernews.js`

```sql
-- Add new stories (in a transaction)
INSERT OR REPLACE INTO stories (id, by, descendants, score, time, title, url, updated)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)

-- Refresh a story (in a transaction): rewrite it only if something changed ...
UPDATE stories SET descendants = @descendants, score = @score, updated = @now
WHERE id = @id AND (descendants IS NOT @descendants OR score IS NOT @score)
-- ... otherwise only move its refresh time
UPDATE stories SET updated = ? WHERE id = ?
```

All bulk operations use SQLite transactions for atomicity and performance.
