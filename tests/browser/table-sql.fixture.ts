import { runTableSql } from "../../src/features/tables/run";
import { webTableWorker } from "../../src/features/tables/web-worker";

// Table SQL through the app's own module worker, under the webview's CSP:
// representative calls near the size cap, a runaway query, then a call after it.
const timed = async <T>(work: () => Promise<T>) => {
  const start = performance.now();
  const value = await work();
  return { value, ms: Math.round(performance.now() - start) };
};
const notes = Array.from(
  { length: 120 },
  (_, i) => `('n${i}','${"x".repeat(160)}',${i % 7})`,
).join(",");

async function run() {
  const built = await timed(() =>
    runTableSql(webTableWorker, {
      op: "build",
      sql: `CREATE TABLE notes(id TEXT PRIMARY KEY, body TEXT NOT NULL, tag INTEGER); INSERT INTO notes VALUES ${notes}`,
    }),
  );
  const bytes = built.value.bytes;
  const queried = await timed(() =>
    runTableSql(webTableWorker, {
      op: "query",
      bytes,
      sql: "SELECT tag, count(*) AS n, max(length(body)) AS longest FROM notes GROUP BY tag ORDER BY n DESC",
    }),
  );
  const changed = await timed(() =>
    runTableSql(webTableWorker, {
      op: "change",
      bytes,
      sql: "UPDATE notes SET tag = tag + 1 WHERE tag % 2 = 0; DELETE FROM notes WHERE tag = 1",
    }),
  );
  const saved = changed.value.bytes;
  // The page keeps running its own timers while the runaway SQL runs.
  // Each gap is measured up to the SQL's end too, so a page that froze
  // throughout shows one long gap rather than none.
  let last = performance.now();
  let longestGap = 0;
  let tickCount = 0;
  const tick = () => {
    const now = performance.now();
    longestGap = Math.max(longestGap, now - last);
    last = now;
  };
  const ticks = setInterval(() => {
    tickCount += 1;
    tick();
  }, 50);
  const runaway = await timed(() =>
    runTableSql(webTableWorker, {
      op: "change",
      bytes: saved,
      sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) INSERT INTO notes SELECT 'r' || x, 'r', 0 FROM c",
    }).then(
      () => "finished",
      (error: Error) => error.message,
    ),
  );
  tick();
  clearInterval(ticks);
  const after = await timed(() =>
    runTableSql(webTableWorker, {
      op: "query",
      bytes: saved,
      sql: "SELECT count(*) AS n FROM notes",
    }),
  );
  return {
    size: bytes.length,
    ms: {
      build: built.ms,
      query: queried.ms,
      change: changed.ms,
      runaway: runaway.ms,
      after: after.ms,
    },
    longestGap: Math.round(longestGap),
    tickCount,
    groups: queried.value.rows.length,
    runaway: runaway.value,
    after: after.value.rows,
  };
}

Object.assign(window, { tableSqlResult: run() });
