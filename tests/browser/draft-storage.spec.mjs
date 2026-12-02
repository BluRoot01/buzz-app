import { test, expect } from "./fixture.mjs";
import { test as storageTest } from "./source-fixture.mjs";
import { newChat, openPage } from "./navigation.mjs";
import { open } from "./timeline.mjs";
import { hoverMessage } from "./message-actions.mjs";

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

test("a conversation draft survives an interrupted save after switching chats", async ({
  page,
  app,
}) => {
  await open(page, app);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (record, ...args) {
      const request = put.call(this, record, ...args);
      if (record.revision?.includes("Keep across navigation")) {
        IDBObjectStore.prototype.put = put;
        this.transaction.abort();
        window.draftSaveInterrupted = true;
      }
      return request;
    };
  });
  const beta = page.getByRole("button", { name: "Beta", exact: true });
  await beta.waitFor();
  await alphaComposer(page).fill("Keep across navigation");
  await beta.click();
  await expect
    .poll(() => page.evaluate(() => window.draftSaveInterrupted))
    .toBe(true);
  await page.reload();
  await openPage(page, "Messages");
  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  await expect(alphaComposer(page)).toHaveJSProperty(
    "value",
    "Keep across navigation",
  );
});

test("saving a replacement after switching chats retires the interrupted handoff", async ({
  page,
  app,
}) => {
  await open(page, app);
  const composer = alphaComposer(page);
  const peer = await page.context().newPage();
  await open(peer, app);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (record, ...args) {
      const request = put.call(this, record, ...args);
      if (record.revision?.includes("Interrupted copy")) {
        IDBObjectStore.prototype.put = put;
        this.transaction.abort();
        window.interruptedBeforeReturn = true;
      }
      return request;
    };
  });
  await composer.fill("Interrupted copy");
  await page.getByRole("button", { name: "Beta", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.interruptedBeforeReturn))
    .toBe(true);
  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  await composer.fill("Keep the replacement draft");
  await expect(alphaComposer(peer)).toHaveJSProperty(
    "value",
    "Keep the replacement draft",
  );
  await peer.close();
  await page.reload();
  await expect(composer).toHaveJSProperty(
    "value",
    "Keep the replacement draft",
  );
});

test("open windows receive draft updates without BroadcastChannel", async ({
  page,
  app,
  context,
}) => {
  await context.addInitScript(() => {
    Object.defineProperty(window, "BroadcastChannel", {
      configurable: true,
      value: undefined,
    });
  });
  await open(page, app);
  const peer = await context.newPage();
  await open(peer, app);
  await alphaComposer(page).fill("Synchronize this draft");
  await expect(alphaComposer(peer)).toHaveJSProperty(
    "value",
    "Synchronize this draft",
  );
  await alphaComposer(page).fill("");
  await expect(alphaComposer(peer)).toHaveJSProperty("value", "");
  await peer.close();
});

test("focusing a window refreshes drafts when the storage signal cannot fit", async ({
  page,
  app,
  context,
}) => {
  await context.addInitScript(() => {
    Object.defineProperty(window, "BroadcastChannel", { value: undefined });
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key === "buzz-draft-change.v1")
        throw new DOMException("Quota exhausted", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  });
  await open(page, app);
  const peer = await context.newPage();
  await open(peer, app);
  await alphaComposer(page).fill("Saved without a storage signal");
  await page.getByRole("button", { name: "Beta", exact: true }).click();
  await page.reload();
  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  await expect(alphaComposer(page)).toHaveJSProperty(
    "value",
    "Saved without a storage signal",
  );
  await peer.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(alphaComposer(peer)).toHaveJSProperty(
    "value",
    "Saved without a storage signal",
  );
  await peer.close();
});

test("a late legacy draft is offered separately from the saved draft", async ({
  page,
  app,
}) => {
  await open(page, app);
  const composer = alphaComposer(page);
  await composer.fill("The updated window's draft");
  await page.getByRole("button", { name: "Beta", exact: true }).click();
  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  await open(page, app);
  await expect(composer).toHaveJSProperty(
    "value",
    "The updated window's draft",
  );
  await page.evaluate(async () => {
    const scope = await new Promise((resolve) => {
      const opening = indexedDB.open("buzz-drafts-v1");
      opening.onsuccess = () => {
        const db = opening.result;
        const request = db.transaction("drafts").objectStore("drafts").getAll();
        request.onsuccess = () => {
          resolve(
            request.result.find(({ key }) => key === "draft:alpha").scope,
          );
          db.close();
        };
      };
    });
    localStorage.setItem(
      `buzz-view.v1:${JSON.stringify([scope, "draft:alpha"])}`,
      JSON.stringify({ text: "The older window's last edit", recipients: [] }),
    );
  });
  await open(page, app);
  await expect(composer).toHaveJSProperty(
    "value",
    "The older window's last edit",
  );
  await page.getByRole("button", { name: "Load saved draft" }).click();
  await expect(composer).toHaveJSProperty(
    "value",
    "The updated window's draft",
  );
  await open(page, app);
  await expect(composer).toHaveJSProperty(
    "value",
    "The updated window's draft",
  );
});

test.describe("Conversation draft recovery", () => {
  test.use({ productionBroker: true });
  test("retrying an attachment save restores the text after storage reconnects", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const composer = alphaComposer(page);
    await composer.fill("Recover the saved caption");
    await page.getByRole("button", { name: "Beta", exact: true }).click();
    await page.getByRole("button", { name: "Alpha", exact: true }).click();
    await open(page, app);
    await expect(composer).toHaveJSProperty(
      "value",
      "Recover the saved caption",
    );
    await page.addInitScript(() => {
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, ...args) {
        if (name !== "buzz-drafts-v1") return open.call(this, name, ...args);
        IDBFactory.prototype.open = open;
        throw new Error("IndexedDB temporarily unavailable");
      };
    });
    await open(page, app);
    await expect(composer).toHaveJSProperty("value", "");
    await page.route("**/api/relay/**/upload", (route) => {
      const sha256 = "a".repeat(64);
      return route.fulfill({
        json: {
          url: `/media/${sha256}.txt`,
          name: "notes.txt",
          type: "text/plain",
          size: 5,
          sha256,
        },
      });
    });
    await page.getByLabel("Choose attachments").setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("notes"),
    });
    await page
      .getByRole("button", { name: "Retry saving attachments" })
      .click();
    await expect(composer).toHaveJSProperty(
      "value",
      "Recover the saved caption",
    );
  });
  test("returning to a conversation during send cleanup restores the composer when it finishes", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const composer = alphaComposer(page);
    await composer.fill("Send before switching conversations");
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (record, ...args) {
        const request = put.call(this, record, ...args);
        if (record.key === "draft:alpha" && record.history?.[0]) {
          IDBObjectStore.prototype.put = put;
          const { transaction } = this;
          const complete = transaction.oncomplete;
          transaction.oncomplete = (event) => {
            window.finishSendCleanup = () => complete.call(transaction, event);
          };
        }
        return request;
      };
    });
    await composer.press("Enter");
    await expect
      .poll(() => page.evaluate(() => typeof window.finishSendCleanup))
      .toBe("function");
    await page.getByRole("button", { name: "Beta", exact: true }).click();
    await expect(composer).toHaveCount(0);
    await page.getByRole("button", { name: "Alpha", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Retry draft cleanup" }),
    ).toBeVisible();
    await page.evaluate(() => window.finishSendCleanup());
    await expect(composer).toBeEditable();
    await expect(composer).toHaveJSProperty("value", "");
  });

  for (const peerEdit of [false, true])
    test(`an interrupted send cleanup ${peerEdit ? "preserves a peer draft" : "cannot reopen sent text"}`, async ({
      page,
      app,
    }) => {
      await open(page, app);
      const composer = alphaComposer(page);
      const peer = await page.context().newPage();
      await open(peer, app);
      await composer.fill("Already sent before reload");
      await expect(alphaComposer(peer)).toHaveJSProperty(
        "value",
        "Already sent before reload",
      );
      await page.evaluate(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (record, ...args) {
          const request = put.call(this, record, ...args);
          if (record.key === "draft:alpha" && record.history?.[0]) {
            IDBObjectStore.prototype.put = put;
            this.transaction.abort();
          }
          return request;
        };
      });
      await composer.press("Enter");
      await expect(
        page.getByText("Already sent before reload", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Retry draft cleanup" }),
      ).toBeVisible();
      if (peerEdit) {
        const peerComposer = alphaComposer(peer);
        await peerComposer.fill("Keep another window’s draft");
        // Deactivation flushes the pending edit before the next window opens.
        await peer.getByRole("button", { name: "Beta", exact: true }).click();
      }
      await open(page, app);
      await expect(composer).toHaveJSProperty(
        "value",
        peerEdit ? "Keep another window’s draft" : "",
      );
      await peer.close();
    });

  test("typing during attachment recovery keeps the new draft and the failed send separate", async ({
    page,
    app,
  }) => {
    await open(page, app);
    let failUpload;
    await page.route(
      "**/api/relay/**/upload",
      (route) =>
        new Promise((done) => {
          failUpload = () => route.fulfill({ json: {} }).finally(done);
        }),
    );
    const composer = alphaComposer(page);
    await page.getByLabel("Choose attachments").setInputFiles({
      name: "original.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("original"),
    });
    await composer.fill("Original attachment caption");
    await composer.press("Enter");
    await expect.poll(() => typeof failUpload).toBe("function");
    await expect(composer).toHaveJSProperty("value", "");
    await expect(composer).toBeEditable();
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (record, ...args) {
        const request = put.call(this, record, ...args);
        if (
          record.key === "draft:alpha" &&
          record.revision.includes("Original attachment caption")
        ) {
          IDBObjectStore.prototype.put = put;
          const { transaction } = this;
          const complete = transaction.oncomplete;
          transaction.oncomplete = (event) => {
            window.completeDraftRecovery = () =>
              complete.call(transaction, event);
          };
        }
        return request;
      };
    });
    await failUpload();
    await expect
      .poll(() => page.evaluate(() => typeof window.completeDraftRecovery))
      .toBe("function");
    await composer.fill("Keep this new caption");
    await page.evaluate(() => window.completeDraftRecovery());
    await expect(
      page.getByText(/Failed send to #Alpha was kept/),
    ).toBeVisible();
    const form = page.getByRole("form", { name: "Send a message to Alpha" });
    await expect(form.getByText("original.txt", { exact: true })).toHaveCount(
      0,
    );
    const peer = await page.context().newPage();
    await open(peer, app);
    await expect(alphaComposer(peer)).toHaveJSProperty(
      "value",
      "Keep this new caption",
    );
    await peer.close();
    await composer.fill("");
    await page
      .getByRole("button", { name: "Retry failed send recovery" })
      .click();
    await expect(composer).toHaveJSProperty(
      "value",
      "Original attachment caption",
    );
    await expect(form.getByText("original.txt", { exact: true })).toBeVisible();
  });

  test("editing a sent message preserves an interrupted conversation draft", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const composer = alphaComposer(page);
    const event = app.append("primary", "alpha", "A message to edit");
    const row = page.locator(
      `[data-channel-timeline] [data-message-id="${event.id}"]`,
    );
    await expect(row).toBeVisible();
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (record, ...args) {
        const request = put.call(this, record, ...args);
        if (record.revision?.includes("Keep the suspended draft")) {
          this.transaction.abort();
          window.suspendedDraftInterrupted = true;
        }
        return request;
      };
    });
    await composer.fill("Keep the suspended draft");
    await hoverMessage(row);
    await row.getByRole("button", { name: "More message actions" }).click();
    await page
      .getByRole("menuitem", { name: "Edit message", exact: true })
      .click();
    await expect(
      page.getByRole("textbox", { name: "Edit message" }),
    ).toHaveJSProperty("value", "A message to edit");
    await expect
      .poll(() => page.evaluate(() => window.suspendedDraftInterrupted))
      .toBe(true);
    await open(page, app);
    await expect(composer).toHaveJSProperty(
      "value",
      "Keep the suspended draft",
    );
  });

  test("a save completed during editing lets the suspended draft follow a peer update", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const peer = await page.context().newPage();
    await open(peer, app);
    const event = app.append("primary", "alpha", "Edit this message");
    const row = page.locator(
      `[data-channel-timeline] [data-message-id="${event.id}"]`,
    );
    await expect(row).toBeVisible();
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (record, ...args) {
        const request = put.call(this, record, ...args);
        if (record.revision?.includes("Saved while editing")) {
          IDBObjectStore.prototype.put = put;
          const { transaction } = this;
          const complete = transaction.oncomplete;
          transaction.oncomplete = (event) => {
            window.acknowledgeSuspendedSave = () =>
              complete.call(transaction, event);
          };
        }
        return request;
      };
    });
    await alphaComposer(page).fill("Saved while editing");
    await hoverMessage(row);
    await row.getByRole("button", { name: "More message actions" }).click();
    await page
      .getByRole("menuitem", { name: "Edit message", exact: true })
      .click();
    await expect(
      page.getByRole("textbox", { name: "Edit message" }),
    ).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => !!window.acknowledgeSuspendedSave))
      .toBe(true);
    await page.evaluate(() => window.acknowledgeSuspendedSave());
    await expect(alphaComposer(peer)).toHaveJSProperty(
      "value",
      "Saved while editing",
    );
    await alphaComposer(peer).fill("Follow the newer saved draft");
    await peer.getByRole("button", { name: "Beta", exact: true }).click();
    await page.getByRole("textbox", { name: "Edit message" }).press("Escape");
    await expect(alphaComposer(page)).toHaveJSProperty(
      "value",
      "Follow the newer saved draft",
    );
    await expect(
      page.getByRole("button", { name: "Load saved draft" }),
    ).toHaveCount(0);
    await peer.close();
  });

  for (const superseded of [false, true])
    test(`sending after an interrupted save retires the ${superseded ? "superseded" : "sent"} reload copy`, async ({
      page,
      app,
    }) => {
      await open(page, app);
      await page.evaluate((superseded) => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (record, ...args) {
          const request = put.call(this, record, ...args);
          if (record.revision?.includes("Send staged text")) {
            IDBObjectStore.prototype.put = put;
            if (!superseded)
              window.dispatchEvent(new PageTransitionEvent("pagehide"));
            this.transaction.abort();
            window.interruptedSendSave = true;
          } else if (
            superseded &&
            record.revision?.includes("Older staged text")
          ) {
            window.dispatchEvent(new PageTransitionEvent("pagehide"));
            this.transaction.abort();
          }
          return request;
        };
      }, superseded);
      const composer = alphaComposer(page);
      if (superseded) {
        await composer.fill("Older staged text");
        await expect(
          page.getByRole("button", { name: "Retry draft save" }),
        ).toBeVisible();
      }
      await composer.fill("Send staged text");
      await expect
        .poll(() => page.evaluate(() => window.interruptedSendSave))
        .toBe(true);
      await expect(
        page.getByRole("button", { name: "Retry draft save" }),
      ).toBeVisible();
      await composer.press("Enter");
      await expect(
        page.getByText("Send staged text", { exact: true }),
      ).toBeVisible();
      await expect(composer).toHaveJSProperty("value", "");
      await open(page, app);
      await expect(composer).toHaveJSProperty("value", "");
      await expect(
        page.getByRole("button", { name: "Load saved draft" }),
      ).toHaveCount(0);
    });
});

test("a successful retry retires older text staged before an interrupted save", async ({
  page,
  app,
}) => {
  await open(page, app);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (record, ...args) {
      const request = put.call(this, record, ...args);
      if (record.revision?.includes("Older text")) {
        IDBObjectStore.prototype.put = put;
        window.dispatchEvent(new PageTransitionEvent("pagehide"));
        this.transaction.abort();
      }
      return request;
    };
  });
  const composer = alphaComposer(page);
  await composer.fill("Older text");
  const retry = page.getByRole("button", { name: "Retry draft save" });
  await expect(retry).toBeVisible();
  await composer.fill("Replace the older text");
  await expect(retry).toHaveCount(0);
  await open(page, app);
  await expect(composer).toHaveJSProperty("value", "Replace the older text");
  await expect(
    page.getByRole("button", { name: "Load saved draft" }),
  ).toHaveCount(0);
});

test("a conflicted draft remains accessible when there is no room to copy it", async ({
  page,
  app,
}) => {
  await open(page, app);
  const composer = alphaComposer(page);
  await composer.fill("Shared draft");
  const peer = await page.context().newPage();
  await open(peer, app);
  await expect(alphaComposer(peer)).toHaveJSProperty("value", "Shared draft");
  await peer.close();
  const scope = `https://primary.example:${app.viewer}`;
  await page.evaluate((scope) => {
    const stage = (channel, text) => {
      const key = `buzz-draft-conflict.v1:${JSON.stringify([scope, `draft:${channel}`])}.pending`;
      const revision = JSON.stringify({ text, recipients: [] });
      sessionStorage.setItem(key, JSON.stringify([null, 0, null, revision]));
    };
    stage("alpha", "Recover the conflicted text");
    stage("beta", "Recover the next draft");
  }, scope);
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (
        this === sessionStorage &&
        key.startsWith("buzz-draft-conflict.v1:") &&
        !key.endsWith(".pending")
      )
        throw new DOMException("Session storage is full", "QuotaExceededError");
      set.call(this, key, value);
    };
  });
  await open(page, app);
  await expect(composer).toHaveJSProperty(
    "value",
    "Recover the conflicted text",
  );
  await page.getByRole("button", { name: "Beta", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "Message #Beta" }),
  ).toHaveJSProperty("value", "Recover the next draft");
  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  await expect(composer).toHaveJSProperty(
    "value",
    "Recover the conflicted text",
  );
  const load = page.getByRole("button", { name: "Load saved draft" });
  await load.click();
  await expect(composer).toHaveJSProperty("value", "Shared draft");
  await open(page, app);
  await expect(composer).toHaveJSProperty("value", "Shared draft");
  await expect(load).toHaveCount(0);
});

test("the draft conflict choices wait for a pending Keep my draft save", async ({
  page,
  app,
}) => {
  await open(page, app);
  const composer = alphaComposer(page);
  await composer.fill("Shared draft");
  const peer = await page.context().newPage();
  await open(peer, app);
  await expect(alphaComposer(peer)).toHaveJSProperty("value", "Shared draft");
  await peer.close();
  await page.evaluate((scope) => {
    const key = `buzz-draft-conflict.v1:${JSON.stringify([scope, "draft:alpha"])}`;
    sessionStorage.setItem(
      key,
      `[null,0]\n${JSON.stringify({ text: "My draft", recipients: [] })}`,
    );
  }, `https://primary.example:${app.viewer}`);
  await open(page, app);
  await expect(composer).toHaveJSProperty("value", "My draft");
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (record, ...args) {
      const request = put.call(this, record, ...args);
      if (record.revision?.includes("My draft")) {
        IDBObjectStore.prototype.put = put;
        const transaction = this.transaction;
        const complete = transaction.oncomplete;
        transaction.oncomplete = (event) => {
          window.releaseKeptDraft = () => complete.call(transaction, event);
        };
      }
      return request;
    };
  });
  const keep = page.getByRole("button", { name: "Keep my draft" });
  const load = page.getByRole("button", { name: "Load saved draft" });
  await keep.click();
  await expect
    .poll(() => page.evaluate(() => !!window.releaseKeptDraft))
    .toBe(true);
  await expect(load).toBeDisabled();
  await expect(keep).toBeDisabled();
  await page.evaluate(() => window.releaseKeptDraft());
  await expect(load).toHaveCount(0);
  await open(page, app);
  await expect(composer).toHaveJSProperty("value", "My draft");
});

test("a composer can retry after IndexedDB fails to open", async ({
  page,
  app,
}) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("draft-open-failed")) return;
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, ...args) {
      if (name !== "buzz-drafts-v1") return open.call(this, name, ...args);
      IDBFactory.prototype.open = open;
      sessionStorage.setItem("draft-open-failed", "true");
      throw new Error("IndexedDB temporarily unavailable");
    };
  });
  await open(page, app);
  const composer = alphaComposer(page);
  await composer.fill("Save this after storage reconnects");
  const retry = page.getByRole("button", { name: "Retry draft save" });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(retry).toHaveCount(0);
  await open(page, app);
  await expect(composer).toHaveJSProperty(
    "value",
    "Save this after storage reconnects",
  );
});

test.describe("New chat draft recovery", () => {
  test.use({
    channelWriteKinds: [9, 9000, 9007, 30315],
    soloAgentNames: ["Owned Honey"],
  });

  const savedRevision = (page, key) =>
    page.evaluate(
      (key) =>
        new Promise((resolve, reject) => {
          const opening = indexedDB.open("buzz-drafts-v1");
          opening.onerror = () => reject(opening.error);
          opening.onsuccess = () => {
            const db = opening.result;
            const read = db
              .transaction("drafts")
              .objectStore("drafts")
              .getAll();
            read.onsuccess = () => {
              resolve(
                read.result.find((record) => record.key === key)?.revision,
              );
              db.close();
            };
          };
        }),
      key,
    );

  test("an edit in a reopened New chat does not overwrite an unacknowledged save", async ({
    page,
    app,
  }) => {
    await page.goto(app.origin);
    await newChat(page);
    const prompt = page.getByRole("textbox", { name: "Message your agents" });
    await prompt.fill("Previously saved prompt");
    await expect
      .poll(() => savedRevision(page, "solo:new-draft"))
      .toContain("Previously saved prompt");
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (record, ...args) {
        const request = put.call(this, record, ...args);
        if (
          record.key === "solo:new-draft" &&
          record.revision?.includes("Edit from the first visit")
        ) {
          IDBObjectStore.prototype.put = put;
          const { transaction } = this;
          const complete = transaction.oncomplete;
          transaction.oncomplete = (event) => {
            window.finishSoloSave = () => complete.call(transaction, event);
          };
        }
        return request;
      };
    });
    await prompt.fill("Edit from the first visit");
    await expect
      .poll(() => page.evaluate(() => typeof window.finishSoloSave))
      .toBe("function");
    await openPage(page, "Activity");
    await expect(prompt).toHaveCount(0);
    await newChat(page);
    await expect(prompt).toHaveText("Previously saved prompt");
    await prompt.fill("Edit from the second visit");
    const useSaved = page.getByRole("button", { name: "Load saved draft" });
    try {
      await expect(useSaved).toBeVisible();
      await useSaved.click();
      await expect(prompt).toHaveText("Edit from the first visit");
    } finally {
      await page.evaluate(() => window.finishSoloSave());
    }
  });

  test("reconnecting storage restores both the saved New chat prompt and attachment", async ({
    page,
    app,
  }) => {
    await page.route("**/api/relay/primary/session", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        json: { ...(await response.json()), attachmentUploads: true },
      });
    });
    let uploading;
    await page.route("**/api/relay/**/upload", (route) => {
      const sha256 = (uploading === "saved.txt" ? "a" : "b").repeat(64);
      return route.fulfill({
        json: {
          url: `/media/${sha256}.txt`,
          name: uploading,
          type: "text/plain",
          size: Buffer.byteLength(uploading),
          sha256,
        },
      });
    });
    const attach = (name) => {
      uploading = name;
      return page.getByLabel("Choose attachments").setInputFiles({
        name,
        mimeType: "text/plain",
        buffer: Buffer.from(name),
      });
    };
    await page.goto(app.origin);
    await newChat(page);
    const prompt = page.getByRole("textbox", { name: "Message your agents" });
    await prompt.fill("Restore the saved prompt");
    await attach("saved.txt");
    const saved = page.getByRole("button", { name: "Remove saved.txt" });
    await expect
      .poll(() => savedRevision(page, "solo:new-draft:files"))
      .toContain("saved.txt");
    await page.reload();
    await newChat(page);
    await expect(saved).toBeVisible();
    await expect(prompt).toHaveText("Restore the saved prompt");
    await page.addInitScript(() => {
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, ...args) {
        if (name !== "buzz-drafts-v1") return open.call(this, name, ...args);
        IDBFactory.prototype.open = open;
        throw new Error("IndexedDB temporarily unavailable");
      };
    });
    await page.reload();
    await newChat(page);
    await expect(prompt).toHaveText("");
    await expect(saved).toHaveCount(0);
    await attach("new.txt");
    await page
      .getByRole("button", { name: "Retry saving attachments" })
      .click();
    await Promise.all([
      expect(prompt).toHaveText("Restore the saved prompt"),
      expect(saved).toBeVisible(),
      expect(
        page.getByRole("button", { name: "Remove new.txt" }),
      ).toBeVisible(),
    ]);
    await expect
      .poll(async () =>
        JSON.parse(
          (await savedRevision(page, "solo:new-draft:files")) ?? "[]",
        ).map(({ name }) => name),
      )
      .toEqual(["saved.txt", "new.txt"]);
  });

  test("a New chat settings change cancels the send waiting on draft storage", async ({
    page,
    app,
  }) => {
    const names = [];
    await page.route("**/api/relay/primary/session", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        json: {
          ...(await response.json()),
          channelIdentity: true,
          memberAdministration: true,
        },
      });
    });
    await page.route(
      /\/api\/relay\/primary\/(?:member-administration-)?sign$/,
      async (route) => {
        const event = route.request().postDataJSON();
        if (event.kind === 9007)
          names.push(event.tags.find(([tag]) => tag === "name")?.[1]);
        if (![9007, 9000, 9].includes(event.kind)) return route.continue();
        await route.fulfill({ json: app.sign(event) });
      },
    );
    await page.route(
      /\/api\/relay\/primary\/(?:member-administration-)?publish$/,
      async (route) => {
        const event = route.request().postDataJSON();
        if (![9007, 9000, 9].includes(event.kind)) return route.continue();
        await route.fulfill({ json: { accepted: true, event_id: event.id } });
      },
    );
    await page.route("**/api/relay/primary/query", (route) => {
      const filters = route.request().postDataJSON();
      return filters.every(
        ({ kinds }) => kinds?.length === 1 && kinds[0] === 45010,
      )
        ? route.fulfill({ json: [] })
        : route.continue();
    });
    await page.goto(app.origin);
    await newChat(page);
    const prompt = page.getByRole("textbox", { name: "Message your agents" });
    await prompt.fill("Waiting for storage");
    await page.evaluate(() => {
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (key) {
        const request = get.call(this, key);
        const { transaction } = this;
        if (transaction.mode === "readonly" && key[1] === "solo:new-draft") {
          IDBObjectStore.prototype.get = get;
          const complete = transaction.oncomplete;
          transaction.oncomplete = (event) => {
            window.finishSoloPreflight = () =>
              complete.call(transaction, event);
          };
        }
        return request;
      };
    });
    const send = page.getByRole("button", {
      name: "Send message",
      exact: true,
    });
    await send.click();
    await expect
      .poll(() => page.evaluate(() => typeof window.finishSoloPreflight))
      .toBe("function");
    await page.getByRole("button", { name: "Chat settings" }).click();
    await page.getByRole("textbox", { name: "Chat name" }).fill("Updated name");
    await page.getByRole("button", { name: "Save changes" }).click();
    await page.evaluate(() => window.finishSoloPreflight());
    await send.click();
    await expect.poll(() => names).toEqual(["Updated name"]);
  });
});

test.describe("New chat send cleanup", () => {
  test.use({
    channelWriteKinds: [9, 9000, 9007, 30315],
    soloAgentNames: ["Owned Honey"],
  });
  test("an admitted first message does not reopen after interrupted cleanup", async ({
    page,
    app,
  }) => {
    await page.route("**/api/relay/primary/session", async (route) => {
      const response = await route.fetch();
      const session = await response.json();
      await route.fulfill({
        json: { ...session, channelIdentity: true, memberAdministration: true },
      });
    });
    await page.route(
      /\/api\/relay\/primary\/(?:member-administration-)?sign$/,
      async (route) => {
        const event = route.request().postDataJSON();
        if (![9007, 9000, 9].includes(event.kind)) return route.continue();
        await route.fulfill({ json: app.sign(event) });
      },
    );
    await page.route(
      /\/api\/relay\/primary\/(?:member-administration-)?publish$/,
      async (route) => {
        const event = route.request().postDataJSON();
        if (![9007, 9000, 9].includes(event.kind)) return route.continue();
        await route.fulfill({ json: { accepted: true, event_id: event.id } });
      },
    );
    await page.route("**/api/relay/primary/query", (route) => {
      const filters = route.request().postDataJSON();
      return filters.every(
        ({ kinds }) => kinds?.length === 1 && kinds[0] === 45010,
      )
        ? route.fulfill({ json: [] })
        : route.continue();
    });
    await page.goto(app.origin);
    await newChat(page);
    const prompt = page.getByRole("textbox", { name: "Message your agents" });
    await expect(
      page.getByRole("button", {
        name: "Sending to Owned Honey. Change agents",
      }),
    ).toBeVisible();
    await prompt.fill("Already sent to the new Solo chat");
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (record, ...args) {
        const request = put.call(this, record, ...args);
        if (record.key === "solo:new-draft" && record.history?.[0]) {
          IDBObjectStore.prototype.put = put;
          this.transaction.abort();
          window.interruptedSoloCleanup = true;
        }
        return request;
      };
    });
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    await expect
      .poll(() => page.evaluate(() => window.interruptedSoloCleanup))
      .toBe(true);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            new Promise((resolve, reject) => {
              const opening = indexedDB.open("buzz-outbox-v2", 2);
              opening.onerror = () => reject(opening.error);
              opening.onsuccess = () => {
                const database = opening.result;
                const transaction = database.transaction("events");
                const saved = transaction.objectStore("events").getAll();
                transaction.oncomplete = () => {
                  database.close();
                  resolve(
                    saved.result.some(
                      ({ operation: { event } }) =>
                        event.kind === 9 &&
                        event.content.includes(
                          "Already sent to the new Solo chat",
                        ),
                    ),
                  );
                };
                transaction.onerror = () => reject(transaction.error);
              };
            }),
        ),
      )
      .toBe(true);
    await page.reload();
    await newChat(page);
    await expect(prompt).toHaveJSProperty("value", "");
  });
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
  "clearing a saved draft keeps a file added while the clear completes",
  async ({ page, context, sourceOrigin }) => {
    const url = `${sourceOrigin}/clear-draft-storage-test`;
    await context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto(url);
    const result = await page.evaluate(async () => {
      const { clearDraft } = await import(
        "/src/features/drafts-sent/drafts.ts"
      );
      const { attachmentDraft } = await import(
        "/src/features/messages/attachment-draft.ts"
      );
      const { initializeDraftStorage, readView, writeDraftView } = await import(
        "/src/shared/view-state.ts"
      );
      await initializeDraftStorage();
      const scope = "example:viewer";
      const key = "draft:room";
      const partition = `${scope}:${key}`;
      const session = {
        scope,
        attachments: { upload: () => new Promise(() => {}) },
      };
      const openFiles = () =>
        attachmentDraft(session, partition, "room", false, [
          scope,
          `${key}:files`,
        ]);
      const files = openFiles();
      await writeDraftView(scope, key, { text: "Clear this draft" });
      files.add([new File(["original"], "original.txt")]);

      const { promise: held, resolve: hold } = Promise.withResolvers();
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (record, ...args) {
        const request = put.call(this, record, ...args);
        if (record.key === key && record.revision === null) {
          IDBObjectStore.prototype.put = put;
          const { transaction } = this;
          const complete = transaction.oncomplete;
          transaction.oncomplete = (event) =>
            hold(() => complete.call(transaction, event));
        }
        return request;
      };
      const clearing = clearDraft(session, key);
      const finish = await held;
      files.add([new File(["later"], "keep-after-clear.txt")]);
      finish();
      await clearing;
      return {
        draft: readView(scope, key, null),
        files: openFiles()
          .snapshot()
          .map(({ file }) => file.name),
      };
    });
    expect(result).toEqual({ draft: null, files: ["keep-after-clear.txt"] });
  },
);

storageTest(
  "two open attachment drafts preserve both uploaded references",
  async ({ page, context, sourceOrigin }) => {
    const url = `${sourceOrigin}/attachment-storage-test`;
    await context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto(url);
    const saved = async (key = "draft:room:files") =>
      page.evaluate(async (key) => {
        const { initializeDraftStorage, readView } = await import(
          "/src/shared/view-state.ts"
        );
        await initializeDraftStorage();
        return readView("example:viewer", key, []).map(({ name }) => name);
      }, key);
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
    // Moving and then editing the draft keeps the reference supplied by the
    // other window, even though the source's in-memory list omits it.
    const destination = "draft:target:files";
    const target = await second.evaluateHandle(async (source) => {
      const { moveDraftViews } = await import("/src/shared/view-state.ts");
      const { attachmentDraft, transferAttachmentDraft } = await import(
        "/src/features/messages/attachment-draft.ts"
      );
      const scope = "example:viewer";
      const target = attachmentDraft(
        { attachments: {} },
        "draft:target",
        "target",
        false,
        [scope, "draft:target:files"],
      );
      const moved = await moveDraftViews(
        scope,
        "draft:room",
        "draft:target",
        {},
      );
      if (!moved) throw new Error("Draft did not move");
      transferAttachmentDraft(source, target, true);
      target.remove(
        target.snapshot().find((item) => item.uploaded?.name === "second.txt")
          .id,
      );
      return target;
    });
    await expect.poll(() => saved(destination)).toEqual(["first.txt"]);
    await target.evaluate(async (draft) => {
      const { clearView } = await import("/src/shared/view-state.ts");
      await clearView("example:viewer", "draft:target:files");
      draft.addUploaded({
        name: "new.txt",
        url: "https://example.com/new.txt",
        type: "text/plain",
        size: 1,
        sha256: "3".repeat(64),
      });
    });
    await expect.poll(() => saved(destination)).toEqual(["new.txt"]);
    await page.reload();
    expect(await saved(destination)).toEqual(["new.txt"]);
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
      localStorage.setItem('buzz-view-purge.v1:"example:viewer"', "old-purge");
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
        purge: localStorage.getItem('buzz-view-purge.v1:"example:viewer"'),
        stored,
        listed: listDraftViews("example:viewer", () => true).entries.find(
          (draft) => draft.key === key,
        )?.value,
      };
    });
    expect(recipientDraft).toEqual({
      purge: "old-purge",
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

    const pending = JSON.stringify({
      text: "Recover separately",
      recipients: [],
    });
    await peer.evaluate(
      async ({ revision, pending, initial }) => {
        const {
          draftRetirementCursor,
          stageDraftHandoff,
          viewScopePurgeToken,
        } = await import("/src/shared/view-state.ts");
        const scope = "example:viewer";
        const key = "draft:room";
        stageDraftHandoff(
          scope,
          key,
          [null, revision],
          pending,
          viewScopePurgeToken(scope),
          draftRetirementCursor(scope, key),
        );
        const dmKey = `direct-message:draft:${"b".repeat(64)}`;
        stageDraftHandoff(
          scope,
          dmKey,
          null,
          initial,
          viewScopePurgeToken(scope),
          draftRetirementCursor(scope, dmKey),
        );
      },
      { revision: winner, pending, initial },
    );

    await page.evaluate(async () => {
      const { clearView, initializeDraftStorage } = await import(
        "/src/shared/view-state.ts"
      );
      await initializeDraftStorage();
      await clearView(
        "example:viewer",
        "draft:room",
        "draft:room:files",
        `direct-message:draft:${"b".repeat(64)}`,
      );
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
    expect(
      await peer.evaluate(async () => {
        const { conflictDraftKey, readLegacyDraftConflict, viewRevision } =
          await import("/src/shared/view-state.ts");
        const scope = "example:viewer";
        const dmKey = `direct-message:draft:${"b".repeat(64)}`;
        return {
          conflict: sessionStorage.getItem(
            conflictDraftKey(scope, "draft:room"),
          ),
          legacyConflict: readLegacyDraftConflict(scope, "draft:room")?.raw,
          retiredDraft: viewRevision(scope, dmKey),
          retiredConflict: sessionStorage.getItem(
            conflictDraftKey(scope, dmKey),
          ),
        };
      }),
    ).toEqual({
      conflict: expect.stringContaining(pending),
      legacyConflict: undefined,
      retiredDraft: null,
      retiredConflict: null,
    });
    await peer.close();
  },
);

storageTest(
  "older and upgraded windows share the community purge fence",
  async ({ page, context, sourceOrigin }) => {
    const url = `${sourceOrigin}/mixed-version-purge-test`;
    await context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    const legacy = await context.newPage();
    await Promise.all([page.goto(url), legacy.goto(url)]);
    const save = (text) =>
      page.evaluate(async (text) => {
        const { initializeDraftStorage, writeDraftView } = await import(
          "/src/shared/view-state.ts"
        );
        await initializeDraftStorage();
        return writeDraftView("example:viewer", "draft:room", text);
      }, text);
    const read = () =>
      page.evaluate(async () => {
        const { initializeDraftStorage, readView } = await import(
          "/src/shared/view-state.ts"
        );
        await initializeDraftStorage();
        return readView("example:viewer", "draft:room", null);
      });
    const updateLegacyFence = (token) =>
      legacy.evaluate((token) => {
        localStorage.setItem('buzz-view-purge.v1:"example:viewer"', token);
      }, token);

    expect(await save("Remove the draft from an older tab")).toBe(true);
    await updateLegacyFence("legacy-purge");
    await expect.poll(read).toBeNull();

    expect(await save("Remove the draft from an upgraded tab")).toBe(true);
    const token = await page.evaluate(async () => {
      const { clearViewScope, viewScopePurgeToken } = await import(
        "/src/shared/view-state.ts"
      );
      await clearViewScope("example:viewer");
      return viewScopePurgeToken("example:viewer");
    });
    expect(token).not.toBe("legacy-purge");
    expect(
      await legacy.evaluate(() =>
        localStorage.getItem('buzz-view-purge.v1:"example:viewer"'),
      ),
    ).toBe(token);

    expect(
      await save("Remove the draft while the upgraded tab is closed"),
    ).toBe(true);
    await page.evaluate(async () => {
      const { stageDraftHandoff, viewScopePurgeToken } = await import(
        "/src/shared/view-state.ts"
      );
      const scope = "example:viewer";
      stageDraftHandoff(
        scope,
        "draft:other",
        null,
        JSON.stringify("Do not recover after the purge"),
        viewScopePurgeToken(scope),
        0,
      );
    });
    await page.goto("about:blank");
    await updateLegacyFence("offline-legacy-purge");
    await page.goto(url);
    expect(await read()).toBeNull();
    expect(
      await page.evaluate(async () => {
        const { viewRevision } = await import("/src/shared/view-state.ts");
        return viewRevision("example:viewer", "draft:other");
      }),
    ).toBeNull();
  },
);

storageTest(
  "reopening an attachment draft during explicit cleanup keeps it empty",
  async ({ page, context, sourceOrigin }) => {
    const url = `${sourceOrigin}/pending-attachment-clear-test`;
    await context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto(url);
    const result = await page.evaluate(async () => {
      const { attachmentDraft, clearAttachmentDraft } = await import(
        "/src/features/messages/attachment-draft.ts"
      );
      const { initializeDraftStorage, writeDraftView } = await import(
        "/src/shared/view-state.ts"
      );
      const scope = "example:viewer";
      const key = "draft:room";
      const partition = `${scope}:${key}`;
      const session = {};
      const saved = [scope, `${key}:files`];
      const open = () =>
        attachmentDraft(session, partition, "room", false, saved);
      await initializeDraftStorage();
      await writeDraftView(...saved, [
        {
          name: "removed.txt",
          url: "https://example.com/removed.txt",
          type: "text/plain",
          size: 1,
          sha256: "1".repeat(64),
        },
      ]);
      const draft = open();
      const unsubscribe = draft.subscribe(() => {});
      unsubscribe();

      clearAttachmentDraft(session, partition);
      const reopened = open();
      const before = reopened.snapshot().map(({ file }) => file.name);
      await draft.waitForSave();
      return {
        before,
        after: reopened.snapshot().map(({ file }) => file.name),
      };
    });
    expect(result).toEqual({ before: [], after: [] });
  },
);

storageTest(
  "a failed IndexedDB purge still forgets the community’s browser storage",
  async ({ page, context, sourceOrigin }) => {
    const url = `${sourceOrigin}/draft-purge-test`;
    await context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto(url);
    const outcome = await page.evaluate(async () => {
      const {
        clearViewScope,
        conflictDraftKey,
        initializeDraftStorage,
        writeView,
      } = await import("/src/shared/view-state.ts");
      const scope = "example:viewer";
      await initializeDraftStorage();
      writeView(scope, "selected", "room");
      const handoff = `${conflictDraftKey(scope, "draft:room")}.pending`;
      sessionStorage.setItem(handoff, "uncommitted");
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = () => {
        throw new Error("IndexedDB purge unavailable");
      };
      try {
        const reported = await clearViewScope(scope).then(
          () => "",
          (error) => error.message,
        );
        return {
          reported,
          selection: localStorage.getItem(
            'buzz-view.v1:["example:viewer","selected"]',
          ),
          handoff: sessionStorage.getItem(handoff),
        };
      } finally {
        IDBDatabase.prototype.transaction = transaction;
      }
    });
    expect(outcome).toEqual({
      reported: "IndexedDB purge unavailable",
      selection: null,
      handoff: null,
    });
  },
);

for (const mode of [
  "removal",
  "addition",
  "concurrent addition",
  "addition after retirement",
])
  storageTest(
    `an attachment ${mode} survives an aborted save and reload`,
    async ({ page, context, sourceOrigin }) => {
      const url = `${sourceOrigin}/attachment-handoff-test`;
      await context.route(url, (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
      );
      await page.goto(url);
      const reopened = await page.evaluate(async (mode) => {
        const removal = mode === "removal";
        const { clearView, initializeDraftStorage, saveDraftRevision } =
          await import("/src/shared/view-state.ts");
        const { attachmentDraft } = await import(
          "/src/features/messages/attachment-draft.ts"
        );
        await initializeDraftStorage();
        const scope = "example:viewer";
        const key = "draft:room:files";
        const file = {
          name: "draft.txt",
          url: "https://example.com/draft.txt",
          type: "text/plain",
          size: 1,
          sha256: "1".repeat(64),
        };
        if (removal)
          await saveDraftRevision(
            scope,
            key,
            null,
            JSON.stringify([file]),
            null,
          );
        if (mode === "addition after retirement")
          await saveDraftRevision(
            scope,
            key,
            null,
            JSON.stringify([
              {
                ...file,
                name: "retired.txt",
                url: "https://example.com/retired.txt",
              },
            ]),
            null,
          );
        const session = { attachments: {} };
        const openDraft = () =>
          attachmentDraft(session, "draft:room", "room", false, [scope, key]);
        const draft = openDraft();
        const stop = draft.subscribe(() => {});
        const put = IDBObjectStore.prototype.put;
        const interrupted = new Promise((resolve) => {
          IDBObjectStore.prototype.put = function (record, ...args) {
            const request = put.call(this, record, ...args);
            if (record.key === key) {
              IDBObjectStore.prototype.put = put;
              const transaction = this.transaction;
              const abort = transaction.onabort;
              transaction.onabort = (event) => {
                abort.call(transaction, event);
                resolve();
              };
              transaction.abort();
            }
            return request;
          };
        });
        if (removal) draft.remove(draft.snapshot()[0].id);
        else draft.addUploaded(file);
        stop();
        const reopened = openDraft()
          .snapshot()
          .map(({ file }) => file.name);
        await interrupted;
        if (mode === "addition after retirement") await clearView(scope, key);
        if (mode === "concurrent addition") {
          await saveDraftRevision(
            scope,
            key,
            null,
            JSON.stringify([
              {
                ...file,
                name: "peer.txt",
                url: "https://example.com/peer.txt",
              },
            ]),
            null,
          );
        }
        return reopened;
      }, mode);
      if (mode === "removal") expect(reopened).toEqual([]);
      await page.reload();
      expect(
        await page.evaluate(async () => {
          const { initializeDraftStorage, readView } = await import(
            "/src/shared/view-state.ts"
          );
          await initializeDraftStorage();
          return readView("example:viewer", "draft:room:files", []).map(
            ({ name }) => name,
          );
        }),
      ).toEqual(
        mode === "removal"
          ? []
          : mode === "addition" || mode === "addition after retirement"
            ? ["draft.txt"]
            : ["peer.txt", "draft.txt"],
      );
    },
  );

storageTest(
  "retains confirmation metadata through an erase failure and reopens a closed database",
  async ({ page, context, sourceOrigin }) => {
    const url = `${sourceOrigin}/draft-close-test`;
    await context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto(url);
    const outcome = await page.evaluate(async () => {
      const {
        clearView,
        initializeDraftStorage,
        readView,
        writeView,
        saveDraftRevision,
      } = await import("/src/shared/view-state.ts");
      let db;
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, ...args) {
        const request = open.call(this, name, ...args);
        if (name === "buzz-drafts-v1")
          request.addEventListener("success", () => {
            db = request.result;
          });
        return request;
      };
      const scope = "example:viewer";
      const key = "direct-message:new-draft";
      const marker = "direct-message:pending";
      const original = '"Already delivered"';
      try {
        await initializeDraftStorage();
        await saveDraftRevision(scope, key, null, original, null);
        writeView(scope, marker, "confirmed");
        db.close();
        const reported = await clearView(scope, key, marker).then(
          () => false,
          () => true,
        );
        const kept = readView(scope, marker, null);
        const retry = await clearView(scope, key, marker).then(
          () => true,
          () => false,
        );
        return {
          reported,
          kept,
          retry,
          draft: readView(scope, key, null),
          marker: readView(scope, marker, null),
        };
      } finally {
        IDBFactory.prototype.open = open;
      }
    });
    expect(outcome).toEqual({
      reported: true,
      kept: "confirmed",
      retry: true,
      draft: null,
      marker: null,
    });
  },
);
