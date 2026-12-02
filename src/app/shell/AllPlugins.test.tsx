// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  ALL_PLUGINS_SEARCH_THRESHOLD,
  AllPlugins,
  arrangePlugins,
  pluginColumns,
  resolvePluginDrop,
  type AllPluginsEntry,
} from "./AllPlugins";

afterEach(cleanup);

const entry = (
  key: string,
  overrides: Partial<AllPluginsEntry> = {},
): AllPluginsEntry => ({
  key,
  label: (key[0] ?? "").toUpperCase() + key.slice(1),
  icon: null,
  pinned: false,
  active: false,
  ...overrides,
});

function setup(plugins: AllPluginsEntry[]) {
  const props = {
    onOpen: vi.fn(),
    onPinnedChange: vi.fn(),
    onPinnedOrderChange: vi.fn(),
    sort: "custom" as const,
    onSortChange: vi.fn(),
  };
  render(<AllPlugins plugins={plugins} {...props} />);
  return props;
}

async function openPopover() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "See more" }));
  return { user, popup: await screen.findByRole("dialog") };
}

it("keeps pinned plugins in the person's order and sorts the rest A–Z", () => {
  const { pinned, rest } = arrangePlugins([
    entry("zebra", { pinned: true }),
    entry("delta"),
    entry("alpha", { pinned: true }),
    entry("charlie"),
    entry("bravo"),
  ]);
  expect(pinned.map(({ key }) => key)).toEqual(["zebra", "alpha"]);
  expect(rest.map(({ key }) => key)).toEqual(["bravo", "charlie", "delta"]);
});

it("filters both groups by name", () => {
  const { pinned, rest } = arrangePlugins(
    [entry("reminders", { pinned: true }), entry("repos"), entry("agents")],
    "RE",
  );
  expect(pinned.map(({ key }) => key)).toEqual(["reminders"]);
  expect(rest.map(({ key }) => key)).toEqual(["repos"]);
});

it("shows search only once there are enough plugins to need it", async () => {
  const few = Array.from({ length: ALL_PLUGINS_SEARCH_THRESHOLD - 1 }, (_, i) =>
    entry(`plugin${i}`),
  );
  setup(few);
  await openPopover();
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  cleanup();

  setup([...few, entry("extra")]);
  const { user, popup } = await openPopover();
  await user.type(screen.getByRole("searchbox"), "nothing");
  expect(within(popup).getByRole("status")).toHaveTextContent(
    "No plugins match “nothing”.",
  );
});

it("opens and pins from the list, without switches", async () => {
  const props = setup([entry("reminders", { pinned: true }), entry("agents")]);
  const { user, popup } = await openPopover();
  expect(within(popup).queryByRole("switch")).not.toBeInTheDocument();

  await user.click(within(popup).getByRole("button", { name: "Pin Agents" }));
  expect(props.onPinnedChange).toHaveBeenCalledWith("agents", true);

  await user.click(
    within(popup).getByRole("button", { name: "Unpin Reminders" }),
  );
  expect(props.onPinnedChange).toHaveBeenCalledWith("reminders", false);

  await user.click(within(popup).getByRole("button", { name: "Agents" }));
  expect(props.onOpen).toHaveBeenCalledWith("agents");
});

it("moves between plugins with the arrow keys", async () => {
  setup([entry("reminders", { pinned: true }), entry("agents")]);
  const { user, popup } = await openPopover();
  within(popup).getByRole("button", { name: "Reminders" }).focus();
  await user.keyboard("{ArrowDown}");
  expect(within(popup).getByRole("button", { name: "Agents" })).toHaveFocus();
});

it("reorders pinned plugins with the arrow keys on the handle", async () => {
  const props = setup([
    entry("alpha", { pinned: true }),
    entry("bravo", { pinned: true }),
    entry("charlie"),
  ]);
  const { user, popup } = await openPopover();
  // Unpinned plugins have no handle.
  expect(
    within(popup).queryByRole("button", { name: "Reorder Charlie" }),
  ).not.toBeInTheDocument();
  within(popup).getByRole("button", { name: "Reorder Alpha" }).focus();
  await user.keyboard("{ArrowDown}");
  expect(props.onPinnedOrderChange).toHaveBeenCalledWith(["bravo", "alpha"]);
});

it("offers A–Z or custom order beside the pinned plugins", async () => {
  const props = setup([entry("alpha", { pinned: true }), entry("bravo")]);
  const { user, popup } = await openPopover();
  expect(within(popup).getByText("Your plugins")).toBeInTheDocument();
  await user.click(
    within(popup).getByRole("button", {
      name: "Sort pinned plugins: Custom",
    }),
  );
  await user.click(await screen.findByRole("menuitemradio", { name: "A–Z" }));
  expect(props.onSortChange).toHaveBeenCalledWith("alphabetical");
});

it("resolves drags between pinned and unpinned plugins", () => {
  const plugins = [
    entry("agents", { pinned: true }),
    entry("bestie", { pinned: true }),
    entry("docs"),
    entry("workflows"),
  ];
  // Below the last pin: the line shows on its bottom edge.
  expect(resolvePluginDrop(plugins, "agents", "bestie", "after")).toEqual({
    pins: ["bestie", "agents"],
    line: { key: "bestie", edge: "after" },
  });
  // An unpinned plugin dropped among the pins is pinned there.
  expect(resolvePluginDrop(plugins, "docs", "agents", "before")).toEqual({
    pins: ["docs", "agents", "bestie"],
    line: { key: "agents", edge: "before" },
  });
  // A pin dropped among the rest is unpinned; the line marks its A–Z spot.
  expect(resolvePluginDrop(plugins, "bestie", "workflows", "after")).toEqual({
    unpin: "bestie",
    line: { key: "docs", edge: "before" },
  });
  // Moves that change nothing show no line.
  expect(resolvePluginDrop(plugins, "agents", "bestie", "before")).toBe(
    undefined,
  );
  expect(resolvePluginDrop(plugins, "docs", "workflows", "before")).toBe(
    undefined,
  );
});

it("spreads long lists into up to four columns, but not while searching", () => {
  expect(pluginColumns(19, false)).toBe(1);
  expect(pluginColumns(20, false)).toBe(2);
  expect(pluginColumns(39, false)).toBe(2);
  expect(pluginColumns(40, false)).toBe(3);
  expect(pluginColumns(59, false)).toBe(3);
  expect(pluginColumns(60, false)).toBe(4);
  expect(pluginColumns(200, false)).toBe(4);
  expect(pluginColumns(50, true)).toBe(1);
});
