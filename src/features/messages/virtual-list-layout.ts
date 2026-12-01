/** All offsets are raw CSS pixels. Ranges are half open, including the index range. */
export type IndexRange = Readonly<{ start: number; end: number }>;
export type LayoutItem = Readonly<{
  id: string;
  sig: number;
  volatile: boolean;
  estimate: number;
}>;
type Height = {
  id: string;
  index: number;
  estimate: number;
  height: number;
  measured: boolean;
  sig: number;
  volatile: boolean;
};
type Seeds = Map<string, Pick<Height, "height" | "sig">>;
type Widths = Map<number, Seeds>;

function evictOldest<K, V>(map: Map<K, V>) {
  const first = map.keys().next();
  if (!first.done) map.delete(first.value);
}

/** Measurements belong to one session, thread and exact list width. */
export class ThreadHeightCache {
  private sessions = new WeakMap<object, Map<string, Widths>>();

  forThread(session: object, id: string) {
    const threads = this.sessions.get(session) ?? new Map<string, Widths>();
    this.sessions.set(session, threads);
    return {
      read: (width: number) => threads.get(id)?.get(width),
      forget: (key: string) => {
        for (const seeds of threads.get(id)?.values() ?? []) seeds.delete(key);
      },
      save: (width: number, entries: ReadonlyMap<string, Height>) => {
        if (width <= 0) return;
        const widths = threads.get(id) ?? new Map<number, Seeds>();
        const seeds: Seeds = widths.get(width) ?? new Map();
        for (const [key, entry] of entries) {
          if (entry.volatile || seeds.get(key)?.sig !== entry.sig)
            seeds.delete(key);
          if (!entry.measured || entry.volatile) continue;
          seeds.delete(key);
          seeds.set(key, { height: entry.height, sig: entry.sig });
        }
        while (seeds.size > 1000) evictOldest(seeds);
        widths.delete(width);
        widths.set(width, seeds);
        if (widths.size > 2) evictOldest(widths);
        threads.delete(id);
        threads.set(id, widths);
        if (threads.size > 8) evictOldest(threads);
        const buckets = [...threads.values()].flatMap((w) => [...w.values()]);
        let total = buckets.reduce((n, bucket) => n + bucket.size, 0);
        for (const bucket of buckets) {
          while (total > 2048 && bucket.size) {
            evictOldest(bucket);
            total--;
          }
        }
      },
    };
  }
}

export class VirtualListLayout {
  private entries = new Map<string, Height>();
  private order: Height[] = [];
  private offsets = new Float64Array(1);
  private dirtyFrom = 0;
  width = 0;

  constructor(
    private getCache?: () =>
      | ReturnType<ThreadHeightCache["forThread"]>
      | undefined,
  ) {}

  update(
    width: number,
    items: readonly LayoutItem[],
    mounted: ReadonlySet<string>,
  ) {
    const sameWidth = this.width === width;
    const cache = this.getCache?.();
    const seeds = cache?.read(width);
    const entries = new Map<string, Height>();
    for (const [i, item] of items.entries()) {
      const { id, sig, volatile } = item;
      const old = sameWidth ? this.entries.get(id) : undefined;
      const seed = !volatile && seeds?.get(id);
      const keep =
        old &&
        (mounted.has(id) || (!volatile && old.measured && old.sig === sig));
      const height = keep
        ? old.height
        : seed && seed.sig === sig
          ? seed.height
          : item.estimate;
      if (this.order[i]?.id !== id || old?.height !== height)
        this.dirtyFrom = Math.min(this.dirtyFrom, i);
      entries.set(id, {
        id,
        index: i,
        estimate: item.estimate,
        sig,
        height,
        measured: !!keep && old.measured && old.sig === sig,
        volatile,
      });
    }
    for (const key of this.entries.keys()) {
      if (entries.has(key)) continue;
      cache?.forget(key);
    }
    if (items.length + 1 > this.offsets.length) {
      const next = new Float64Array(
        Math.max(items.length + 1, this.offsets.length * 2),
      );
      next.set(this.offsets);
      this.offsets = next;
    }
    this.entries = entries;
    this.order = [...entries.values()];
    this.dirtyFrom = Math.min(this.dirtyFrom, items.length);
    this.width = width;
  }

  saveSettledWidth() {
    this.getCache?.()?.save(this.width, this.entries);
  }

  measure(id: string, height: number) {
    const entry = this.entries.get(id);
    if (!entry || height < 0 || !Number.isFinite(height)) return;
    entry.measured = true;
    if (height === entry.height) return;
    entry.height = height;
    this.dirtyFrom = Math.min(this.dirtyFrom, entry.index);
  }

  unmount(id: string) {
    const entry = this.entries.get(id);
    if (entry?.volatile) {
      this.measure(id, entry.estimate);
      entry.measured = false;
    }
  }

  indexOf(id: string) {
    return this.entries.get(id)?.index;
  }
  key(index: number) {
    return this.order[index]?.id;
  }
  get count() {
    return this.order.length;
  }

  start(index: number): number {
    let sum = this.offsets[this.dirtyFrom] ?? 0;
    for (let i = this.dirtyFrom; i < this.count; i++) {
      sum += this.order[i]?.height ?? 0;
      this.offsets[i + 1] = sum;
    }
    this.dirtyFrom = this.count;
    return this.offsets[index] ?? sum;
  }

  get total() {
    return this.start(this.count);
  }

  getRangeForOffsets(startPx: number, endPx: number): IndexRange {
    // First owner ending after start, then first owner starting at or after end.
    this.start(0);
    const search = (past: (i: number) => boolean) => {
      let lo = 0,
        hi = this.count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (past(mid)) hi = mid;
        else lo = mid + 1;
      }
      return lo;
    };
    const start = search((i) => (this.offsets[i + 1] ?? 0) > startPx);
    const end =
      endPx > startPx ? search((i) => (this.offsets[i] ?? 0) >= endPx) : start;
    return { start, end: Math.max(start, end) };
  }
}

export function computeMountedIndices(
  range: IndexRange,
  pinnedIndices: Iterable<number>,
) {
  const indices = new Set(pinnedIndices);
  for (let i = range.start; i < range.end; i++) indices.add(i);
  return [...indices].sort((a, b) => a - b);
}
