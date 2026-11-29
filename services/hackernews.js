const axios = require("axios");
const { getDb } = require("./database");

const newStoriesUrl =
  "https://hacker-news.firebaseio.com/v0/newstories.json?print=pretty";
const topStoriesUrl =
  "https://hacker-news.firebaseio.com/v0/topstories.json?print=pretty";
const bestStoriesUrl =
  "https://hacker-news.firebaseio.com/v0/beststories.json?print=pretty";

const itemUrl = item =>
  `https://hacker-news.firebaseio.com/v0/item/${item}.json?print=pretty`;

const getAllStoryIds = async () => {
  try {
    const [newRes, topRes, bestRes] = await Promise.all([
      axios.get(newStoriesUrl),
      axios.get(topStoriesUrl),
      axios.get(bestStoriesUrl),
    ]);
    const combined = [
      ...(newRes.data || []),
      ...(topRes.data || []),
      ...(bestRes.data || []),
    ];
    return [...new Set(combined)];
  } catch (e) {
    console.error("getAllStoryIds error:", e);
    return [];
  }
};

const getItem = async itemId => {
  try {
    const itemData = await axios.get(itemUrl(itemId));
    return itemData.data;
  } catch (e) {
    console.error("getItem error:", e);
  }
};

const BATCH_SIZE = 20;

const getItems = async itemIdList => {
  const results = [];
  for (let i = 0; i < itemIdList.length; i += BATCH_SIZE) {
    const batch = itemIdList.slice(i, i + BATCH_SIZE);
    const promiseArray = batch.map(async storyId => {
      const storyData = await getItem(storyId);
      if (storyData) {
        return storyData;
      }
    });
    const batchResults = await Promise.all(promiseArray);
    results.push(...batchResults.filter(Boolean));
  }
  return results;
};

const checkStoryExists = async (storyIdList, ctx) => {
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
    `INSERT OR REPLACE INTO stories (id, by, descendants, kids, score, time, title, url, updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
            storyData.kids ? JSON.stringify(storyData.kids) : null,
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

// Refreshes stories from the API. A story whose score, comment count and comment ids are what
// is stored only gets its `updated` time moved, so an unchanged story costs one small write
// instead of rewriting the row, its comment ids and its score-index entry.
const updateStories = async (storyIdList, ctx) => {
  const summary = { requested: storyIdList.length, fetched: 0, changed: 0, unchanged: 0 };
  if (storyIdList.length === 0) return summary;
  const latestRemoteStoryData = await getItems(storyIdList);
  const db = getDb();

  const update = db.prepare(
    `UPDATE stories SET descendants = @descendants, kids = COALESCE(@kids, kids), score = @score, updated = @now
     WHERE id = @id
       AND (descendants IS NOT @descendants OR score IS NOT @score OR (@kids IS NOT NULL AND kids IS NOT @kids))`
  );
  const touch = db.prepare(`UPDATE stories SET updated = ? WHERE id = ?`);

  const updateMany = db.transaction((stories) => {
    for (const storyData of stories) {
      try {
        const now = Date.now();
        const changed = update.run({
          id: storyData.id,
          descendants: storyData.descendants ?? null,
          kids: storyData.kids ? JSON.stringify(storyData.kids) : null,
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
  getAllStoryIds,
  getItem,
  getItems,
  addStories,
  updateStories,
  checkStoryExists,
};
