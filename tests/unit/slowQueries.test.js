const Database = require("better-sqlite3");
const { instrumentSlowQueries } = require("../../util/slowQueries");

// A clock the test moves by hand: each statement "takes" `cost` ms.
const fakeClock = () => {
  let t = 0;
  const clock = { cost: 0, now: () => t, tick: (ms) => { t += ms; } };
  return clock;
};

const setup = (opts = {}) => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER); CREATE INDEX t_v ON t(v);");
  db.prepare("INSERT INTO t (id, v) VALUES (1, 10), (2, 20)").run();
  const lines = [];
  const clock = fakeClock();
  const stats = instrumentSlowQueries(db, {
    thresholdMs: 200,
    log: (line) => lines.push(line),
    now: () => clock.now(),
    // Every statement run advances the clock by clock.cost before it returns.
    onRun: () => clock.tick(clock.cost),
    ...opts,
  });
  return { db, lines, clock, stats };
};

describe("util/slowQueries", () => {
  // Validates: HN-077
  it("logs a statement over the threshold with its time, rows and query plan", () => {
    const { db, lines, clock } = setup();
    clock.cost = 250;
    const rows = db.prepare("SELECT id FROM t WHERE v > ?").all(5);
    expect(rows).toHaveLength(2);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[slow-query\] ms=250 rows=2 sql="SELECT id FROM t WHERE v > \?"/);
    expect(lines[0]).toMatch(/plan="SEARCH t USING COVERING INDEX t_v \(v>\?\)"/);
  });

  // Validates: HN-077
  it("stays silent for statements under the threshold", () => {
    const { db, lines, clock } = setup();
    clock.cost = 199;
    db.prepare("SELECT id FROM t").all();
    db.prepare("SELECT v FROM t WHERE id = ?").get(1);
    db.prepare("UPDATE t SET v = v + 1 WHERE id = ?").run(1);
    expect(lines).toHaveLength(0);
  });

  // Validates: HN-077
  it("times get() and run() as well as all(), and keeps their results", () => {
    const { db, lines, clock } = setup();
    clock.cost = 300;
    expect(db.prepare("SELECT v FROM t WHERE id = ?").pluck().get(2)).toBe(20);
    expect(db.prepare("UPDATE t SET v = 0 WHERE id > ?").run(0).changes).toBe(2);
    expect(lines[0]).toMatch(/ms=300 rows=1 sql="SELECT v FROM t WHERE id = \?"/);
    expect(lines[1]).toMatch(/ms=300 rows=2 sql="UPDATE t SET v = 0 WHERE id > \?"/);
  });

  // Validates: HN-077
  it("logs each statement at most once a minute and at most 5 lines a minute, counting the rest", () => {
    const { db, lines, clock, stats } = setup();
    clock.cost = 500;
    const same = db.prepare("SELECT id FROM t");
    same.all();
    same.all();
    for (let i = 0; i < 6; i++) db.prepare(`SELECT id + ${i} FROM t`).all();
    expect(lines).toHaveLength(5);
    expect(stats.slowCount).toBe(8);
    expect(lines[1]).toMatch(/suppressed=1$/); // the repeated statement

    clock.tick(60_000);
    same.all();
    expect(lines).toHaveLength(6);
    expect(lines[5]).toMatch(/suppressed=2$/); // the two over the per-minute cap
  });

  // Validates: HN-077
  it("forgets statements it logged more than a minute ago", () => {
    const { db, clock, stats } = setup();
    clock.cost = 500;
    for (let i = 0; i < 3; i++) db.prepare(`SELECT id + ${i} FROM t`).all();
    expect(stats.tracked).toBe(3);
    clock.tick(61_000);
    db.prepare("SELECT v FROM t").all();
    expect(stats.tracked).toBe(1);
  });

  // Validates: HN-077
  it("flattens whitespace and truncates long SQL in the line", () => {
    const { db, lines, clock } = setup();
    clock.cost = 500;
    const long = `SELECT id\n   FROM t WHERE v IN (${Array.from({ length: 400 }, (_, i) => i).join(",")})`;
    db.prepare(long).all();
    expect(lines[0]).toMatch(/sql="SELECT id FROM t WHERE v IN \(0,1,2,/);
    expect(lines[0]).toMatch(/…"/);
    expect(lines[0]).not.toMatch(/\n/);
  });

  // Validates: HN-077
  it("still logs the line when the plan cannot be produced", () => {
    const { db, lines, clock } = setup();
    clock.cost = 500;
    db.prepare("SELECT ?").get(1);
    expect(lines[0]).toMatch(/^\[slow-query\] ms=500 rows=1 sql="SELECT \?" plan="/);
  });
});
