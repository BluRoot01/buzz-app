import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test, expect } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import {
  anchor,
  clickRow,
  end,
  expectAnchor,
  open,
  settle,
} from "./timeline.mjs";

// Browser-only: the inline thread and details are dialogs on the conversation
// visit. Only real history events, layout around a composer and the composer's
// draft storage across a remount prove them. Address parsing and the setting
// are covered by their unit tests.
test.use({
  productionBroker: true,
  readState: true,
  threadUnread: true,
  historyCounts: { alpha: 20, beta: 1 },
});

const roots = (app) =>
  app.histories
    .get("primary/alpha")
    .filter((row) => row.content.startsWith("Thread root"));
const viewThread = (page, root) =>
  page
    .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
    .getByRole("button", { name: /^View thread:/ });
const threadHeading = (page) =>
  page.getByRole("heading", { name: "Thread", exact: true });
const sheet = (page) =>
  page
    .locator("[data-details-sheet-surface]")
    .filter({ has: threadHeading(page) });
// A details sheet holds no thread of its own.
const detailsSheet = (page) =>
  page
    .locator("[data-details-sheet-surface]")
    .filter({ hasNot: threadHeading(page) });
const threadTab = (page, root) =>
  page.locator(`[role="tab"][data-tab-value="thread:alpha:${root.id}"]`);
const reply = (scope) =>
  scope.getByRole("textbox", { name: "Reply to thread", exact: true });
const side = (page) => page.locator("[data-panel-workspace]");
const history = (page) =>
  page.getByRole("region", { name: "Channel message history" });
const filler = "More of it follows here. ".repeat(30);
/** A peer's details message: in `root`'s thread, or the channel's own. */
const details = (app, text, root, attachments = []) =>
  app.append(
    "primary",
    "alpha",
    `${text}\n\n${filler}`,
    true,
    false,
    root?.id,
    undefined,
    [["audience", "details"], ...attachments],
  );
const showMore = (scope, text) =>
  scope
    .locator("[data-message-id]")
    .filter({ hasText: text })
    .getByRole("button", { name: "Show more", exact: true });
const close = (scope) =>
  scope.getByRole("button", { name: "Close", exact: true }).first();
/** In a thread, Show more expands the details in place: no sheet or dialog
 * opens over the view, so its reply box stays in reach, and Show less folds
 * them back. `dialogs` counts the dialogs the view itself is drawn in. */
const expandsInPlace = async (page, scope, text, dialogs = 0) => {
  const row = scope.locator("[data-message-id]").filter({ hasText: text });
  const whole = () =>
    row
      .getByText(filler.trim())
      .evaluate((element) => element.scrollHeight <= element.clientHeight + 1);
  await expect.poll(whole).toBe(false);
  await row.getByRole("button", { name: "Show more", exact: true }).click();
  const less = row.getByRole("button", { name: "Show less", exact: true });
  await expect(less).toHaveAttribute("aria-expanded", "true");
  await expect.poll(whole).toBe(true);
  await expect(detailsSheet(page)).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(dialogs);
  await less.click();
  await expect.poll(whole).toBe(false);
};

test.describe("Side panel", () => {
  test.use({ threadPlacement: "side" });

  test("a thread still opens in its tab", async ({ page, app }) => {
    await open(page, app);
    const [root] = roots(app);
    await clickRow(page, viewThread(page, root));
    await expect(threadTab(page, root)).toBeVisible();
    await expect(reply(side(page))).toBeFocused();
    await expect(sheet(page)).toHaveCount(0);
  });

  test("details in a thread tab expand in place beside its reply box", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [root] = roots(app);
    await clickRow(page, viewThread(page, root));
    await expect(threadTab(page, root)).toBeVisible();
    details(app, "Tab findings", root);
    await expandsInPlace(page, side(page), "Tab findings");
    await expect(reply(side(page))).toBeVisible();
    // Expanded, a wide table scrolls inside the bubble, not past its edge,
    // even one that was hidden while collapsed.
    const cell = "a long cell that will not wrap ".repeat(6);
    details(
      app,
      `Wide findings\n\nHidden until expanded.\n\n| A | B |\n| - | - |\n| ${cell} | ${cell} |`,
      root,
    );
    const wide = side(page)
      .locator("[data-message-id]")
      .filter({ hasText: "Wide findings" });
    await wide.getByRole("button", { name: "Show more", exact: true }).click();
    await expect(
      wide.getByRole("button", { name: "Show less", exact: true }),
    ).toBeVisible();
    const right = (locator) =>
      locator.evaluate((element) => element.getBoundingClientRect().right);
    expect(await right(wide.getByRole("table"))).toBeLessThanOrEqual(
      await right(wide.locator("[data-bubble]")),
    );
    // A wheel scrolls it; a clipped table with overflow hidden would not.
    const table = wide.getByRole("table");
    await table.hover();
    await expect
      .poll(async () => {
        await page.mouse.wheel(200, 0);
        return table.evaluate((element) => element.scrollLeft);
      })
      .toBeGreaterThan(0);
  });
});

test.describe("Inline", () => {
  test.use({ threadPlacement: "inline" });

  test("a thread opens over the composer and follows the dialog contract", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const beta = page
      .getByRole("navigation", { name: "Subscribed channels" })
      .locator('button[data-channel-id="beta"]');
    const alpha = page
      .getByRole("navigation", { name: "Subscribed channels" })
      .locator('button[data-channel-id="alpha"]');
    await beta.click();
    await expect(
      page.getByRole("textbox", { name: "Message #Beta" }),
    ).toBeVisible();
    await alpha.click();
    await settle(page);
    const [root] = roots(app);
    await clickRow(page, viewThread(page, root));
    await expect(sheet(page)).toBeVisible();
    await expect(sheet(page).getByText("Unread reply 0")).toBeVisible();
    await expect(reply(sheet(page))).toBeFocused();
    await expect(threadTab(page, root)).toHaveCount(0);
    await settle(page);
    const before = await anchor(page);
    const historyBox = await history(page).boundingBox();
    const sheetBox = await sheet(page).boundingBox();
    await page.mouse.move(
      historyBox.x + historyBox.width / 2,
      (historyBox.y + sheetBox.y) / 2,
    );
    await page.mouse.wheel(0, -160);
    await settle(page);
    await expectAnchor(page, before);
    // Back closes the dialog and stays in the channel; Forward reopens it.
    await page.goBack();
    await expect(sheet(page)).toHaveCount(0);
    await expect(
      page.getByRole("textbox", { name: "Message #Alpha" }),
    ).toBeVisible();
    await page.goForward();
    await expect(sheet(page)).toBeVisible();
    // X retires it: Back leaves the channel with no redundant Alpha stop.
    await close(sheet(page)).click();
    await expect(sheet(page)).toHaveCount(0);
    await page.goBack();
    await expect(
      page.getByRole("textbox", { name: "Message #Beta" }),
    ).toBeVisible();
    await page.goForward();
    await expect(
      page.getByRole("textbox", { name: "Message #Alpha" }),
    ).toBeVisible();
    await expect(sheet(page)).toHaveCount(0);
    // Opening another thread replaces the inline one; Escape closes it.
    await clickRow(page, viewThread(page, roots(app)[1]));
    await expect(sheet(page).getByText("Unread reply 1")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toHaveCount(0);
  });

  test("the conversation's jump control hides under the sheet, not the sheet's own", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const display = (locator) =>
      locator.evaluate(
        (button) => getComputedStyle(button.closest("[data-visible]")).display,
      );
    const conversationJump = page.locator(
      "[data-channel-timeline] button[data-jump-to-latest]",
    );
    await expect.poll(() => display(conversationJump)).not.toBe("none");
    await clickRow(page, viewThread(page, roots(app)[0]));
    await expect(sheet(page)).toBeVisible();
    await expect.poll(() => display(conversationJump)).toBe("none");
    const sheetJump = sheet(page).locator("button[data-jump-to-latest]");
    await expect.poll(() => display(sheetJump)).not.toBe("none");
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toHaveCount(0);
    await expect.poll(() => display(conversationJump)).not.toBe("none");
  });

  test("details in the inline thread expand in place: Back closes the thread", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [root] = roots(app);
    await clickRow(page, viewThread(page, root));
    await expect(sheet(page)).toBeVisible();
    details(app, "Nested findings", root);
    await expandsInPlace(page, sheet(page), "Nested findings", 1);
    await expect(reply(sheet(page))).toBeVisible();
    // Opening long details at the latest reply keeps their start in view,
    // rather than following the latest reply past it.
    app.append(
      "primary",
      "alpha",
      `Long findings\n\n${`${filler}\n\n`.repeat(6)}`,
      true,
      false,
      root.id,
      undefined,
      [["audience", "details"]],
    );
    // The pointer still rests where the last Show more was. The new reply can
    // land under it, and its hover actions then cover its own Show more.
    await page.mouse.move(0, 0);
    await showMore(sheet(page), "Long findings").click();
    await expect(sheet(page).getByText("Long findings")).toBeInViewport();
    await page.goBack();
    await expect(sheet(page)).toHaveCount(0);
  });

  test("a thread sheet keeps its composer fixed and accepts replies during the entrance", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [, long] = roots(app);
    for (let index = 0; index < 30; index++) app.reply(long.id, false, false);
    const composer = page.locator("[data-message-composer]").first();
    const before = await composer.boundingBox();
    // Delay the read so the thread starts with no reply box.
    await page.route("**/query", async (route) => {
      const filters = route.request().postDataJSON();
      if (filters.some((filter) => filter["#e"]?.includes(long.id)))
        await new Promise((resolve) => setTimeout(resolve, 400));
      await route.continue();
    });
    // Every frame from the click on: whether the thread shows, and what of
    // it is there to show.
    await page.evaluate(() => {
      // Hold the entrance at its first frame. A slow animation must never
      // delay the reply box. Close must also be reachable from that frame.
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        const animation = animate.apply(this, args);
        if (this.matches("[data-details-sheet-surface]")) {
          animation.pause();
          animation.currentTime = 0;
          Element.prototype.animate = animate;
          window.__sheetEntrance = animation;
        }
        return animation;
      };
      const frames = [];
      window.__sheetFrames = frames;
      const sample = () => {
        const surface = document.querySelector("[data-details-sheet-surface]");
        const body = surface?.querySelector("[data-sheet-body]");
        if (body)
          frames.push({
            shown: getComputedStyle(body).opacity === "1",
            rows: body.querySelectorAll(
              "[data-message-scroller] [data-message-id]",
            ).length,
            reply: !!surface.querySelector(
              '[data-message-composer] [role="textbox"]',
            ),
            positioning: !!body.querySelector("[data-positioning]"),
            composerTop: document
              .querySelector("[data-composer-above], [data-composer-covered]")
              ?.getBoundingClientRect().top,
          });
        // Until well after it shows: a loaded machine can take seconds to
        // get there, so the frames are not capped by count.
        const shown = frames.findIndex((frame) => frame.shown);
        if (shown < 0 || frames.length - shown < 30)
          requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await clickRow(page, viewThread(page, long));
    const editor = reply(sheet(page));
    await expect(editor).toBeFocused();
    expect(await page.evaluate(() => window.__sheetEntrance?.playState)).toBe(
      "paused",
    );
    await page.keyboard.type("Ready to reply");
    await expect(editor).toHaveText("Ready to reply");
    // Focus can land before the next frame is sampled: wait for the frames
    // after the thread first shows.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const frames = window.__sheetFrames;
          const shown = frames.findIndex((frame) => frame.shown);
          return shown >= 0 && frames.length - shown >= 30;
        }),
      )
      .toBe(true);
    const frames = await page.evaluate(() => window.__sheetFrames);
    const first = frames.findIndex((frame) => frame.shown);
    expect(first).toBeGreaterThan(0);
    // Hidden until it is ready, then drawn whole: rows, reply box and
    // position all land in the frame it first shows.
    expect(frames[first]).toMatchObject({ reply: true, positioning: false });
    expect(frames[first].rows).toBeGreaterThan(10);
    for (const frame of frames.slice(first))
      expect(frame).toMatchObject({ shown: true, reply: true });
    // The view's composer holds still while the sheet rises around it.
    for (const frame of frames.slice(0, first))
      if (frame.composerTop !== undefined)
        expect(Math.abs(frame.composerTop - before.y)).toBeLessThan(1);
    await close(sheet(page)).click();
    await expect(sheet(page)).toHaveCount(0);
  });

  test("a thread sheet starts at its header's edge and fades into its own surface", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [short, long] = roots(app);
    await clickRow(page, viewThread(page, short));
    await expect(sheet(page).getByText("Unread reply 0")).toBeVisible();
    // The first row's name starts where the header's material ends: the
    // row's own top padding lies under that fade, not below it.
    const lead = (surface) =>
      Math.abs(
        surface
          .querySelector("[data-message-scroller] [data-message-author]")
          .getBoundingClientRect().top -
          surface
            .querySelector("header .buzz-dialog-bar-material")
            .getBoundingClientRect().bottom,
      );
    await expect.poll(() => sheet(page).evaluate(lead)).toBeLessThan(4);
    const room = (element) =>
      Number.parseFloat(getComputedStyle(element).maxHeight) -
      element.getBoundingClientRect().height;
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toHaveCount(0);
    for (let index = 0; index < 30; index++) app.reply(long.id, false, false);
    await clickRow(page, viewThread(page, long));
    await expect(sheet(page).getByText("Unread reply 1")).toBeVisible();
    // A long one takes the maximum and reads up from its reply box.
    await expect.poll(() => sheet(page).evaluate(room)).toBeLessThan(1);
    await sheet(page)
      .locator("[data-message-scroller]")
      .evaluate((element) => {
        element.scrollTop = 0;
      });
    await expect(
      sheet(page).getByRole("button", { name: "Jump to latest", exact: true }),
    ).toBeVisible();
    // Scrolled to its start, a long one leads as a short one does.
    await expect.poll(() => sheet(page).evaluate(lead)).toBeLessThan(4);
    // The panel-colored composer fade would paint a darker strip over the
    // raised sheet; the sheet's own edge material replaces it.
    expect(
      await sheet(page)
        .locator("[data-thread-history-frame] + *")
        .evaluate((element) => getComputedStyle(element, "::before").content),
    ).toBe("none");
  });

  test("details keep the conversation in place on open and let the latest message scroll above the sheet", async ({
    page,
    app,
    context,
  }) => {
    await context.route("**/api/relay/primary/media?**", (route) =>
      route.fulfill({
        path: fileURLToPath(
          new URL("../../public/shell-gradient.png", import.meta.url),
        ),
        contentType: "image/png",
      }),
    );
    await open(page, app);
    details(app, "Channel findings", undefined, [
      ["imeta", "url https://primary.example/media/photo.png", "m image/png"],
      [
        "imeta",
        "url https://primary.example/media/report.pdf",
        "m application/pdf",
        "filename report.pdf",
      ],
    ]);
    const timeline = page.locator("[data-channel-timeline]");
    const latest = timeline
      .locator("[data-message-id]")
      .filter({ hasText: "Channel findings" });
    const opener = showMore(timeline, "Channel findings");
    await expect(opener).toBeInViewport();
    await end(page);
    const before = await anchor(page);
    await clickRow(page, opener);
    const reader = detailsSheet(page);
    await expect(reader).toBeVisible();
    await expect(reader).toBeFocused();
    await settle(page);
    await expectAnchor(page, before);
    const historyBox = await history(page).boundingBox();
    const readerBox = await reader.boundingBox();
    const latestBottom = async () => {
      const box = await latest.boundingBox();
      return box.y + box.height;
    };
    expect(await latestBottom()).toBeGreaterThan(readerBox.y);
    const exposedY = (historyBox.y + readerBox.y) / 2;
    await page.mouse.move(historyBox.x + historyBox.width / 2, exposedY);
    await page.mouse.wheel(0, historyBox.height);
    await expect.poll(latestBottom).toBeLessThanOrEqual(readerBox.y);
    await settle(page);
    await expect(reader).toBeVisible();
    expect(await latestBottom()).toBeLessThanOrEqual(readerBox.y);
    // The whole message lists its attachments, as its row does, and media
    // opens over the reader and closes back to it.
    const image = reader.getByRole("link", {
      name: "Open image attachment",
      exact: true,
    });
    await expect(image).toBeVisible();
    await expect(
      reader.getByRole("link", { name: "Download report.pdf", exact: true }),
    ).toBeVisible();
    await image.click();
    const closeViewer = page.getByRole("button", {
      name: "Close fullscreen viewer",
      exact: true,
    });
    await expect(closeViewer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(closeViewer).toHaveCount(0);
    await expect(reader).toBeVisible();
    await expect(image).toBeFocused();
    // The composer stays usable above the reader.
    const composer = page.getByRole("textbox", { name: "Message #Alpha" });
    await composer.click();
    await composer.pressSequentially("Thanks");
    await expect(reader).toBeVisible();
    await page.goBack();
    await expect(reader).toHaveCount(0);
    await settle(page);
    await expectAnchor(page, before);
    await page.goForward();
    await expect(detailsSheet(page)).toBeVisible();
    await page.reload();
    await expect(reader).toBeVisible();
    await settle(page);
    const reloadedHistory = await history(page).boundingBox();
    const reloadedReader = await reader.boundingBox();
    // The gutter of the exposed history still dismisses the sheet.
    await page.mouse.click(
      (reloadedHistory.x + reloadedReader.x) / 2,
      (reloadedHistory.y + reloadedReader.y) / 2,
    );
    await expect(reader).toHaveCount(0);
    await page.goForward();
    await expect(detailsSheet(page)).toHaveCount(0);
    // With the latest message above the sheet, a new one lands there too.
    await clickRow(page, showMore(timeline, "Channel findings"));
    await expect(reader).toBeVisible();
    await settle(page);
    const openReader = await reader.boundingBox();
    await page.mouse.move(
      historyBox.x + historyBox.width / 2,
      (historyBox.y + openReader.y) / 2,
    );
    await page.mouse.wheel(0, historyBox.height);
    await expect.poll(latestBottom).toBeLessThanOrEqual(openReader.y);
    await settle(page);
    app.append("primary", "alpha", "Arrives above the sheet", true, false);
    const arrived = timeline
      .locator("[data-message-id]")
      .filter({ hasText: "Arrives above the sheet" });
    await expect(arrived).toBeVisible();
    await expect
      .poll(async () => {
        const box = await arrived.boundingBox();
        return box.y + box.height;
      })
      .toBeLessThanOrEqual(openReader.y);
    await settle(page);
    await expect(reader).toBeVisible();
    // A drag from one message into the one above, which selects text,
    // keeps it open. The sheet tells a drag from a click by how far the
    // pointer moved, so this checks no selection: Linux Chromium in CI does
    // not extend this drag's selection, while macOS Chromium and WebKit do.
    const text = await arrived
      .getByText("Arrives above the sheet", { exact: true })
      .boundingBox();
    const above = await latest
      .getByText("Channel findings", { exact: true })
      .boundingBox();
    await page.mouse.move(text.x + text.width - 2, text.y + text.height / 2);
    await page.mouse.down();
    await page.mouse.move(above.x + 4, above.y + above.height / 2, {
      steps: 8,
    });
    await page.mouse.up();
    await expect(reader).toBeVisible();
    // A press beside a short message, in the history the sheet dims,
    // dismisses it as the scrim did.
    const row = await arrived.boundingBox();
    await page.mouse.click(
      Math.min(row.x + row.width - 24, text.x + text.width + 160),
      text.y + text.height / 2,
    );
    await expect(reader).toHaveCount(0);
  });

  // Browser-only: only a real media element proves the clip plays on through
  // the move.
  test("a details video plays on into the reader and back into the chat", async ({
    page,
    app,
  }) => {
    // Chromium seeks only in media served by byte range.
    const bytes = await readFile(
      new URL(
        "../fixtures/message-gallery/assets/sample-long.mp4",
        import.meta.url,
      ),
    );
    await page.route("**/api/relay/primary/media?**", (route) => {
      const range = /^bytes=(\d+)-(\d*)$/.exec(
        route.request().headers().range ?? "",
      );
      const start = Number(range?.[1] ?? 0);
      const last = range?.[2]
        ? Math.min(Number(range[2]), bytes.length - 1)
        : bytes.length - 1;
      return route.fulfill({
        status: range ? 206 : 200,
        contentType: "video/mp4",
        headers: {
          "accept-ranges": "bytes",
          ...(range && {
            "content-range": `bytes ${start}-${last}/${bytes.length}`,
          }),
        },
        body: bytes.subarray(start, last + 1),
      });
    });
    await open(page, app);
    const event = app.append(
      "primary",
      "alpha",
      `Video findings\n\n${filler}`,
      true,
      false,
      undefined,
      undefined,
      [
        ["audience", "details"],
        [
          "imeta",
          "url https://primary.example/media/sample.mp4",
          "m video/mp4",
        ],
      ],
    );
    const timeline = page.locator("[data-channel-timeline]");
    const row = timeline.locator(`[data-message-id="${event.id}"]`);
    const brief = row.locator("video");
    const reader = detailsSheet(page);
    const read = (video) =>
      video.evaluate((element) => ({
        live: element.dataset.journey === "live",
        playing: !element.paused,
        seconds: element.currentTime,
        // A seek or a reload begins a new stretch.
        stretches: element.played.length,
        volume: element.volume,
        muted: element.muted,
      }));
    await expect
      .poll(() => brief.evaluate((video) => video.readyState))
      .toBeGreaterThanOrEqual(2);
    await brief.evaluate((video) => {
      video.dataset.journey = "live";
      video.volume = 0.5;
      video.muted = true;
      video.currentTime = 20;
    });
    await row.getByRole("button", { name: "Play video", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await read(brief)).seconds)
      .toBeGreaterThan(20.3);

    // Expanded mid-playback, the reader shows the chat's own player, which
    // plays on: it loads, seeks and restarts nothing.
    await clickRow(page, showMore(timeline, "Video findings"));
    const taken = reader.locator("video");
    await expect(taken).toHaveCount(1);
    await expect(brief).toHaveCount(0);
    const opened = await read(taken);
    expect(opened).toMatchObject({
      live: true,
      playing: true,
      stretches: 1,
      volume: 0.5,
      muted: true,
    });
    // The chat keeps the frame it left on while the reader has its player.
    await expect(row.locator("canvas")).toHaveCount(1);
    await expect
      .poll(async () => (await read(taken)).seconds)
      .toBeGreaterThan(opened.seconds);
    await expect(
      reader.getByRole("button", { name: "Pause video", exact: true }),
    ).toBeAttached();
    // A right-click on it opens the reader's media menu, though React drew
    // the video in the chat.
    await taken.click({ button: "right", position: { x: 12, y: 12 } });
    const copy = page.getByRole("menuitem", { name: "Copy video URL" });
    await expect(copy).toBeVisible();
    // Escape belongs to the menu once it has focus; before then, the reader.
    await expect(page.getByRole("menu")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(copy).toHaveCount(0);
    await expect(reader).toHaveCount(1);

    // Closed, it moves back into the chat, still playing.
    const returned = (await read(taken)).seconds;
    await reader.focus();
    await page.keyboard.press("Escape");
    await expect(reader).toHaveCount(0);
    await expect(row.locator("canvas")).toHaveCount(0);
    await expect
      .poll(async () => {
        const now = await read(brief);
        return now.live && now.playing && now.seconds > returned;
      })
      .toBe(true);
    expect((await read(brief)).stretches).toBe(1);
  });

  test("Move to side panel hands the thread, its draft and the reply it answers to a tab", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [root] = roots(app);
    await clickRow(page, viewThread(page, root));
    await expect(reply(sheet(page))).toBeFocused();
    // The draft is aimed at a reply, not at the thread.
    const parent = sheet(page)
      .locator("[data-message-id]")
      .filter({ hasText: "Unread reply 0" });
    const parentId = await parent.getAttribute("data-message-id");
    await hoverMessage(parent);
    await parent.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(
      sheet(page).getByRole("button", { name: "Cancel reply target" }),
    ).toBeVisible();
    await expect(reply(sheet(page))).toBeFocused();
    await page.keyboard.type("Half-written reply");
    await sheet(page)
      .getByRole("button", { name: "Move to side panel", exact: true })
      .click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(threadTab(page, root)).toBeVisible();
    await expect(reply(side(page))).toHaveText("Half-written reply");
    await expect(
      side(page).getByRole("button", { name: "Cancel reply target" }),
    ).toBeVisible();
    // The handoff retired the inline visit: Back never shows both.
    await page.goBack();
    await expect(sheet(page)).toHaveCount(0);
    // A thread that has a tab opens there, never inline beside it.
    await clickRow(page, viewThread(page, root));
    await expect(threadTab(page, root)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(sheet(page)).toHaveCount(0);
    await expect(reply(side(page))).toHaveText("Half-written reply");
    // Sent from the tab, the draft still answers the reply it was aimed at.
    await reply(side(page)).press("Enter");
    await expect
      .poll(() =>
        app.report.publications
          .find(({ event }) => event?.content === "Half-written reply")
          ?.event.tags.filter(([key]) => key === "e"),
      )
      .toEqual([
        ["e", root.id, "", "root"],
        ["e", parentId, "", "reply"],
      ]);
  });

  // On a cold start the open channel is listed from saved membership until
  // its roster read settles, and the session reads no thread of it before
  // then. Only a real reload restores that listing with the thread's address.
  test("a thread restored before its channel is confirmed waits, then shows", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [root] = roots(app);
    await clickRow(page, viewThread(page, root));
    await expect(sheet(page).getByText("Unread reply 0")).toBeVisible();
    let release;
    const roster = new Promise((resolve) => {
      release = resolve;
    });
    let requested = false;
    await page.route("**/api/relay/primary/query", async (route) => {
      const filters = [route.request().postDataJSON()].flat();
      if (filters.some((filter) => filter?.kinds?.includes(39002))) {
        requested = true;
        await roster;
      }
      return route.continue().catch(() => {});
    });
    try {
      await page.reload();
      await expect.poll(() => requested).toBe(true);
      // The sheet is drawn once the saved channel is open. A thread mounted
      // on it would be refused at once, so settled geometry is past that.
      await expect(sheet(page)).toBeVisible();
      await settle(page);
      await expect(sheet(page).locator("[data-message-waiting]")).toHaveCount(
        1,
      );
      // The waiting sheet draws no placeholders.
      await expect(sheet(page).locator("[data-message-loading]")).toHaveCount(
        0,
      );
      await expect(sheet(page).getByRole("alert")).toHaveCount(0);
      release();
      await expect(sheet(page).getByText("Unread reply 0")).toBeVisible();
      await expect(sheet(page).locator("[data-message-waiting]")).toHaveCount(
        0,
      );
    } finally {
      release();
    }
  });
});

test.describe("Sending", () => {
  test.use({ productionBroker: false, sendChannels: ["alpha"] });

  test("a send from the composer closes the details read over it", async ({
    page,
    app,
  }) => {
    await open(page, app);
    details(app, "Channel findings");
    await showMore(
      page.locator("[data-channel-timeline]"),
      "Channel findings",
    ).click();
    await expect(detailsSheet(page)).toBeVisible();
    const composer = page.getByRole("textbox", { name: "Message #Alpha" });
    await composer.click();
    await composer.pressSequentially("Thanks, merging");
    await composer.press("Enter");
    await expect(detailsSheet(page)).toHaveCount(0);
    await expect(
      page.locator("[data-channel-timeline]").getByText("Thanks, merging"),
    ).toBeVisible();
    // Like ✕, the send retired the visit: Forward does not reopen it.
    await page.goForward();
    await expect(detailsSheet(page)).toHaveCount(0);
  });
});
