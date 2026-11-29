const { createResourceSampler, createRequestStats, requestTiming } = require("../../util/metrics");

const usage = (o = {}) => ({ fsRead: 0, fsWrite: 0, userCPUTime: 0, systemCPUTime: 0, majorPageFault: 0, ...o });
const memory = (o = {}) => ({ rss: 100 * 1048576, heapUsed: 20 * 1048576, external: 2 * 1048576, ...o });

describe("util/metrics", () => {
  describe("resource sampler", () => {
    // fsRead/fsWrite are 512-byte blocks (ru_inblock/ru_oublock); CPU is in microseconds.
    // Validates: HN-075
    it("logs disk, CPU, page faults and memory for the window, with the change since the last line", () => {
      const samples = [
        [usage({ fsRead: 2048, fsWrite: 100, userCPUTime: 5_000_000, systemCPUTime: 1_000_000, majorPageFault: 3 }), memory()],
        [usage({ fsRead: 2048 + 640, fsWrite: 116, userCPUTime: 5_250_000, systemCPUTime: 1_040_000, majorPageFault: 5 }),
          memory({ rss: 101.5 * 1048576, heapUsed: 19 * 1048576 })],
      ];
      let i = 0;
      const sampler = createResourceSampler({ resourceUsage: () => samples[i][0], memoryUsage: () => samples[i][1], slowQueryCount: () => 0 });
      i = 1;
      expect(sampler.line(60)).toBe(
        "[resources] window=60s fsRead=320KB fsWrite=8KB cpuUser=250ms cpuSys=40ms majorFaults=2 slowQueries=0 " +
        "rss=101.5MB(+1.5) heap=19.0MB(-1.0) external=2.0MB(+0.0) total: fsRead=1344KB fsWrite=58KB cpu=6290ms"
      );
    });

    // Validates: HN-075
    it("counts slow queries per window", () => {
      let slow = 4;
      const sampler = createResourceSampler({ resourceUsage: () => usage(), memoryUsage: () => memory(), slowQueryCount: () => slow });
      slow = 7;
      expect(sampler.line(60)).toMatch(/slowQueries=3 /);
      expect(sampler.line(60)).toMatch(/slowQueries=0 /);
    });
  });

  describe("request stats", () => {
    // Validates: HN-076
    it("reports count, p50, p95 and max per window and per route, then resets", () => {
      const stats = createRequestStats();
      for (const ms of [1, 2, 3, 4, 100]) stats.record("GET /api/v1/stories", ms);
      stats.record("GET /api/v1/me", 7);
      expect(stats.line(60)).toBe(
        "[http] window=60s requests=6 p50=3.0ms p95=100.0ms max=100.0ms " +
        "routes: GET /api/v1/stories n=5 p50=3.0ms max=100.0ms; GET /api/v1/me n=1 p50=7.0ms max=7.0ms"
      );
      expect(stats.line(60)).toBeNull();
    });

    // Validates: HN-076
    it("keeps memory bounded under a flood of requests", () => {
      const stats = createRequestStats({ maxSamples: 100 });
      for (let i = 0; i < 10_000; i++) stats.record("GET /api/v1/stories", i % 10);
      expect(stats.line(60)).toMatch(/requests=10000 /);
    });

    // Validates: HN-076
    it("groups unmatched paths so random URLs cannot grow the route list", () => {
      const stats = createRequestStats();
      const mw = requestTiming(stats, { now: (() => { let t = 0n; return () => (t += 2_000_000n); })() });
      const finish = (method, originalUrl, statusCode) => {
        const handlers = {};
        const res = { statusCode, on: (ev, fn) => { handlers[ev] = fn; } };
        mw({ method, originalUrl }, res, () => {});
        handlers.finish();
      };
      finish("GET", "/api/v1/stories?timespan=Day&limit=1", 200);
      finish("GET", "/api/v1/nope-1", 404);
      finish("GET", "/api/v1/nope-2", 404);
      expect(stats.line(60)).toBe(
        "[http] window=60s requests=3 p50=2.0ms p95=2.0ms max=2.0ms " +
        "routes: GET /api/v1/stories n=1 p50=2.0ms max=2.0ms; 404 n=2 p50=2.0ms max=2.0ms"
      );
    });
  });
});
