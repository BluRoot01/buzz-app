// Prototype demo: records the agent side rail. Not part of the gate.
import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { finalizeEvent, generateSecretKey } from "nostr-tools";

test.use({
  productionBroker: true,
  readState: true,
  viewport: { width: 1440, height: 900 },
  video: { mode: "on", size: { width: 1440, height: 900 } },
});

test("agent side rail demo", async ({ page, app }) => {
  test.setTimeout(240_000);
  const people = {
    priya: generateSecretKey(),
    sam: generateSecretKey(),
  };
  const agents = {
    scout: generateSecretKey(),
    builder: generateSecretKey(),
  };
  app.serveProfile(people.priya, { name: "Priya" });
  app.serveProfile(people.sam, { name: "Sam" });
  app.serveProfile(agents.scout, { name: "Scout", is_agent: true });
  app.serveProfile(agents.builder, { name: "Builder", is_agent: true });

  let time = Math.floor(Date.now() / 1000) - 3600;
  const event = (key, content, audience) =>
    finalizeEvent(
      {
        kind: agents.scout === key || agents.builder === key ? 40002 : 9,
        content,
        tags: [["h", "alpha"], ...(audience ? [["audience", audience]] : [])],
        created_at: (time += 20),
      },
      key,
    );
  const say = (key, content) => event(key, content);
  const agent = (key, content, audience = "agents") =>
    finalizeEvent(
      {
        kind: 40002,
        content,
        tags: [
          ["h", "alpha"],
          ...(audience === "everyone" ? [] : [["audience", audience]]),
        ],
        created_at: (time += 20),
      },
      key,
    );

  const history = [
    say(
      people.priya,
      "Release is tomorrow. Is the sync migration safe to ship, or should we hold it?",
    ),
    say(people.sam, "Scout, can you dig into the migration and report back?"),
    agent(agents.scout, "Picked up. Reading the migration and its tests."),
    agent(agents.scout, "Found 3 call sites that still write the old column."),
    agent(
      agents.scout,
      "Ran the migration against yesterday's snapshot: 0 failures, 42s.",
    ),
    agent(
      agents.scout,
      "The migration is safe to ship: it backfills in batches and keeps the old column readable until the cleanup release.\n\n## Findings\n\n- Backfill runs in batches of 500 and resumes after a crash.\n- The 3 remaining writers are all behind the same flag.\n- Rollback is a no-op until the cleanup release drops the column.",
      "details",
    ),
    say(people.priya, "Nice, thanks. What about the desktop build?"),
    say(people.sam, "Builder, kick off a release candidate please"),
    agent(agents.builder, "Starting a release candidate build from main.", "everyone"),
    agent(agents.builder, "macOS arm64 build finished in 6m 12s."),
    agent(agents.builder, "macOS x64 build finished in 7m 40s."),
    agent(agents.builder, "Windows build finished in 9m 02s."),
    agent(agents.builder, "Linux build finished in 5m 18s."),
    agent(agents.builder, "Uploaded artifacts and checksums."),
    agent(
      agents.builder,
      "RC 0.9.0-rc.1 is ready to try: all four platforms built and signed.",
      "everyone",
    ),
    agent(agents.scout, "I'll smoke test the RC on macOS once it's up."),
    say(people.priya, "Great, I'll try it on my machine tonight."),
    say(people.sam, "Same here. Thanks both!"),
  ];
  app.histories.set("primary/alpha", history);

  await open(page, app);
  const pause = (ms) => page.waitForTimeout(ms);
  const caption = (text) =>
    page.evaluate((text) => {
      let node = document.getElementById("demo-caption");
      if (!node) {
        node = document.createElement("div");
        node.id = "demo-caption";
        Object.assign(node.style, {
          position: "fixed",
          left: "50%",
          bottom: "112px",
          transform: "translateX(-50%)",
          padding: "8px 14px",
          borderRadius: "10px",
          background: "rgba(20,20,20,0.86)",
          color: "white",
          font: "500 14px system-ui",
          zIndex: 99999,
          pointerEvents: "none",
        });
        document.body.append(node);
      }
      node.textContent = text;
      node.style.display = text ? "block" : "none";
    }, text);
  await pause(2500);

  // Inline today: agents interleave with the people's conversation.
  await caption("Today: agent updates are mixed into the people's conversation");
  const scroller = page.locator("[data-message-scroller]");
  await scroller.evaluate((element) =>
    element.scrollTo({ top: 0, behavior: "smooth" }),
  );
  await pause(2000);
  await scroller.evaluate((element) =>
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" }),
  );
  await pause(2000);

  // Move agents beside the conversation.
  await caption("Turn on the agent rail from the channel header");
  const toggle = page.getByRole("button", { name: "Show agents beside" });
  await toggle.hover();
  await pause(800);
  await toggle.click();
  await expect(page.locator("[data-split-agent-rail]")).toBeVisible();
  await caption("People stay on the left; each agent batch sits beside the gap it belongs in");
  await pause(3000);
  const rail = page.locator("[data-split-agent-rail]");
  await rail.evaluate((element) =>
    element.scrollTo({ top: 0, behavior: "smooth" }),
  );
  await pause(3000);
  await caption("Lines link a batch to its gap; a vertical line groups batches that share one");
  await pause(3500);

  // A batch that ends in details shows only its brief.
  await caption("A batch ending in a details message shows only that message");
  const more = page.getByRole("button", { name: "Show 3 earlier updates" });
  await more.hover();
  await pause(1000);
  await more.click();
  await caption("Expanding shows the earlier updates; the left gap grows to make room");
  await pause(3000);
  await page.getByRole("button", { name: "Hide earlier updates" }).click();
  await pause(2500);

  await rail.evaluate((element) =>
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" }),
  );
  await pause(2500);

  // Live: a new question and the agent's reply land in place.
  await caption("Live: new agent work lands beside the message that asked for it");
  const publish = (built) => {
    app.histories.get("primary/alpha").push(built);
    app.relay.publish("primary", built);
  };
  time = Math.floor(Date.now() / 1000) - 60;
  publish(say(people.priya, "Scout, anything else blocking tomorrow?"));
  await pause(2000);
  publish(agent(agents.scout, "Checking open release blockers."));
  await pause(1500);
  publish(agent(agents.scout, "Two issues are tagged for the release; both closed today."));
  await pause(1500);
  publish(
    agent(
      agents.scout,
      "Nothing is blocking tomorrow's release.\n\nBoth tagged issues were closed today and their fixes are in the RC.",
      "details",
    ),
  );
  await pause(3000);
  publish(say(people.sam, "Ship it 🚀"));
  await pause(3000);

  // And back to inline.
  await caption("Toggle back to inline at any time");
  await page.getByRole("button", { name: "Show agents inline" }).click();
  await pause(2500);
  await page.getByRole("button", { name: "Show agents beside" }).click();
  await caption("");
  await pause(4000);
});
