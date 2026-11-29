const axios = require("axios");
const { getDb } = require("./database");

const API = "https://hacker-news.firebaseio.com/v0";
// Every request gives up after this long: one that never answered stalled the sync for good.
const REQUEST_TIMEOUT_MS = 10_000;
const get = (path) => axios.get(`${API}/${path}.json`, { timeout: REQUEST_TIMEOUT_MS });

const getAllStoryIds = async () => {
  try {
    const [newRes, topRes, bestRes] = await Promise.all([
      get("newstories"),
      get("topstories"),
      get("beststories"),
    ]);
    const combined = [
      ...(newRes.data || []),
      ...(topRes.data || []),
      ...(bestRes.data || []),
    ];
    return [...new Set(combined)];
  } catch (e) {
    console.error(`[hn] story lists failed: ${e.message}`);
    return [];
  }
};

const BATCH_SIZE = 20;

// Fetches items 20 at a time. Failures are left out and summarized in one line, so an outage
// does not log one error per item.
const getItems = async itemIdList => {
  const results = [];
  const failed = [];
  for (let i = 0; i < itemIdList.length; i += BATCH_SIZE) {
    const batch = itemIdList.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(batch.map((id) =>
      get(`item/${id}`).then((res) => res.data, (e) => { failed.push({ id, message: e.message }); })
    ));
    results.push(...batchResults.filter(Boolean));
  }
  if (failed.length > 0) {
    console.error(`[hn] items requested=${itemIdList.length} failed=${failed.length} first=${failed[0].id}: ${failed[0].message}`);
  }
  return results;
};

const checkStoryExists = (storyIdList, ctx) => {
  const db = getDb();
  const missingStories = [];
  const placeholders = storyIdList.map(() => "?").join(",");
  const rows = db.prepare(`SELECT id FROM stories WHERE id IN (${placeholders})`).all(...storyIdList);
  ctx?.read("stories", rows.length);
  const existingIds = new Set(rows.map(r => r.id));
  for (const id of storyIdList) {
    if (!existingIds.has(id)) {
      missingStories.push(id);
    }
  }
  return missingStories;
};

const addStories = async (storyIdList, ctx) => {
  const latestRemoteStoryData = await getItems(storyIdList);
  const db = getDb();

  const insert = db.prepare(
    `INSERT OR REPLACE INTO stories (id, by, descendants, score, time, title, url, updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const insertMany = db.transaction((stories) => {
    let added = 0;
    for (const storyData of stories) {
      if (storyData) {
        try {
          insert.run(
            storyData.id,
            storyData.by || null,
            storyData.descendants || null,
            storyData.score || null,
            storyData.time * 1000,
            storyData.title || null,
            storyData.url || null,
            Date.now()
          );
          ctx?.write("stories", 1);
          added++;
        } catch (e) {
          console.error("addStories insert error:", e, storyData);
        }
      }
    }
    return added;
  });

  return insertMany(latestRemoteStoryData);
};

// Refreshes stories from the API. A story whose score and comment count are what is stored only
// gets its `updated` time moved, so an unchanged story costs one small write instead of
// rewriting the row and its score-index entry.
const updateStories = async (storyIdList, ctx) => {
  const summary = { requested: storyIdList.length, fetched: 0, changed: 0, unchanged: 0 };
  if (storyIdList.length === 0) return summary;
  const latestRemoteStoryData = await getItems(storyIdList);
  const db = getDb();

  const update = db.prepare(
    `UPDATE stories SET descendants = @descendants, score = @score, updated = @now
     WHERE id = @id AND (descendants IS NOT @descendants OR score IS NOT @score)`
  );
  const touch = db.prepare(`UPDATE stories SET updated = ? WHERE id = ?`);

  const updateMany = db.transaction((stories) => {
    for (const storyData of stories) {
      try {
        const now = Date.now();
        const changed = update.run({
          id: storyData.id,
          descendants: storyData.descendants ?? null,
          score: storyData.score ?? null,
          now,
        }).changes;
        if (changed) {
          summary.changed++;
        } else if (touch.run(now, storyData.id).changes) {
          summary.unchanged++;
        }
        ctx?.write("stories", 1);
      } catch (e) {
        console.error("updateStories update error:", e, storyData);
      }
    }
  });

  summary.fetched = latestRemoteStoryData.length;
  updateMany(latestRemoteStoryData);
  return summary;
};

module.exports = {
  REQUEST_TIMEOUT_MS,
  getAllStoryIds,
  getItems,
  addStories,
  updateStories,
  checkStoryExists,
};
