import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import type { ThreadView } from "../relay/threads";
import { ThreadScrollController } from "./thread-scroll-controller";
import { estimateThreadItemHeight } from "./thread-height-estimator";
import type { threadReplyItems } from "./thread-reply-items";
import { ThreadHeightCache, VirtualListLayout } from "./virtual-list-layout";

const cache = new ThreadHeightCache();

const appliedTypography = () => {
  const root = document.documentElement;
  return `${root.style.getPropertyValue("--buzz-text-scale")}/${root.dataset.messageDensity ?? "default"}`;
};
function subscribeTypography(notify: () => void) {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style", "data-message-density"],
  });
  return () => observer.disconnect();
}

/** Owner verification and the owner's name arrive independently of a row's
 * selected profiles. Update the height signature when the rendered label changes. */
export function useThreadOwnerLabels(
  session: RelaySession,
  rows: readonly ChannelMessage[],
  agents: ReadonlySet<string>,
  resolveName: (id: string, fallback: string) => string,
) {
  const read = useMemo(() => {
    const authors = new Set(
      rows
        .filter(
          (row) =>
            !row.workflowOwnerId &&
            (row.agentEnvelope || agents.has(row.authorId)),
        )
        .map((row) => row.authorId),
    );
    let labels = new Map<string, string>();
    return () => {
      const next = new Map<string, string>();
      const profiles = session.profiles.snapshot();
      for (const author of authors) {
        const owner = session.profiles.owner?.(author);
        if (!owner || owner === session.viewer) continue;
        const profile = profiles.get(owner);
        if (profile && !profile.nameIsFallback)
          next.set(author, resolveName(owner, profile.name));
      }
      if (
        next.size !== labels.size ||
        [...next].some(([id, name]) => name !== labels.get(id))
      )
        labels = next;
      return labels;
    };
  }, [session, rows, agents, resolveName]);
  return useSyncExternalStore(session.profiles.subscribe, read, read);
}

/** The controller publishes its mount set. React owns row identity and content,
 * while the controller can commit a measured height and offset before paint. */
export function useThreadVirtualList({
  session,
  channelId,
  view,
  scroller,
  projection,
  showTime,
  mediaReview,
  deferScrollCorrection,
  preserveMissing,
}: {
  session: object;
  channelId: string;
  view: ThreadView;
  scroller: RefObject<HTMLElement | null>;
  projection: ReturnType<typeof threadReplyItems>;
  showTime: boolean;
  mediaReview: boolean;
  deferScrollCorrection: boolean;
  preserveMissing: boolean;
}) {
  const header = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const current = useRef(view);
  current.current = view;
  const [controller] = useState(() => {
    // An exact reply can paint before its root resolves. The view already
    // owns its DOM and focus; only the optional reopen cache needs the root.
    const layout = new VirtualListLayout((envKey) => {
      const root = current.current.snapshot().root;
      return root
        ? cache.forThread(session, `${channelId}/${root.id}`, envKey)
        : undefined;
    });
    return new ThreadScrollController(layout, flushSync);
  });
  const typography = useSyncExternalStore(
    subscribeTypography,
    appliedTypography,
    () => "",
  );
  const envKey = `${typography}/${showTime}/${mediaReview}`;
  const model = useMemo(
    () => ({
      ownerOf: projection.ownerOf,
      envKey,
      preserveMissing,
      deferScrollCorrection,
      atWidth: (width: number) =>
        projection.items.map((item) => ({
          id: item.id,
          sig: item.sig,
          volatile: item.volatile,
          estimate: estimateThreadItemHeight(item, width, mediaReview),
        })),
    }),
    [projection, envKey, preserveMissing, deferScrollCorrection, mediaReview],
  );
  const byId = useMemo(
    () => new Map(projection.items.map((item) => [item.id, item])),
    [projection],
  );
  useLayoutEffect(() => {
    if (scroller.current && list.current && header.current && tail.current)
      return controller.attach(
        scroller.current,
        list.current,
        header.current,
        tail.current,
      );
  }, [scroller, controller]);
  return { header, list, tail, model, byId, controller };
}
