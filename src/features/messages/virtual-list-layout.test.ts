import assert from "node:assert/strict";
import { expect, it } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import { loadedHumanRequests } from "./activity-presentation";
import { replyTree } from "./reply-tree";
import { threadReplyItems } from "./thread-reply-items";
import {
  estimateThreadItemHeight,
  volatileThreadItem,
  type ThreadItemShape,
} from "./thread-height-estimator";
import {
  VirtualListLayout,
  ThreadHeightCache,
  computeMountedIndices,
  type LayoutItem,
} from "./virtual-list-layout";

const item = (
  id: string,
  estimate = 30.5,
  sig = 0,
  volatile = false,
): LayoutItem => ({ id, estimate, sig, volatile });

it("matches a linear prefix and intersection oracle through mixed history and subpixel measurements", () => {
  let seed = 90219;
  const next = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
  const layout = new VirtualListLayout();
  const rows = Array.from({ length: 50 }, (_, i) => item(String(i)));
  const removed: string[] = [];
  const measured = new Map<string, number>();
  let serial = rows.length;
  for (let step = 0; step < 550; step++) {
    const index = next(rows.length);
    switch (step % 7) {
      case 0:
        rows.unshift(item(String(serial++)));
        break;
      case 1:
        rows.splice(index, 0, item(String(serial++)));
        break;
      case 2: {
        const [gone] = rows.splice(index, 1);
        assert.ok(gone);
        removed.push(gone.id);
        measured.delete(gone.id);
        break;
      }
      case 3: {
        const key = removed.pop();
        assert.ok(key);
        rows.splice(index, 0, item(key));
        break;
      }
      case 4:
        rows.splice(next(rows.length), 0, ...rows.splice(index, 1));
        break;
      default: {
        const row = rows[index];
        assert.ok(row);
        const id = row.id;
        const height =
          step % 7 === 5
            ? next(15000) / 64
            : (measured.get(id) ?? 30.5) + 0.125;
        measured.set(id, height);
        layout.measure(id, height);
      }
    }
    layout.update(490, rows);
    let total = 0;
    const boxes = rows.map((row) => {
      const start = total;
      total += measured.get(row.id) ?? row.estimate;
      return { start, end: total };
    });
    expect(layout.total).toBe(total);
    const box = boxes[index];
    assert.ok(box);
    const boundary = box.start;
    for (const [lo, hi] of [
      [boundary - 0.01, boundary],
      [boundary, boundary + 1],
      [-50, 0],
      [total, total + 1],
      [boundary, boundary],
      [next(total + 100) - 50, total / 2],
    ] as const) {
      const expected = boxes.flatMap((box, i) =>
        hi > lo && box.start < hi && box.end > lo ? [i] : [],
      );
      expect(
        computeMountedIndices(layout.getRangeForOffsets(lo, hi), []),
      ).toEqual(expected);
    }
  }
});

it("keeps live heights on rename, rejects stale seeds, and forgets deletions across widths", () => {
  const cache = new ThreadHeightCache().forThread({}, "thread");
  const layout = new VirtualListLayout(() => cache);
  const rows = [item("a"), item("b", 10, 0, true)];
  layout.update(490, rows);
  layout.measure("a", 30.5625);
  layout.measure("b", 204);
  layout.saveSettledWidth();
  expect(cache.read(490)?.has("b")).toBe(false);
  const reopen = new VirtualListLayout(() => cache);
  reopen.update(490, rows);
  expect(reopen.total).toBe(40.5625);
  reopen.update(490.01, rows);
  expect(reopen.total).toBe(40.5);
  reopen.update(490, [item("a", 31, 1)]);
  expect(reopen.total).toBe(31);
  layout.update(490, [item("a", 90, 1)]);
  expect(layout.total).toBe(30.5625);
  layout.measure("a", 30.6875);
  expect(layout.total).toBe(30.6875);
  layout.saveSettledWidth();
  layout.update(700, []);
  layout.update(490, rows);
  expect(layout.total).toBe(40.5);
});

it("bounds persisted measurements by session, thread, width and total entries", () => {
  const cache = new ThreadHeightCache(),
    session = {};
  const rows = Array.from({ length: 1050 }, (_, i) => item(String(i)));
  for (let i = 0; i < 9; i++) {
    const layout = new VirtualListLayout(() =>
      cache.forThread(session, String(i)),
    );
    for (const width of [420, 490, 580]) {
      layout.update(width, rows);
      for (const { id } of rows) layout.measure(id, 20);
      layout.saveSettledWidth();
    }
  }
  let total = 0;
  for (let i = 0; i < 9; i++) {
    const cacheFor = cache.forThread(session, String(i));
    expect(cacheFor.read(420)).toBeUndefined();
    for (const width of [490, 580]) {
      const count = cacheFor.read(width)?.size ?? 0;
      expect(count).toBeLessThanOrEqual(1000);
      if (!i) expect(cacheFor.read(width)).toBeUndefined();
      total += count;
    }
  }
  expect(total).toBe(2048);
  expect(cache.forThread({}, "8").read(580)).toBeUndefined();
});

it("retains measured disclosure heights at the same width, and only persists stable geometry", () => {
  const cache = new ThreadHeightCache().forThread({}, "thread");
  const layout = new VirtualListLayout(() => cache);
  layout.update(500, [item("fold", 20, 0, true), item("body", 40)]);
  layout.measure("fold", 780);
  layout.measure("body", 70);
  layout.update(500, [item("fold", 18, 1, true), item("body", 90)]);
  expect(layout.total).toBe(850);
  layout.saveSettledWidth();
  expect([...(cache.read(500)?.keys() ?? [])]).toEqual(["body"]);
  const other = new VirtualListLayout(() => cache);
  other.update(500, [item("body", 40)]);
  other.update(500, [], true);
  other.update(500, [item("body", 40)]);
  expect(other.total).toBe(70);
  layout.update(500, []);
  other.measure("body", 77);
  other.saveSettledWidth();
  expect(cache.read(500)?.has("body")).toBe(false);
});

it("invalidates same-width geometry across changes to the rendering environment", () => {
  const cache = new ThreadHeightCache(),
    session = {};
  const open = () =>
    new VirtualListLayout((env) => cache.forThread(session, "thread", env));
  const layout = open();
  layout.update(500, [item("a", 40)], false, "normal");
  layout.measure("a", 95);
  layout.saveSettledWidth();
  layout.update(500, [item("a", 30)], false, "compact");
  expect(layout.total).toBe(30);
  layout.measure("a", 62);
  layout.saveSettledWidth();
  const reopened = open();
  reopened.update(500, [item("a", 40)], false, "normal");
  expect(reopened.total).toBe(95);
  reopened.update(500, [item("a", 30)], false, "compact");
  expect(reopened.total).toBe(62);
});

const row: ChannelMessage = {
  id: "row",
  authorId: "a",
  channelId: "c",
  createdAt: 1,
  content: "text",
  attachments: [],
  reactions: [],
  mentions: [],
  participants: [],
  replyCount: 0,
};

it("estimates expanded branches without their folded summary and galleries by visible square tracks", () => {
  const item: ThreadItemShape = {
    row,
    continuation: false,
    stackNext: false,
    day: false,
    unread: false,
    summary: false,
    depth: 0,
    history: undefined,
    openHistory: false,
    children: [],
  };
  const height = (shape: ThreadItemShape) =>
    estimateThreadItemHeight(shape, 580);
  const expanded = { ...item, children: [item] };
  expect(height({ ...expanded, summary: true })).toBe(height(expanded));
  const gallery = (count: number) => ({
    ...item,
    row: {
      ...row,
      attachments: Array.from({ length: count }, (_, i) => ({
        url: `image-${i}`,
        kind: "image" as const,
        dimensions: { width: 800, height: 80 },
      })),
    },
  });
  expect(height(gallery(5))).toBe(height(gallery(6)));
  expect(height(gallery(5))).toBeGreaterThan(height(gallery(4)));
  expect(estimateThreadItemHeight(gallery(6), 580, true)).toBe(
    height(gallery(4)),
  );
  expect(volatileThreadItem(item)).toBe(false);
  for (const content of [
    { ...row, relayedFrom: { agent: "agent", verified: true } },
    { ...row, huddle: { room: "room", state: "started" as const } },
    { ...row, content: "```mermaid\ngraph TD\n```" },
  ])
    expect(volatileThreadItem({ ...item, row: content })).toBe(true);
});

it("reuses a saved row only while its orphan note, agent byline and request context still match", () => {
  const root = { ...row, id: "root" };
  const question = {
    ...row,
    id: "question",
    replyParentId: "missing",
    threadRootId: root.id,
  };
  const answer = {
    ...row,
    id: "answer",
    authorId: "agent",
    threadRootId: root.id,
  };
  const agents = new Set([answer.authorId]);
  function items(replies: ChannelMessage[], seeking = false, label = "Owner") {
    return threadReplyItems({
      root,
      tree: replyTree(replies, root.id),
      requests: loadedHumanRequests([root, ...replies], agents),
      seeking,
      ownerLabels: new Map([[answer.authorId, label]]),
      activity: undefined,
      agents,
      expanded: new Set(),
      expandedActivity: new Set(),
      boundary: null,
      liveNeighbor: undefined,
      name: (id) => id,
      unread: () => false,
    }).items.map((item) => ({ ...item, estimate: 40 }));
  }
  const cache = new ThreadHeightCache().forThread({}, root.id);
  const open = (items: LayoutItem[]) => {
    const layout = new VirtualListLayout(() => cache);
    layout.update(500, items);
    return layout;
  };
  const replies = [question, answer];
  const initial = open(items(replies));
  initial.measure(question.id, 90);
  initial.measure(answer.id, 80);
  initial.saveSettledWidth();
  expect(open(items(replies)).total).toBe(170);
  expect(open(items(replies, true)).start(1)).toBe(40);
  expect(open(items(replies, false, "A much longer owner name")).total).toBe(
    130,
  );
  expect(
    open(items([{ ...question, content: "Updated request" }, answer])).total,
  ).toBe(80);
  expect(open(items([question])).total).toBe(40);
});
