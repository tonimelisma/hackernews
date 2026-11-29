// Generate SQLite query-planner statistics (sqlite_stat1).
//
// Without stats, the planner has no row-count estimates and defaults to scanning
// idx_stories_score top-to-bottom for every /stories query, filtering `time > ?`
// row by row. For selective windows that is pathological: the "Day" window has a
// few hundred matching rows scattered across 150k+ rows by score, so the planner
// claws through nearly the whole table to collect 500 matches. Measured on
// production (152k rows): "Day" ran at ~125ms median with a ~27s worst case, and
// since better-sqlite3 is synchronous that worst case freezes the entire process.
//
// With stats present the planner switched to the time index for the selective
// (Day/Week) windows. The story and staleness queries now force their index
// (storyService.js, worker.js; migration 004), so nothing refreshes these
// statistics: re-running ANALYZE read every index and could flip plans.
const up = (db) => {
  db.exec("ANALYZE");
};

const down = (db) => {
  db.exec("DROP TABLE IF EXISTS sqlite_stat1");
};

module.exports = { up, down };
