// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { stubAvatarBrowserApis } from "../features/agents/avatar-testing";
stubAvatarBrowserApis();
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getPublicKey } from "nostr-tools";
import { App } from "./App";
import { createServices, type AppServices } from "./services";
import type { OpenTarget } from "../features/navigation/targets";
import { HISTORY_CAPACITY } from "../features/navigation/history";
import { matchesEvent } from "../features/relay/projection";
import { bounds, message, metadata, roster } from "../features/relay/testing";
import type { ReadFilter } from "../features/relay/events";
import { inboxTarget } from "../bundled/inbox/route";

// A dock app that claims verified message links. "hold" keeps its offer open
// until `release` runs.
const claim = vi.hoisted(() => ({
  mode: "match" as "match" | "decline" | "hold",
  seen: [] as unknown[],
  release: () => {},
  // A second app, offered a link after the first declines it.
  other: "decline" as "match" | "decline",
  // The claimed page fails to open a link's params; its own page still opens.
  broken: false,
}));

vi.mock("../bundled", async () => ({
  bundledPlugins: [
    {
      manifest: { id: "test.other", name: "Other", apiVersion: 1 },
      module: {
        inject: ["pages"],
        apply: (ctx: { pages: { register(page: unknown): void } }) =>
          ctx.pages.register({
            id: "other",
            title: "Other",
            primary: true,
            placement: "dock",
            component: () => <p>Other destination</p>,
            route: {
              version: 1,
              validate: (params: unknown) => typeof params === "string",
              async resolveMessageLink(link: { messageId: string }) {
                return claim.other === "match" ? link.messageId : undefined;
              },
            },
          }),
      },
    },
    {
      manifest: { id: "test.claim", name: "Claim", apiVersion: 1 },
      module: {
        inject: ["pages"],
        apply: (ctx: { pages: { register(page: unknown): void } }) =>
          ctx.pages.register({
            id: "claim",
            title: "Claim",
            primary: true,
            placement: "dock",
            component: ({
              navigation,
            }: {
              navigation?: { target: { kind: string; route?: unknown } };
            }) => {
              if (claim.broken && navigation?.target.route)
                throw new Error("This link no longer opens here.");
              return <p>Claimed destination</p>;
            },
            route: {
              version: 1,
              validate: (params: unknown) => typeof params === "string",
              async resolveMessageLink(link: { messageId: string }) {
                claim.seen.push(link);
                if (claim.mode === "hold")
                  await new Promise<void>((done) => {
                    claim.release = done;
                  });
                // The number of offers made tells one answer from another.
                return claim.mode === "decline"
                  ? undefined
                  : `${link.messageId}:${claim.seen.length}`;
              },
            },
          }),
      },
    },
    {
      // A new conversation's empty draft: a visit the next page replaces,
      // or, when that page is the one beneath it, returns to.
      manifest: { id: "test.pass", name: "Pass", apiVersion: 1 },
      module: {
        inject: ["pages"],
        apply: (ctx: { pages: { register(page: unknown): void } }) =>
          ctx.pages.register({
            id: "pass",
            title: "Pass",
            primary: true,
            placement: "dock",
            component: function Pass({
              navigation,
            }: {
              navigation?: { passThrough(passes: () => boolean): () => void };
            }) {
              useEffect(
                () => navigation?.passThrough(() => true),
                [navigation],
              );
              return <p>Empty draft</p>;
            },
          }),
      },
    },
    {
      manifest: { id: "buzz.channels", name: "Channels", apiVersion: 1 },
      module: await import("../bundled/channels"),
    },
    {
      // Bestie's page needs the agents service.
      manifest: { id: "buzz.agents", name: "Agents", apiVersion: 1 },
      module: await import("../bundled/agents"),
    },
    {
      manifest: { id: "buzz.inbox", name: "Activity", apiVersion: 1 },
      module: await import("../bundled/inbox"),
    },
    {
      manifest: { id: "buzz.bestie", name: "Bestie", apiVersion: 1 },
      module: await import("../bundled/bestie"),
    },
  ],
}));

const key = new Uint8Array(32).fill(7),
  viewer = getPublicKey(key),
  origin = "https://community.example",
  elsewhere = "https://elsewhere.example";
const author = { secret: key, pubkey: viewer };
const root = message(author, "alpha", "Thread root", 10);
const events = [
  roster(author, "alpha", [viewer]),
  metadata(author, "alpha", "Alpha"),
  root,
  bounds(author, "alpha", "head", { has_more: false, next_cursor: null }),
];

beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: () => {},
  });
});
let services: AppServices | undefined;
afterEach(async () => {
  cleanup();
  await services?.dispose();
  services = undefined;
  holdQueries = false;
  deleted.clear();
  claim.mode = "match";
  claim.seen = [];
  claim.other = "decline";
  claim.broken = false;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

// While set, relay reads never answer, so a conversation stays opening.
let holdQueries = false;
// Messages deleted from the relay: reads no longer return them.
const deleted = new Set<string>();
/** The app with Messages, Activity and Bestie in the dock; `channel` serves
 * channel alpha with one thread root. */
function dockFixture({ channel = false } = {}) {
  vi.stubEnv("VITE_BUZZ_LIVE", "1");
  localStorage.setItem(
    "buzzodz.plugins.v1",
    JSON.stringify({
      version: 3,
      enabled: {
        "buzz.bestie": true,
        "buzz.inbox": true,
        "test.claim": true,
        "test.other": true,
        "test.pass": true,
      },
    }),
  );
  localStorage.setItem(
    `buzz-client.v1:${viewer}`,
    JSON.stringify({
      profile: { name: "Fixture", picture: "" },
      memberships: [
        { id: origin, name: "Fixture community" },
        { id: elsewhere, name: "Elsewhere" },
      ],
      selected: origin,
    }),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url.endsWith("/identity")) return Response.json({ viewer });
      if (url.endsWith("/session"))
        return Response.json({
          viewer,
          relayAuthor: viewer,
          relayUrl: url.startsWith(elsewhere) ? elsewhere : origin,
        });
      if (url.endsWith("/query")) {
        if (holdQueries) return new Promise<Response>(() => {});
        if (!channel) return Response.json([]);
        const filters = JSON.parse(String(options?.body)) as ReadFilter[];
        const kept = events.filter((event) => !deleted.has(event.id));
        // A channel's history window comes with its bounds.
        if (filters.some((filter) => filter.kinds?.includes(9)))
          return Response.json(kept);
        return Response.json(
          kept.filter((event) =>
            filters.some((filter) => matchesEvent(event, filter)),
          ),
        );
      }
      return Response.json({});
    }),
  );
  const current = createServices();
  services = current;
  render(<App services={current} />);
  return current;
}

const scope = (communityOrigin = origin) => ({ viewer, communityOrigin });
async function visit(current: AppServices, target: OpenTarget) {
  act(() => {
    void current.navigation.open(target);
  });
  await opened(current, target);
}
async function opened(current: AppServices, target: OpenTarget) {
  await waitFor(() =>
    expect(current.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target },
    }),
  );
}
const activity: OpenTarget = {
  version: 1,
  kind: "page",
  pluginId: "buzz.inbox",
  pageId: "inbox",
  scope: scope(),
};
const bestie = async () => {
  // With no agent yet, Bestie's dock app offers to create one.
  await userEvent.click(
    await screen.findByRole("tab", { name: "Create an agent" }),
  );
  await waitFor(() =>
    expect(current().navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { kind: "page", pluginId: "buzz.bestie" } },
    }),
  );
};
const current = () => {
  if (!services) throw new Error("No app");
  return services;
};
const messagesTab = () => screen.getByRole("tab", { name: "Messages" });

it("returns to Activity when the dock switches back to Messages", async () => {
  const app = dockFixture();
  await visit(app, activity);
  const visits = app.navigation.snapshot().entry.id;
  await bestie();
  await userEvent.click(messagesTab());
  await opened(app, activity);
  // Switching apps opens one new visit, as opening the bare page did.
  expect(app.navigation.snapshot().entry.id).not.toBe(visits);
  act(() => app.navigation.back());
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).toMatchObject({
      pluginId: "buzz.bestie",
    }),
  );
});

// Activity's shortcuts and its preview footer open it with no scope; the
// dock returns there in the community it opened in.
it.each([
  [
    "its unread shortcut",
    () => userEvent.keyboard("{Control>}{Shift>}a{/Shift}{/Control}"),
    { route: { version: 1, params: { activity: "all", attention: "unread" } } },
  ],
  [
    "the preview footer's open",
    () =>
      act(() => {
        void current().navigation.open(inboxTarget);
      }),
    {},
  ],
])("returns to Activity opened by %s", async (_, enter, extra) => {
  const app = dockFixture();
  await waitFor(() => expect(app.navigation.snapshot().status).toBe("opened"));
  await enter();
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { pluginId: "buzz.inbox", ...extra } },
    }),
  );
  expect(app.navigation.snapshot().entry.target).not.toHaveProperty("scope");
  await bestie();
  await userEvent.click(messagesTab());
  await opened(app, { ...activity, ...extra });
});

it("returns to the channel and its thread", async () => {
  const app = dockFixture({ channel: true });
  await visit(app, {
    version: 1,
    kind: "conversation",
    scope: scope(),
    channelId: "alpha",
    messageId: root.id,
    threadRootId: root.id,
  });
  await bestie();
  await userEvent.click(messagesTab());
  await opened(app, {
    version: 1,
    kind: "conversation",
    scope: scope(),
    channelId: "alpha",
    messageId: root.id,
    threadRootId: root.id,
  });
});

it("reselecting Messages from Activity still opens the channels root", async () => {
  const app = dockFixture();
  await visit(app, activity);
  await userEvent.click(messagesTab());
  await opened(app, {
    version: 1,
    kind: "page",
    pluginId: "buzz.channels",
    pageId: "channels",
    scope: scope(),
  });
});

it("opens Messages' own page when the remembered place is in another community", async () => {
  const app = dockFixture();
  await visit(app, activity);
  // A visit scoped to another community selects that community.
  await visit(app, {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
    scope: scope(elsewhere),
  });
  expect(app.communities.snapshot().selected).toBe(elsewhere);
  await userEvent.click(messagesTab());
  await opened(app, {
    version: 1,
    kind: "page",
    pluginId: "buzz.channels",
    pageId: "channels",
    scope: scope(elsewhere),
  });
});

// Activity opened with no scope still belongs to the community it opened in.
it("opens Messages' own page when unscoped Activity opened in another community", async () => {
  const app = dockFixture();
  await waitFor(() => expect(app.navigation.snapshot().status).toBe("opened"));
  act(() => {
    void current().navigation.open(inboxTarget);
  });
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { pluginId: "buzz.inbox" } },
    }),
  );
  expect(app.navigation.snapshot().entry.target).not.toHaveProperty("scope");
  await visit(app, {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
    scope: scope(elsewhere),
  });
  expect(app.communities.snapshot().selected).toBe(elsewhere);
  await userEvent.click(messagesTab());
  await opened(app, {
    version: 1,
    kind: "page",
    pluginId: "buzz.channels",
    pageId: "channels",
    scope: scope(elsewhere),
  });
});

const channelsRoot: OpenTarget = {
  version: 1,
  kind: "page",
  pluginId: "buzz.channels",
  pageId: "channels",
  scope: scope(),
};
// Close retires the visit at once; its fallback may never open.
it.each([
  [
    "while its fallback is still opening",
    {
      version: 1,
      kind: "conversation",
      scope: scope(),
      channelId: "beta",
    } satisfies OpenTarget,
    () => {
      holdQueries = true;
    },
    "opening",
  ],
  [
    "after its fallback failed",
    {
      version: 1,
      kind: "page",
      pluginId: "buzz.missing",
      pageId: "missing",
      scope: scope(),
    } satisfies OpenTarget,
    () => {},
    "failed",
  ],
] as const)(
  "doesn't reopen a closed visit when the dock switches away %s",
  async (_, fallback, before, status) => {
    const app = dockFixture();
    await visit(app, activity);
    const closed = app.navigation.snapshot().entry.id;
    before();
    act(() => app.navigation.dismiss([closed], fallback));
    await waitFor(() =>
      expect(app.navigation.snapshot()).toMatchObject({
        status,
        entry: { target: fallback },
      }),
    );
    await bestie();
    await userEvent.click(messagesTab());
    await waitFor(() =>
      expect(app.navigation.snapshot().entry.target).toMatchObject({
        pluginId: "buzz.channels",
      }),
    );
    expect(app.navigation.snapshot().entry.target).toEqual(channelsRoot);
  },
);

// Branching history drops the dock's newer visit, not the person's place: the
// app's older visit, still in history, is where the dock returns.
it("returns to the newest visit still in history when a branch drops the newer one", async () => {
  const app = dockFixture();
  await visit(app, activity);
  await bestie();
  await userEvent.click(messagesTab());
  await opened(app, activity);
  act(() => app.navigation.back());
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { pluginId: "buzz.bestie" } },
    }),
  );
  // A new branch from Bestie drops the dock's own Activity visit.
  await visit(app, {
    version: 1,
    kind: "page",
    pluginId: "buzz.agents",
    pageId: "agents",
    scope: scope(),
  });
  await userEvent.click(messagesTab());
  await opened(app, activity);
});

// A join dialog is shown once over a visit; the dock returns to that visit.
it("returns to the visit beneath a join dialog, without the dialog", async () => {
  const app = dockFixture();
  await visit(app, activity);
  const join = { viewer, visit: crypto.randomUUID() };
  await visit(app, { ...activity, join });
  // A link opens Bestie over the dialog; the dock leaves it.
  await visit(app, {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
    scope: scope(),
  });
  await userEvent.click(messagesTab());
  await opened(app, activity);
  expect(app.navigation.snapshot().entry.target).not.toHaveProperty("join");
});

// A dismissed visit never comes back, even with an older place to return to.
it("returns to the older visit when the newer one is closed", async () => {
  const app = dockFixture({ channel: true });
  await visit(app, activity);
  await visit(app, {
    version: 1,
    kind: "conversation",
    scope: scope(),
    channelId: "alpha",
    messageId: root.id,
    threadRootId: root.id,
  });
  const closed = app.navigation.snapshot().entry.id;
  holdQueries = true;
  const fallback: OpenTarget = {
    version: 1,
    kind: "conversation",
    scope: scope(),
    channelId: "beta",
  };
  act(() => app.navigation.dismiss([closed], fallback));
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opening",
      entry: { target: fallback },
    }),
  );
  await bestie();
  await userEvent.click(messagesTab());
  await opened(app, activity);
});

// A message link a dock app's page claims is the app's place as the link
// itself: returning asks the page again, as following the link does.
const claimedLink: OpenTarget = {
  version: 1,
  kind: "conversation",
  scope: scope(),
  channelId: "alpha",
  messageId: root.id,
  messageLink: true,
};
const claimTab = () => screen.getByRole("tab", { name: "Claim" });
async function claimedVisit() {
  const app = dockFixture({ channel: true });
  act(() => {
    void app.navigation.open(claimedLink);
  });
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { kind: "page", pluginId: "test.claim" } },
    }),
  );
  expect(claim.seen).toHaveLength(1);
  await bestie();
  return app;
}

it("returns to a claimed message link through admission and the page's offer", async () => {
  const app = await claimedVisit();
  await userEvent.click(claimTab());
  await waitFor(() => expect(claim.seen).toHaveLength(2));
  // The page's answer is fresh, not the params it gave the first time.
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: {
        target: { kind: "page", route: { params: `${root.id}:2` } },
      },
      attempt: { address: claimedLink },
    }),
  );
});

it("opens a claimed link in Channels when its page declines it on return", async () => {
  const app = await claimedVisit();
  claim.mode = "decline";
  await userEvent.click(claimTab());
  await opened(app, claimedLink);
  expect(screen.queryByText("Claimed destination")).toBeNull();
  // The declined link is no longer the app's place: its own page opens.
  await bestie();
  await userEvent.click(claimTab());
  await opened(app, {
    version: 1,
    kind: "page",
    pluginId: "test.claim",
    pageId: "claim",
    scope: scope(),
  });
});

const claimPage: OpenTarget = {
  version: 1,
  kind: "page",
  pluginId: "test.claim",
  pageId: "claim",
  scope: scope(),
};

it("forgets a claimed link that another app's page claims on return", async () => {
  const app = await claimedVisit();
  claim.mode = "decline";
  claim.other = "match";
  await userEvent.click(claimTab());
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { kind: "page", pluginId: "test.other" } },
      attempt: { address: claimedLink },
    }),
  );
  // That link is now the other app's place, not this one's.
  await bestie();
  await userEvent.click(claimTab());
  await opened(app, claimPage);
});

it("forgets a declined claimed link once a departure guard lets the return start", async () => {
  const app = await claimedVisit();
  claim.mode = "decline";
  let approve: ((proceed: boolean) => void) | undefined;
  const held: OpenTarget[] = [];
  const unguard = app.navigationHost.guardDeparture((next, decide) => {
    held.push(next);
    approve = decide;
    return true;
  });
  await userEvent.click(claimTab());
  await waitFor(() => expect(approve).toBeDefined());
  expect(held).toEqual([claimedLink]);
  act(() => approve?.(true));
  unguard();
  await opened(app, claimedLink);
  await bestie();
  await userEvent.click(claimTab());
  await opened(app, claimPage);
});

it("opens the app's own page when a guarded return to its link fails", async () => {
  const app = await claimedVisit();
  claim.broken = true;
  let approve: ((proceed: boolean) => void) | undefined;
  const unguard = app.navigationHost.guardDeparture((_next, decide) => {
    approve = decide;
    return true;
  });
  await userEvent.click(claimTab());
  await waitFor(() => expect(approve).toBeDefined());
  act(() => approve?.(true));
  unguard();
  // The failed link is forgotten, and the app's own page takes its visit.
  await opened(app, claimPage);
  await bestie();
  await userEvent.click(claimTab());
  await opened(app, claimPage);
});

const passPage: OpenTarget = {
  version: 1,
  kind: "page",
  pluginId: "test.pass",
  pageId: "pass",
  scope: scope(),
};
/** The claimed link's visit, then an empty draft over it: the dock's return
 * goes back through browser history, which lands after open() resolves. */
async function draftOverClaimedLink() {
  const app = dockFixture({ channel: true });
  act(() => {
    void app.navigation.open(claimedLink);
  });
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { kind: "page", pluginId: "test.claim" } },
    }),
  );
  await visit(app, passPage);
  await screen.findByText("Empty draft");
  return app;
}

it("forgets a declined claimed link that the dock returns to through history", async () => {
  const app = await draftOverClaimedLink();
  claim.mode = "decline";
  const length = window.history.length;
  await userEvent.click(claimTab());
  await opened(app, claimedLink);
  // The draft's visit was returned from, not pushed over.
  expect(window.history.length).toBe(length);
  await bestie();
  await userEvent.click(claimTab());
  await opened(app, claimPage);
});

it("opens the app's own page when a return through history to its link fails", async () => {
  const app = await draftOverClaimedLink();
  claim.broken = true;
  const length = window.history.length;
  await userEvent.click(claimTab());
  // The failed link is forgotten, and the app's own page takes its visit.
  await opened(app, claimPage);
  expect(window.history.length).toBe(length);
  await bestie();
  await userEvent.click(claimTab());
  await opened(app, claimPage);
});

it("doesn't settle a reopened claimed link while the page's offer is pending", async () => {
  const app = await claimedVisit();
  claim.mode = "hold";
  await userEvent.click(claimTab());
  await waitFor(() => expect(claim.seen).toHaveLength(2));
  // The channel's rows are ready, yet the visit stays open for the offer.
  expect(app.navigation.snapshot().status).toBe("opening");
  act(() => claim.release());
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { kind: "page", pluginId: "test.claim" } },
    }),
  );
});

// A link no page claimed opened at its reading place in Messages. Messages
// returns there as to any channel, without offering the link to pages again.
it.each([
  ["no page claimed it", false],
  ["its page declined it on the dock's return", true],
])(
  "Messages returns to a message link %s without offering it again",
  async (_, returned) => {
    let app: AppServices;
    if (returned) {
      app = await claimedVisit();
      claim.mode = "decline";
      await userEvent.click(claimTab());
      await opened(app, claimedLink);
    } else {
      app = dockFixture({ channel: true });
      claim.mode = "decline";
      // Opened with focus kept where it was, so jsdom needn't reveal it.
      act(() => {
        void app.navigation.open(claimedLink, { focus: "preserve" });
      });
      await opened(app, claimedLink);
    }
    const offers = claim.seen.length;
    await bestie();
    // The page would claim it now.
    claim.mode = "match";
    await userEvent.click(messagesTab());
    const { messageLink: _messageLink, ...place } = claimedLink as Extract<
      OpenTarget,
      { kind: "conversation" }
    >;
    await opened(app, place);
    expect(claim.seen).toHaveLength(offers);
    // And it stays Messages' place.
    await bestie();
    await userEvent.click(messagesTab());
    await opened(app, place);
    expect(claim.seen).toHaveLength(offers);
  },
);

it("opens the app's own page when its claimed link's message is gone", async () => {
  // The channel stays readable; only the linked thread's root is deleted.
  const link: OpenTarget = { ...claimedLink, threadRootId: root.id };
  const app = dockFixture({ channel: true });
  act(() => {
    void app.navigation.open(link);
  });
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { kind: "page", pluginId: "test.claim" } },
    }),
  );
  await bestie();
  claim.mode = "decline";
  deleted.add(root.id);
  await userEvent.click(claimTab());
  // The page declines, so the link opens in Messages, whose thread reader
  // shows that its message is gone. That is no longer this app's place: it
  // forgets the link and opens its own page.
  await opened(app, claimPage);
  await bestie();
  await userEvent.click(claimTab());
  await opened(app, claimPage);
});

it("Messages returns through history to a message link no page claimed without offering it again", async () => {
  const app = dockFixture({ channel: true });
  claim.mode = "decline";
  act(() => {
    void app.navigation.open(claimedLink, { focus: "preserve" });
  });
  await opened(app, claimedLink);
  // An empty draft over the link: the dock's return goes back through
  // history, to the link's own visit.
  await visit(app, passPage);
  await screen.findByText("Empty draft");
  const offers = claim.seen.length;
  const length = window.history.length;
  claim.mode = "match";
  await userEvent.click(messagesTab());
  const { messageLink: _messageLink, ...place } = claimedLink as Extract<
    OpenTarget,
    { kind: "conversation" }
  >;
  await opened(app, place);
  expect(claim.seen).toHaveLength(offers);
  expect(window.history.length).toBe(length);
  // Only the dock's return is plain: history still holds the link the person
  // followed, so Forward replays it, offering it once to the page that now
  // claims it.
  act(() => app.navigation.back());
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).not.toMatchObject(place),
  );
  act(() => app.navigation.forward());
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { kind: "page", pluginId: "test.claim" } },
      attempt: { address: claimedLink },
    }),
  );
  expect(claim.seen).toHaveLength(offers + 1);
});

it("Messages returns to a plain return's inline thread without offering the link, and history still replays it", async () => {
  const app = dockFixture({ channel: true });
  claim.mode = "decline";
  act(() => {
    void app.navigation.open(claimedLink, { focus: "preserve" });
  });
  await opened(app, claimedLink);
  await visit(app, passPage);
  await screen.findByText("Empty draft");
  const offers = claim.seen.length;
  claim.mode = "match";
  const {
    messageId: _messageId,
    messageLink: _messageLink,
    ...channel
  } = claimedLink as Extract<OpenTarget, { kind: "conversation" }>;
  const inline: OpenTarget = { ...channel, inline: root.id };
  // Channels places the return's thread inline while it opens.
  let placed = false;
  const stop = app.navigation.subscribe(() => {
    const now = app.navigation.snapshot();
    if (placed || now.status !== "opening" || !now.attempt.plain) return;
    placed = app.navigationHost.resolve(now.attempt, inline);
  });
  await userEvent.click(messagesTab());
  await opened(app, inline);
  stop();
  expect(placed).toBe(true);
  expect(app.navigation.snapshot().attempt.plain).toBe(true);
  expect(app.navigation.snapshot().attempt.address).toBeUndefined();
  expect(claim.seen).toHaveLength(offers);
  // Messages remembers the inline place, not a page's claim of the link.
  await bestie();
  claim.mode = "match";
  await userEvent.click(messagesTab());
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).toEqual(inline),
  );
  expect(claim.seen).toHaveLength(offers);
  // Back past Bestie to the dock return's visit, which history still holds
  // as the link the person followed: it is offered once.
  act(() => app.navigation.back());
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).toMatchObject({
      pluginId: "buzz.bestie",
    }),
  );
  act(() => app.navigation.back());
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { kind: "page", pluginId: "test.claim" } },
      attempt: { address: claimedLink },
    }),
  );
  expect(claim.seen).toHaveLength(offers + 1);
});

it("closing Settings over a plain return's inline thread returns to that visit without offering the link, and history still replays it", async () => {
  const app = dockFixture({ channel: true });
  // Messages first opens its saved conversation.
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { target: { kind: "conversation" } },
    }),
  );
  const before = app.navigation.snapshot().entry.target;
  claim.mode = "decline";
  act(() => {
    void app.navigation.open(claimedLink, { focus: "preserve" });
  });
  await opened(app, claimedLink);
  await visit(app, passPage);
  await screen.findByText("Empty draft");
  const offers = claim.seen.length;
  claim.mode = "match";
  const {
    messageId: _messageId,
    messageLink: _messageLink,
    ...channel
  } = claimedLink as Extract<OpenTarget, { kind: "conversation" }>;
  const inline: OpenTarget = { ...channel, inline: root.id };
  // Channels places each plain return's thread inline while it opens.
  const placed = new Set<string>();
  const stop = app.navigation.subscribe(() => {
    const now = app.navigation.snapshot();
    if (
      now.status !== "opening" ||
      !now.attempt.plain ||
      placed.has(now.attempt.id)
    )
      return;
    if (app.navigationHost.resolve(now.attempt, inline))
      placed.add(now.attempt.id);
  });
  await userEvent.click(messagesTab());
  await opened(app, inline);
  const thread = app.navigation.snapshot().entry.id;
  expect(claim.seen).toHaveLength(offers);
  act(() => {
    void app.navigation.open(
      { version: 1, kind: "settings", section: "appearance", scope: null },
      { focus: "preserve" },
    );
  });
  await screen.findByRole("dialog", { name: "Settings" });
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull(),
  );
  // Closing Settings returns to the same visit, at its thread, plainly.
  await opened(app, inline);
  expect(app.navigation.snapshot().entry.id).toBe(thread);
  expect(app.navigation.snapshot().attempt.plain).toBe(true);
  expect(claim.seen).toHaveLength(offers);
  stop();
  // One Back reaches the place before the thread's visit.
  act(() => app.navigation.back());
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).toEqual(before),
  );
  expect(claim.seen).toHaveLength(offers);
  // Forward replays the link the person followed: it is offered once.
  act(() => app.navigation.forward());
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      entry: { target: { kind: "page", pluginId: "test.claim" } },
      attempt: { address: claimedLink },
    }),
  );
  expect(claim.seen).toHaveLength(offers + 1);
});

/** A plain dock return to a declined link, with Channels placing its thread
 * inline on each plain attempt. */
async function inlinePlainReturn() {
  const app = dockFixture({ channel: true });
  claim.mode = "decline";
  act(() => {
    void app.navigation.open(claimedLink, { focus: "preserve" });
  });
  await opened(app, claimedLink);
  await visit(app, passPage);
  await screen.findByText("Empty draft");
  const offers = claim.seen.length;
  claim.mode = "match";
  const {
    messageId: _messageId,
    messageLink: _messageLink,
    ...channel
  } = claimedLink as Extract<OpenTarget, { kind: "conversation" }>;
  const inline: OpenTarget = { ...channel, inline: root.id };
  const placed = new Set<string>();
  const stop = app.navigation.subscribe(() => {
    const now = app.navigation.snapshot();
    if (
      now.status !== "opening" ||
      !now.attempt.plain ||
      placed.has(now.attempt.id)
    )
      return;
    if (app.navigationHost.resolve(now.attempt, inline))
      placed.add(now.attempt.id);
  });
  await userEvent.click(messagesTab());
  await opened(app, inline);
  expect(claim.seen).toHaveLength(offers);
  return { app, offers, inline, stop };
}

it("closing Settings over Join Community over a plain return's inline thread offers the link to no page", async () => {
  const { app, offers, inline, stop } = await inlinePlainReturn();
  act(() => app.invites.start(viewer));
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target.join).toBeDefined(),
  );
  act(() => {
    void app.navigation.open(
      { version: 1, kind: "settings", section: "appearance", scope: null },
      { focus: "preserve" },
    );
  });
  await screen.findByRole("dialog", { name: "Settings" });
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull(),
  );
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).toMatchObject(inline),
  );
  expect(app.navigation.snapshot().entry.target.kind).toBe("conversation");
  expect(claim.seen).toHaveLength(offers);
  stop();
});

const personalSettings: OpenTarget = {
  version: 1,
  kind: "settings",
  section: "appearance",
  scope: null,
};
async function closeSettings(app: AppServices) {
  await screen.findByRole("dialog", { name: "Settings" });
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull(),
  );
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target.kind).toBe("conversation"),
  );
}

it("closing Personal Settings behind a community's returns to a plain return's inline visit", async () => {
  const { app, offers, inline, stop } = await inlinePlainReturn();
  const thread = app.navigation.snapshot().entry.id;
  act(() => {
    void app.navigation.open(personalSettings, { focus: "preserve" });
  });
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).toEqual(personalSettings),
  );
  act(() => {
    void app.navigation.open(
      { ...personalSettings, scope: scope() },
      { focus: "preserve" },
    );
  });
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).toMatchObject({
      scope: scope(),
    }),
  );
  act(() => app.navigation.back());
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).toEqual(personalSettings),
  );
  await closeSettings(app);
  await opened(app, inline);
  expect(app.navigation.snapshot().entry.id).toBe(thread);
  expect(claim.seen).toHaveLength(offers);
  stop();
});

it("closing Settings after its sections pushed a plain return's visit out of history shows the thread, offering the link to no page", async () => {
  const { app, offers, inline, stop } = await inlinePlainReturn();
  const thread = app.navigation.snapshot().entry.id;
  act(() => {
    for (let visit = 0; visit <= HISTORY_CAPACITY; visit++)
      void app.navigation.open(
        { ...personalSettings, section: visit % 2 ? "identity" : "appearance" },
        { focus: "preserve" },
      );
  });
  await waitFor(() =>
    expect(app.navigation.snapshot().retainedVisits).not.toContain(thread),
  );
  await closeSettings(app);
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).toEqual(inline),
  );
  expect(app.navigation.snapshot().entry.id).not.toBe(thread);
  expect(screen.queryByText("Claimed destination")).toBeNull();
  expect(claim.seen).toHaveLength(offers);
  stop();
});

/** A plain dock return to a declined link that stays in the conversation. */
async function conversationPlainReturn() {
  const app = dockFixture({ channel: true });
  claim.mode = "decline";
  act(() => {
    void app.navigation.open(claimedLink, { focus: "preserve" });
  });
  await opened(app, claimedLink);
  const link = app.navigation.snapshot().entry.id;
  await visit(app, passPage);
  await screen.findByText("Empty draft");
  const offers = claim.seen.length;
  claim.mode = "match";
  const { messageLink: _messageLink, ...place } = claimedLink as Extract<
    OpenTarget,
    { kind: "conversation" }
  >;
  await userEvent.click(messagesTab());
  await opened(app, place);
  expect(app.navigation.snapshot().entry.id).toBe(link);
  expect(app.navigation.snapshot().attempt.plain).toBe(true);
  expect(claim.seen).toHaveLength(offers);
  return { app, offers, place, link };
}

/** The visit Settings closed to is the conversation, holding no link, and
 * stays there: no page's claim replaces it. */
async function stayedAt(app: AppServices, place: OpenTarget) {
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target).toEqual(place),
  );
  await act(() => new Promise((settle) => setTimeout(settle, 100)));
  expect(app.navigation.snapshot().entry.target).toEqual(place);
  expect(app.navigation.snapshot().attempt.address).toBeUndefined();
}

it("closing Settings over Join Community over a plain return's conversation stays there, offering the link to no page", async () => {
  const { app, offers, place, link } = await conversationPlainReturn();
  act(() => app.invites.start(viewer));
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target.join).toBeDefined(),
  );
  const join = app.navigation.snapshot().entry.id;
  act(() => {
    void app.navigation.open(personalSettings, { focus: "preserve" });
  });
  await closeSettings(app);
  await stayedAt(app, place);
  expect(screen.queryByText("Claimed destination")).toBeNull();
  expect(claim.seen).toHaveLength(offers);
  // History still holds the link the person followed: going back to it on
  // purpose offers it once, to the page that now claims it.
  while (app.navigation.snapshot().entry.id !== join) {
    const from = app.navigation.snapshot().entry.id;
    act(() => app.navigation.back());
    await waitFor(() =>
      expect(app.navigation.snapshot().entry.id).not.toBe(from),
    );
  }
  expect(claim.seen).toHaveLength(offers);
  act(() => app.navigation.back());
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { id: link, target: { kind: "page", pluginId: "test.claim" } },
      attempt: { address: claimedLink },
    }),
  );
  expect(claim.seen).toHaveLength(offers + 1);
});

it("closing Settings after its sections pushed a plain return's conversation out of history stays there, offering the link to no page", async () => {
  const { app, offers, place, link } = await conversationPlainReturn();
  act(() => {
    for (let visit = 0; visit <= HISTORY_CAPACITY; visit++)
      void app.navigation.open(
        { ...personalSettings, section: visit % 2 ? "identity" : "appearance" },
        { focus: "preserve" },
      );
  });
  await waitFor(() =>
    expect(app.navigation.snapshot().retainedVisits).not.toContain(link),
  );
  await closeSettings(app);
  await stayedAt(app, place);
  expect(screen.queryByText("Claimed destination")).toBeNull();
  expect(claim.seen).toHaveLength(offers);
});

/** Messages' own page, which opens at its saved conversation, as a new visit
 * over the link's: not the link's entry rewritten in place. */
async function messagesOpened(app: AppServices, ...left: string[]) {
  await waitFor(() => {
    const now = app.navigation.snapshot();
    expect(left).not.toContain(now.entry.id);
    expect(now).toMatchObject({
      status: "opened",
      entry: { target: { kind: "conversation" } },
    });
  });
  const now = app.navigation.snapshot();
  expect(now.entry.target).not.toHaveProperty("messageId");
  expect(now.attempt.address).toBeUndefined();
  expect(now.attempt.plain).toBeUndefined();
  return now.entry.id;
}
/** A link that opened in Messages because no page claimed it, and that a page
 * then claims when Back returns to its visit. */
async function laterClaimedLink() {
  const app = dockFixture({ channel: true });
  claim.mode = "decline";
  act(() => {
    void app.navigation.open(claimedLink, { focus: "preserve" });
  });
  await opened(app, claimedLink);
  const link = app.navigation.snapshot().entry.id;
  await bestie();
  claim.mode = "match";
  const offers = claim.seen.length;
  act(() => app.navigation.back());
  await claimedAt(app, link);
  expect(claim.seen).toHaveLength(offers + 1);
  return { app, link, offers: offers + 1 };
}
async function claimedAt(app: AppServices, link: string) {
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { id: link, target: { kind: "page", pluginId: "test.claim" } },
      attempt: { address: claimedLink },
    }),
  );
}
/** Messages opens its own page over the claimed link, which history still
 * replays into its page, once on each visit to it. */
async function messagesOverClaimedLink(
  app: AppServices,
  link: string,
  offers: number,
) {
  await userEvent.click(messagesTab());
  const messages = await messagesOpened(app, link);
  expect(claim.seen).toHaveLength(offers);
  act(() => app.navigation.back());
  await claimedAt(app, link);
  expect(claim.seen).toHaveLength(offers + 1);
  act(() => app.navigation.forward());
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "opened",
      entry: { id: messages },
    }),
  );
  expect(claim.seen).toHaveLength(offers + 1);
  act(() => app.navigation.back());
  await claimedAt(app, link);
  expect(claim.seen).toHaveLength(offers + 2);
}

it("Messages opens its own page over a link it opened that a page now claims, keeping the claim in history", async () => {
  const { app, link, offers } = await laterClaimedLink();
  await messagesOverClaimedLink(app, link, offers);
});

it("Messages opens its own page over Join Community on a link it opened that a page now claims", async () => {
  const { app, link, offers } = await laterClaimedLink();
  act(() => app.invites.start(viewer));
  await waitFor(() =>
    expect(app.navigation.snapshot().entry.target.join).toBeDefined(),
  );
  const join = app.navigation.snapshot().entry.id;
  // The dialog hides the dock from the accessibility tree in this fixture.
  fireEvent.click(screen.getByRole("tab", { name: "Messages", hidden: true }));
  await messagesOpened(app, link, join);
  expect(claim.seen).toHaveLength(offers);
  // Back passes the join dialog, which shows once, to the claimed link.
  while (app.navigation.snapshot().entry.id !== link) {
    const from = app.navigation.snapshot().entry.id;
    act(() => app.navigation.back());
    await waitFor(() =>
      expect(app.navigation.snapshot().entry.id).not.toBe(from),
    );
  }
  await claimedAt(app, link);
  expect(claim.seen).toHaveLength(offers + 1);
});

it("trying a timed-out Messages return again still offers the link to no page", async () => {
  const app = dockFixture({ channel: true });
  claim.mode = "decline";
  act(() => {
    void app.navigation.open(claimedLink, { focus: "preserve" });
  });
  await opened(app, claimedLink);
  await visit(app, passPage);
  await screen.findByText("Empty draft");
  const offers = claim.seen.length;
  claim.mode = "match";
  // The return times out before Channels presents it.
  let timedOut = false;
  const stop = app.navigation.subscribe(() => {
    const now = app.navigation.snapshot();
    if (timedOut || now.status !== "opening" || !now.attempt.plain) return;
    timedOut = app.navigationHost.complete(now.attempt, {
      status: "failed",
      reason: "timeout",
    });
  });
  await userEvent.click(messagesTab());
  await waitFor(() =>
    expect(app.navigation.snapshot()).toMatchObject({
      status: "failed",
      reason: "timeout",
    }),
  );
  stop();
  act(() => {
    void app.navigation.retry();
  });
  await opened(app, claimedLink);
  expect(app.navigation.snapshot().attempt.plain).toBe(true);
  expect(claim.seen).toHaveLength(offers);
});
