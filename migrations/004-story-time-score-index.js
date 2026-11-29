// One (time, score, updated) index replaces idx_stories_time (time DESC) and
// idx_stories_time_updated (time, updated).
//
// The Day/Week/Month story query filters by time and sorts by score; the worker's staleness
// query filters by time and updated. With only `time` in the index, the story query read every
// story row in the window to learn its score (the health check's "Day, limit 1" read every row
// of the last day), and the planner, given stat4 samples, sent the staleness query through that
// index too, reading about 11,000 rows of the last month every cycle. With all three columns in
// one index both queries are answered from the index alone, and a refresh that changes a score
// or `updated` touches one index entry, next to the old one, instead of two.
//
// Building the index reads the stories table once, at the first start after this migration.
const up = (db) => {
  db.exec(`
    DROP INDEX IF EXISTS idx_stories_time;
    DROP INDEX IF EXISTS idx_stories_time_updated;
    CREATE INDEX idx_stories_time_score_updated ON stories(time, score, updated);
  `);
};

const down = (db) => {
  db.exec(`
    DROP INDEX IF EXISTS idx_stories_time_score_updated;
    CREATE INDEX idx_stories_time ON stories(time DESC);
    CREATE INDEX idx_stories_time_updated ON stories(time, updated);
  `);
};

module.exports = { up, down };
