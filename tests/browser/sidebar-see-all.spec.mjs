import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ largeSidebar: true, historyCounts: { alpha: 1, beta: 1 } });

const sidebar = (page) =>
  page.getByRole("complementary", { name: "Sidebar", exact: true });
const list = (page) =>
  page.getByRole("navigation", { name: "Subscribed channels" });

// "See all" ends a card that hides conversations, and opens all of them in a
// sheet over the sidebar that keeps the list's place behind it.
test("See all shows a card's conversations in a sheet over the sidebar", async ({
  page,
  app,
}) => {
  await open(page, app);
  const seeAll = list(page)
    .getByRole("button", { name: /^See all \d+ in / })
    .first();
  await expect(seeAll).toBeVisible();
  const [, total, card] =
    /^See all (\d+) in (.+)$/.exec(
      (await seeAll.getAttribute("aria-label")) ?? "",
    ) ?? [];
  // It sits under the card's last row that shows, and follows the edge.
  const body = seeAll.locator("xpath=ancestor::*[@data-card-body][1]");
  const shown = body.locator(
    "[data-card-rows] [data-card-row]:not([data-card-clipped])",
  );
  const before = await shown.count();
  expect(before).toBeLessThan(Number(total));
  const lastRow = await shown.last().boundingBox();
  const seeAllBox = await seeAll.boundingBox();
  expect(seeAllBox.y).toBeGreaterThanOrEqual(lastRow.y + lastRow.height - 1);

  await list(page).evaluate((element) => {
    element.scrollTop = 40;
  });
  const scrolled = await list(page).evaluate((element) => element.scrollTop);
  await seeAll.click();
  const sheet = sidebar(page).getByRole("dialog", { name: card });
  await expect(sheet).toBeVisible();
  await expect(
    sheet.getByRole("button", { name: `Close ${card}` }),
  ).toBeFocused();
  await expect(sheet.locator("[data-card-row]")).toHaveCount(Number(total));
  await expect(list(page)).toHaveJSProperty("inert", true);

  // Escape closes it, focus returns, and the list kept its place.
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(seeAll).toBeFocused();
  await expect(list(page)).toHaveJSProperty("inert", false);
  expect(await list(page).evaluate((element) => element.scrollTop)).toBe(
    scrolled,
  );

  // Opening a conversation from the sheet opens it and closes the sheet.
  await seeAll.click();
  const row = sheet
    .locator("[data-card-row]")
    .last()
    .locator("button[data-channel-id], button[data-solo-channel-id]")
    .first();
  const id =
    (await row.getAttribute("data-channel-id")) ??
    (await row.getAttribute("data-solo-channel-id"));
  await row.click();
  await expect(sheet).toHaveCount(0);
  await expect(
    list(page).locator(
      `[data-channel-id="${id}"][aria-current="page"], [data-solo-channel-id="${id}"][aria-current="page"]`,
    ),
  ).toHaveCount(1);
});
