const Database = require("better-sqlite3");
const { setDb } = require("../services/database");
const { runMigrations } = require("../services/migrator");

/**
 * Suppress console noise during tests and set up in-memory SQLite.
 */
const connect = async () => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  const db = new Database(":memory:");
  setDb(db);
  runMigrations(db);
};

/**
 * Clear all data between tests.
 */
const clearDatabase = async () => {
  const { getDb } = require("../services/database");
  const db = getDb();
  db.exec("DELETE FROM hidden; DELETE FROM users; DELETE FROM stories;");
};

/**
 * Cleanup after all tests.
 */
const closeDatabase = async () => {
  if (console.log.mockRestore) {
    console.log.mockRestore();
  }
  if (console.error.mockRestore) {
    console.error.mockRestore();
  }
};

/**
 * Runs fn and returns every statement it ran on the shared connection with its
 * EXPLAIN QUERY PLAN, so tests check the plans the code really uses.
 */
const queryPlansDuring = async (fn) => {
  const { getDb } = require("../services/database");
  const db = getDb();
  const prepare = db.prepare;
  const ran = [];
  db.prepare = (sql) => {
    const stmt = prepare.call(db, sql);
    for (const method of ["run", "get", "all"]) {
      const original = stmt[method];
      stmt[method] = (...args) => {
        ran.push({ sql, args });
        return original.apply(stmt, args);
      };
    }
    return stmt;
  };
  try {
    await fn();
  } finally {
    db.prepare = prepare;
  }
  return ran.map(({ sql, args }) => ({
    sql: sql.replace(/\s+/g, " ").trim(),
    plan: prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).join(" | "),
  }));
};

module.exports = { connect, clearDatabase, closeDatabase, queryPlansDuring };
