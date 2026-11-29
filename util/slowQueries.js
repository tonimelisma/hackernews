// Slow-statement log: every statement prepared on an instrumented connection is timed, and one
// that takes longer than the threshold is logged with its query plan, so a slow disk or a plan
// that flipped shows up in the logs with the evidence attached. Rate-limited: each distinct SQL
// at most once a minute and at most MAX_LINES_PER_MINUTE lines a minute; the next line that is
// written counts the ones left out.
const THRESHOLD_MS = 200;
const MAX_LINES_PER_MINUTE = 5;
const MINUTE_MS = 60_000;
const MAX_SQL_CHARS = 300;

const flatten = (sql) => {
  const one = sql.replace(/\s+/g, " ").trim();
  return one.length > MAX_SQL_CHARS ? `${one.slice(0, MAX_SQL_CHARS)}…` : one;
};

const rowCount = (result) => {
  if (Array.isArray(result)) return result.length;
  if (result && typeof result.changes === "number") return result.changes;
  return result === undefined ? 0 : 1;
};

const instrumentSlowQueries = (db, {
  thresholdMs = THRESHOLD_MS,
  log = console.log,
  now = () => performance.now(),
  onRun = () => {},
} = {}) => {
  const prepare = db.prepare.bind(db);
  const lastLogged = new Map(); // sql -> time of its last line
  const stats = { slowCount: 0, get tracked() { return lastLogged.size; } };
  let windowStart = -Infinity;
  let linesInWindow = 0;
  let suppressed = 0;

  const plan = (sql, args) => {
    try {
      return prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).join(" | ");
    } catch (e) {
      return `unavailable: ${e.message}`;
    }
  };

  const report = (sql, args, ms, rows) => {
    stats.slowCount++;
    const t = now();
    if (t - windowStart >= MINUTE_MS) {
      windowStart = t;
      linesInWindow = 0;
      // SQL differs by placeholder count (hidden ids), so forget what no longer limits a line.
      for (const [key, at] of lastLogged) if (t - at >= MINUTE_MS) lastLogged.delete(key);
    }
    const last = lastLogged.get(sql);
    if (linesInWindow >= MAX_LINES_PER_MINUTE || (last !== undefined && t - last < MINUTE_MS)) {
      suppressed++;
      return;
    }
    linesInWindow++;
    lastLogged.set(sql, t);
    const tail = suppressed ? ` suppressed=${suppressed}` : "";
    suppressed = 0;
    log(`[slow-query] ms=${Math.round(ms)} rows=${rows} sql="${flatten(sql)}" plan="${plan(sql, args)}"${tail}`);
  };

  db.prepare = (sql) => {
    const stmt = prepare(sql);
    for (const method of ["run", "get", "all"]) {
      const original = stmt[method];
      stmt[method] = (...args) => {
        const start = now();
        const result = original.apply(stmt, args);
        onRun();
        const ms = now() - start;
        if (ms > thresholdMs) report(sql, args, ms, rowCount(result));
        return result;
      };
    }
    return stmt;
  };
  return stats;
};

module.exports = { instrumentSlowQueries, THRESHOLD_MS };
