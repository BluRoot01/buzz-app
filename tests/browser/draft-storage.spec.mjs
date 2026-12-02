import { test, expect } from "./fixture.mjs";
import { test as storageTest } from "./source-fixture.mjs";
import { newChat } from "./navigation.mjs";
import { open } from "./timeline.mjs";

const alphaComposer = (page) =>
  page.getByRole("textbox", { name: "Message #Alpha", exact: true });

test("a composer draft survives reload when localStorage is full", async ({
  page,
  app,
}) => {
  await open(page, app);
  const composer = alphaComposer(page);
  const peer = await page.context().newPage();
  await open(peer, app);
  await expect(composer).toBeVisible();
  const quotaError = await page.evaluate(() => {
    const key = "test-storage-pad";
    let low = 0;
    let high = 8 * 1024 * 1024;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      try {
        localStorage.setItem(key, "x".repeat(middle));
        low = middle;
      } catch (error) {
        if (error.name !== "QuotaExceededError") throw error;
        high = middle;
      }
    }
    localStorage.setItem(key, "x".repeat(low));
    try {
      localStorage.setItem("test-quota-probe", "x");
    } catch (error) {
      return error.name;
    }
  });
  expect(quotaError).toBe("QuotaExceededError");
  await composer.fill("A draft saved with a full local store");
  // Reload before the debounce can persist the latest keystroke.
  await open(page, app);
  await expect(composer).toHaveJSProperty(
    "value",
    "A draft saved with a full local store",
  );
  await expect(alphaComposer(peer)).toHaveJSProperty(
    "value",
    "A draft saved with a full local store",
  );
  await peer.close();
  await open(page, app);
  await expect(composer).toHaveJSProperty(
    "value",
    "A draft saved with a full local store",
  );
});

test("a New chat draft survives reload during its IndexedDB save", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await newChat(page);
  const prompt = page.getByRole("textbox", { name: "Message your agents" });
  await expect(prompt).toBeVisible();
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (record, ...args) {
      const request = put.call(this, record, ...args);
      if (
        record.key === "solo:new-draft" &&
        record.revision?.includes("Keep this question")
      ) {
        IDBObjectStore.prototype.put = put;
        window.dispatchEvent(new PageTransitionEvent("pagehide"));
        this.transaction.abort();
      }
      return request;
    };
  });
  await prompt.fill("Keep this question");
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.values(sessionStorage).some((value) =>
          value.includes("Keep this question"),
        ),
      ),
    )
    .toBe(true);
  await page.reload();
  await expect(prompt).toHaveText("Keep this question");
});

storageTest(
  "two open attachment drafts preserve both uploaded references",
  async ({ page, context, sourceOrigin }) => {
    const url = `${sourceOrigin}/attachment-storage-test`;
    await context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto(url);
    const saved = async () =>
      page.evaluate(async () => {
        const { initializeDraftStorage, readView } = await import(
          "/src/shared/view-state.ts"
        );
        await initializeDraftStorage();
        return readView("example:viewer", "draft:room:files", []).map(
          ({ name }) => name,
        );
      });
    const second = await page.evaluateHandle(async () => {
      const { initializeDraftStorage, subscribeView } = await import(
        "/src/shared/view-state.ts"
      );
      const { attachmentDraft } = await import(
        "/src/features/messages/attachment-draft.ts"
      );
      await initializeDraftStorage();
      const scope = "example:viewer";
      const key = "draft:room:files";
      const first = attachmentDraft(
        { attachments: {} },
        "draft:room",
        "room",
        false,
        [scope, key],
      );
      const second = attachmentDraft(
        { attachments: {} },
        "draft:room",
        "room",
        false,
        [scope, key],
      );
      const firstSaved = new Promise((resolve) => {
        const stop = subscribeView(scope, (changed) => {
          if (changed === key) {
            stop();
            resolve();
          }
        });
      });
      const file = (name, digit) => ({
        name,
        url: `https://example.com/${name}`,
        type: "text/plain",
        size: 1,
        sha256: digit.repeat(64),
      });
      first.addUploaded(file("first.txt", "1"));
      await firstSaved;
      second.addUploaded(file("second.txt", "2"));
      return second;
    });
    await expect.poll(saved).toEqual(["first.txt", "second.txt"]);
    // Further local edits must keep the reference supplied by the other window.
    await second.evaluate((draft) => {
      draft.remove(draft.snapshot()[0].id);
    });
    await expect.poll(saved).toEqual(["first.txt"]);
    await page.reload();
    expect(await saved()).toEqual(["first.txt"]);
  },
);

storageTest(
  "migrated drafts support transactional edits and deletion across windows",
  async ({ page, context, sourceOrigin }) => {
    const url = `${sourceOrigin}/draft-storage-test`;
    await context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    const peer = await context.newPage();
    await page.goto(url);
    const initial = JSON.stringify({ text: "Legacy draft", recipients: [] });
    await page.evaluate((initial) => {
      for (const key of [
        "draft:room",
        `direct-message:draft:${"a".repeat(64)}`,
      ])
        localStorage.setItem(
          `buzz-view.v1:${JSON.stringify(["example:viewer", key])}`,
          initial,
        );
    }, initial);
    await peer.goto(url);
    const read = (target) =>
      target.evaluate(async () => {
        const { initializeDraftStorage, viewRevision } = await import(
          "/src/shared/view-state.ts"
        );
        await initializeDraftStorage();
        return viewRevision("example:viewer", "draft:room");
      });
    expect(await Promise.all([read(page), read(peer)])).toEqual([
      initial,
      initial,
    ]);
    const recipientDraft = await page.evaluate(async () => {
      const { listDraftViews } = await import("/src/shared/view-state.ts");
      const key = `direct-message:draft:${"a".repeat(64)}`;
      const stored = localStorage.getItem(
        `buzz-view.v1:${JSON.stringify(["example:viewer", key])}`,
      );
      return {
        stored,
        listed: listDraftViews("example:viewer", () => true).entries.find(
          (draft) => draft.key === key,
        )?.value,
      };
    });
    expect(recipientDraft).toEqual({
      stored: null,
      listed: JSON.parse(initial),
    });

    const moved = await page.evaluate(async () => {
      const {
        moveDraftViews,
        saveDraftRevision,
        viewRevision,
        viewScopePurgeToken,
      } = await import("/src/shared/view-state.ts");
      const scope = "example:viewer";
      const from = `direct-message:draft:${"a".repeat(64)}`;
      const to = `direct-message:draft:${"b".repeat(64)}`;
      const occupied = `direct-message:draft:${"c".repeat(64)}`;
      const files = JSON.stringify([{ name: "checklist.txt" }]);
      const purge = viewScopePurgeToken(scope);
      const empty = { text: "", recipients: [] };
      await saveDraftRevision(scope, `${from}:files`, null, files, purge);
      // The destination receives an edit after the move captures the locally
      // observed revisions. The transaction must leave that edit and the source.
      const edit = saveDraftRevision(scope, occupied, null, '"Kept"', purge);
      const conflict = moveDraftViews(scope, from, occupied, empty);
      await edit;
      const kept = await conflict;
      return {
        kept,
        occupied: viewRevision(scope, occupied),
        success: await moveDraftViews(scope, from, to, empty),
        from: viewRevision(scope, from),
        fromFiles: viewRevision(scope, `${from}:files`),
        to: viewRevision(scope, to),
        toFiles: viewRevision(scope, `${to}:files`),
      };
    });
    expect(moved).toEqual({
      kept: false,
      occupied: '"Kept"',
      success: true,
      from: null,
      fromFiles: null,
      to: initial,
      toFiles: JSON.stringify([{ name: "checklist.txt" }]),
    });

    const write = (target, expected, text) =>
      target.evaluate(
        async ({ expected, text }) => {
          const { saveDraftRevision, viewScopePurgeToken } = await import(
            "/src/shared/view-state.ts"
          );
          const scope = "example:viewer";
          return saveDraftRevision(
            scope,
            "draft:room",
            expected,
            JSON.stringify({ text, recipients: [] }),
            viewScopePurgeToken(scope),
          );
        },
        { expected, text },
      );
    const results = await Promise.all([
      write(page, initial, "First edit"),
      write(peer, initial, "Second edit"),
    ]);
    expect(results.toSorted()).toEqual(["changed", "saved"]);
    const winner = JSON.stringify({
      text: results[0] === "saved" ? "First edit" : "Second edit",
      recipients: [],
    });
    await expect.poll(() => read(page)).toBe(winner);
    await expect.poll(() => read(peer)).toBe(winner);

    await peer.evaluate(async (revision) => {
      const { draftRetirementCursor, stageDraftHandoff, viewScopePurgeToken } =
        await import("/src/shared/view-state.ts");
      const scope = "example:viewer";
      const key = "draft:room";
      stageDraftHandoff(
        scope,
        key,
        null,
        revision,
        viewScopePurgeToken(scope),
        draftRetirementCursor(scope, key),
      );
    }, winner);

    await page.evaluate(async () => {
      const { clearView, initializeDraftStorage } = await import(
        "/src/shared/view-state.ts"
      );
      await initializeDraftStorage();
      await clearView("example:viewer", "draft:room", "draft:room:files");
    });
    expect(await read(page)).toBeNull();
    expect(await write(peer, winner, "Stale edit after deletion")).toBe(
      "changed",
    );
    await expect.poll(() => read(peer)).toBeNull();

    await page.evaluate((initial) => {
      localStorage.setItem(
        'buzz-view.v1:["example:viewer","draft:room"]',
        initial,
      );
    }, initial);
    await peer.reload();
    expect(await read(peer)).toBeNull();
    await peer.close();
  },
);
