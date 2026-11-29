const { getDb } = require("./services/database");
const Remote = require("./services/hackernews");
const { createDbContext } = require("./util/dbLogger");

const WORKER_BATCH_LIMIT = 500;
const SYNC_INTERVAL_MS = 15 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// Score refresh tiers: stories posted within `window` and not refreshed for `staleAfter`.
// Month runs first; the stories it refreshes are no longer stale for the shorter tiers.
const TIERS = [
  { name: "month", window: 28 * DAY, staleAfter: 48 * HOUR },
  { name: "week", window: 7 * DAY, staleAfter: 6 * HOUR },
  { name: "day", window: DAY, staleAfter: HOUR },
];

// Forced onto the (time, score, updated) index so it never reads a story row: with stat4
// samples the planner chose a non-covering index and read every story of the month instead.
const STALE_SQL = `SELECT id FROM stories INDEXED BY idx_stories_time_score_updated
  WHERE time > ? AND updated < ? ORDER BY updated ASC LIMIT ?`;

const kb = (blocks) => Math.round((blocks * 512) / 1024);

// One sync cycle: add the stories Hacker News lists that are missing here, refresh the stale
// ones, and log one [job] line with what it did and what it cost.
const syncOnce = async () => {
  const ctx = createDbContext();
  const start = performance.now();
  const usageBefore = process.resourceUsage();
  const db = getDb();
  const job = { ids: 0, missing: 0, added: 0, stale: {}, fetched: 0, changed: 0, unchanged: 0 };

  try {
    const allRemoteIds = await Remote.getAllStoryIds();
    job.ids = allRemoteIds.length;
    if (allRemoteIds.length > 0) {
      const missingIds = Remote.checkStoryExists(allRemoteIds, ctx);
      job.missing = missingIds.length;
      if (missingIds.length > 0) {
        job.added = await Remote.addStories(missingIds, ctx);
      }
    }
  } catch (e) {
    console.error("error loading stories:", e);
  }

  try {
    const stale = db.prepare(STALE_SQL);
    for (const tier of TIERS) {
      const now = Date.now();
      const ids = stale.all(now - tier.window, now - tier.staleAfter, WORKER_BATCH_LIMIT).map(r => r.id);
      ctx.read("stories", ids.length);
      job.stale[tier.name] = ids.length;
      if (ids.length > 0) {
        const result = await Remote.updateStories(ids, ctx);
        job.fetched += result.fetched;
        job.changed += result.changed;
        job.unchanged += result.unchanged;
      }
    }
  } catch (e) {
    console.error("error updating stories:", e);
  }

  const usage = process.resourceUsage();
  const stale = TIERS.map(t => `${t.name}:${job.stale[t.name] ?? 0}`).join(",");
  console.log([
    "[job] sync",
    `ids=${job.ids} missing=${job.missing} added=${job.added}`,
    `stale=${stale} fetched=${job.fetched} changed=${job.changed} unchanged=${job.unchanged}`,
    `rowsRead=${ctx.reads} rowsWritten=${ctx.writes}`,
    `ms=${Math.round(performance.now() - start)}`,
    `fsRead=${kb(usage.fsRead - usageBefore.fsRead)}KB fsWrite=${kb(usage.fsWrite - usageBefore.fsWrite)}KB`,
    `cpu=${Math.round((usage.userCPUTime + usage.systemCPUTime - usageBefore.userCPUTime - usageBefore.systemCPUTime) / 1000)}ms`,
  ].join(" "));
};

// The one sync loop (bin/www starts it): a cycle at start and every 15 minutes. A cycle still
// running when the next is due (a slow API, a slow disk) is not joined by a second one.
const startWorker = ({ intervalMs = SYNC_INTERVAL_MS, sync = syncOnce } = {}) => {
  let running = false;
  const run = async () => {
    if (running) {
      console.log("[job] sync skipped: the previous cycle is still running");
      return;
    }
    running = true;
    try {
      await sync();
    } catch (e) {
      console.error("[job] sync failed:", e);
    } finally {
      running = false;
    }
  };
  run();
  const timer = setInterval(run, intervalMs);
  return { stop: () => clearInterval(timer) };
};

module.exports = { syncOnce, startWorker, SYNC_INTERVAL_MS, WORKER_BATCH_LIMIT };
