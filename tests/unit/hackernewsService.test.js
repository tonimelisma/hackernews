const axios = require("axios");
const db = require("../setup");

jest.mock("axios");

// Must require after mocking axios
const hackernews = require("../../services/hackernews");

beforeAll(async () => await db.connect());
afterEach(async () => {
  await db.clearDatabase();
  jest.clearAllMocks();
});
afterAll(async () => await db.closeDatabase());

const seedStory = (overrides = {}) => {
  const { getDb } = require("../../services/database");
  const story = {
    id: 100,
    by: "test",
    descendants: 5,
    score: 50,
    time: Date.now(),
    title: "Test",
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

describe("services/hackernews", () => {
  describe("getAllStoryIds", () => {
    // Validates: HN-030
    it("fetches and deduplicates IDs from new, top, and best endpoints", async () => {
      axios.get
        .mockResolvedValueOnce({ data: [100, 200, 300] })  // newstories
        .mockResolvedValueOnce({ data: [200, 400, 500] })  // topstories
        .mockResolvedValueOnce({ data: [300, 500, 600] }); // beststories

      const result = await hackernews.getAllStoryIds();

      expect(result).toEqual(expect.arrayContaining([100, 200, 300, 400, 500, 600]));
      expect(result).toHaveLength(6);
    });

    // Validates: HN-033
    it("returns empty array on error", async () => {
      axios.get.mockRejectedValue(new Error("network error"));

      const consoleSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const result = await hackernews.getAllStoryIds();
      expect(result).toEqual([]);
      consoleSpy.mockRestore();
    });
  });

  describe("getItem", () => {
    // Validates: HN-030
    it("fetches a single item by ID", async () => {
      const mockItem = { id: 123, title: "Test Story" };
      axios.get.mockResolvedValue({ data: mockItem });

      const result = await hackernews.getItem(123);
      expect(result).toEqual(mockItem);
    });

    // Validates: HN-033
    it("returns undefined on error", async () => {
      axios.get.mockRejectedValue(new Error("not found"));

      const consoleSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const result = await hackernews.getItem(999);
      expect(result).toBeUndefined();
      consoleSpy.mockRestore();
    });
  });

  describe("getItems", () => {
    // Validates: HN-030
    it("fetches multiple items in parallel", async () => {
      const item1 = { id: 1, title: "Story 1" };
      const item2 = { id: 2, title: "Story 2" };

      axios.get
        .mockResolvedValueOnce({ data: item1 })
        .mockResolvedValueOnce({ data: item2 });

      const result = await hackernews.getItems([1, 2]);
      expect(result).toEqual([item1, item2]);
    });
  });

  describe("checkStoryExists", () => {
    // Validates: HN-030
    it("returns IDs of stories not in the database", async () => {
      seedStory({ id: 100 });

      const result = await hackernews.checkStoryExists([100, 200, 300]);
      expect(result).toEqual([200, 300]);
    });

    // Validates: HN-030
    it("returns empty array when all stories exist", async () => {
      seedStory({ id: 100 });

      const result = await hackernews.checkStoryExists([100]);
      expect(result).toEqual([]);
    });

    // Validates: HN-038
    it("tracks reads via ctx", async () => {
      seedStory({ id: 100 });

      const ctx = { read: jest.fn(), query: jest.fn() };
      await hackernews.checkStoryExists([100, 200], ctx);

      expect(ctx.read).toHaveBeenCalledWith("stories", 1);
    });

    // Validates: HN-038
    it("works without ctx (backward compat)", async () => {
      const result = await hackernews.checkStoryExists([999]);
      expect(result).toEqual([999]);
    });
  });

  describe("addStories", () => {
    // Validates: HN-030
    it("saves new stories to the database", async () => {
      const mockStory = {
        id: 500,
        by: "author",
        descendants: 10,
        kids: [1, 2],
        score: 100,
        time: 1609459200, // seconds since epoch
        title: "New Story",
        type: "story",
        url: "https://example.com",
      };

      axios.get.mockResolvedValue({ data: mockStory });

      await hackernews.addStories([500]);

      const { getDb } = require("../../services/database");
      const row = getDb().prepare("SELECT * FROM stories WHERE id = ?").get(500);
      expect(row).toBeDefined();
      expect(row.title).toBe("New Story");
      expect(row.by).toBe("author");
      expect(row.time).toBe(1609459200 * 1000);
    });

    // Validates: HN-008, HN-030
    it("handles stories with undefined kids/url fields", async () => {
      const mockStory = {
        id: 501,
        by: "author",
        descendants: 0,
        score: 50,
        time: 1609459200,
        title: "No URL Story",
        type: "story",
      };

      axios.get.mockResolvedValue({ data: mockStory });

      await hackernews.addStories([501]);

      const { getDb } = require("../../services/database");
      const row = getDb().prepare("SELECT * FROM stories WHERE id = ?").get(501);
      expect(row).toBeDefined();
      expect(row.title).toBe("No URL Story");
      expect(row.kids).toBeNull();
      expect(row.url).toBeNull();
    });

    // Validates: HN-038, HN-078
    it("tracks writes via ctx and returns how many stories it added", async () => {
      const mockStory = {
        id: 502,
        by: "author",
        descendants: 5,
        score: 80,
        time: 1609459200,
        title: "Tracked Story",
        type: "story",
        url: "https://example.com",
      };

      axios.get.mockResolvedValue({ data: mockStory });

      const ctx = { write: jest.fn() };
      expect(await hackernews.addStories([502], ctx)).toBe(1);

      expect(ctx.write).toHaveBeenCalledWith("stories", 1);
    });

    // Validates: HN-038
    it("works without ctx (backward compat)", async () => {
      const mockStory = {
        id: 503,
        by: "author",
        descendants: 0,
        score: 10,
        time: 1609459200,
        title: "No Ctx Story",
        type: "story",
      };

      axios.get.mockResolvedValue({ data: mockStory });

      await hackernews.addStories([503]);

      const { getDb } = require("../../services/database");
      const row = getDb().prepare("SELECT * FROM stories WHERE id = ?").get(503);
      expect(row).toBeDefined();
    });
  });

  describe("updateStories", () => {
    // Validates: HN-031
    it("updates existing stories in the database", async () => {
      seedStory({ id: 600, score: 10, descendants: 5 });

      const updatedData = {
        id: 600,
        descendants: 20,
        kids: [1, 2, 3],
        score: 200,
      };

      axios.get.mockResolvedValue({ data: updatedData });

      await hackernews.updateStories([600]);

      const { getDb } = require("../../services/database");
      const row = getDb().prepare("SELECT * FROM stories WHERE id = ?").get(600);
      expect(row.score).toBe(200);
      expect(row.descendants).toBe(20);
    });

    // Validates: HN-038
    it("tracks writes via ctx", async () => {
      seedStory({ id: 800, score: 10, descendants: 5 });

      axios.get.mockResolvedValue({ data: { id: 800, descendants: 25, score: 300 } });

      const ctx = { write: jest.fn() };
      await hackernews.updateStories([800], ctx);

      expect(ctx.write).toHaveBeenCalledWith("stories", 1);
    });

    // Validates: HN-038
    it("works without ctx", async () => {
      seedStory({ id: 801, score: 10, descendants: 5 });

      axios.get.mockResolvedValue({ data: { id: 801, score: 20, descendants: 10 } });

      await hackernews.updateStories([801]);

      const { getDb } = require("../../services/database");
      const row = getDb().prepare("SELECT * FROM stories WHERE id = ?").get(801);
      expect(row.score).toBe(20);
    });

    // Validates: HN-031, HN-078
    it("reports how many stories it fetched, changed and found unchanged", async () => {
      seedStory({ id: 900, score: 10, descendants: 1 });
      seedStory({ id: 901, score: 20, descendants: 2 });
      seedStory({ id: 902, score: 30, descendants: 3 });

      axios.get
        .mockResolvedValueOnce({ data: { id: 900, score: 150, descendants: 30 } })
        .mockResolvedValueOnce({ data: { id: 901, score: 20, descendants: 2 } })
        .mockResolvedValueOnce({ data: null }); // the API failed for this one

      const result = await hackernews.updateStories([900, 901, 902]);

      expect(result).toEqual({ requested: 3, fetched: 2, changed: 1, unchanged: 1 });
    });

    // Validates: HN-031
    it("reports nothing to do for an empty list", async () => {
      const result = await hackernews.updateStories([]);
      expect(result).toEqual({ requested: 0, fetched: 0, changed: 0, unchanged: 0 });
      expect(axios.get).not.toHaveBeenCalled();
    });

    // Validates: HN-031
    it("stores a deleted or flagged story's missing score as null", async () => {
      seedStory({ id: 911, score: 30, descendants: 2 });

      axios.get.mockResolvedValueOnce({ data: { id: 911 } }); // deleted/flagged — no score

      expect(await hackernews.updateStories([911])).toEqual({ requested: 1, fetched: 1, changed: 1, unchanged: 0 });
      const { getDb } = require("../../services/database");
      expect(getDb().prepare("SELECT score, descendants FROM stories WHERE id = 911").get()).toEqual({ score: null, descendants: null });
    });

    // Most refreshed stories (above all the week- and month-old ones) come back
    // unchanged; rewriting their score, comment count and comment ids rewrote the
    // row and its score-index entry every cycle for nothing.
    // Validates: HN-080
    it("only marks an unchanged story refreshed, without rewriting its data", async () => {
      const { getDb } = require("../../services/database");
      const database = getDb();
      const long = Date.now() - 49 * 60 * 60 * 1000;
      seedStory({ id: 920, score: 50, descendants: 5, updated: long });
      database.prepare("UPDATE stories SET kids = '[1,2]' WHERE id = 920").run();
      database.exec(`
        CREATE TEMP TABLE rewrites (id INTEGER);
        CREATE TEMP TRIGGER story_rewrite AFTER UPDATE OF score, descendants, kids ON main.stories
        BEGIN INSERT INTO rewrites VALUES (new.id); END;
      `);
      try {
        axios.get.mockResolvedValueOnce({ data: { id: 920, score: 50, descendants: 5, kids: [1, 2] } });
        expect(await hackernews.updateStories([920])).toEqual({ requested: 1, fetched: 1, changed: 0, unchanged: 1 });
        expect(database.prepare("SELECT count(*) c FROM rewrites").get().c).toBe(0);
        const row = database.prepare("SELECT score, descendants, kids, updated FROM stories WHERE id = 920").get();
        expect(row).toEqual({ score: 50, descendants: 5, kids: "[1,2]", updated: expect.any(Number) });
        expect(row.updated).toBeGreaterThan(long);

        axios.get.mockResolvedValueOnce({ data: { id: 920, score: 51, descendants: 5, kids: [1, 2] } });
        expect(await hackernews.updateStories([920])).toEqual({ requested: 1, fetched: 1, changed: 1, unchanged: 0 });
        expect(database.prepare("SELECT count(*) c FROM rewrites").get().c).toBe(1);
      } finally {
        database.exec("DROP TRIGGER temp.story_rewrite; DROP TABLE temp.rewrites;");
      }
    });
  });
});
