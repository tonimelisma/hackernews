// Per-request database accounting: rows read and written per table, logged as one [db] line.
const createDbContext = () => {
  const startTime = Date.now();
  const readsByTable = new Map();
  const writesByTable = new Map();

  const addToMap = (map, table, count) => {
    map.set(table, (map.get(table) || 0) + count);
  };

  const sumMap = (map) => {
    let total = 0;
    for (const v of map.values()) total += v;
    return total;
  };

  const formatMap = (map) => {
    if (map.size === 0) return "0";
    return Array.from(map.entries()).map(([k, v]) => `${k}:${v}`).join(",");
  };

  return {
    get reads() { return sumMap(readsByTable); },
    get writes() { return sumMap(writesByTable); },

    read(table, count = 1) {
      addToMap(readsByTable, table, count);
    },

    write(table, count = 1) {
      addToMap(writesByTable, table, count);
    },

    log(label, extra = {}) {
      const parts = [
        `[db] ${label}`,
        `reads=${formatMap(readsByTable)}`,
        `writes=${formatMap(writesByTable)}`,
        `ms=${Date.now() - startTime}`,
        ...Object.entries(extra).map(([k, v]) => `${k}=${v}`),
      ];
      console.log(parts.join(" "));
    },
  };
};

module.exports = { createDbContext };
