const { createDbContext } = require("../../util/dbLogger");

describe("util/dbLogger", () => {
  let logSpy;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  // Validates: HN-038
  it("starts with no reads or writes", () => {
    const ctx = createDbContext();
    expect(ctx.reads).toBe(0);
    expect(ctx.writes).toBe(0);
  });

  // Validates: HN-038
  it("sums reads and writes across tables", () => {
    const ctx = createDbContext();
    ctx.read("stories", 50);
    ctx.read("stories", 100);
    ctx.read("hidden", 2);
    ctx.write("users", 1);
    ctx.write("hidden", 3);
    expect(ctx.reads).toBe(152);
    expect(ctx.writes).toBe(4);
  });

  // Validates: HN-038
  it("counts one row when no count is given", () => {
    const ctx = createDbContext();
    ctx.read("stories");
    ctx.write("stories");
    expect(ctx.reads).toBe(1);
    expect(ctx.writes).toBe(1);
  });

  // Validates: HN-038
  it("logs one [db] line with per-table reads and writes, time and extra fields", () => {
    const ctx = createDbContext();
    ctx.read("stories", 42);
    ctx.read("hidden", 1);
    ctx.write("hidden", 1);
    ctx.log("GET /stories", { timespan: "Day", count: 42 });

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0][0]).toMatch(
      /^\[db\] GET \/stories reads=stories:42,hidden:1 writes=hidden:1 ms=\d+ timespan=Day count=42$/
    );
  });

  // Validates: HN-038
  it("logs 0 for a table-less request", () => {
    createDbContext().log("GET /me");
    expect(logSpy.mock.calls[0][0]).toMatch(/^\[db\] GET \/me reads=0 writes=0 ms=\d+$/);
  });
});
