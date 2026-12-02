// Prototype demo: records working threads. Not part of the gate.
import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";

test.use({
  productionBroker: true,
  readState: true,
  actionProfile: true,
  threadUnread: true,
  historyCounts: { alpha: 20, beta: 1 },
  viewport: { width: 1440, height: 900 },
  video: { mode: "on", size: { width: 1440, height: 900 } },
});

/** Buzz's emoji avatar template, which avatars accept as inline data. */
const emojiAvatar = (emoji, color) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><rect width="512" height="512" rx="256" fill="${color}"/><text x="50%" y="56%" dominant-baseline="middle" text-anchor="middle" font-size="258">${emoji}</text></svg>`,
  )}`;

test("working threads demo", async ({ page, app }) => {
  test.setTimeout(240_000);
  const people = { priya: generateSecretKey(), sam: generateSecretKey() };
  const agents = { scout: generateSecretKey(), builder: generateSecretKey() };
  app.serveProfile(people.priya, {
    name: "Priya",
    picture: emojiAvatar("🌻", "#f6c453"),
  });
  app.serveProfile(people.sam, {
    name: "Sam",
    picture: emojiAvatar("🐙", "#7cc4f0"),
  });
  app.serveProfile(agents.scout, {
    name: "Scout",
    is_agent: true,
    picture: emojiAvatar("🔭", "#b69cf2"),
  });
  app.serveProfile(agents.builder, {
    name: "Builder",
    is_agent: true,
    picture: emojiAvatar("🛠️", "#8fd19e"),
  });

  let time = Math.floor(Date.now() / 1000) - 3600;
  const event = (key, content, tags = []) =>
    finalizeEvent(
      {
        kind: 9,
        content,
        tags: [["h", "alpha"], ...tags],
        created_at: (time += 30),
      },
      key,
    );
  const say = (key, content) => event(key, content);
  const working = (key, content) =>
    event(key, content, [["working-thread", "1"]]);
  const reply = (key, root, content) =>
    event(key, content, [["e", root.id, "", "reply"]]);

  const scoutThread = working(
    people.sam,
    "Scout, is the sync migration safe to ship tomorrow?",
  );
  const priyaThread = working(
    people.priya,
    "Notes for the launch post: I'll collect screenshots here.",
  );
  const history = [
    say(people.priya, "Morning! Release is tomorrow, how are we looking?"),
    say(people.sam, "Mostly good. I asked Scout to check the migration."),
    scoutThread,
    reply(agents.scout, scoutThread, "Picked up. Reading the migration."),
    reply(
      agents.scout,
      scoutThread,
      "It's safe: it backfills in batches and keeps the old column readable.",
    ),
    say(people.priya, "Great. I'm drafting the launch post in a side thread."),
    priyaThread,
    reply(people.priya, priyaThread, "First pass at the hero image is up."),
    say(people.sam, "Nice. Anything else blocking?"),
    say(people.priya, "Just release notes, I think."),
  ];
  app.histories.set("primary/alpha", history);
  const summary = (root, participants, count) =>
    app.threadSummary(root.id, participants.map(getPublicKey), count);
  // As the relay: summaries name the newest replier first. Before the app
  // opens there is no live REQ to deliver to; the history read serves them.
  const stored = (...args) => {
    try {
      summary(...args);
    } catch {}
  };
  stored(scoutThread, [agents.scout, people.sam], 2);
  stored(priyaThread, [people.priya], 1);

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
          top: "64px",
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
  const publish = (built) => {
    app.histories.get("primary/alpha").push(built);
    app.relay.publish("primary", built);
  };
  const rail = page.locator("[data-working-thread-rail]");
  const bubble = (root) =>
    rail.locator(`[data-working-thread="${root.id}"] button`).first();
  await expect(rail.locator("[data-working-thread]")).toHaveCount(2);
  await pause(1500);

  await caption(
    "One conversation; working threads stack beside it, showing who posted last",
  );
  await pause(3500);
  await bubble(scoutThread).hover();
  await pause(2500);
  await page.mouse.move(700, 450);

  // Start one from the composer: long-press Send.
  await caption("Long-press Send to start a working thread");
  const input = page.getByRole("textbox", { name: "Message #Alpha" });
  await input.click();
  await input.pressSequentially(
    "Builder, can you draft the release notes from this week's merged PRs?",
    { delay: 18 },
  );
  await pause(600);
  const send = page.getByRole("button", { name: "Send message" });
  const box = await send.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await pause(400);
  await page.mouse.down();
  const start = page.getByRole("menuitem", { name: "Start working thread" });
  await expect(start).toBeVisible();
  await page.mouse.up();
  await pause(1500);
  await start.hover();
  await pause(600);
  await start.click();

  // It opens like an inline thread, and never enters the conversation.
  await caption("It opens like an inline thread, but nothing lands in the chat");
  const sheetTitle = page.getByRole("heading", { name: "Working thread" });
  await expect(sheetTitle).toBeVisible();
  await expect(rail.locator("[data-working-thread]")).toHaveCount(3);
  const mine = await expect
    .poll(() =>
      app.histories
        .get("primary/alpha")
        .find((row) => row.tags.some(([name]) => name === "working-thread") &&
          row.pubkey === app.viewer),
    )
    .toBeTruthy()
    .then(() =>
      app.histories
        .get("primary/alpha")
        .find(
          (row) =>
            row.tags.some(([name]) => name === "working-thread") &&
            row.pubkey === app.viewer,
        ),
    );
  await pause(2000);
  time = Math.floor(Date.now() / 1000);
  publish(reply(agents.builder, mine, "On it. Reading this week's merged PRs."));
  summary(mine, [agents.builder], 1);
  await pause(2500);
  publish(
    reply(
      agents.builder,
      mine,
      "Draft is ready: 12 fixes, 3 features (agent rail, faster thread opens, emoji avatars).",
    ),
  );
  summary(mine, [agents.builder], 2);
  await caption("Its bubble now shows Builder, who posted last");
  await pause(3500);
  await page.keyboard.press("Escape");
  await expect(sheetTitle).toHaveCount(0);
  await pause(1500);

  // Activity elsewhere: a dot on the bubble.
  await caption("New replies in a closed sheet show a dot");
  publish(
    reply(
      agents.scout,
      scoutThread,
      "Ran it against yesterday's snapshot too: 0 failures in 42s.",
    ),
  );
  summary(scoutThread, [agents.scout, people.sam], 3);
  await pause(3000);
  await bubble(scoutThread).click();
  await expect(sheetTitle).toBeVisible();
  await caption("Open any of them to read and reply");
  await pause(3500);
  await page.keyboard.press("Escape");
  await pause(1200);

  // People keep talking in the conversation.
  await caption("The conversation carries on as usual");
  publish(say(people.sam, "Release notes look great, shipping tomorrow 🚀"));
  await pause(3000);

  // Close one: it leaves the stack.
  await caption("Close a working thread to remove it from view");
  await bubble(priyaThread).hover();
  await pause(1000);
  const close = rail.getByRole("button", {
    name: /^Close working thread: Notes for the launch post/,
  });
  await close.hover();
  await pause(800);
  await close.click();
  await expect(rail.locator("[data-working-thread]")).toHaveCount(2);
  await caption("");
  await pause(3000);
});
