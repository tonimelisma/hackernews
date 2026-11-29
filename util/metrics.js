// Per-minute operational lines: what the process cost the machine ([resources]) and how long the
// API took to answer ([http]). One timer, two lines a minute at most, nothing per request beyond
// recording a duration, so it stays on in production.
const KB = 1024;
const MB = 1024 * 1024;
const BLOCK = 512; // ru_inblock / ru_oublock units on Linux

const blocksKB = (blocks) => Math.round((blocks * BLOCK) / KB);
const mb = (bytes) => (bytes / MB).toFixed(1);
const signed = (bytes) => `${bytes >= 0 ? "+" : "-"}${mb(Math.abs(bytes))}`;

// Disk blocks read and written, CPU, major page faults (reads caused by memory pressure: the
// binary re-read or swap-ins), slow statements, and memory, each as the change over the window.
const createResourceSampler = ({
  resourceUsage = () => process.resourceUsage(),
  memoryUsage = () => process.memoryUsage(),
  slowQueryCount = () => 0,
} = {}) => {
  let last = { usage: resourceUsage(), memory: memoryUsage(), slow: slowQueryCount() };
  return {
    line(windowSeconds) {
      const usage = resourceUsage();
      const memory = memoryUsage();
      const slow = slowQueryCount();
      const d = (k) => usage[k] - last.usage[k];
      const m = (k) => `${mb(memory[k])}MB(${signed(memory[k] - last.memory[k])})`;
      const line = [
        `[resources] window=${windowSeconds}s`,
        `fsRead=${blocksKB(d("fsRead"))}KB`,
        `fsWrite=${blocksKB(d("fsWrite"))}KB`,
        `cpuUser=${Math.round(d("userCPUTime") / 1000)}ms`,
        `cpuSys=${Math.round(d("systemCPUTime") / 1000)}ms`,
        `majorFaults=${d("majorPageFault")}`,
        `slowQueries=${slow - last.slow}`,
        `rss=${m("rss")}`,
        `heap=${m("heapUsed")}`,
        `external=${m("external")}`,
        `total: fsRead=${blocksKB(usage.fsRead)}KB`,
        `fsWrite=${blocksKB(usage.fsWrite)}KB`,
        `cpu=${Math.round((usage.userCPUTime + usage.systemCPUTime) / 1000)}ms`,
      ].join(" ");
      last = { usage, memory, slow };
      return line;
    },
  };
};

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];

// Request durations per window. Keeps at most maxSamples durations per route (enough for a
// percentile on this traffic); count and max stay exact beyond that.
const createRequestStats = ({ maxSamples = 2000 } = {}) => {
  let routes = new Map();
  const ms = (v) => `${v.toFixed(1)}ms`;
  const summarize = (r) => {
    const sorted = [...r.samples].sort((a, b) => a - b);
    return { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: r.max };
  };
  return {
    record(route, durationMs) {
      let r = routes.get(route);
      if (!r) routes.set(route, (r = { n: 0, max: 0, samples: [] }));
      r.n++;
      r.max = Math.max(r.max, durationMs);
      if (r.samples.length < maxSamples) r.samples.push(durationMs);
    },
    line(windowSeconds) {
      if (routes.size === 0) return null;
      const all = { n: 0, max: 0, samples: [] };
      for (const r of routes.values()) {
        all.n += r.n;
        all.max = Math.max(all.max, r.max);
        all.samples.push(...r.samples);
      }
      const total = summarize(all);
      const perRoute = [...routes.entries()].map(([name, r]) => {
        const s = summarize(r);
        return `${name} n=${r.n} p50=${ms(s.p50)} max=${ms(s.max)}`;
      });
      routes = new Map();
      return `[http] window=${windowSeconds}s requests=${all.n} p50=${ms(total.p50)} p95=${ms(total.p95)} ` +
        `max=${ms(total.max)} routes: ${perRoute.join("; ")}`;
    },
  };
};

// Express middleware: records each response's duration under "METHOD /path" (query string
// dropped); unmatched paths share one "404" entry.
const requestTiming = (stats, { now = () => process.hrtime.bigint() } = {}) => (req, res, next) => {
  const start = now();
  res.on("finish", () => {
    const route = res.statusCode === 404 ? "404" : `${req.method} ${req.originalUrl.split("?")[0]}`;
    stats.record(route, Number(now() - start) / 1e6);
  });
  next();
};

const requestStats = createRequestStats();

// Started by bin/www: one [resources] line a minute, and an [http] line when there was traffic.
const startMetricsLog = ({ intervalMs = 60_000, slowQueryCount, log = console.log } = {}) => {
  const sampler = createResourceSampler({ slowQueryCount });
  const seconds = Math.round(intervalMs / 1000);
  const timer = setInterval(() => {
    log(sampler.line(seconds));
    const http = requestStats.line(seconds);
    if (http) log(http);
  }, intervalMs);
  timer.unref();
  return timer;
};

module.exports = { createResourceSampler, createRequestStats, requestTiming, requestStats, startMetricsLog };
