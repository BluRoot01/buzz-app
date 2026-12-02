// Prototype demo: records the agent side rail. Not part of the gate.
import { readFileSync } from "node:fs";
import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { finalizeEvent, generateSecretKey } from "nostr-tools";

const avatars = JSON.parse(
  readFileSync(new URL("./split-agent-rail.avatars.json", import.meta.url)),
);

test.use({
  productionBroker: true,
  readState: true,
  profileName: "Matt",
  profilePicture: avatars.me,
  viewport: { width: 1440, height: 900 },
  video: { mode: "on", size: { width: 1440, height: 900 } },
});

test("agent side rail demo", async ({ page, app }) => {
  test.setTimeout(240_000);
  const keys = {
    priya: generateSecretKey(),
    sam: generateSecretKey(),
    scout: generateSecretKey(),
    builder: generateSecretKey(),
  };
  app.serveProfile(keys.priya, { name: "Priya", picture: avatars.priya });
  app.serveProfile(keys.sam, { name: "Sam", picture: avatars.sam });
  for (const agent of ["scout", "builder"])
    app.serveProfile(keys[agent], {
      name: agent[0].toUpperCase() + agent.slice(1),
      picture: avatars[agent],
      is_agent: true,
    });

  let time = Math.floor(Date.now() / 1000) - 1800;
  let live = false;
  const tick = () =>
    (time = live
      ? Math.max(time + 1, Math.floor(Date.now() / 1000))
      : time + 30);
  const person = (who, content) =>
    finalizeEvent(
      { kind: 9, content, tags: [["h", "alpha"]], created_at: tick() },
      keys[who],
    );
  const agent = (who, content, audience = "agents") =>
    finalizeEvent(
      {
        kind: 40002,
        content,
        tags: [
          ["h", "alpha"],
          ...(audience === "everyone" ? [] : [["audience", audience]]),
        ],
        created_at: tick(),
      },
      keys[who],
    );
  const history = [
    person("sam", "Morning all 👋"),
    person("priya", "Release is tomorrow. Is the sync migration safe to ship?"),
  ];
  app.histories.set("primary/alpha", history);
  history.push(
    app.append("primary", "alpha", "Scout, can you dig into the migration and report back?", false, true, undefined, undefined, [], (time += 30)),
    agent("scout", "Reading the migration and its tests."),
    agent("scout", "Found 3 call sites that still write the old column."),
    agent("scout", "Ran it against yesterday's snapshot: 0 failures, 42s."),
    agent(
      "scout",
      "The migration is safe to ship: it backfills in batches and keeps the old column readable until the cleanup release.\n\n## Findings\n\n- Backfill runs in batches of 500 and resumes after a crash.\n- The 3 remaining writers are all behind the same flag.\n- Rollback is a no-op until the cleanup release drops the column.",
      "details",
    ),
  );
  // append() already pushed the viewer's message; drop the duplicate.
  app.histories.set(
    "primary/alpha",
    history.filter((event, index) => history.indexOf(event) === index),
  );

  await page.addInitScript(() =>
    localStorage.setItem("buzz:split-agent-rail", "1"),
  );
  await open(page, app);
  await expect(page.locator("[data-split-agent-rail]")).toBeVisible();
  const pause = (ms) => page.waitForTimeout(ms);
  live = true;
  const publish = async (built, wait = 1600) => {
    app.histories.get("primary/alpha").push(built);
    app.relay.publish("primary", built);
    await pause(wait);
  };
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  const type = async (text) => {
    await composer.click();
    await composer.pressSequentially(text, { delay: 35 });
    await pause(400);
    await page.keyboard.press("Enter");
    await pause(1800);
  };
  await pause(2500);

  await publish(person("sam", "Nice. Builder, can you kick off a release candidate?"));
  await publish(agent("builder", "Starting a release candidate build from main.", "everyone"));
  await publish(agent("builder", "macOS arm64 build finished in 6m 12s."), 900);
  await publish(agent("builder", "macOS x64 build finished in 7m 40s."), 900);
  await publish(agent("builder", "Windows build finished in 9m 02s."), 900);
  await publish(agent("builder", "Linux build finished in 5m 18s."), 900);
  await publish(agent("builder", "Uploaded artifacts and checksums."), 900);
  await publish(
    agent("builder", "RC 0.9.0-rc.1 is ready to try: all four platforms built and signed.", "everyone"),
    1400,
  );
  await publish(agent("scout", "I'll smoke test the RC on macOS once it's up.", "everyone"));
  await publish(person("priya", "Great, I'll try it on my machine tonight."), 1800);
  await type("Scout, anything else blocking tomorrow?");
  await publish(agent("scout", "Checking open release blockers."), 1100);
  await publish(agent("scout", "Two issues are tagged for the release; both closed today."), 1100);
  await publish(
    agent(
      "scout",
      "Nothing is blocking tomorrow's release.\n\nBoth tagged issues were closed today and their fixes are in the RC.",
      "details",
    ),
    2200,
  );
  await type("Ship it 🚀");
  await publish(person("sam", "🎉"), 2500);

  // Working steps stay folded until asked for.
  const steps = page.getByRole("button", { name: "5 working steps" });
  await steps.scrollIntoViewIfNeeded();
  await pause(800);
  await steps.hover();
  await pause(700);
  await steps.click();
  await pause(3000);
  await page.getByRole("button", { name: "Hide working steps" }).click();
  await pause(2500);
});
