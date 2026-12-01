import {
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import type { ThreadView } from "../relay/threads";
import { ThreadScrollController } from "./thread-scroll-controller";
import { estimateThreadItemHeight } from "./thread-height-estimator";
import type { threadReplyItems } from "./thread-reply-items";
import { ThreadHeightCache, VirtualListLayout } from "./virtual-list-layout";

const cache = new ThreadHeightCache();

/** The controller publishes its mount set. React owns row identity and content,
 * while the controller can commit a measured height and offset before paint. */
export function useThreadVirtualList({
  session,
  channelId,
  view,
  scroller,
  projection,
  pins,
  active,
}: {
  session: object;
  channelId: string;
  view: ThreadView;
  scroller: RefObject<HTMLElement | null>;
  projection: ReturnType<typeof threadReplyItems>;
  pins: readonly string[];
  active: boolean;
}) {
  const header = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const controller = useMemo(() => {
    // An exact reply can paint before its root resolves. The view already
    // owns its DOM and focus; only the optional reopen cache needs the root.
    const layout = new VirtualListLayout(() => {
      const root = view.snapshot().root;
      return root
        ? cache.forThread(session, `${channelId}/${root.id}`)
        : undefined;
    });
    return new ThreadScrollController(layout, flushSync);
  }, [session, channelId, view]);
  const model = useMemo(
    () => ({
      ownerOf: projection.ownerOf,
      atWidth: (width: number) =>
        projection.items.map((item) => ({
          id: item.id,
          sig: item.sig,
          volatile: item.volatile,
          estimate: estimateThreadItemHeight(item, width),
        })),
    }),
    [projection],
  );
  const byId = useMemo(
    () => new Map(projection.items.map((item) => [item.id, item])),
    [projection],
  );
  const frame = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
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
  useLayoutEffect(() => controller.commit(model, pins, active));
  return { header, list, tail, frame, byId, controller };
}
