import { threadPlacementPreference } from "../../features/messages/thread-preferences";
import type { Panel } from "../../features/panels/service";
import type { ChannelSummary } from "../../features/relay/contracts";

declare const threadTabBrand: unique symbol;

/** Closed set of reasons a thread opening may create or select a thread tab
 * instead of reading inline. */
export type TabReason =
  | "preference"
  | "existing-tab"
  | "explicit-move"
  | "from-side-pane"
  | "host-cannot-hold"
  | "background-agent";

/** Compile-time proof minted only by `placement.ts` that a thread opening is
 * authorized to create or select a thread tab. Tab-opening APIs require this
 * token so no surface can bypass placement. */
export type PlacedThreadTab = Readonly<{
  readonly [threadTabBrand]: true;
  readonly reason: TabReason;
}>;

const mintThreadTab = (reason: TabReason): PlacedThreadTab =>
  Object.freeze({ reason }) as PlacedThreadTab;

/** Exhaustive placement decision for a thread opening. */
export type ThreadPlacement =
  | Readonly<{ kind: "inline" }>
  | Readonly<{ kind: "tab"; tab: PlacedThreadTab }>;

/** Host descriptor for pages without an inline conversation surface (such as
 * standalone tabbed pages). */
export const NO_INLINE_HOST: InlineHost = Object.freeze({
  addressed: false,
  channelId: undefined,
  composes: false,
  threadsInPane: false,
});

/** What the viewer opened from a view: a thread, a panel (a profile, a pull
 * request, a diff, a plugin's link panel), media, or a link to a Solo chat. */
export type Opening =
  | Readonly<{ kind: "thread" }>
  | Readonly<{ kind: "panel"; panel: Pick<Panel, "inline"> }>
  | Readonly<{ kind: "chat" }>;

/**
 * Where an opening goes: `inline` is a dialog on the view it was opened from
 * (for a Solo chat link, going to the chat itself, since inline opens no
 * tabs); `tab` is a tab, as on main, or for media its fullscreen viewer.
 * Media is a viewer either way: it never adds a step to history.
 *
 * This is the only place that reads the placement setting for an opening.
 * Under any setting but inline everything opens as a tab. Under inline, an
 * opening that already has a tab focuses that tab, so nothing is inline and
 * in a tab at once; a view that can't hold a dialog, and a panel that
 * declares `inline: false`, open tabs too.
 */
export function placeOpening(
  opening: Opening,
  {
    hasTab,
    canHold,
  }: Readonly<{
    /** A tab already shows it. */
    hasTab: boolean;
    /** The page addresses dialogs on the view it was opened from. */
    canHold: boolean;
  }>,
): "inline" | "tab" {
  if (threadPlacementPreference() !== "inline") return "tab";
  if (hasTab || !canHold) return "tab";
  if (opening.kind === "panel" && opening.panel.inline === false) return "tab";
  return "inline";
}

/** Whether `channel` shows a composer box, which an inline thread takes the
 * place of: not archived, not a guest's, writable unless only saved, on a
 * connection that can write. */
export const composesIn = (
  channel: ChannelSummary | undefined,
  readingOnly: boolean,
) =>
  !!channel &&
  !channel.archived &&
  channel.viewerRole !== "guest" &&
  (!channel.readOnly || !!channel.cached) &&
  !readingOnly;

/** What the page on screen can hold inline, read when something is opened. */
export type InlineHost = Readonly<{
  /** The page addresses its views, and its visit is a conversation's. */
  addressed: boolean;
  /** The conversation it shows. */
  channelId: string | undefined;
  /** That conversation's composer is on screen, which a thread sheet takes
   * the place of. */
  composes: boolean;
  /** Its threads open in a pane of their own, as a Solo chat's do. */
  threadsInPane: boolean;
}>;

/** Where in the page an opening would read: the conversation of `channelId`,
 * or the thread view with `rootId` (the inline thread or a thread tab). */
export type InlineView = Readonly<{
  channelId: string;
  rootId?: string | undefined;
  /** It was opened from a tab in the side pane, not from the conversation. */
  fromSide?: boolean | undefined;
}>;

/** Whether `host` can hold `opening` read from `view`: the one answer for
 * `placeOpening`'s `canHold`. A thread needs the conversation it belongs to,
 * on screen with its composer, and to be opened from outside the side pane:
 * one opened from a tab there opens beside that tab, where the viewer is
 * reading, not over a conversation they didn't touch. A panel needs a view
 * of this page: the conversation on screen, or a thread view; without a
 * composer it reads as a centered dialog. A link to a Solo chat goes to the
 * chat itself. */
export function canHoldInline(
  opening: Opening,
  host: InlineHost,
  view: InlineView,
): boolean {
  if (opening.kind === "chat") return true;
  if (!host.addressed || !host.channelId) return false;
  if (opening.kind === "thread")
    return (
      host.composes &&
      !host.threadsInPane &&
      !view.fromSide &&
      view.channelId === host.channelId
    );
  if (opening.kind === "panel")
    return view.rootId !== undefined || view.channelId === host.channelId;
  return false;
}

/** `placeOpening` for an opening read from `view` of `host`. */
export const placeIn = (
  opening: Opening,
  host: InlineHost,
  view: InlineView,
  hasTab: boolean,
) =>
  placeOpening(opening, {
    hasTab,
    canHold: canHoldInline(opening, host, view),
  });

/** Decides whether a thread opening reads inline or in a tab, and mints the
 * branded `PlacedThreadTab` token with its exact `TabReason` whenever a tab is
 * authorized. */
export function placeThread(
  host: InlineHost,
  view: InlineView,
  hasTab: boolean,
): ThreadPlacement {
  if (threadPlacementPreference() !== "inline")
    return { kind: "tab", tab: mintThreadTab("preference") };
  if (hasTab) return { kind: "tab", tab: mintThreadTab("existing-tab") };
  if (view.fromSide)
    return { kind: "tab", tab: mintThreadTab("from-side-pane") };
  if (!canHoldInline({ kind: "thread" }, host, view))
    return { kind: "tab", tab: mintThreadTab("host-cannot-hold") };
  return { kind: "inline" };
}

/** Places a message link chosen via right-click "Open link". Under Inline, an
 * addressed workspace lets navigation place the link at its destination (inline
 * there, or in a tab if that destination cannot hold it or the link was opened
 * from the side pane). Under a tab preference, or without an addressed
 * workspace, it mints the tab token directly. */
export function placeLinkedThread(routed: boolean): ThreadPlacement {
  if (threadPlacementPreference() !== "inline")
    return { kind: "tab", tab: mintThreadTab("preference") };
  if (!routed) return { kind: "tab", tab: mintThreadTab("host-cannot-hold") };
  return { kind: "inline" };
}

/** Mints a `PlacedThreadTab` token for thread-tab openings whose reason is
 * structurally fixed rather than a host placement decision:
 * - `"explicit-move"`: the user explicitly chose Move to side panel.
 * - `"existing-tab"`: handing off to or focusing a tab that already exists.
 * - `"background-agent"`: a background agent opening a tab via tool API. */
export function placeThreadTab(
  reason: "explicit-move" | "existing-tab" | "background-agent",
): PlacedThreadTab {
  return mintThreadTab(reason);
}
