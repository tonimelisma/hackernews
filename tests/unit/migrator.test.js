const Database = require("better-sqlite3");
const { runMigrations, rollbackMigration, getMigrationStatus, ensureMigrationsTable } = require("../../services/migrator");

describe("services/migrator", () => {
  let db;

  beforeEach(() => {
    db = new Database(":memory:");
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    db.close();
    console.log.mockRestore();
  });

  describe("ensureMigrationsTable", () => {
    // Validates: HN-035
    it("creates schema_migrations table", () => {
      ensureMigrationsTable(db);
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'"
      ).all();
      expect(tables).toHaveLength(1);
    });
  });

  describe("runMigrations", () => {
    // Validates: HN-035
    it("runs pending migrations in order", () => {
      runMigrations(db);
      const applied = db.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all();
      expect(applied.length).toBeGreaterThanOrEqual(1);
      expect(applied[0].version).toBe(1);
      expect(applied[0].name).toBe("001-initial-schema");
    });

    // Validates: HN-035
    it("skips already-applied migrations", () => {
      runMigrations(db);
      const firstApplied = db.prepare("SELECT applied_at FROM schema_migrations WHERE version = 1").get();
      runMigrations(db);
      const secondApplied = db.prepare("SELECT applied_at FROM schema_migrations WHERE version = 1").get();
      expect(secondApplied.applied_at).toBe(firstApplied.applied_at);
    });

    // Validates: HN-035
    it("creates schema_migrations table automatically", () => {
      runMigrations(db);
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'"
      ).all();
      expect(tables).toHaveLength(1);
    });

    // Validates: HN-035
    it("creates application tables via migration 001", () => {
      runMigrations(db);
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
      ).all().map(r => r.name);
      expect(tables).toContain("stories");
      expect(tables).toContain("users");
      expect(tables).toContain("hidden");
    });

    // Validates: HN-035
    it("records migration with timestamp", () => {
      runMigrations(db);
      const record = db.prepare("SELECT * FROM schema_migrations WHERE version = 1").get();
      expect(record.applied_at).toBeTruthy();
      expect(new Date(record.applied_at).getTime()).not.toBeNaN();
    });

    // Migration 002 still ships query-planner statistics with the schema; the
    // queries whose plan matters force their index (HN-007).
    // Validates: HN-035
    it("generates query-planner statistics via migration 002 (sqlite_stat1)", () => {
      runMigrations(db);
      const statTable = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_stat1'"
      ).all();
      expect(statTable).toHaveLength(1);
      const applied = db.prepare("SELECT name FROM schema_migrations WHERE version = 2").get();
      expect(applied.name).toBe("002-analyze-statistics");
    });

    // Validates: HN-035
    it("logs how long each migration took", () => {
      runMigrations(db);
      const lines = console.log.mock.calls.map((c) => c[0]);
      expect(lines).toContainEqual(expect.stringMatching(/^Migration 004-story-time-score-index applied in \d+ ms$/));
    });
  });

  // Migration 004 replaces idx_stories_time and idx_stories_time_updated with one
  // (time, score, updated) index that answers the time-window story query and the
  // worker's staleness query without reading story rows.
  describe("migration 004 (time, score, updated index)", () => {
    const latestVersion = () => db.prepare("SELECT max(version) v FROM schema_migrations").get().v;
    const storyIndexes = () => db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'stories' AND name LIKE 'idx_%' ORDER BY name"
    ).all().map((r) => r.name);

    // Validates: HN-007
    it("leaves stories with exactly the score index and the (time, score, updated) index", () => {
      runMigrations(db);
      expect(storyIndexes()).toEqual(["idx_stories_score", "idx_stories_time_score_updated"]);
      const columns = db.prepare("PRAGMA index_info(idx_stories_time_score_updated)").all().map((c) => c.name);
      expect(columns).toEqual(["time", "score", "updated"]);
    });

    // Validates: HN-035
    it("keeps every story", () => {
      runMigrations(db);
      while (latestVersion() > 3) rollbackMigration(db);
      const ins = db.prepare("INSERT INTO stories (id, score, time, updated) VALUES (?, ?, ?, ?)");
      for (let id = 1; id <= 100; id++) ins.run(id, id, id * 1000, id * 2000);
      runMigrations(db);
      expect(db.prepare("SELECT count(*) c FROM stories INDEXED BY idx_stories_time_score_updated WHERE time > 0").get().c).toBe(100);
    });

    // Validates: HN-036
    it("rolls back to the two indexes it replaced", () => {
      runMigrations(db);
      while (latestVersion() > 3) rollbackMigration(db);
      expect(storyIndexes()).toEqual(["idx_stories_score", "idx_stories_time", "idx_stories_time_updated"]);
    });
  });

  // Migration 005 drops stories.kids, the API's comment ids, which nothing reads.
  // It came before score, time, title and url in every row, so reading those
  // walked its overflow pages for stories with many comments.
  describe("migration 005 (drop stories.kids)", () => {
    const latestVersion = () => db.prepare("SELECT max(version) v FROM schema_migrations").get().v;
    const storyColumns = () => db.prepare("PRAGMA table_info(stories)").all().map((c) => c.name);

    // Validates: HN-081
    it("leaves stories without the kids column", () => {
      runMigrations(db);
      expect(storyColumns()).toEqual(["id", "by", "descendants", "score", "time", "title", "url", "updated"]);
    });

    // Validates: HN-035, HN-081
    it("keeps every story and its other values", () => {
      runMigrations(db);
      while (latestVersion() > 4) rollbackMigration(db);
      const ins = db.prepare(
        "INSERT INTO stories (id, by, descendants, kids, score, time, title, url, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      for (let id = 1; id <= 50; id++) {
        ins.run(id, `u${id}`, id, JSON.stringify(Array.from({ length: id * 20 }, (_, k) => k)), id * 3, id * 1000, `t${id}`, null, id);
      }
      runMigrations(db);
      expect(db.prepare("SELECT count(*) c FROM stories").get().c).toBe(50);
      expect(db.prepare("SELECT * FROM stories WHERE id = 50").get()).toEqual({
        id: 50, by: "u50", descendants: 50, score: 150, time: 50000, title: "t50", url: null, updated: 50,
      });
    });

    // Validates: HN-036
    it("rolls back to a stories table with an empty kids column", () => {
      runMigrations(db);
      db.prepare("INSERT INTO stories (id, score, time, updated) VALUES (1, 5, 1000, 1000)").run();
      while (latestVersion() > 4) rollbackMigration(db);
      expect(storyColumns()).toContain("kids");
      expect(db.prepare("SELECT kids FROM stories WHERE id = 1").get()).toEqual({ kids: null });
    });
  });

  // Migration 003 adds local-password columns to an existing users table. The
  // production row predates it, so existing users and their hidden history must
  // survive untouched with no password and token version 0.
  describe("migration 003 (local passwords)", () => {
    const latestVersion = () => db.prepare("SELECT max(version) v FROM schema_migrations").get().v;

    const migrateTo = (version) => {
      runMigrations(db);
      while (latestVersion() > version) rollbackMigration(db);
    };

    const userColumns = () => db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);

    // Validates: HN-037
    it("adds password_hash, token_version and created_at to users", () => {
      runMigrations(db);
      expect(userColumns()).toEqual(
        expect.arrayContaining(["username", "password_hash", "token_version", "created_at"])
      );
      const applied = db.prepare("SELECT name FROM schema_migrations WHERE version = 3").get();
      expect(applied.name).toBe("003-local-passwords");
    });

    // Validates: HN-037
    it("preserves pre-existing users and hidden history", () => {
      migrateTo(2);
      db.prepare("INSERT INTO users (username) VALUES (?)").run("villahousut");
      const ins = db.prepare("INSERT INTO hidden (username, story_id) VALUES (?, ?)");
      for (let id = 1; id <= 50; id++) ins.run("villahousut", id);

      runMigrations(db);

      const user = db.prepare("SELECT * FROM users WHERE username = ?").get("villahousut");
      expect(user).toMatchObject({ username: "villahousut", password_hash: null, token_version: 0 });
      const hidden = db.prepare("SELECT count(*) c FROM hidden WHERE username = ?").get("villahousut").c;
      expect(hidden).toBe(50);
    });

    // Validates: HN-036
    it("rolls back to the original users table, keeping rows", () => {
      runMigrations(db);
      db.prepare("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("alice", "scrypt$x");
      while (latestVersion() > 2) rollbackMigration(db);
      expect(userColumns()).toEqual(["username"]);
      expect(db.prepare("SELECT username FROM users").all()).toEqual([{ username: "alice" }]);
    });
  });

  describe("rollbackMigration", () => {
    // Validates: HN-036
    it("rolls back last applied migration", () => {
      runMigrations(db);
      const latest = db.prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1"
      ).get().version;
      const result = rollbackMigration(db);
      expect(result).not.toBeNull();
      expect(result.version).toBe(latest);
    });

    // Validates: HN-036
    it("returns null when no migrations to roll back", () => {
      const result = rollbackMigration(db);
      expect(result).toBeNull();
    });

    // Validates: HN-036
    it("removes record from schema_migrations on rollback", () => {
      runMigrations(db);
      const before = db.prepare("SELECT count(*) c FROM schema_migrations").get().c;
      const result = rollbackMigration(db);
      const after = db.prepare("SELECT count(*) c FROM schema_migrations").get().c;
      expect(after).toBe(before - 1);
      const rolledBack = db.prepare(
        "SELECT version FROM schema_migrations WHERE version = ?"
      ).get(result.version);
      expect(rolledBack).toBeUndefined();
    });
  });

  describe("getMigrationStatus", () => {
    // Validates: HN-035
    it("shows applied and pending status correctly", () => {
      const statusBefore = getMigrationStatus(db);
      expect(statusBefore.length).toBeGreaterThanOrEqual(1);
      expect(statusBefore[0].status).toBe("pending");
      expect(statusBefore[0].applied_at).toBeNull();

      runMigrations(db);

      const statusAfter = getMigrationStatus(db);
      expect(statusAfter[0].status).toBe("applied");
      expect(statusAfter[0].applied_at).toBeTruthy();
    });
  });
});
