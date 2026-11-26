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
      enabledPlugins: enabled ? ["buzz.drafts-and-sent"] : [],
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

      const dialog = page.getByRole("dialog", { name: "Scheduled messages" });
      if (enabled) {
        const drafts = page.getByRole("region", { name: "Drafts & sent" });
        await expect(
          drafts.getByRole("tab", { name: "Scheduled" }),
        ).toHaveAttribute("aria-selected", "true");
        await expect(drafts.getByText("No scheduled messages")).toBeVisible();
        await expect(dialog).toHaveCount(0);
      } else {
        await expect(dialog.getByText("No scheduled messages")).toBeVisible();
        await dialog
          .getByRole("button", { name: "Close", exact: true })
          .click();
        await expect(reply(side(page))).toBeVisible();
      }
    });
  });
}
