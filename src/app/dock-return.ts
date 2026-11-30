import type { RegisteredPage } from "../features/pages/service";
import {
  withoutJoin,
  type NavigationScope,
  type OpenTarget,
} from "../features/navigation/targets";
import { navigationOwner } from "./shell/presentation";

const channelsKey = "buzz.channels/channels";

/** The dock app a visit belongs to: Activity and conversations belong to
 * Messages. Settings, links and pages no longer registered belong to none. */
export function dockOwner(
  pages: readonly RegisteredPage[],
  target: OpenTarget,
): string | undefined {
  const key =
    target.kind === "page"
      ? `${target.pluginId}/${target.pageId}`
      : target.kind === "conversation"
        ? channelsKey
        : undefined;
  return key && pages.some((page) => page.key === key)
    ? navigationOwner(pages, key)
    : undefined;
}

/**
 * Where the dock reopens `owner`: its last visit, without the parts that act
 * once (a join dialog, Members, Forward, and the context it was opened with).
 * A conversation keeps its message, so its reader finds the thread again, as
 * following the link again does. A thread root keeps its thread; a reply drops
 * its thread hint and is placed by the reader alone. Nothing when that visit
 * was in another account or community, or now belongs to another app; the dock
 * then opens the app's own page.
 *
 * A `claimed` visit is a message link a page of `owner` claimed: `last` is the
 * link itself, which reopens through admission and the page's offer again.
 * Any other link opened where it is, at its reading place, and reopens there
 * as a plain address: no page is offered it again.
 */
export function dockReturn(
  pages: readonly RegisteredPage[],
  owner: string,
  last: OpenTarget | undefined,
  scope: NavigationScope | null,
  claimed = false,
): OpenTarget | undefined {
  if (
    !last ||
    (claimed
      ? last.kind !== "conversation"
      : dockOwner(pages, last) !== owner) ||
    !("scope" in last)
  )
    return;
  const was = last.scope;
  if (
    was === undefined ||
    (was === null
      ? scope !== null
      : scope === null ||
        was.viewer !== scope.viewer ||
        was.communityOrigin !== scope.communityOrigin)
  )
    return;
  const visit = withoutJoin(last);
  if (visit.kind !== "conversation") return visit;
  const {
    panel: _panel,
    forward: _forward,
    context: _context,
    messageLink,
    threadRootId,
    ...address
  } = visit;
  const place = claimed && messageLink ? { ...address, messageLink } : address;
  // A reply's thread root is only a hint, and a wrong one can fold another
  // open thread away. The reply alone lets its reader find its thread.
  return threadRootId && threadRootId === place.messageId
    ? { ...place, threadRootId }
    : place;
}
