import assert from "node:assert/strict";
import { expect, it } from "vitest";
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
const none = new Set<string>();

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
    layout.update(490, rows, none);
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
  layout.update(490, rows, none);
  layout.measure("a", 30.5625);
  layout.measure("b", 204);
  layout.saveSettledWidth();
  expect(cache.read(490)?.has("b")).toBe(false);
  const reopen = new VirtualListLayout(() => cache);
  reopen.update(490, rows, none);
  expect(reopen.total).toBe(40.5625);
  reopen.update(490.01, rows, none);
  expect(reopen.total).toBe(40.5);
  reopen.update(490, [item("a", 31, 1)], none);
  expect(reopen.total).toBe(31);
  layout.update(490, [item("a", 90, 1)], new Set(["a"]));
  expect(layout.total).toBe(30.5625);
  layout.measure("a", 30.6875);
  expect(layout.total).toBe(30.6875);
  layout.saveSettledWidth();
  layout.update(700, [], none);
  layout.update(490, rows, none);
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
      layout.update(width, rows, none);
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
