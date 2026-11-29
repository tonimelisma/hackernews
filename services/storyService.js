const { getDb } = require("./database");

// In-flight getHidden promises for deduplication (not a TTL cache)
const hiddenPending = new Map();

const getTimespanSeconds = (timespan) => {
  switch (timespan) {
    case "Day":
      return 24 * 60 * 60;
    case "Week":
      return 7 * 24 * 60 * 60;
    case "Month":
      return 28 * 24 * 60 * 60;
    case "Year":
      return 365 * 24 * 60 * 60;
    default:
      return null; // "All"
  }
};

const COLUMNS = "id, by, descendants, score, time, title, url";

// One statement per page, with its index forced (ADR 0011):
// - Day, Week, Month: pick the page's ids from idx_stories_time_score_updated alone (the window
//   is a range of the index and its entries carry the score), then read only those rows.
// - Year, All: walk idx_stories_score from the top; about 89% of stories are in the Year window,
//   so the first `limit` matches come within a few hundred entries.
const getStories = async (timespan, limit, skip = undefined, ctx, hiddenIds = []) => {
  const skipN = isNaN(skip) ? 0 : skip;
  const db = getDb();

  const timespanSeconds = getTimespanSeconds(timespan);
  const conditions = [];
  const params = [];
  if (timespanSeconds !== null) {
    conditions.push("time > ?");
    params.push(Date.now() - timespanSeconds * 1000);
  }
  if (hiddenIds.length > 0) {
    conditions.push(`id NOT IN (${hiddenIds.map(() => "?").join(",")})`);
    params.push(...hiddenIds);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const stories = timespanSeconds === null || timespan === "Year"
    ? db.prepare(
      `SELECT ${COLUMNS} FROM stories INDEXED BY idx_stories_score
       ${where}
       ORDER BY score DESC
       LIMIT ? OFFSET ?`
    ).all(...params, limit, skipN)
    : db.prepare(
      `SELECT ${COLUMNS} FROM stories
       WHERE id IN (
         SELECT id FROM stories INDEXED BY idx_stories_time_score_updated
         ${where}
         ORDER BY score DESC
         LIMIT ? OFFSET ?)
       ORDER BY score DESC`
    ).all(...params, limit, skipN);

  // Convert time from epoch ms (integer) to Date object for API compatibility
  const result = stories.map(s => ({
    ...s,
    time: new Date(s.time),
  }));

  ctx?.read("stories", stories.length);
  return result;
};

const getHidden = async (reqUsername, ctx) => {
  // Deduplicate concurrent requests for the same user
  if (hiddenPending.has(reqUsername)) {
    return hiddenPending.get(reqUsername);
  }

  const promise = (async () => {
    const db = getDb();
    const rows = db.prepare("SELECT story_id FROM hidden WHERE username = ?").all(reqUsername);
    ctx?.read("hidden", rows.length);
    return rows.map(r => r.story_id);
  })();

  hiddenPending.set(reqUsername, promise);
  try {
    return await promise;
  } finally {
    hiddenPending.delete(reqUsername);
  }
};

const upsertHidden = async (reqUsername, reqHidden, ctx) => {
  const db = getDb();
  db.prepare("INSERT OR REPLACE INTO hidden (username, story_id) VALUES (?, ?)").run(reqUsername, reqHidden);
  ctx?.write("hidden", 1);
};

module.exports = { getStories, upsertHidden, getHidden };
