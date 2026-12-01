import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ historyCounts: { alpha: 1, beta: 0 } });
test("Profiles keeps controls contained and keyboard reachable across text size and widths", async ({
  page,
  app,
}, info) => {
  await open(page, app);
  // Virtua mounts overscan outside the viewport. Pin a visible row instead
  // of letting an arbitrary first avatar trigger automation-driven scrolling.
  const history = page.getByRole("region", {
    name: "Channel message history",
  });
  const messageId = await history.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const avatar = Array.from(
      element.querySelectorAll(
        'button[aria-label="View Fixture Reader profile"]',
      ),
    ).find((button) => {
      const rect = button.getBoundingClientRect();
      return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    });
    if (!avatar) throw new Error("No fully visible profile avatar");
    return avatar.closest("[data-message-id]").dataset.messageId;
  });
  const avatar = history
    .locator(`[data-message-id="${messageId}"]`)
    .getByRole("button", {
      name: "View Fixture Reader profile",
      exact: true,
    });
  await expect(avatar).toBeInViewport({ ratio: 1 });
  await avatar.click();
  const panel = page.getByRole("complementary", {
    name: "Profile",
    exact: true,
  });
  const region = panel.getByRole("region", { name: "Profile details" });
  const heading = region.getByRole("heading", {
    name: "Fixture Reader",
    exact: true,
  });
  const infoControl = region.getByRole("tab", { name: "Info", exact: true });
  await expect(panel.getByRole("button", { name: "Copy npub" })).toHaveCount(0);
  const fontSize = () =>
    heading.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const initialSize = await fontSize();
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+=`);
  await expect.poll(fontSize).toBeGreaterThan(initialSize);
  await page.keyboard.press(`${modifier}+0`);
  for (const width of [1280, 900, 390]) {
    await page.setViewportSize({ width, height: 800 });
    // matchMedia updates React navigation after the viewport changes. Measure
    // containment only after the shell has applied that responsive layout.
    const navigation = page.locator(".shell-navigation");
    if (width <= 650)
      await expect(navigation).not.toHaveAttribute("data-sidebar-collapsible");
    else
      await expect(navigation).toHaveAttribute(
        "data-sidebar-collapsible",
        "true",
      );
    await expect(heading).toBeVisible();
    await expect
      .poll(async () => {
        const bounds = await region.boundingBox();
        return bounds.x + bounds.width;
      })
      .toBeLessThanOrEqual(width);
    await expect
      .poll(() => region.evaluate((el) => el.scrollWidth > el.clientWidth))
      .toBe(false);
    await expect
      .poll(() => heading.evaluate((el) => el.scrollWidth > el.clientWidth))
      .toBe(false);
    // The human profile has no Memories tab; keyboard navigation stays
    // confined to the available tabs, including at narrow widths.
    const tabs = region.getByRole("tablist", { name: "Profile sections" });
    const infoTab = tabs.getByRole("tab", { name: "Info", exact: true });
    const channels = tabs.getByRole("tab", {
      name: "Channels",
      exact: true,
    });
    await expect(tabs.getByRole("tab", { name: "Memories" })).toHaveCount(0);
    await infoTab.focus();
    await infoTab.press("End");
    await expect(channels).toBeFocused();
    await expect(channels).toBeInViewport({ ratio: 1 });
    await channels.press("Enter");
    await expect(channels).toHaveAttribute("aria-selected", "true");
    await channels.press("Home");
    await infoTab.press("Enter");
    await expect(infoTab).toHaveAttribute("aria-selected", "true");
    await infoControl.scrollIntoViewIfNeeded();
    await expect(infoControl).toBeInViewport({ ratio: 1 });
    await panel.screenshot({
      path: info.outputPath(`profile-${width}.png`),
    });
  }
});
