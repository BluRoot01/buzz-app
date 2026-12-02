import { test, expect } from "./source-fixture.mjs";

test.use({ locale: "en-CA", video: "on" });

test("schedule menu and date/time dialog retain drafts through refusal and retry", async ({
  page,
}, testInfo) => {
  let accept = false,
    calls = [];
  await page.route("**/fixture/scheduled", async (route) => {
    const body = route.request().postDataJSON();
    calls.push(body);
    await route.fulfill({
      status: accept ? 200 : 503,
      contentType: "application/json",
      body: JSON.stringify(
        accept ? { accepted: true } : { error: "Unavailable" },
      ),
    });
  });
  await page.clock.setFixedTime(new Date("2026-11-10T12:00:00Z"));
  await page.goto("/tests/fixtures/relay-composer.html?scheduled");
  const editor = page.getByRole("textbox", {
    name: "Message #General",
    includeHidden: true,
  });
  await editor.fill("Send this tomorrow");
  const trigger = page.getByRole("button", {
    name: "Schedule message",
    exact: true,
  });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("menuitem", { name: /Tomorrow at/ }),
  ).toBeVisible();
  await page.getByRole("menuitem", { name: "Custom time" }).click();
  const dialog = page.getByRole("dialog", { name: "Schedule message" }),
    time = dialog.getByRole("textbox", { name: "Schedule time" });
  await expect(dialog).toBeVisible();
  await time.fill("invalid");
  const submit = dialog.getByRole("button", {
    name: "Schedule message",
    exact: true,
  });
  await expect(submit).toBeDisabled();
  await dialog.getByLabel("Schedule date").fill("2026-11-11");
  await time.fill("11:47 PM");
  await time.press("Tab");
  await expect(time).toHaveValue("11:47 PM");
  await expect(submit).toBeEnabled();
  await page.screenshot({
    animations: "disabled",
    path: testInfo.outputPath("schedule-valid.png"),
  });
  await submit.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(editor).toHaveJSProperty("value", "Send this tomorrow");
  accept = true;
  await submit.click();
  await expect(dialog).not.toBeVisible();
  await expect(editor).toHaveJSProperty("value", "");
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(calls[1]);
  await expect(
    page.getByRole("status").filter({ hasText: "Your message will be sent" }),
  ).toBeVisible();
  await editor.fill("Keep for later");
  await trigger.click();
  await page.keyboard.press("Escape");
  await expect(editor).toHaveJSProperty("value", "Keep for later");
});

test("accepts a cross-year date and a 24-hour time on a narrow screen", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 950 });
  await page.clock.setFixedTime(new Date("2026-11-10T12:00:00Z"));
  await page.goto("/tests/fixtures/relay-composer.html?scheduled");
  await page
    .getByRole("textbox", { name: "Message #General" })
    .fill("Next year");
  await page
    .getByRole("button", { name: "Schedule message", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Custom time" }).click();
  const dialog = page.getByRole("dialog", { name: "Schedule message" });
  const date = dialog.getByLabel("Schedule date");
  await date.fill("2027-01-01");
  const time = dialog.getByRole("textbox", { name: "Schedule time" });
  await time.fill("13:15");
  await expect(date).toHaveValue("2027-01-01");
  await expect(
    dialog.getByRole("button", { name: "Schedule message", exact: true }),
  ).toBeEnabled();
  await page.screenshot({
    animations: "disabled",
    path: testInfo.outputPath("schedule-cross-year-narrow.png"),
  });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Schedule message", exact: true }),
  ).toBeFocused();
});

test("reschedules and cancels messages from the Scheduled page", async ({
  page,
}, testInfo) => {
  const queue = new Map();
  await page.route("**/fixture/scheduled", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "create")
      queue.set(body.id, {
        id: body.id,
        revision: 1,
        event: body.event,
        send_at: body.event.created_at,
        status: "scheduled",
      });
    if (body.action === "update") {
      const row = queue.get(body.id);
      queue.set(body.id, {
        ...row,
        revision: row.revision + 1,
        event: body.event,
        send_at: body.event.created_at,
      });
    }
    if (body.action === "cancel") queue.delete(body.id);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(
        body.action === "list"
          ? { messages: [...queue.values()] }
          : { accepted: true },
      ),
    });
  });
  await page.goto(
    "/tests/fixtures/relay-composer.html?scheduled&scheduledPage",
  );
  await page.evaluate(() => window.composerFixture.seedScheduled());
  const list = page.getByRole("list", { name: "Scheduled messages" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  for (const mode of ["light", "dark"]) {
    await page.evaluate(
      (mode) => (document.documentElement.dataset.colorMode = mode),
      mode,
    );
    await list.screenshot({
      path: testInfo.outputPath(`scheduled-list-${mode}.png`),
      animations: "disabled",
    });
  }
  const row = list.getByRole("listitem").filter({ hasText: "Review tomorrow" });
  const previousTime = await row.locator("time").getAttribute("datetime");
  await row.getByRole("button", { name: "Edit scheduled message" }).click();
  const edit = page.getByRole("dialog", { name: "Edit scheduled message" });
  const editor = edit.getByRole("textbox", { name: "Scheduled message" });
  await expect(editor).toHaveJSProperty(
    "value",
    "Review tomorrow’s launch notes",
  );
  await editor.fill("Review the updated launch notes");
  await edit.screenshot({
    path: testInfo.outputPath("scheduled-edit.png"),
    animations: "disabled",
  });
  await edit.getByRole("button", { name: "Save changes" }).click();
  await expect(edit).not.toBeVisible();
  const editedRow = list
    .getByRole("listitem")
    .filter({ hasText: "Review the updated launch notes" });
  await expect(editedRow.locator("time")).toHaveAttribute(
    "datetime",
    previousTime,
  );
  await editedRow.getByRole("button", { name: "Change time" }).click();
  const reschedule = page.getByRole("dialog", { name: "Reschedule message" });
  const time = reschedule.getByRole("textbox", { name: "Schedule time" });
  await time.fill("10:17 AM");
  await time.press("Tab");
  await reschedule.getByRole("button", { name: "Save changes" }).click();
  await expect(reschedule).not.toBeVisible();
  await expect(editedRow.locator("time")).not.toHaveAttribute(
    "datetime",
    previousTime,
  );
  await expect(editedRow).toContainText("updated launch notes");

  const cancel = editedRow.getByRole("button", {
    name: "Cancel scheduled message",
  });
  await cancel.click();
  const confirm = page.getByRole("dialog", {
    name: "Cancel this scheduled message?",
  });
  await confirm.getByRole("button", { name: "Keep scheduled" }).click();
  await expect(editedRow).toBeVisible();
  await cancel.click();
  await confirm
    .getByRole("button", { name: "Cancel message", exact: true })
    .click();
  await expect(editedRow).toHaveCount(0);
  await expect(list.getByRole("listitem")).toHaveCount(1);
});

test("replays an unconfirmed move after restart and protects another window’s draft", async ({
  context,
  page,
}, testInfo) => {
  const queued = new Map();
  let cancelStarted;
  const received = new Promise((resolve) => {
    cancelStarted = resolve;
  });
  let allowCancel;
  const barrier = new Promise((resolve) => {
    allowCancel = resolve;
  });
  const cancellations = [];
  await context.route("**/fixture/scheduled", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "create")
      queued.set(body.id, {
        id: body.id,
        revision: 1,
        event: body.event,
        send_at: body.event.created_at,
        status: "scheduled",
      });
    if (body.action === "cancel") {
      cancellations.push(body);
      queued.delete(body.id);
      if (cancellations.length === 1) {
        cancelStarted();
        await barrier;
        return route.fulfill({
          status: 503,
          json: { error: "Lost acknowledgement" },
        });
      }
    }
    await route.fulfill({
      json:
        body.action === "list"
          ? { messages: [...queued.values()] }
          : { accepted: true },
    });
  });
  const start =
    "/tests/fixtures/relay-composer.html?scheduled&scheduleRecovery";
  await page.goto(start);
  await page.evaluate(() => window.composerFixture.seedScheduled());
  const original = page.getByRole("textbox", {
    name: "Message #General",
    includeHidden: true,
  });
  await expect(original).toHaveJSProperty("value", "");
  const openScheduled = async () => {
    await page
      .getByRole("button", { name: "Schedule message", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "View scheduled messages" })
      .click();
  };
  await openScheduled();
  const queue = page.getByRole("dialog", {
    name: "Scheduled messages",
    exact: true,
  });
  await queue
    .getByRole("listitem")
    .filter({ hasText: "Review tomorrow" })
    .getByRole("button", { name: "Move to drafts" })
    .click();
  const move = page.getByRole("dialog", {
    name: "Move this message to drafts?",
  });
  await move
    .getByRole("button", { name: "Move to drafts", exact: true })
    .click();
  await received;
  await expect(original).toHaveJSProperty("value", "");
  const other = await context.newPage();
  await other.goto(start);
  const otherDraft = other.getByRole("textbox", { name: "Message #General" });
  await otherDraft.fill("A different draft from another window");
  await expect
    .poll(() =>
      other.evaluate(() =>
        Object.values(localStorage).some((value) =>
          value.includes("A different draft from another window"),
        ),
      ),
    )
    .toBe(true);
  allowCancel();
  await expect(move.getByRole("alert")).toContainText(
    "Could not reach scheduled delivery",
  );
  await page.reload();
  await openScheduled();
  await expect(queue.getByText("Draft needs space")).toBeVisible();
  expect(cancellations).toHaveLength(2);
  expect(cancellations[0]).toEqual(cancellations[1]);
  await expect(otherDraft).toHaveJSProperty(
    "value",
    "A different draft from another window",
  );
  await queue.screenshot({
    path: testInfo.outputPath("scheduled-move-recovery.png"),
    animations: "disabled",
  });

  await otherDraft.fill("");
  await expect
    .poll(() =>
      other.evaluate(() =>
        Object.entries(localStorage)
          .filter(
            ([key]) => key.includes(',"draft:') && !key.includes(":files"),
          )
          .some(([, value]) => JSON.parse(value).text === ""),
      ),
    )
    .toBe(true);
  await queue.getByRole("button", { name: "Retry move" }).click();
  await expect(queue.getByText("Message moved to drafts.")).toBeVisible();
  await queue.getByRole("button", { name: "Close" }).click();
  await expect(original).toHaveJSProperty(
    "value",
    "Review tomorrow’s launch notes",
  );
  await original.fill("Edited after moving");
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.entries(localStorage).some(
          ([key, value]) =>
            key.includes(',"draft:') &&
            !key.includes("scheduled-move") &&
            value.includes("Edited after moving"),
        ),
      ),
    )
    .toBe(true);
  expect(cancellations).toHaveLength(2);
});

test("editing a second schedule ignores a late mention lookup for the first", async ({
  page,
}) => {
  const queue = new Map();
  await page.route("**/fixture/scheduled", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "create")
      queue.set(body.id, {
        id: body.id,
        revision: 1,
        event: body.event,
        send_at: body.event.created_at,
        status: "scheduled",
      });
    await route.fulfill({
      json:
        body.action === "list"
          ? { messages: [...queue.values()] }
          : { accepted: true },
    });
  });
  await page.goto(
    "/tests/fixtures/relay-composer.html?scheduled&scheduledPage&scheduleMentionRace",
  );
  await page.evaluate(() => window.composerFixture.seedScheduled());
  const list = page.getByRole("list", { name: "Scheduled messages" });
  await list
    .getByRole("listitem")
    .filter({ hasText: "Review tomorrow" })
    .getByRole("button", { name: "Edit scheduled message" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Edit scheduled message" });
  await expect(dialog.getByText("Loading message…")).toBeVisible();
  await page.evaluate(() => window.composerFixture.profileRead());
  await dialog.getByRole("button", { name: "Close" }).click();
  await list
    .getByRole("listitem")
    .filter({ hasText: "Share the weekly update" })
    .getByRole("button", { name: "Edit scheduled message" })
    .click();
  const editor = dialog.getByRole("textbox", { name: "Scheduled message" });
  await expect(editor).toHaveJSProperty("value", "Share the weekly update");
  await page.evaluate(() => window.composerFixture.releaseProfile());
  await expect(editor).toHaveJSProperty("value", "Share the weekly update");
});

test("keeps nested reply bindings, two namesakes and an upload through edit and move", async ({
  page,
}, testInfo) => {
  let row;
  let initial;
  await page.route("**/fixture/scheduled", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "create" || body.action === "update") {
      row = {
        id: body.id,
        revision: (row?.revision ?? 0) + 1,
        event: body.event,
        send_at: body.event.created_at,
        status: "scheduled",
      };
      initial ??= row;
    }
    if (body.action === "cancel") row = undefined;
    await route.fulfill({
      json:
        body.action === "list"
          ? { messages: row ? [row] : [] }
          : { accepted: true },
    });
  });
  await page.goto(
    "/tests/fixtures/relay-composer.html?scheduled&scheduledPage&scheduledRich&attachments",
  );
  await page.evaluate(() => window.composerFixture.seedRichSchedule());
  await page.getByRole("button", { name: "Edit scheduled message" }).click();
  const edit = page.getByRole("dialog", { name: "Edit scheduled message" });
  const editor = edit.getByRole("textbox", { name: "Scheduled message" });
  await expect(editor).toHaveJSProperty("value", "@Alex @Alex **Checklist**");
  await editor.press("End");
  await page.keyboard.type(" ready");
  await expect(editor).toHaveJSProperty(
    "value",
    "@Alex @Alex **Checklist** ready",
  );
  await expect(edit.getByText("Checklist.pdf")).toBeVisible();
  await edit.screenshot({
    path: testInfo.outputPath("scheduled-rich-edit.png"),
    animations: "disabled",
  });
  await edit.getByRole("button", { name: "Save changes" }).click();
  await expect(edit).not.toBeVisible();
  expect(row.send_at).toBe(initial.send_at);
  for (const kind of ["h", "e", "p", "imeta"])
    expect(row.event.tags.filter((tag) => tag[0] === kind)).toEqual(
      initial.event.tags.filter((tag) => tag[0] === kind),
    );
  expect(row.event.content).toContain("**Checklist** ready");

  await page.getByRole("button", { name: "Move to drafts" }).click();
  const move = page.getByRole("dialog", {
    name: "Move this message to drafts?",
  });
  await move
    .getByRole("button", { name: "Move to drafts", exact: true })
    .click();
  await expect(page.getByText("Message moved to drafts.")).toBeVisible();
  await page
    .getByRole("button", { name: "Drafts & sent", exact: true })
    .click();
  await page.getByRole("button", { name: /Continue draft.*Checklist/ }).click();
  await expect(
    page.getByRole("textbox", { name: /Reply to thread/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Remove Checklist.pdf/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Send message" }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.composerFixture
          .publishedRows()
          .find((message) => message.content.includes("**Checklist** ready")),
      ),
    )
    .toBeTruthy();
  const sent = await page.evaluate(() =>
    window.composerFixture
      .publishedRows()
      .find((message) => message.content.includes("**Checklist** ready")),
  );
  for (const kind of ["h", "e", "p", "imeta"])
    expect(sent.tags.filter((tag) => tag[0] === kind)).toEqual(
      initial.event.tags.filter((tag) => tag[0] === kind),
    );
});

test("replays exact create and update writes after reload without a duplicate Send", async ({
  page,
}) => {
  let row;
  const writes = { create: [], update: [] };
  await page.route("**/fixture/scheduled", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "list")
      return route.fulfill({ json: { messages: row ? [row] : [] } });
    const packets = writes[body.action];
    packets.push(body);
    if (packets.length === 1) {
      row = {
        id: body.id,
        revision: (row?.revision ?? 0) + 1,
        event: body.event,
        send_at: body.event.created_at,
        status: "scheduled",
      };
      return route.fulfill({
        status: 503,
        json: { error: "Lost acknowledgement" },
      });
    }
    await route.fulfill({ json: { accepted: true } });
  });
  await page.goto(
    "/tests/fixtures/relay-composer.html?scheduled&scheduleRecovery",
  );
  const composer = page.getByRole("textbox", {
    name: "Message #General",
    includeHidden: true,
  });
  await composer.fill("Prepare the release");
  const menu = page.getByRole("button", {
    name: "Schedule message",
    exact: true,
  });
  await menu.click();
  await page.getByRole("menuitem", { name: /Tomorrow at/ }).click();
  await expect(
    page.getByRole("alert").filter({
      hasText: "Could not reach scheduled delivery",
    }),
  ).toBeVisible();

  await page.evaluate(() => window.composerFixture.setSchedulingPlugin(false));
  await page.reload();
  await expect(menu).toHaveCount(0);
  await expect(composer).toHaveJSProperty("value", "Prepare the release");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(
    page.getByRole("alert").filter({
      hasText: "before sending the same draft",
    }),
  ).toBeVisible();
  expect(await page.evaluate(() => window.composerFixture.published())).toEqual(
    [],
  );

  async function openQueue() {
    await menu.click();
    await page
      .getByRole("menuitem", { name: "View scheduled messages" })
      .click();
  }
  await page
    .getByRole("button", { name: "Retry scheduling", exact: true })
    .click();
  await page.evaluate(() => window.composerFixture.setSchedulingPlugin(true));
  await openQueue();
  const queue = page.getByRole("dialog", { name: "Scheduled messages" });
  await expect(composer).toHaveJSProperty("value", "");
  expect(writes.create).toHaveLength(2);
  expect(writes.create[0]).toEqual(writes.create[1]);

  await queue.getByRole("button", { name: "Edit scheduled message" }).click();
  const edit = page.getByRole("dialog", { name: "Edit scheduled message" });
  await edit
    .getByRole("textbox", { name: "Scheduled message" })
    .fill("Prepare the revised release");
  await edit.getByRole("button", { name: "Save changes" }).click();
  await expect(edit.getByRole("alert")).toContainText(
    "Could not reach scheduled delivery",
  );
  await page.reload();
  await openQueue();
  await expect(queue.getByText("Scheduling change saved.")).toBeVisible();
  await expect(queue.getByRole("listitem")).toHaveCount(1);
  await expect(queue.getByRole("listitem")).toContainText(
    "Prepare the revised release",
  );
  expect(writes.update).toHaveLength(2);
  expect(writes.update[0]).toEqual(writes.update[1]);
});

for (const partner of ["human", "agent"]) {
  test(`moves a plain ${partner} DM to drafts and retains its delivery recipients`, async ({
    page,
  }) => {
    let queued;
    let original;
    await page.route("**/fixture/scheduled", async (route) => {
      const body = route.request().postDataJSON();
      if (body.action === "create") {
        original = body.event;
        queued = {
          id: body.id,
          revision: 1,
          event: body.event,
          send_at: body.event.created_at,
          status: "scheduled",
        };
      }
      if (body.action === "cancel") queued = undefined;
      await route.fulfill({
        json:
          body.action === "list"
            ? { messages: queued ? [queued] : [] }
            : { accepted: true },
      });
    });
    await page.goto(
      `/tests/fixtures/relay-composer.html?scheduled&scheduledPage&scheduledDm=${partner}`,
    );
    await page.evaluate(() => window.composerFixture.seedDmSchedule());
    const recipients = original.tags.filter(([name]) => name === "p");
    expect(recipients).toHaveLength(partner === "agent" ? 1 : 0);
    await page.getByRole("button", { name: "Move to drafts" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Move to drafts", exact: true })
      .click();
    await expect(page.getByText("Message moved to drafts.")).toBeVisible();
    await page
      .getByRole("button", { name: "Drafts & sent", exact: true })
      .click();
    await page
      .getByRole("button", { name: /Continue draft.*Follow up/ })
      .click();
    await page.getByRole("button", { name: "Send message" }).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.composerFixture
            .publishedRows()[0]
            ?.tags.filter(([name]) => name === "p"),
        ),
      )
      .toEqual(recipients);
  });
}

test("keeps an open edit when its scheduled send time expires", async ({
  page,
}, testInfo) => {
  const start = new Date("2026-11-10T12:00:00Z");
  await page.clock.setFixedTime(start);
  const sendAt = Math.floor(start.getTime() / 1000) + 86400;
  let queued;
  const updates = [];
  await page.route("**/fixture/scheduled", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "list")
      return route.fulfill({ json: { messages: queued ? [queued] : [] } });
    if (body.action === "create" && body.event.created_at === sendAt)
      queued = {
        id: body.id,
        revision: 1,
        event: body.event,
        send_at: sendAt,
        status: "scheduled",
      };
    if (body.action === "update") {
      updates.push(body);
      queued = {
        ...queued,
        revision: 2,
        event: body.event,
        send_at: body.event.created_at,
      };
    }
    await route.fulfill({ json: { accepted: true } });
  });
  await page.goto(
    "/tests/fixtures/relay-composer.html?scheduled&scheduledPage",
  );
  await page.evaluate(() => window.composerFixture.seedScheduled());
  await page.getByRole("button", { name: "Edit scheduled message" }).click();
  const edit = page.getByRole("dialog", { name: "Edit scheduled message" });
  const editor = edit.getByRole("textbox", { name: "Scheduled message" });
  await expect(editor).toHaveJSProperty(
    "value",
    "Review tomorrow’s launch notes",
  );
  await editor.fill("Edit text retained past the send time");
  const edited = await editor.evaluate((element) => element.value);
  expect(edited).toContain("Edit text retained past the send time");
  await page.clock.setFixedTime(new Date((sendAt + 60) * 1000));
  await edit.getByRole("button", { name: "Save changes" }).click();
  await expect(editor).toHaveJSProperty("value", edited);
  const time = edit.getByRole("textbox", { name: "Schedule time" });
  await time.fill("8:00 PM");
  await time.press("Tab");
  await edit.screenshot({
    path: testInfo.outputPath("expired-edit-time.png"),
    animations: "disabled",
  });
  await edit.getByRole("button", { name: "Save changes" }).click();
  await expect(edit).not.toBeVisible();
  expect(updates).toHaveLength(1);
  expect(updates[0].revision).toBe(1);
  expect(updates[0].event.created_at).toBeGreaterThan(sendAt);
  expect(updates[0].event.content).toBe(edited);
});

async function scheduleTomorrow(page) {
  await page
    .getByRole("button", { name: "Schedule message", exact: true })
    .click();
  await page.getByRole("menuitem", { name: /Tomorrow at/ }).click();
}

const channelEditor = (page) =>
  page.getByRole("textbox", { name: "Message #General" });
const confirmScheduled = "Your message will be sent";

for (const winner of ["schedule", "ordinary Send"]) {
  test(`admits only ${winner} when two windows race on the same source draft`, async ({
    context,
    page,
  }) => {
    let note, release;
    const reached = new Promise((resolve) => {
      note = resolve;
    });
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const scheduled = [];
    await context.route("**/fixture/schedule-sign", async (route) => {
      note();
      await held;
      await route.fulfill({ body: "ready" });
    });
    await context.route("**/fixture/scheduled", async (route) => {
      scheduled.push(route.request().postDataJSON());
      if (winner === "schedule") {
        note();
        await held;
      }
      await route.fulfill({ json: { accepted: true } });
    });
    const base =
      "/tests/fixtures/relay-composer.html?scheduled&scheduleRecovery";
    await page.goto(
      winner === "ordinary Send" ? `${base}&holdScheduleSign` : base,
    );
    await channelEditor(page).fill("One delivery only");
    await expect
      .poll(() =>
        page.evaluate(() =>
          Object.values(localStorage).some((value) =>
            value.includes("One delivery only"),
          ),
        ),
      )
      .toBe(true);
    const peer = await context.newPage();
    await peer.goto(base);
    await expect(channelEditor(peer)).toHaveJSProperty(
      "value",
      "One delivery only",
    );

    if (winner === "ordinary Send") {
      await scheduleTomorrow(page);
      await reached;
      await peer.getByRole("button", { name: "Send message" }).click();
      await expect(channelEditor(peer)).toHaveJSProperty("value", "");
      release();
      await expect(
        page.getByText(/draft changed before scheduling/i),
      ).toBeVisible();
      expect(scheduled).toHaveLength(0);
      await expect
        .poll(() => peer.evaluate(() => window.composerFixture.published()))
        .toHaveLength(1);
    } else {
      await peer.evaluate(() => {
        const lock = window.composerFixture.draftDeliveryLock();
        const request = navigator.locks.request.bind(navigator.locks);
        let release;
        window.ordinaryReached = false;
        const barrier = new Promise((resolve) => {
          release = resolve;
        });
        window.releaseOrdinary = release;
        Object.defineProperty(navigator, "locks", {
          configurable: true,
          value: {
            request: (key, ...args) => {
              if (key !== lock) return request(key, ...args);
              window.ordinaryReached = true;
              return barrier.then(() => request(key, ...args));
            },
          },
        });
      });
      await peer.getByRole("button", { name: "Send message" }).click();
      await expect
        .poll(() => peer.evaluate(() => window.ordinaryReached))
        .toBe(true);
      await scheduleTomorrow(page);
      await reached;
      await peer.evaluate(() => window.releaseOrdinary());
      await expect(
        peer.getByText(/before sending the same draft/i),
      ).toBeVisible();
      release();
      await expect(page.getByText(new RegExp(confirmScheduled))).toBeVisible();
      expect(scheduled).toHaveLength(1);
      expect(
        await peer.evaluate(() => window.composerFixture.published()),
      ).toHaveLength(0);
    }
  });
}

for (const replay of [true, false]) {
  test(
    replay
      ? "settling a lost attachment-only scheduling receipt clears its mounted files"
      : "a schedule receipt preserves a second window's completed upload",
    async ({ context, page }) => {
      let accepted;
      let release;
      const started = new Promise((resolve) => {
        accepted = resolve;
      });
      const held = new Promise((resolve) => {
        release = resolve;
      });
      let operation;
      let creates = 0;
      await context.route("**/fixture/scheduled", async (route) => {
        const body = route.request().postDataJSON();
        if (body.action === "list")
          return route.fulfill({
            json: {
              messages: operation
                ? [
                    {
                      id: operation.id,
                      revision: 1,
                      event: operation.event,
                      send_at: operation.event.created_at,
                      status: "scheduled",
                    },
                  ]
                : [],
            },
          });
        creates++;
        operation = body;
        if (creates === 1) {
          accepted();
          await held;
          if (replay)
            return route.fulfill({
              status: 503,
              json: { error: "Lost acknowledgement" },
            });
        }
        return route.fulfill({ json: { accepted: true } });
      });
      const url =
        "/tests/fixtures/relay-composer.html?scheduled&scheduleRecovery&attachments";
      await page.goto(url);
      async function attach(target, name) {
        await target.getByLabel("Choose attachments").setInputFiles({
          name,
          mimeType: "application/pdf",
          buffer: Buffer.from(name),
        });
        await expect
          .poll(() =>
            target.evaluate(
              (name) =>
                Object.entries(localStorage).some(
                  ([key, value]) =>
                    key.includes(":files") &&
                    JSON.parse(value).some((file) => file.name === name),
                ),
              name,
            ),
          )
          .toBe(true);
      }
      await attach(page, "Original.pdf");
      if (!replay) await channelEditor(page).fill("The submitted caption");
      await scheduleTomorrow(page);
      await started;
      if (replay) {
        release();
        await expect(
          page.getByText(/could not reach scheduled delivery/i),
        ).toBeVisible();
        await page
          .getByRole("button", { name: "Schedule message", exact: true })
          .click();
        await page
          .getByRole("menuitem", { name: "View scheduled messages" })
          .click();
        const queue = page.getByRole("dialog", { name: "Scheduled messages" });
        await expect(queue.getByText("Scheduling change saved.")).toBeVisible();
        await queue.getByRole("button", { name: "Close" }).click();
        await expect(
          page.getByRole("button", { name: "Remove Original.pdf" }),
        ).toHaveCount(0);
        await expect(
          page.getByRole("button", { name: "Send message" }),
        ).toBeDisabled();
        expect(creates).toBe(2);
      } else {
        const peer = await context.newPage();
        await peer.goto(url);
        await attach(peer, "Newer.pdf");
        release();
        await expect(
          page.getByText(/your newer draft was kept/i),
        ).toBeVisible();
        await expect(channelEditor(page)).toHaveJSProperty("value", "");
        await expect(
          page.getByRole("button", { name: "Remove Original.pdf" }),
        ).toHaveCount(0);
        await expect(
          page.getByRole("button", { name: "Send message" }),
        ).toBeDisabled();
        await peer.reload();
        await expect(channelEditor(peer)).toHaveJSProperty(
          "value",
          "The submitted caption",
        );
        await expect(
          peer.getByRole("button", { name: "Remove Newer.pdf" }),
        ).toBeVisible();
        expect(creates).toBe(1);
      }
    },
  );
}

test("clears a moved reply's exact parent across further typing and reload", async ({
  page,
}) => {
  let queued;
  await page.route("**/fixture/scheduled", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "list")
      return route.fulfill({ json: { messages: queued ? [queued] : [] } });
    if (body.action === "create")
      queued = {
        id: body.id,
        revision: 1,
        event: body.event,
        send_at: body.event.created_at,
        status: "scheduled",
      };
    if (body.action === "cancel") queued = undefined;
    return route.fulfill({ json: { accepted: true } });
  });
  await page.goto(
    "/tests/fixtures/relay-composer.html?scheduled&scheduledPage&scheduledRich&attachments&scheduleRecovery",
  );
  await page.evaluate(() => window.composerFixture.seedRichSchedule());
  await page.getByRole("button", { name: "Move to drafts" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Move to drafts", exact: true })
    .click();
  await expect(page.getByText("Message moved to drafts.")).toBeVisible();
  await page
    .getByRole("button", { name: "Drafts & sent", exact: true })
    .click();
  const openDraft = () =>
    page.getByRole("button", { name: /Continue draft.*Checklist/ }).click();
  await openDraft();
  await page.getByRole("button", { name: "Cancel reply target" }).click();
  const editor = page.getByRole("textbox", { name: "Reply to thread" });
  await editor.press("End");
  await page.keyboard.type(" root");
  const edited = await editor.evaluate((element) => element.value);
  expect(edited).toContain("root");
  await expect
    .poll(() =>
      page.evaluate(
        (text) =>
          Object.entries(localStorage).some(
            ([key, value]) =>
              key.includes(',"draft:') &&
              !key.includes(":files") &&
              JSON.parse(value)?.text === text,
          ),
        edited,
      ),
    )
    .toBe(true);
  await page.reload();
  await openDraft();
  await expect(
    page.getByRole("button", { name: "Cancel reply target" }),
  ).toHaveCount(0);
  await expect(editor).toHaveJSProperty("value", edited);
  await page.getByRole("button", { name: "Send message" }).click();
  const thread = await page.evaluate(
    () => window.composerFixture.publishedRows()[0].id,
  );
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.composerFixture
          .publishedRows()[2]
          ?.tags.filter(([name]) => name === "e"),
      ),
    )
    .toEqual([["e", thread, "", "reply"]]);
});

for (const typeDuringUpload of [false, true]) {
  test(`fresh attachments keep their new caption when it is typed ${typeDuringUpload ? "during" : "after"} upload`, async ({
    page,
  }) => {
    await page.route("**/fixture/scheduled", (route) =>
      route.fulfill({ json: { accepted: true } }),
    );
    const { promise: held, resolve: release } = Promise.withResolvers();
    const uploadUrl = "**/api/relay/upload";
    const acceptUpload = (route) => route.fulfill({ status: 200 });
    await page.route(uploadUrl, acceptUpload);
    if (typeDuringUpload)
      await page.route(
        uploadUrl,
        async (route) => {
          await held;
          return acceptUpload(route);
        },
        { times: 1 },
      );
    await page.goto(
      "/tests/fixtures/relay-composer.html?scheduled&scheduleRecovery&attachments&uploadRequests",
    );
    const editor = channelEditor(page);
    const nextCaption = "The next draft caption";
    const attach = (name) =>
      page.getByLabel("Choose attachments").setInputFiles({
        name,
        mimeType: "application/pdf",
        buffer: Buffer.from(name),
      });
    const stored = (files = false) =>
      page.evaluate((files) => {
        const entry = Object.entries(localStorage).find(
          ([key]) =>
            key.startsWith("buzz-view.v1:") &&
            key.includes(',"draft:') &&
            key.endsWith(':files"]') === files,
        );
        const value = entry && JSON.parse(entry[1]);
        return files ? value?.map((file) => file.name) : value?.text;
      }, files);

    await editor.fill("Only this caption is scheduled");
    await scheduleTomorrow(page);
    await expect(editor).toHaveJSProperty("value", "");
    if (typeDuringUpload) {
      try {
        await Promise.all([
          page.waitForRequest(uploadUrl, { timeout: 10_000 }),
          attach("Fresh.pdf"),
        ]);
        await editor.fill(nextCaption);
        await expect.poll(() => stored()).toBe(nextCaption);
      } finally {
        release();
      }
    } else await attach("Fresh.pdf");
    await expect.poll(() => stored(true)).toEqual(["Fresh.pdf"]);
    if (!typeDuringUpload) {
      await expect(editor).toHaveJSProperty("value", "");
      await editor.fill(nextCaption);
      await expect.poll(() => stored()).toBe(nextCaption);
    }
    await attach("Second.pdf");
    await expect.poll(() => stored(true)).toEqual(["Fresh.pdf", "Second.pdf"]);
    await page.reload();
    await expect(editor).toHaveJSProperty("value", nextCaption);
    for (const name of ["Fresh.pdf", "Second.pdf"])
      await expect(
        page.getByRole("button", { name: `Remove ${name}` }),
      ).toBeVisible();
    await page.getByRole("button", { name: "Send message" }).click();
    await expect
      .poll(() =>
        page.evaluate((caption) => {
          const sent = window.composerFixture
            .publishedRows()
            .find((message) => message.content.includes(caption));
          return sent?.tags.filter(([name]) => name === "imeta").length;
        }, nextCaption),
      )
      .toBe(2);
  });
}

for (const phase of ["signing", "after journaling"]) {
  test(`retires the scheduling contribution ${phase} without losing draft ownership`, async ({
    page,
  }) => {
    let release;
    let reached;
    const barrier = new Promise((resolve) => {
      release = resolve;
    });
    const waiting = new Promise((resolve) => {
      reached = resolve;
    });
    const creates = [];
    await page.route("**/fixture/schedule-sign", async (route) => {
      if (phase === "signing") {
        reached();
        await barrier;
      }
      await route.fulfill({ body: "" });
    });
    await page.route("**/fixture/scheduled", async (route) => {
      const body = route.request().postDataJSON();
      if (body.action === "create") {
        creates.push(body);
        if (phase === "after journaling") {
          reached();
          await barrier;
        }
      }
      await route.fulfill({ json: { accepted: true, messages: [] } });
    });
    await page.goto(
      "/tests/fixtures/relay-composer.html?scheduled&holdScheduleSign&scheduleRecovery",
    );
    const editor = channelEditor(page);
    await editor.fill("A draft bound to this plugin activation");
    await scheduleTomorrow(page);
    await waiting;
    await page.evaluate(() =>
      window.composerFixture.setSchedulingPlugin(false),
    );
    await expect(
      page.getByRole("button", { name: "Schedule message", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeVisible();
    await expect(editor).toHaveJSProperty(
      "value",
      "A draft bound to this plugin activation",
    );
    release();
    if (phase === "after journaling") {
      await expect(editor).toHaveJSProperty("value", "");
      expect(creates).toHaveLength(1);
    } else {
      await page.evaluate(() =>
        window.composerFixture.setSchedulingPlugin(true),
      );
      await expect(
        page.getByRole("button", { name: "Schedule message", exact: true }),
      ).toBeEnabled();
      await expect(
        page.getByRole("button", { name: "Send message", exact: true }),
      ).toBeEnabled();
      await page
        .getByRole("button", { name: "Send message", exact: true })
        .click();
      await expect
        .poll(() => page.evaluate(() => window.composerFixture.published()))
        .toHaveLength(1);
      expect(creates).toHaveLength(0);
    }
    await expect
      .poll(() =>
        page.evaluate(() =>
          Object.keys(localStorage).filter((key) =>
            key.includes("scheduled-write:"),
          ),
        ),
      )
      .toEqual([]);
  });
}

test("keeps a portaled editor's paste out of the source draft and restores it after moving", async ({
  page,
}) => {
  let row;
  await page.route("**/fixture/scheduled", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "create")
      row = {
        id: body.id,
        revision: 1,
        event: body.event,
        send_at: body.event.created_at,
        status: "scheduled",
      };
    if (body.action === "cancel") row = undefined;
    await route.fulfill({
      json:
        body.action === "list"
          ? { messages: row ? [row] : [] }
          : { accepted: true },
    });
  });
  await page.goto("/tests/fixtures/relay-composer.html?scheduled&attachments");
  const original = channelEditor(page);
  const text = "Keep this draft when I move it back";
  await original.fill(text);
  await scheduleTomorrow(page);
  await expect(original).toHaveJSProperty("value", "");
  const trigger = page.getByRole("button", {
    name: "Schedule message",
    exact: true,
  });
  await trigger.click();
  await page.getByRole("menuitem", { name: "View scheduled messages" }).click();
  const queue = page.getByRole("dialog", {
    name: "Scheduled messages",
    exact: true,
  });
  const editButton = queue.getByRole("button", {
    name: "Edit scheduled message",
  });
  await editButton.click();
  const edit = page.getByRole("dialog", { name: "Edit scheduled message" });
  const editor = edit.getByRole("textbox", { name: "Scheduled message" });
  await expect(editor).toHaveJSProperty("value", text);
  await editor.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(
      new File(["unrelated"], "portal-paste.txt", { type: "text/plain" }),
    );
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData,
      }),
    );
  });
  await page.keyboard.press("Escape");
  await expect(edit).toHaveCount(0);
  await expect(editButton).toBeFocused();
  await expect(
    page.getByRole("button", {
      name: /Remove portal-paste.txt/,
      includeHidden: true,
    }),
  ).toHaveCount(0);
  await queue.getByRole("button", { name: "Move to drafts" }).click();
  await page
    .getByRole("dialog", { name: "Move this message to drafts?" })
    .getByRole("button", { name: "Move to drafts", exact: true })
    .click();
  await expect(queue.getByText("Message moved to drafts.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(queue).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(original).toHaveJSProperty("value", text);
});
