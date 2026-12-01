import { expect, it } from "vitest";
import { createMemoryHistory } from "./history";
import { joinBeneath, withoutJoin, type OpenTarget } from "./targets";

const viewer = "a".repeat(64);
const page: OpenTarget = {
  version: 1,
  kind: "page",
  pluginId: "buzz.channels",
  pageId: "channels",
};
const settings: OpenTarget = {
  version: 1,
  kind: "settings",
  section: "block.builderlab/login",
};
const joinOver = (target: OpenTarget, visit: string): OpenTarget => ({
  ...target,
  join: { viewer, visit, community: "https://relay.example" },
});

it("closing a view also retires the join dialogs presented over it", () => {
  const history = createMemoryHistory(page);
  history.push(settings);
  history.push(joinOver(settings, "v1"));
  history.back();
  // Settings Close names Settings visits only.
  history.dismiss((target) => target.kind === "settings", page);
  expect(history.snapshot().current.target).toEqual(page);
  expect(history.snapshot().canGoForward).toBe(false);
});

it("closing a Settings card's routed visit retires a join opened from it", () => {
  const routed: OpenTarget = {
    ...settings,
    route: { version: 1, params: "create-community" },
  };
  const history = createMemoryHistory(page);
  history.push(routed);
  const shown = history.snapshot().current.id;
  // The join opened from the card keeps Settings without the card's route.
  history.push(joinOver(joinBeneath(routed), "v1"));
  history.back();
  history.dismiss([shown], page);
  expect(history.snapshot().current.target).toEqual(page);
  expect(history.snapshot().canGoForward).toBe(false);
});

it("closing exact visits by id retires joins over those visits", () => {
  const members: OpenTarget = {
    version: 1,
    kind: "conversation",
    scope: { viewer, communityOrigin: "https://relay.example" },
    channelId: "general",
    panel: "members",
  };
  const history = createMemoryHistory(page);
  history.push(members);
  const shown = history.snapshot().current.id;
  history.push(joinOver(members, "v1"));
  history.back();
  history.dismiss([shown], withoutJoin(members));
  expect(history.snapshot().canGoForward).toBe(false);
});

it("closing one join leaves another opening over the same view", () => {
  const history = createMemoryHistory(page);
  history.push(joinOver(page, "v1"));
  const first = history.snapshot().current.id;
  history.push(joinOver(page, "v2"));
  history.dismiss((target) => target.join?.visit === "v2", page);
  expect(history.snapshot().current.target).toEqual(page);
  history.back();
  expect(history.snapshot().current.id).toBe(first);
});

const link: OpenTarget = {
  version: 1,
  kind: "conversation",
  scope: { viewer: "a".repeat(64), communityOrigin: "https://relay.example" },
  channelId: "general",
  messageId: "b".repeat(64),
  messageLink: true,
};
const linkPlace = (() => {
  const { messageLink: _messageLink, ...place } = link as Extract<
    OpenTarget,
    { kind: "conversation" }
  >;
  return place as OpenTarget;
})();

it("closing to a named visit doesn't replay an equivalent stored link", () => {
  const history = createMemoryHistory(page);
  history.push(link);
  const stored = history.snapshot().current.id;
  history.push(settings);
  const between = history.snapshot().current.id;
  history.push(link);
  const named = history.snapshot().current.id;
  history.push({ ...settings, section: "identity" });
  const closing = history.snapshot().current.id;
  // The visits ahead of the stored link close: it survives first behind them.
  expect(history.dismiss([between, named, closing], linkPlace, named)).toBe(
    false,
  );
  // The place, as a new visit: not the other visit holding the link.
  expect(history.snapshot().current.id).not.toBe(stored);
  expect(history.snapshot().current.target).toEqual(linkPlace);
  // Deliberate Back still reaches the stored link.
  history.back();
  expect(history.snapshot().current).toEqual({ id: stored, target: link });
});

it("closing to a named visit still returns to it when it holds a link", () => {
  const history = createMemoryHistory(page);
  history.push(link);
  const named = history.snapshot().current;
  history.push(settings);
  const closing = history.snapshot().current.id;
  expect(history.dismiss([closing], linkPlace, named.id)).toBe(true);
  expect(history.snapshot().current).toEqual(named);
});
