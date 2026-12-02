import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

// The viewer's own agent: only its latest details message opens on its own.
test.use({
  productionBroker: true,
  readState: true,
  historyCounts: { alpha: 20, beta: 1 },
  agentMessageDeletion: true,
});

const filler = "More of the write-up follows here. ".repeat(12);
// Each message a second after the last, so they sort in the order sent.
let clock = Math.floor(Date.now() / 1000);
const post = (app, content, tags = []) => {
  const event = app.signOwnerAgent({
    kind: 9,
    content,
    created_at: ++clock,
    tags: [["h", "alpha"], ["audience", "details"], ...tags],
  });
  app.relay.publish("primary", event);
  return event;
};
const timeline = (page) => page.locator("[data-channel-timeline]");
const row = (page, event) =>
  timeline(page).locator(`[data-message-id="${event.id}"]`);

test("your agent's latest details message opens in place; a taller one shows from its start", async ({
  page,
  app,
}) => {
  await open(page, app);
  const short = post(app, `Short brief\n\n${filler}`);
  const less = row(page, short).getByRole("button", {
    name: "Show less",
    exact: true,
  });
  await expect(less).toHaveAttribute("aria-expanded", "true");
  await expect(row(page, short).getByText(filler.trim())).toBeInViewport();
  // A newer message does not fold it.
  const tall = post(
    app,
    `Tall brief\n\n${`${filler}\n\n`.repeat(24)}Tall ending`,
  );
  await expect(less).toBeVisible();
  // Taller than the view, it shows from its brief, not its end, and the
  // timeline stops following there.
  const brief = row(page, tall).getByText("Tall brief", { exact: true });
  await expect(brief).toBeInViewport();
  await expect(row(page, tall).getByText("Tall ending")).not.toBeInViewport();
  const top = await brief.evaluate(
    (element) => element.getBoundingClientRect().top,
  );
  app.append(
    "primary",
    "alpha",
    "A later message",
    true,
    true,
    undefined,
    undefined,
    [],
    ++clock,
  );
  await expect(
    page.getByRole("button", { name: "1 new message", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      brief.evaluate((element) => element.getBoundingClientRect().top),
    )
    .toBeCloseTo(top, 0);
});

test("a details message that shows as text past a parse limit folds to its brief's lines", async ({
  page,
  app,
}) => {
  await open(page, app);
  // GFM pads the 60 one-cell rows to the header's 200 columns: 12,200 cells,
  // past the table budget, so the chat shows the body as text.
  const table = `|${"h|".repeat(200)}\n|${"-|".repeat(200)}\n${"|x|\n".repeat(60)}`;
  const content = `Plain brief\n\n${table}Plain ending`;
  const lines = (event) =>
    row(page, event)
      .getByText(/^Plain brief/)
      .evaluate((element) => {
        const line = Number.parseFloat(getComputedStyle(element).lineHeight);
        return {
          shown: element.clientHeight / line,
          whole: element.scrollHeight / line,
        };
      });
  // Someone else's starts folded, at the brief's 4 lines.
  const other = app.append(
    "primary",
    "alpha",
    content,
    true,
    false,
    undefined,
    undefined,
    [["audience", "details"]],
    ++clock,
  );
  const more = row(page, other).getByRole("button", {
    name: "Show more",
    exact: true,
  });
  await expect(more).toHaveAttribute("aria-expanded", "false");
  const folded = await lines(other);
  expect(folded.shown).toBeCloseTo(4, 0);
  expect(folded.whole).toBeGreaterThan(60);
  await more.click();
  const less = row(page, other).getByRole("button", {
    name: "Show less",
    exact: true,
  });
  await expect(less).toHaveAttribute("aria-expanded", "true");
  const whole = await lines(other);
  expect(whole.shown).toBeGreaterThan(60);
  expect(whole.shown).toBeCloseTo(whole.whole, 0);
  await less.click();
  await expect(more).toHaveAttribute("aria-expanded", "false");
  expect((await lines(other)).shown).toBeCloseTo(4, 0);
  // Past the depth limit: three lines of text, and the last one wraps.
  const deep = app.append(
    "primary",
    "alpha",
    `Plain brief [^1]\n\n[^1]: ${"- ".repeat(5_000)}x`,
    true,
    false,
    undefined,
    undefined,
    [["audience", "details"]],
    ++clock,
  );
  await expect(
    row(page, deep).getByRole("button", { name: "Show more", exact: true }),
  ).toHaveAttribute("aria-expanded", "false");
  expect((await lines(deep)).shown).toBeCloseTo(4, 0);
  // The latest from the viewer's agent opens whole, and offers Show less.
  const own = post(app, content);
  await expect(
    row(page, own).getByRole("button", { name: "Show less", exact: true }),
  ).toHaveAttribute("aria-expanded", "true");
  expect((await lines(own)).shown).toBeGreaterThan(60);
});

test.describe("In a long channel", () => {
  test.use({ historyCounts: { alpha: 120, beta: 1 } });

  test("a folded details message stays folded after it scrolls out of the list and back", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const event = post(app, `Kept brief\n\n${filler}`);
    await expect(
      row(page, event).getByRole("button", { name: "Show less", exact: true }),
    ).toBeVisible();
    // Folded by the reader, then scrolled far enough for the list to drop it.
    await row(page, event)
      .getByRole("button", { name: "Show less", exact: true })
      .click();
    // A focused row stays mounted; the reader moves on to the composer.
    await page.getByRole("textbox", { name: "Message #Alpha" }).focus();
    const history = page.getByRole("region", {
      name: "Channel message history",
    });
    // Older pages load at the top; keep going until the row is dropped.
    await expect
      .poll(async () => {
        await history.evaluate((element) => {
          element.scrollTop = 0;
        });
        return row(page, event).count();
      })
      .toBe(0);
    await history.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(
      row(page, event).getByRole("button", { name: "Show more", exact: true }),
    ).toBeVisible();
  });
});

test.describe("In a thread", () => {
  test.use({ threadUnread: true });

  test("a taller latest reply from your agent shows from its start in the thread", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const root = app.histories
      .get("primary/alpha")
      .find((row) => row.content.startsWith("Thread root"));
    const rootRow = timeline(page).locator(`[data-message-id="${root.id}"]`);
    await rootRow.hover();
    await rootRow.getByRole("button", { name: /^View thread:/ }).click();
    await expect(
      page.getByRole("textbox", { name: "Reply to thread", exact: true }),
    ).toBeVisible();
    const reply = post(
      app,
      `Thread brief\n\n${`${filler}\n\n`.repeat(24)}Thread ending`,
      [
        ["e", root.id, "", "root"],
        ["e", root.id, "", "reply"],
      ],
    );
    const shown = page
      .locator(`[data-message-id="${reply.id}"]`)
      .filter({ hasNot: timeline(page) })
      .last();
    await expect(
      shown.getByRole("button", { name: "Show less", exact: true }),
    ).toHaveCount(1);
    await expect(
      shown.getByText("Thread brief", { exact: true }),
    ).toBeInViewport();
    await expect(shown.getByText("Thread ending")).not.toBeInViewport();
  });
});
