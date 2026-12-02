import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ChannelMessage } from "../../relay/contracts";
import { useRowProfiles } from "../../relay/react";
import { useKnownAgentPubkeys } from "../../agents/use-known";
import { membershipRows, type TimelineRow } from "../membership-rows";
import { continuesMessageGroup } from "../message-grouping";
import { MessageRow } from "../MessageRow";
import { MessageContextMenus } from "../MessageActionBar";
import { MembershipRow } from "../MembershipRow";
import { useChannelIdentityNames } from "../../identity-names/react";
import type { DetailsState } from "../DetailsMessage";
import type { ChannelTimelineProps } from "../ChannelTimeline";
import { calendarDay } from "../../../shared/datetime";
import { Button } from "../../../shared/design-system/ui/Button";
import messageStyles from "../Messages.module.css";
import styles from "./SplitTimeline.module.css";

/** Vertical room between two human messages before any agent spacing. */
const GAP_BASE = 28;
/** Distance from a group's top to its first message's avatar centre. */
const FIRST_LINE = 18;
/** Clear space kept between two agent groups in the rail. */
const GROUP_MARGIN = 14;

type Batch = { id: string; author: string; rows: ChannelMessage[] };
type Segment =
  | { kind: "human"; id: string; row: TimelineRow }
  | { kind: "gap"; id: string; batches: Batch[] };

type Layout = {
  spacers: Record<string, number>;
  tops: Record<string, number>;
  anchors: Record<string, number>;
  heights: Record<string, number>;
  height: number;
};
const emptyLayout: Layout = {
  spacers: {},
  tops: {},
  anchors: {},
  heights: {},
  height: 0,
};

/** Human messages and the agent batches that fall between them, in order. */
function segment(
  rows: readonly TimelineRow[],
  isAgent: (row: ChannelMessage) => boolean,
): Segment[] {
  const segments: Segment[] = [];
  let gap: Extract<Segment, { kind: "gap" }> | undefined;
  for (const row of rows) {
    if (row.membership || !isAgent(row)) {
      gap = undefined;
      segments.push({ kind: "human", id: row.id, row });
      continue;
    }
    if (!gap) {
      gap = { kind: "gap", id: `gap:${row.id}`, batches: [] };
      segments.push(gap);
    }
    const last = gap.batches.at(-1);
    if (last && last.author === row.authorId) last.rows.push(row);
    else gap.batches.push({ id: row.id, author: row.authorId, rows: [row] });
  }
  return segments;
}

/** Place each rail group at its gap. When a group would run into the next
 * one, widen the earlier gap on the left so the next group can sit at its
 * own place instead of being pushed out of line. */
function place(
  segments: readonly Segment[],
  heightOf: (id: string) => number,
): Layout {
  const layout: Layout = {
    spacers: {},
    tops: {},
    anchors: {},
    heights: {},
    height: 0,
  };
  let y = 0;
  let previousBottom = Number.NEGATIVE_INFINITY;
  let previousGap: string | undefined;
  for (const item of segments) {
    if (item.kind === "human") {
      y += heightOf(item.id);
      continue;
    }
    const groupHeight = heightOf(item.id);
    let anchor = y + GAP_BASE / 2;
    let top = Math.max(0, anchor - FIRST_LINE);
    const needed = previousBottom + GROUP_MARGIN;
    if (top < needed) {
      const push = needed - top;
      if (previousGap) {
        layout.spacers[previousGap] = (layout.spacers[previousGap] ?? 0) + push;
        y += push;
        anchor += push;
      }
      top = needed;
    }
    layout.spacers[item.id] ??= 0;
    layout.tops[item.id] = top;
    layout.anchors[item.id] = anchor;
    layout.heights[item.id] = groupHeight;
    previousBottom = top + groupHeight;
    previousGap = item.id;
    y += GAP_BASE;
  }
  layout.height = Math.max(y, previousBottom + GROUP_MARGIN);
  return layout;
}

const sameLayout = (a: Layout, b: Layout) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Prototype: people's conversation on the left, agent messages in a rail
 * beside the gap each batch belongs in. */
export function SplitTimeline({
  channelId,
  extensions,
  scope,
  viewer,
  queries,
  window,
  onOpenLink,
  canOpenLink,
  openThreadRootId,
  onOpenThread,
  onOpenMediaReview,
  startsThreads = true,
}: ChannelTimelineProps) {
  const profiles = useRowProfiles(queries.profiles, window.rows);
  const agentPubkeys = useKnownAgentPubkeys(queries, profiles);
  const resolveName = useChannelIdentityNames(queries, channelId);
  const rows = useMemo(() => membershipRows(window.rows), [window.rows]);
  const isAgent = useCallback(
    (row: ChannelMessage) =>
      row.audience === "agents" ||
      !!row.agentEnvelope ||
      agentPubkeys.has(row.authorId),
    [agentPubkeys],
  );
  const segments = useMemo(() => segment(rows, isAgent), [rows, isAgent]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [detailsState] = useState(() => new Map<string, DetailsState>());
  const [layout, setLayout] = useState<Layout>(emptyLayout);
  const scroller = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [geometry, setGeometry] = useState({ left: 0, rail: 0, width: 0, top: 0 });

  const measure = useCallback(() => {
    const root = canvas.current;
    if (!root) return;
    const heights = new Map<string, number>();
    for (const element of root.querySelectorAll<HTMLElement>(
      "[data-split-measure]",
    ))
      heights.set(
        element.dataset.splitMeasure ?? "",
        element.getBoundingClientRect().height,
      );
    const next = place(segments, (id) => heights.get(id) ?? 0);
    setLayout((current) => (sameLayout(current, next) ? current : next));
    const leftColumn = root.querySelector<HTMLElement>("[data-split-left]");
    const railColumn = root.querySelector<HTMLElement>("[data-split-rail]");
    const box = root.getBoundingClientRect();
    if (leftColumn && railColumn) {
      const nextGeometry = {
        left: leftColumn.getBoundingClientRect().left - box.left,
        rail: railColumn.getBoundingClientRect().left - box.left,
        width: box.width,
        top: leftColumn.getBoundingClientRect().top - box.top,
      };
      setGeometry((current) =>
        current.left === nextGeometry.left &&
        current.rail === nextGeometry.rail &&
        current.width === nextGeometry.width &&
        current.top === nextGeometry.top
          ? current
          : nextGeometry,
      );
    }
  }, [segments]);

  useLayoutEffect(() => {
    measure();
    const root = canvas.current;
    if (!root) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(root);
    for (const element of root.querySelectorAll("[data-split-measure]"))
      observer.observe(element);
    return () => observer.disconnect();
  });

  // Follow the latest message while the reader is at the bottom.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && atBottom.current) element.scrollTop = element.scrollHeight;
  }, [layout, rows.length]);

  const toggle = (id: string) => {
    atBottom.current = false;
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const row = (message: TimelineRow, props: Record<string, unknown> = {}) => (
    <MessageRow
      session={queries}
      scope={scope}
      row={message}
      threadOpen={message.id === openThreadRootId}
      unread={queries.unread}
      extensions={extensions}
      profile={profiles.get(message.authorId)}
      participantProfiles={profiles}
      agentPubkeys={agentPubkeys}
      media={queries.media}
      onOpenLink={onOpenLink}
      canOpenLink={canOpenLink}
      onOpenThread={onOpenThread}
      startsThreads={startsThreads}
      {...(onOpenMediaReview ? { onOpenMediaReview } : {})}
      retry={queries.outbox?.retry}
      detailsState={detailsState}
      day={false}
      {...props}
    />
  );

  const humans = segments.filter((item) => item.kind === "human");
  let previousHuman: TimelineRow | undefined;
  let gapSincePrevious = false;

  const lines = segments.flatMap((item) => {
    if (item.kind !== "gap" || layout.tops[item.id] === undefined) return [];
    const top = (layout.tops[item.id] ?? 0) + geometry.top;
    const anchor = (layout.anchors[item.id] ?? 0) + geometry.top;
    const first = top + FIRST_LINE;
    const bottom = top + (layout.heights[item.id] ?? 0) - FIRST_LINE;
    const startX = geometry.left + 56;
    const railX = geometry.rail - 10;
    const bend = Math.min(48, (railX - startX) / 3);
    const visibleCount = item.batches.reduce(
      (count, batch) => count + visibleRows(batch, expanded).shown.length,
      0,
    );
    return [
      <circle
        key={`${item.id}:dot`}
        cx={startX}
        cy={anchor}
        r={2.5}
        className={styles.dot}
      />,
      <path
        key={`${item.id}:link`}
        d={`M ${startX} ${anchor} L ${railX - bend} ${anchor} C ${railX - bend / 3} ${anchor}, ${railX - bend / 3} ${first}, ${railX} ${first} L ${railX + 6} ${first}`}
        className={styles.link}
      />,
      ...(visibleCount > 1 || item.batches.length > 1
        ? [
            <path
              key={`${item.id}:group`}
              d={`M ${railX} ${first} L ${railX} ${Math.max(first, bottom)}`}
              className={styles.link}
            />,
          ]
        : []),
    ];
  });

  return (
    <MessageContextMenus>
      <section
        ref={scroller}
        data-message-scroller
        className={`${messageStyles.feed} ${styles.feed}`}
        data-channel-timeline={channelId}
        data-split-agent-rail=""
        tabIndex={0}
        aria-label="Channel message history"
        onScroll={(event) => {
          const element = event.currentTarget;
          atBottom.current =
            element.scrollHeight - element.scrollTop - element.clientHeight <
            80;
        }}
      >
        {window.hasMore && (
          <div className={styles.older}>
            <Button
              type="button"
              disabled={window.loadingOlder}
              onClick={() => queries.channels.loadOlder(channelId)}
            >
              {window.loadingOlder ? "Loading older…" : "Load older messages"}
            </Button>
          </div>
        )}
        <div
          ref={canvas}
          className={styles.canvas}
          style={{ minHeight: layout.height + 2 * geometry.top }}
          data-placed={layout.height > 0 || undefined}
        >
          <ol className={styles.people} data-split-left="">
            {segments.map((item) => {
              if (item.kind === "gap") {
                gapSincePrevious = true;
                return (
                  <li
                    key={item.id}
                    aria-hidden="true"
                    className={styles.gap}
                    style={{ height: GAP_BASE + (layout.spacers[item.id] ?? 0) }}
                  />
                );
              }
              const message = item.row;
              const previous = previousHuman;
              const stacked =
                !gapSincePrevious &&
                !!previous &&
                continuesMessageGroup(previous, message);
              const day =
                !previous ||
                calendarDay(previous.createdAt) !==
                  calendarDay(message.createdAt);
              const index = humans.indexOf(item);
              const next = humans[index + 1];
              const nextSegment = segments[segments.indexOf(item) + 1];
              const stackNext =
                !!next &&
                nextSegment?.kind === "human" &&
                continuesMessageGroup(message, next.row);
              previousHuman = message;
              gapSincePrevious = false;
              return (
                <li key={item.id} data-split-measure={item.id}>
                  {message.membership ? (
                    <MembershipRow
                      resolveName={resolveName}
                      names={queries.names}
                      row={message}
                      profiles={profiles}
                      viewer={viewer}
                      media={queries.media}
                      agentPubkeys={agentPubkeys}
                      day={day}
                      onOpenLink={(url) => onOpenLink(url)}
                      canOpenLink={canOpenLink}
                    />
                  ) : (
                    row(message, {
                      day,
                      stackPrevious: stacked,
                      stackNext,
                    })
                  )}
                </li>
              );
            })}
          </ol>
          <div className={styles.rail} data-split-rail="">
            {segments.map((item) =>
              item.kind === "gap" ? (
                <div
                  key={item.id}
                  className={styles.group}
                  data-split-measure={item.id}
                  data-split-group=""
                  style={{ top: layout.tops[item.id] ?? 0 }}
                >
                  {item.batches.map((batch) => {
                    const { shown, hidden } = visibleRows(batch, expanded);
                    return (
                      <div
                        key={batch.id}
                        className={styles.batch}
                        data-split-batch=""
                      >
                        {hidden > 0 && (
                          <button
                            type="button"
                            data-buzz-ui=""
                            className={styles.more}
                            onClick={() => toggle(batch.id)}
                          >
                            {hidden === 1
                              ? "Show 1 earlier update"
                              : `Show ${hidden} earlier updates`}
                          </button>
                        )}
                        {shown.map((message, index) => (
                          <Fragment key={message.id}>
                            {row(message, {
                              fullWidth: true,
                              stackPrevious:
                                index > 0 &&
                                continuesMessageGroup(
                                  shown[index - 1],
                                  message,
                                ),
                              stackNext:
                                index < shown.length - 1 &&
                                !!shown[index + 1] &&
                                continuesMessageGroup(
                                  message,
                                  shown[index + 1] as ChannelMessage,
                                ),
                            })}
                          </Fragment>
                        ))}
                        {expanded.has(batch.id) && (
                          <button
                            type="button"
                            data-buzz-ui=""
                            className={styles.more}
                            onClick={() => toggle(batch.id)}
                          >
                            Hide earlier updates
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : null,
            )}
          </div>
          <svg
            className={styles.lines}
            width={geometry.width}
            height={layout.height + 2 * geometry.top}
            aria-hidden="true"
          >
            {lines}
          </svg>
        </div>
      </section>
    </MessageContextMenus>
  );
}

/** A batch that ends in a details message shows only that message until
 * the reader asks for the updates before it. */
function visibleRows(batch: Batch, expanded: ReadonlySet<string>) {
  const last = batch.rows.at(-1);
  if (
    !last ||
    last.audience !== "details" ||
    batch.rows.length < 2 ||
    expanded.has(batch.id)
  )
    return { shown: batch.rows, hidden: 0 };
  return { shown: [last], hidden: batch.rows.length - 1 };
}
