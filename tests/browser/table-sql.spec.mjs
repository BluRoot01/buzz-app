import { expect, test } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

let server;
let directory;
let url;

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
  server = await preview({
    ...config,
    preview: { host: "127.0.0.1", port: 0, strictPort: true },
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
  await page.goto(url);
  const result = await page.evaluate(() => window.tableSqlResult);
  testInfo.annotations.push({
    type: "timings",
    description: JSON.stringify(result.ms),
  });
  expect(result.groups).toBe(7);
  expect(result.runaway).toMatch(/ran longer than 5 seconds and was stopped/);
  expect(result.ms.runaway).toBeLessThan(8_000);
  // The saved change, and nothing of the runaway insert.
  expect(result.after).toEqual([{ n: 85 }]);
  expect(unexplained()).toEqual([]);
});
