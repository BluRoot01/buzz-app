import { test, expect } from "./fixture.mjs";
import { clickRow, open } from "./timeline.mjs";

test.use({
  readState: true,
  threadUnread: true,
  threadUnreadOwnedRoot: false,
  threadPlacement: "side",
  historyCounts: { alpha: 20, beta: 1 },
  video: "on",
});

const side = (page) => page.locator("[data-panel-workspace]");
const reply = (scope) =>
  scope.getByRole("textbox", { name: "Reply to thread", exact: true });

for (const enabled of [true, false]) {
  test.describe(`Drafts & sent ${enabled ? "enabled" : "disabled"}`, () => {
    test.use({
      enabledPlugins: [
        "buzz.scheduled-messages",
        ...(enabled ? ["buzz.drafts-and-sent"] : []),
      ],
    });

    test("a side-pane thread composer opens Scheduled", async ({
      page,
      app,
    }) => {
      await page.route("**/api/relay/*/session", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), scheduledMessages: true },
        });
      });
      await page.route("**/api/relay/*/scheduled-messages", (route) =>
        route.fulfill({ json: { messages: [] } }),
      );
      await open(page, app);
      const root = app.histories
        .get("primary/alpha")
        .find((row) => row.content.startsWith("Thread root"));
      const viewThread = page
        .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
        .getByRole("button", { name: /^View thread:/ });
      await clickRow(page, viewThread);
      await expect(reply(side(page))).toBeVisible();
      await side(page)
        .getByRole("button", { name: "Schedule message", exact: true })
        .click();
      await page
        .getByRole("menuitem", { name: "View scheduled messages", exact: true })
        .click();

      await expect(
        page.getByRole("heading", { name: "Scheduled", exact: true }),
      ).toBeVisible();
      await expect(page.getByText("No scheduled messages")).toBeVisible();
      await expect(
        page.getByRole("dialog", { name: "Scheduled messages" }),
      ).toHaveCount(0);
      if (enabled) {
        await page
          .getByRole("button", { name: "Drafts & sent", exact: true })
          .click();
        await expect(
          page.getByRole("tab", { name: "Drafts", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("tab", { name: "Sent", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("tab", { name: "Scheduled", exact: true }),
        ).toHaveCount(0);
      }
    });
  });
}
