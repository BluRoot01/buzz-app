import { compareMessages } from "../relay/message-order";
import type { ChannelMessage } from "../relay/contracts";
import { rowProfileIds } from "../relay/membership";
import {
  activityPresentation,
  type loadedHumanRequests,
  type ActivityPresentation,
} from "./activity-presentation";
import { relayedRuns, type RelayedRun } from "./activity-groups";
import {
  publicMessageNeighbor,
  continuesMessageGroup,
} from "./message-grouping";
import type { replyTree } from "./reply-tree";
import {
  computeOwnerSig,
  volatileThreadItem,
  type ThreadItemShape,
} from "./thread-height-estimator";

export type ThreadReplyItem = Omit<ThreadItemShape, "children"> & {
  id: string;
  unreadCount: number;
  sig: number;
  orphanNote: boolean;
  volatile: boolean;
  group: ActivityPresentation | RelayedRun | undefined;
  presentation: ReturnType<typeof activityPresentation>;
  requestRows: ReadonlyMap<string, ChannelMessage>;
  children: readonly ThreadReplyItem[];
};

/** Project the entire display order once. Grouping and day boundaries cannot
 * depend on which sibling happens to be the first row mounted this frame. */
export function threadReplyItems(options: {
  root: ChannelMessage | undefined;
  tree: ReturnType<typeof replyTree>;
  requests: ReturnType<typeof loadedHumanRequests>;
  seeking: boolean;
  ownerLabels: ReadonlyMap<string, string>;
  activity: Parameters<typeof activityPresentation>[1];
  agents: Parameters<typeof activityPresentation>[2];
  expanded: ReadonlySet<string>;
  expandedActivity: ReadonlySet<string>;
  boundary: string | null | undefined;
  liveNeighbor: string | undefined;
  name: (id: string) => string;
  unread: (id: string) => boolean;
}) {
  const { root, tree, expanded, boundary } = options;
  const ownerOf = new Map<string, string>();
  const displayed: string[] = [];
  let newest: ChannelMessage | undefined;
  function selectable(row: ChannelMessage) {
    if (row.membership) return;
    displayed.push(row.id);
    if (!newest || compareMessages(row, newest) > 0) newest = row;
  }
  if (root) selectable(root);
  let previous = root;
  let previousParent: string | undefined;
  let previousDay = root && new Date(root.createdAt * 1000).toDateString();
  function project(
    parent?: string,
    owner?: string,
    depth = 0,
  ): ThreadReplyItem[] {
    const siblings = tree.children.get(parent) ?? [];
    const requestRows = new Map(siblings.map((row) => [row.id, row]));
    if (!parent && root) requestRows.set(root.id, root);
    const presentation = activityPresentation(
      siblings,
      options.activity,
      options.agents,
      parent ?? root?.id,
      (failure) => !tree.children.get(failure.id)?.length,
      options.requests,
    );
    const groups = [
      ...presentation.groups,
      ...relayedRuns(siblings, boundary ?? undefined),
    ].filter((group) => group.ids.every((id) => !tree.children.has(id)));
    const grouped = new Map(
      groups.flatMap((group) => group.ids.map((id) => [id, group] as const)),
    );
    const items: ThreadReplyItem[] = [];
    for (const [index, row] of siblings.entries()) {
      const group = grouped.get(row.id);
      ownerOf.set(row.id, owner ?? group?.ids[0] ?? row.id);
      if (group && group.ids[0] !== row.id) continue;
      const history =
        group && ("relayed" in group ? group.relayed : group.history);
      const before =
        row.audience === "agents"
          ? previous
          : publicMessageNeighbor(siblings, index, -1);
      const next =
        row.audience === "agents"
          ? siblings[index + 1]
          : publicMessageNeighbor(siblings, index, 1);
      const continuation =
        !!previous &&
        previous !== root &&
        previousParent === parent &&
        continuesMessageGroup(before, row);
      const day = new Date(row.createdAt * 1000).toDateString();
      const startsDay = day !== previousDay;
      const replies = tree.children.get(row.id);
      previousDay = day;
      previous = replies?.length && !expanded.has(row.id) ? undefined : row;
      previousParent = parent;
      const openHistory = !!group?.ids.some((id) =>
        options.expandedActivity.has(id),
      );
      if (!group) selectable(row);
      else if (openHistory)
        for (const entry of history ?? []) selectable(entry);
      const children =
        replies && expanded.has(row.id)
          ? project(row.id, owner ?? row.id, depth + 1)
          : [];
      const shape = {
        row,
        depth,
        continuation,
        day: startsDay,
        children,
        history,
        openHistory,
        summary: !!replies?.length,
        unread:
          !parent &&
          (row.id === boundary || !!group?.ids.includes(boundary ?? "")),
        stackNext:
          presentation.bubbleAnchors.has(row.id) ||
          options.liveNeighbor === row.id ||
          (!!next && !replies?.length && continuesMessageGroup(row, next)),
      };
      const names = new Set((history ?? [row]).flatMap(rowProfileIds));
      for (const reply of replies ?? []) names.add(reply.authorId);
      const unreadCount =
        replies?.filter((reply) => options.unread(reply.id)).length ?? 0;
      const activity = presentation.byRow.get(row.id);
      for (const agent of presentation.representedAgents.get(row.id) ?? [])
        names.add(agent);
      const orphanNote = !!(
        !parent &&
        root &&
        !options.seeking &&
        row.replyParentId &&
        row.replyParentId !== root.id &&
        !requestRows.has(row.replyParentId)
      );
      const request = presentation.replyRequests.get(row.id);
      const stoppedRequest = request && requestRows.get(request);
      const sig = computeOwnerSig(
        shape,
        [
          replies?.length,
          unreadCount,
          activity,
          orphanNote,
          presentation.repliedAgents.get(row.id),
          stoppedRequest,
          !continuation && options.ownerLabels.get(row.authorId),
          ...[...names].map(options.name),
        ],
        children.map((child) => child.sig),
      );
      items.push({
        ...shape,
        id: row.id,
        unreadCount,
        orphanNote,
        sig,
        volatile:
          !!activity ||
          volatileThreadItem(shape) ||
          children.some((child) => child.volatile),
        group,
        requestRows,
        presentation,
      });
    }
    return items;
  }
  const items = project();
  for (const [child, parent] of tree.parents)
    if (!ownerOf.has(child)) ownerOf.set(child, ownerOf.get(parent) ?? parent);
  return { items, ownerOf, displayed, newest: newest?.id };
}
