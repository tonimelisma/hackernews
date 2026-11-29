// Drops stories.kids, the JSON array of a story's direct comment ids from the Hacker News API.
// Nothing reads it. It sat before score, time, title and url in every row, so reading those
// columns walked the overflow pages of stories with many comments: on a synthetic 87 MB database
// where kids was half the data, Year and All read 15-16 MB per page of 500 stories, 2.2-2.5 MB
// without it.
//
// DROP COLUMN rewrites every row once, at the first start after this migration: one read of the
// table and, inside the migration's transaction, a WAL of up to about 60% of the database's size
// (database.js truncates it afterwards). Rows shrink in place, so the file keeps its size; the
// pages freed from overflow chains are reused by new rows.
const up = (db) => {
  db.exec("ALTER TABLE stories DROP COLUMN kids");
};

// The comment ids are gone; the column comes back empty.
const down = (db) => {
  db.exec("ALTER TABLE stories ADD COLUMN kids TEXT");
};

module.exports = { up, down };
