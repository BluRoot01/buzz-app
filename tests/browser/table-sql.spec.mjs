import { expect, test } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

let server;
let directory;
let url;
let policy;

test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  directory = await mkdtemp(join(tmpdir(), "buzz-table-sql-"));
  const config = {
    root,
    configFile: false,
    envFile: false,
    logLevel: "error",
    build: {
      rollupOptions: { input: join(root, "tests/browser/table-sql.html") },
      outDir: join(directory, "dist"),
      emptyOutDir: true,
      target: "esnext",
    },
  };
  await build(config);
  // The desktop app's own policy, so workers and WebAssembly load as they do
  // for users.
  const { csp } = JSON.parse(
    await readFile(join(root, "src-tauri/tauri.conf.json"), "utf8"),
  ).app.security;
  policy = csp;
  server = await preview({
    ...config,
    preview: {
      host: "127.0.0.1",
      port: 0,
      strictPort: true,
      headers: { "Content-Security-Policy": csp },
    },
  });
  url = `http://127.0.0.1:${server.httpServer.address().port}/tests/browser/table-sql.html`;
});
test.afterAll(async () => {
  if (server) await new Promise((resolve) => server.httpServer.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("table SQL runs in a worker the deadline stops, and the next call still works", async ({
  page,
}, testInfo) => {
  const { unexplained } = watchPageErrors(page);
  const response = await page.goto(url);
  expect(response?.headers()["content-security-policy"]).toBe(policy);
  const result = await page.evaluate(() => window.tableSqlResult);
  testInfo.annotations.push({
    type: "timings",
    description: JSON.stringify({
      ...result.ms,
      longestGap: result.longestGap,
      tickCount: result.tickCount,
    }),
  });
  expect(result.groups).toBe(7);
  expect(result.runaway).toMatch(/ran longer than 5 seconds and was stopped/);
  expect(result.ms.runaway).toBeLessThan(8_000);
  // A 50 ms timer kept firing throughout the SQL's 5 s and never waited
  // long behind it.
  expect(result.tickCount).toBeGreaterThan(50);
  expect(result.longestGap).toBeLessThan(500);
  // The saved change, and nothing of the runaway insert.
  expect(result.after).toEqual([{ n: 85 }]);
  expect(unexplained()).toEqual([]);
});
