const db = require("../setup");

jest.mock("../../services/hackernews");
const Remote = require("../../services/hackernews");

const { syncOnce, startWorker, SYNC_INTERVAL_MS, WORKER_BATCH_LIMIT } = require("../../worker");

beforeAll(async () => await db.connect());
afterEach(async () => {
  await db.clearDatabase();
  jest.restoreAllMocks();
});
afterAll(async () => await db.closeDatabase());

const seedStory = (overrides = {}) => {
  const { getDb } = require("../../services/database");
  const story = {
    id: 1,
    by: "author",
    descendants: 10,
    score: 100,
    time: Date.now(),
    title: "Test Story",
    url: "https://example.com",
    updated: Date.now(),
    ...overrides,
  };
  getDb().prepare(
    `INSERT OR REPLACE INTO stories (id, by, descendants, score, time, title, url, updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(story.id, story.by, story.descendants, story.score, story.time, story.title, story.url, story.updated);
  return story;
};

describe("worker logic (simulated)", () => {
  describe("stale story detection", () => {
    // Validates: HN-031
    it("finds monthly stories stale for 48h (compound inequality query)", async () => {
      const now = Date.now();
      seedStory({
        id: 1,
        score: 100,
        time: now - 10 * 24 * 60 * 60 * 1000, // 10d ago (within month)
        updated: now, // just updated
      });
      seedStory({
        id: 2,
        score: 100,
        time: now - 10 * 24 * 60 * 60 * 1000, // 10d ago (within month)
        updated: now - 49 * 60 * 60 * 1000, // 49h ago
      });
      seedStory({
        id: 3,
        score: 100,
        time: now - 60 * 24 * 60 * 60 * 1000, // 60d ago (outside month)
        updated: now - 49 * 60 * 60 * 1000, // 49h ago
      });

      const { getDb } = require("../../services/database");
      const monthTimeThreshold = now - 28 * 24 * 60 * 60 * 1000;
      const staleThreshold = now - 48 * 60 * 60 * 1000;
      const rows = getDb().prepare(
        `SELECT id FROM stories WHERE time > ? AND updated < ? ORDER BY updated ASC LIMIT ?`
      ).all(monthTimeThreshold, staleThreshold, WORKER_BATCH_LIMIT);

      const staleIds = rows.map(r => r.id);
      expect(staleIds).toHaveLength(1);
      expect(staleIds[0]).toBe(2);
    });
  });

  describe("latest story lookup", () => {
    // Validates: HN-030
    it("finds the story with highest ID", async () => {
      seedStory({ id: 100, score: 50 });
      seedStory({ id: 500, score: 200 });
      seedStory({ id: 300, score: 100 });

      const { getDb } = require("../../services/database");
      const row = getDb().prepare("SELECT id FROM stories ORDER BY id DESC LIMIT 1").get();

      expect(row.id).toBe(500);
    });

    // Validates: HN-030
    it("returns undefined when no stories exist", async () => {
      const { getDb } = require("../../services/database");
      const row = getDb().prepare("SELECT id FROM stories ORDER BY id DESC LIMIT 1").get();

      expect(row).toBeUndefined();
    });
  });
});

describe("syncOnce()", () => {
  beforeEach(() => {
    Remote.getAllStoryIds.mockReset();
    Remote.checkStoryExists.mockReset();
    Remote.addStories.mockReset();
    Remote.updateStories.mockReset();
    Remote.addStories.mockImplementation(async (ids) => ids.length);
    Remote.updateStories.mockImplementation(async (ids) => ({ requested: ids.length, fetched: ids.length, changed: ids.length, unchanged: 0 }));
  });

  // Validates: HN-030
  it("adds missing stories from getAllStoryIds", async () => {
    Remote.getAllStoryIds.mockResolvedValue([300, 200, 100]);
    Remote.checkStoryExists.mockReturnValue([300, 200, 100]);

    await syncOnce();

    expect(Remote.addStories).toHaveBeenCalledWith([300, 200, 100], expect.any(Object));
  });

  // Validates: HN-030
  it("adds only missing stories when some exist locally", async () => {
    seedStory({ id: 100, score: 50 });

    Remote.getAllStoryIds.mockResolvedValue([300, 200, 100]);
    Remote.checkStoryExists.mockReturnValue([300, 200]);

    await syncOnce();

    expect(Remote.addStories).toHaveBeenCalledWith([300, 200], expect.any(Object));
  });

  // Validates: HN-030
  it("skips addStories when no missing stories", async () => {
    seedStory({ id: 500, score: 200 });

    Remote.getAllStoryIds.mockResolvedValue([500, 400, 300]);
    Remote.checkStoryExists.mockReturnValue([]);

    await syncOnce();

    expect(Remote.addStories).not.toHaveBeenCalled();
  });

  // Validates: HN-031
  it("updates stale stories", async () => {
    const now = Date.now();
    seedStory({
      id: 100,
      score: 50,
      time: now - 10 * 24 * 60 * 60 * 1000, // 10d ago (within 28d)
      updated: now - 49 * 60 * 60 * 1000, // 49h ago
    });

    Remote.getAllStoryIds.mockResolvedValue([50]);
    Remote.checkStoryExists.mockReturnValue([]);

    await syncOnce();

    expect(Remote.updateStories).toHaveBeenCalledWith([100], expect.any(Object));
  });

  // Validates: HN-031
  it("does not update recently updated stories", async () => {
    seedStory({
      id: 100,
      score: 50,
      time: Date.now(),
      updated: Date.now(),
    });

    Remote.getAllStoryIds.mockResolvedValue([50]);
    Remote.checkStoryExists.mockReturnValue([]);

    await syncOnce();

    expect(Remote.updateStories).not.toHaveBeenCalled();
  });

  // Validates: HN-031
  it("limits trending batch to WORKER_BATCH_LIMIT", async () => {
    const now = Date.now();
    for (let i = 1; i <= WORKER_BATCH_LIMIT + 50; i++) {
      seedStory({
        id: i,
        score: 50,
        time: now - 2 * 24 * 60 * 60 * 1000, // 2d ago (within week)
        updated: now - 7 * 60 * 60 * 1000, // 7h ago (stale for 6h threshold)
      });
    }

    Remote.getAllStoryIds.mockResolvedValue([1]);
    Remote.checkStoryExists.mockReturnValue([]);

    await syncOnce();

    const calls = Remote.updateStories.mock.calls;
    for (const call of calls) {
      expect(call[0].length).toBeLessThanOrEqual(WORKER_BATCH_LIMIT);
    }
    // At least one call should have exactly WORKER_BATCH_LIMIT
    const hasMaxBatch = calls.some(call => call[0].length === WORKER_BATCH_LIMIT);
    expect(hasMaxBatch).toBe(true);
  });

  // Validates: HN-030, HN-033
  it("handles getAllStoryIds returning empty array", async () => {
    Remote.getAllStoryIds.mockResolvedValue([]);

    await syncOnce();

    expect(Remote.checkStoryExists).not.toHaveBeenCalled();
    expect(Remote.addStories).not.toHaveBeenCalled();
  });

  // A full ANALYZE read every index of the database every 15 minutes (12 MB of a
  // 90 MB database, measured), evicting the pages the requests need; with stat4
  // samples it also flipped the staleness query below onto a plan that read
  // ~11,000 story rows (5 MB) per cycle. Plans that matter are forced instead.
  // Validates: HN-032
  it("runs neither ANALYZE nor VACUUM", async () => {
    for (let i = 1; i <= 50; i++) seedStory({ id: i, score: i, time: Date.now() });
    const { getDb } = require("../../services/database");
    const exec = jest.spyOn(getDb(), "exec");
    Remote.getAllStoryIds.mockResolvedValue([]);

    const plans = await db.queryPlansDuring(() => syncOnce());

    const statements = [...exec.mock.calls.map(c => c[0]), ...plans.map(p => p.sql)];
    expect(statements.filter(sql => /\b(ANALYZE|VACUUM)\b/i.test(sql))).toEqual([]);
  });

  // Validates: HN-007, HN-031
  it("finds stale stories from the (time, score, updated) index alone", async () => {
    const now = Date.now();
    for (let i = 1; i <= 300; i++) {
      seedStory({ id: i, time: now - i * 2 * 60 * 60 * 1000, updated: now - (i % 60) * 60 * 60 * 1000 });
    }
    Remote.getAllStoryIds.mockResolvedValue([]);

    const plans = (await db.queryPlansDuring(() => syncOnce())).filter(p => /updated < \?/.test(p.sql));

    expect(plans).toHaveLength(3);
    for (const { plan } of plans) {
      expect(plan).toMatch(/^SEARCH stories USING COVERING INDEX idx_stories_time_score_updated \(time>\?\)/);
    }
  });

  // Validates: HN-078
  it("logs one [job] line per cycle with what it did, rows read and written, time and disk use", async () => {
    const now = Date.now();
    seedStory({ id: 1, time: now - 2 * 60 * 60 * 1000, updated: now - 2 * 60 * 60 * 1000 }); // stale for Day
    seedStory({ id: 2, time: now - 3 * 24 * 60 * 60 * 1000, updated: now - 7 * 60 * 60 * 1000 }); // stale for Week
    Remote.getAllStoryIds.mockResolvedValue([1, 2, 3]);
    Remote.checkStoryExists.mockReturnValue([3]);
    Remote.updateStories.mockImplementation(async (ids) => ({ requested: ids.length, fetched: ids.length, changed: 0, unchanged: ids.length }));

    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    await syncOnce();

    const lines = log.mock.calls.map(c => c[0]).filter(l => typeof l === "string" && l.startsWith("[job]"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^\[job\] sync ids=3 missing=1 added=1 stale=month:0,week:1,day:1 fetched=2 changed=0 unchanged=2 rowsRead=2 rowsWritten=0 ms=\d+ fsRead=\d+KB fsWrite=\d+KB cpu=\d+ms$/
    );
  });
});

// bin/www starts the one sync loop; a cycle still running when the next is due
// (a slow API, a slow disk) is not joined by a second one.
describe("startWorker()", () => {
  let log;
  beforeEach(() => {
    jest.useFakeTimers();
    log = jest.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => jest.useRealTimers());

  // Validates: HN-034
  it("runs a cycle at start and every 15 minutes until stopped", async () => {
    const sync = jest.fn().mockResolvedValue();
    const worker = startWorker({ sync });
    expect(sync).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(SYNC_INTERVAL_MS);
    await jest.advanceTimersByTimeAsync(SYNC_INTERVAL_MS);
    expect(sync).toHaveBeenCalledTimes(3);
    expect(SYNC_INTERVAL_MS).toBe(15 * 60 * 1000);

    worker.stop();
    await jest.advanceTimersByTimeAsync(SYNC_INTERVAL_MS);
    expect(sync).toHaveBeenCalledTimes(3);
  });

  // Validates: HN-034
  it("skips a cycle while the previous one still runs, and logs it", async () => {
    let finish;
    const sync = jest.fn(() => new Promise((resolve) => { finish = resolve; }));
    const worker = startWorker({ sync });
    await jest.advanceTimersByTimeAsync(SYNC_INTERVAL_MS);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("[job] sync skipped: the previous cycle is still running");

    finish();
    await jest.advanceTimersByTimeAsync(SYNC_INTERVAL_MS);
    expect(sync).toHaveBeenCalledTimes(2);
    worker.stop();
  });

  // Validates: HN-034
  it("keeps running after a cycle throws", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const sync = jest.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue();
    const worker = startWorker({ sync });
    await jest.advanceTimersByTimeAsync(SYNC_INTERVAL_MS);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenCalledWith("[job] sync failed:", expect.any(Error));
    worker.stop();
  });
});

describe("utility functions", () => {
  // Validates: HN-031
  it("exports WORKER_BATCH_LIMIT", () => {
    expect(WORKER_BATCH_LIMIT).toBe(500);
  });
});
