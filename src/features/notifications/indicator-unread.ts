import type { Communities } from "../communities/service";
import type { RelaySession } from "../relay/session";
import { communityDestination } from "../communities/destination";
import type { DockUnreadReport } from "./dock-diagnostics";
import { observeCommunityUnread, type UnreadGates } from "./community-unread";

/** Notification gates: only conversations they allow light the indicator. */
export type IndicatorGates = UnreadGates;

/** A host projection of the selected community's existing evidence, never a
 * count or a new read owner. */
export function bindUnreadIndicator(
  communities: Communities,
  project: (unread: boolean) => void,
  gates?: IndicatorGates,
  report?: (value: DockUnreadReport) => void,
) {
  let closed = false;
  let session: RelaySession | undefined;
  let identity = "";
  let previous: boolean | undefined;
  let stopObserving = () => {};
  const publish = (unread: boolean) => {
    if (unread === previous) return;
    previous = unread;
    project(unread);
  };
  const update = () => {
    if (closed) return;
    const client = communities.snapshot();
    const relay = communities.relay.snapshot();
    const next = `${client.viewer ?? ""}:${client.selected ?? ""}`;
    const owned =
      relay.status === "ready" &&
      client.viewer &&
      relay.viewer === client.viewer &&
      client.memberships.some((item) => item.id === client.selected)
        ? relay.session
        : undefined;
    if (session === owned && identity === next) return;
    stopObserving();
    stopObserving = () => {};
    session = owned;
    identity = next;
    publish(false);
    report?.({
      status: owned ? "loading" : "inactive",
      total: 0,
      contributors: [],
    });
    if (!owned) return;
    stopObserving = observeCommunityUnread(
      owned,
      client.viewer as string,
      communityDestination(client.selected as string).url,
      (state) => publish(!!state?.unread),
      gates,
      false,
      report,
    );
  };
  const stop = communities.subscribe(update);
  const stopRelay = communities.relay.subscribe(update);
  update();
  return () => {
    if (closed) return;
    closed = true;
    stop();
    stopRelay();
    stopObserving();
    session = undefined;
    publish(false);
    report?.({ status: "inactive", total: 0, contributors: [] });
  };
}
