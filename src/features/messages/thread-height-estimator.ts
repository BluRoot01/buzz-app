import type { ChannelMessage } from "../relay/contracts";

export type ThreadItemShape = Readonly<{
  row: ChannelMessage;
  continuation: boolean;
  stackNext: boolean;
  day: boolean;
  unread: boolean;
  summary: boolean;
  depth: number;
  /** A folded disclosure replaces the ordinary message. */
  history: readonly ChannelMessage[] | undefined;
  openHistory: boolean;
  children: readonly ThreadItemShape[];
}>;

function hash(source: string) {
  let value = 2166136261;
  for (let i = 0; i < source.length; i++)
    value = Math.imul(value ^ source.charCodeAt(i), 16777619);
  return value >>> 0;
}

function scan(row: ChannelMessage) {
  const lines = row.content
    .slice(0, 2048)
    .split("\n")
    .map((source) => ({
      source,
      text: source
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/\*\*|~~|`/g, ""),
    }));
  return {
    lines,
    tail: Math.max(0, row.content.length - 2048),
    revision: hash(
      JSON.stringify([
        row.id,
        row.editId,
        row.content,
        row.emoji,
        row.reactions,
        row.attachments,
        row.forward,
        row.delivery,
        row.diff,
        row.audience,
        row.notice,
        row.pluginRequest,
        row.mentionLabels,
        row.relayedFrom,
        row.membership,
        row.huddle,
      ]),
    ),
    // These presentations own local disclosure or asynchronously sized content.
    volatile: !!(
      row.relayedFrom?.verified ||
      row.huddle ||
      /^\s*(?:`{3,}|~{3,})mermaid\b/im.test(row.content) ||
      row.forward ||
      row.diff ||
      row.audience ||
      row.pluginRequest ||
      /https?:\/\//i.test(row.content) ||
      row.attachments.some(
        (a) =>
          a.kind === "file" ||
          ((a.kind === "image" || a.kind === "video") && !a.dimensions),
      )
    ),
    width: -1,
    review: false,
    body: 0,
  };
}

const scanned = new WeakMap<ChannelMessage, ReturnType<typeof scan>>();
function facts(row: ChannelMessage) {
  let entry = scanned.get(row);
  if (!entry) {
    entry = scan(row);
    scanned.set(row, entry);
  }
  return entry;
}

function bodyHeight(row: ChannelMessage, width: number, review: boolean) {
  const entry = facts(row);
  if (entry.width === width && entry.review === review) return entry.body;
  const columns = Math.max(1, (width - 32) / 6.84);
  let height = 0,
    code = false,
    codeLines = 0;
  for (const { source, text } of entry.lines) {
    if (/^\s*```/.test(source)) {
      if (code) height += Math.min(16.5, codeLines) * 16;
      else height += 26;
      code = !code;
      codeLines = 0;
    } else if (code)
      codeLines += Math.max(1, Math.ceil(source.length / columns));
    else if (!text.trim()) height += 10;
    else if (/^\s*\|/.test(text)) height += /^[\s|:-]+$/.test(text) ? 0 : 29;
    else height += Math.ceil(text.length / columns) * 21.5;
  }
  if (code) height += Math.min(16.5, codeLines) * 16;
  height = Math.max(21.5, height + Math.ceil(entry.tail / columns) * 21.5);
  for (let i = 0; i < row.attachments.length; ) {
    const first = row.attachments[i];
    const start = i++;
    if (!first) continue;
    if (first.kind === "audio" || first.kind === "file") {
      height += 48;
      continue;
    }
    while (i < row.attachments.length) {
      const next = row.attachments[i]?.kind;
      if (next !== "image" && next !== "video") break;
      if (!review && (next !== "image" || first.kind !== "image")) break;
      i++;
    }
    const count = i - start;
    if (count >= 4) {
      const tile = (Math.min(width, 360) - 16) / 2;
      height += Math.ceil((review ? 4 : count) / 2) * (tile + 8);
    } else {
      for (const attachment of row.attachments.slice(start, i)) {
        const dim = attachment.dimensions;
        const ratio = dim && dim.height > 0 ? dim.width / dim.height : 16 / 9;
        height +=
          8 + Math.min(352, Math.min(width, 512) / Math.max(0.01, ratio));
      }
    }
  }
  if (row.reactions.length)
    height +=
      28 *
      Math.ceil(row.reactions.length / Math.max(1, Math.floor(width / 48)));
  entry.width = width;
  entry.review = review;
  entry.body = height;
  return height;
}

export function estimateThreadItemHeight(
  item: ThreadItemShape,
  listWidth: number,
  review = false,
): number {
  const width = Math.max(48, listWidth - item.depth * 80 - 108);
  let height = item.history
    ? 28
    : bodyHeight(item.row, width, review) + (item.continuation ? 20 : 52);
  if (item.openHistory && item.history)
    for (const row of item.history)
      height += bodyHeight(row, width, review) + 20;
  if (item.stackNext) height -= 2;
  if (item.day) height += 52;
  if (item.unread) height += 24;
  if (item.summary && !item.children.length) height += 32;
  for (const child of item.children)
    height += estimateThreadItemHeight(child, listWidth, review);
  return height;
}

/** Names are the labels/qualifiers resolved by the same channel as the row. */
export function computeOwnerSig(
  item: ThreadItemShape,
  chrome: readonly unknown[],
  children: readonly number[],
) {
  return hash(
    JSON.stringify([
      facts(item.row).revision,
      item.continuation,
      item.stackNext,
      item.day,
      item.unread,
      item.summary,
      item.depth,
      item.openHistory,
      item.history?.map((row) => facts(row).revision),
      children,
      chrome,
    ]),
  );
}

export function volatileThreadItem(item: ThreadItemShape): boolean {
  return !!item.history || facts(item.row).volatile;
}
