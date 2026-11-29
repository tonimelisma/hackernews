const Database = require("better-sqlite3");
const path = require("path");
const { runMigrations } = require("./migrator");
const { instrumentSlowQueries } = require("../util/slowQueries");

// Connection settings for a 384 MB container on a slow disk. The page cache holds the whole
// working set between requests (the recent part of the time index, the recent story rows and
// the top of the score index), so idle requests and worker cycles do not go to the disk.
// No mmap: mapped pages are evicted with the OS file cache, which is what the private cache is
// for. Sorts stay in memory (they are at most one month of index entries).
const CACHE_KIB = 16384;
const PRAGMAS = [
  "journal_mode = WAL",
  "synchronous = NORMAL",
  `cache_size = -${CACHE_KIB}`,
  "mmap_size = 0",
  "temp_store = MEMORY",
  "foreign_keys = ON",
];

let db;
let slowQueries = { slowCount: 0 };

const getDb = () => {
  if (!db) {
    const dbPath = process.env.SQLITE_PATH || path.join(__dirname, "..", "data", "hackernews.db");
    db = new Database(dbPath);
    for (const pragma of PRAGMAS) db.pragma(pragma);
    slowQueries = instrumentSlowQueries(db);
    runMigrations(db);
    const pageSize = db.pragma("page_size", { simple: true });
    const pages = db.pragma("page_count", { simple: true });
    const free = db.pragma("freelist_count", { simple: true });
    console.log(
      `[db] opened size=${((pages * pageSize) / 1048576).toFixed(1)}MB pages=${pages} freePages=${free} ` +
      `pageSize=${pageSize} cache=${CACHE_KIB / 1024}MiB`
    );
  }
  return db;
};

const setDb = (newDb) => {
  db = newDb;
};

const initSchema = (database) => {
  runMigrations(database);
};

const slowQueryCount = () => slowQueries.slowCount;

module.exports = { getDb, setDb, initSchema, slowQueryCount };
