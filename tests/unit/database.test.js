const Database = require("better-sqlite3");
const fs = require("fs");
const os = require("os");
const path = require("path");

describe("services/database", () => {
  beforeEach(() => {
    jest.resetModules();
  });

  describe("getDb and setDb", () => {
    // Validates: HN-035
    it("setDb replaces the instance and getDb returns it", () => {
      const { getDb, setDb } = require("../../services/database");
      const memDb = new Database(":memory:");
      setDb(memDb);
      expect(getDb()).toBe(memDb);
      memDb.close();
    });
  });

  describe("runMigrations on a fresh database", () => {
    // Validates: HN-035
    it("creates stories, users, hidden, and schema_migrations tables", () => {
      const { setDb } = require("../../services/database");
      const { runMigrations } = require("../../services/migrator");
      const memDb = new Database(":memory:");
      setDb(memDb);
      runMigrations(memDb);

      const tables = memDb.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
      ).all().map(r => r.name);

      expect(tables).toContain("stories");
      expect(tables).toContain("users");
      expect(tables).toContain("hidden");
      expect(tables).toContain("schema_migrations");
      memDb.close();
    });

    // Validates: HN-007, HN-035
    it("creates required indexes", () => {
      const { setDb } = require("../../services/database");
      const { runMigrations } = require("../../services/migrator");
      const memDb = new Database(":memory:");
      setDb(memDb);
      runMigrations(memDb);

      const indexes = memDb.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' ORDER BY name"
      ).all().map(r => r.name);

      expect(indexes).toEqual(["idx_hidden_username", "idx_stories_score", "idx_stories_time_score_updated"]);
      memDb.close();
    });

    // Validates: HN-035
    it("is idempotent (can run twice)", () => {
      const { setDb } = require("../../services/database");
      const { runMigrations } = require("../../services/migrator");
      const memDb = new Database(":memory:");
      setDb(memDb);
      runMigrations(memDb);
      runMigrations(memDb); // should not throw
      memDb.close();
    });
  });

  // The production connection: settings for a 384 MB container on a slow disk,
  // and the slow-statement log.
  describe("getDb on a database file", () => {
    let dir;
    let logSpy;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "hn-db-test-"));
      process.env.SQLITE_PATH = path.join(dir, "hackernews.db");
      logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    });
    afterEach(() => {
      const { getDb } = require("../../services/database");
      getDb().close();
      delete process.env.SQLITE_PATH;
      fs.rmSync(dir, { recursive: true, force: true });
      logSpy.mockRestore();
    });

    // Validates: HN-079
    it("opens in WAL mode with a 16 MiB page cache, no mmap and in-memory temp storage", () => {
      const { getDb } = require("../../services/database");
      const db = getDb();
      const pragma = (name) => db.pragma(name, { simple: true });
      expect(pragma("journal_mode")).toBe("wal");
      expect(pragma("synchronous")).toBe(1); // NORMAL
      expect(pragma("cache_size")).toBe(-16384);
      expect(pragma("mmap_size")).toBe(0);
      expect(pragma("temp_store")).toBe(2); // MEMORY
      expect(pragma("foreign_keys")).toBe(1);
    });

    // A migration that rewrites the stories table grows the WAL to most of the
    // database's size, and SQLite keeps the file at its largest size until told.
    // Validates: HN-082
    it("truncates the WAL after applying migrations", () => {
      const { getDb } = require("../../services/database");
      getDb();
      expect(fs.statSync(`${process.env.SQLITE_PATH}-wal`).size).toBe(0);
      const lines = logSpy.mock.calls.map((c) => c[0]);
      expect(lines).toContainEqual(expect.stringMatching(/^\[db\] migrations applied=\d+ walTruncated=[1-9]\d*KB in \d+ ms$/));
    });

    // Validates: HN-077, HN-079
    it("times every statement and logs the database's size once at open", () => {
      const { getDb, slowQueryCount } = require("../../services/database");
      const db = getDb();
      expect(Object.prototype.hasOwnProperty.call(db.prepare("SELECT 1"), "all")).toBe(true);
      expect(slowQueryCount()).toBe(0);
      const opened = logSpy.mock.calls.map((c) => c[0]).filter((l) => /^\[db\] opened/.test(l));
      expect(opened).toEqual([expect.stringMatching(/^\[db\] opened size=\d+\.\dMB pages=\d+ freePages=\d+ pageSize=4096 cache=16MiB$/)]);
    });
  });
});
