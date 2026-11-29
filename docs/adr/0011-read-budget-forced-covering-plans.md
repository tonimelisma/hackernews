# 0011. A read budget: forced covering plans, no periodic ANALYZE, a health check that reads nothing

- Status: accepted
- Date: 2026-11-29 (measured on a synthetic database of 160,000 stories, 87 MB)

## Context and problem

On the production host (a slow network disk at about 20 random reads a second, swap in use, a
384 MB container) the process read about 160 KB/s while idle and kept the disk busy half the
time; its health check timed out several times a day and Docker marked a slow app unhealthy.
Measured from a cold cache, the work that ran while nobody used the app was:

- the worker's `ANALYZE` every 15 minutes: every index, 12 MB per cycle;
- the worker's staleness query: with `sqlite_stat4` samples the planner sent it through the
  non-covering `idx_stories_time` and read every story row of the last month, 5 MB per cycle
  (with `sqlite_stat1` alone, or no statistics, it used the covering `(time, updated)` index);
- the health check, `GET /api/v1/stories?timespan=Day&limit=1` every 30 s: not a full-table
  scan or sort, but it read every story row of the last day (about 400 rows, 172 KB) to sort them
  by score and return one.

ADR 0005 had chosen statistics refreshed every cycle plus `INDEXED BY` for the story query. The
refresh was itself the largest reader, and statistics flipped the one query it did not pin.
Serves HN-007, HN-032, HN-074, HN-079.

## Decision drivers

- Fix performance by doing less work (ADR 0008): idle should read close to nothing.
- Plans must not depend on statistics that change underneath them.
- A health check must answer "is the process up" without competing for the disk.

## Considered options

### Keep refreshing statistics, cheaper (`PRAGMA optimize`, `analysis_limit`)

- Good: the planner keeps current estimates for unforced queries.
- Bad: still a periodic read, and stat4 estimates are what flipped the staleness plan.
- Failure modes: a plan changes after a refresh and a query reads the month's rows again.

### Force every plan that matters onto a covering index; no periodic ANALYZE or VACUUM

- Good: plans are fixed in the code and tested; the time-window queries read only index pages,
  plus the rows they return.
- Bad: each hot query names its index; a new query needs its plan decided and tested.
- Failure modes: a forced index that is dropped makes the statement fail to prepare, loudly, in
  tests and at the first request, rather than silently getting slower.

## Decision

- Migration 004 replaces `idx_stories_time (time DESC)` and `idx_stories_time_updated (time,
  updated)` with one `idx_stories_time_score_updated (time, score, updated)`.
- Day, Week and Month pick their page's ids from that index alone and then read only those rows
  (`WHERE id IN (SELECT id … INDEXED BY idx_stories_time_score_updated … LIMIT ? OFFSET ?)`). Year
  and All keep walking `idx_stories_score`. The worker's staleness query forces the new index.
- The worker runs neither `ANALYZE` nor `VACUUM`. The statistics from migration 002 stay; nothing
  hot depends on them.
- The connection is opened for a small container: WAL, `synchronous=NORMAL`, a 16 MiB page cache
  (the hot working set is a few MB), no mmap, in-memory temp storage.
- `GET /healthz` answers from the process without running a statement; hosts' health checks and
  uptime checks use it.

## Consequences

Cold-cache cost (synthetic 87 MB database): Day limit 1 172 KB → 40 KB, the staleness query
5,256 KB → 268 KB, no 12 MB `ANALYZE` per cycle, `/healthz` 0 KB. The first start after the
release builds the new index: one read of the stories table (83 MB, 0.3 s on a fast local disk,
longer on a slow one) before the server listens. Profile queries with `EXPLAIN QUERY PLAN` and
the `[slow-query]` log, not wall time.

## Confirmation

`tests/integration/storyService.test.js` "plans every timespan on its index, reading story rows
only for the page returned" (HN-007); `tests/integration/worker.test.js` "runs neither ANALYZE nor
VACUUM" (HN-032) and "finds stale stories from the (time, score, updated) index alone" (HN-007);
`tests/unit/migrator.test.js` migration 004; `tests/unit/database.test.js` pragmas (HN-079);
`tests/integration/api.test.js` "GET /healthz" (HN-074).

## Retirement proof

Measurements on the real data size showing that unforced plans with periodically refreshed
statistics read no more, idle and per request.

## Reversal plan

Roll back migration 004 (restores the two indexes), restore the old `INDEXED BY` names and the
`ANALYZE` call in `worker.js`. A small change, plus one table read to rebuild the indexes.
