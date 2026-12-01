import {
  captureLandmark,
  findLandmark,
  landmarkOffset,
  scrollCover,
  type Landmark,
} from "./message-landmark";
import {
  ownerElement,
  watchThreadMotion,
  watchThreadPins,
} from "./thread-browser-state";
import { correctScrollTop } from "./scroll-correction";
import {
  computeMountedIndices,
  type VirtualListLayout,
  type LayoutItem,
} from "./virtual-list-layout";

export type ThreadScrollMode =
  | "positioning"
  | "following"
  | "reading"
  | "jumping";
export type ThreadLayoutModel = {
  atWidth(width: number): readonly LayoutItem[];
  ownerOf: ReadonlyMap<string, string>;
};
type Frame = {
  rows: { id: string; index: number; top: number }[];
  height: number;
  mode: ThreadScrollMode;
  shift: number;
  showJump: boolean;
};
const empty: Frame = {
  rows: [],
  height: 0,
  mode: "positioning",
  shift: 0,
  showJump: false,
};
const quietMs = 150;
const lookahead = 96;
const identity = (commit: () => void) => commit();

export class ThreadScrollController {
  mode: ThreadScrollMode = "positioning";
  activeInput = false;
  intentGen = 0;
  scrollShift = 0;
  visible = false;
  private frame = empty;
  private listeners = new Set<() => void>();
  private pane: HTMLElement | undefined;
  private list?: HTMLElement;
  private tail?: HTMLElement;
  private observer?: ResizeObserver;
  private delivering = false;
  private browserPins?: ReturnType<typeof watchThreadPins>;
  private motion?: ReturnType<typeof watchThreadMotion>;
  private nodes = new Map<string, HTMLElement>();
  private removed = new Set<string>();
  private model?: ThreadLayoutModel;
  private applied?: ThreadLayoutModel;
  private pins: readonly string[] = [];
  private ledger = { expected: 0, maxScroll: 0 };
  private anchor: Landmark | undefined;
  private origin = 0;
  private tailHeight = 0;
  private upward = 0;
  private widthSince = 0;
  private widthTimer = 0;
  private transition: string | undefined;
  private runwayLength: number | undefined;
  private wasActive = false;

  constructor(
    private layout: VirtualListLayout,
    private beforePaint = identity,
    private deferScrollCorrection = true,
  ) {}

  getSnapshot = () => this.frame;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  get following() {
    return this.mode === "following";
  }
  get place() {
    return this.anchor?.messagePlace ?? this.anchor;
  }

  attach(
    pane: HTMLElement,
    list: HTMLElement,
    header: HTMLElement,
    tail: HTMLElement,
  ) {
    this.pane = pane;
    this.list = list;
    this.tail = tail;
    const events = new AbortController();
    const signal = events.signal;
    pane.addEventListener("scroll", this.onScroll, { signal, passive: true });
    this.browserPins = watchThreadPins(
      pane,
      list,
      () => this.publish(),
      signal,
    );
    this.motion = watchThreadMotion(
      pane,
      this.input,
      () => {
        this.activeInput = false;
        this.upward = 0;
        this.flushShift();
        if (this.mode === "jumping" || this.following) this.followLatest();
        else this.publish();
      },
      signal,
    );
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver((entries) => {
        this.delivering = true;
        try {
          this.beforePaint(() => this.reconcile(entries));
        } finally {
          this.delivering = false;
        }
      });
      for (const el of [
        pane,
        header,
        tail,
        pane.querySelector("[data-thread-end]"),
      ])
        if (el) this.observer.observe(el, { box: "border-box" });
    }
    return () => {
      if (this.visible && performance.now() - this.widthSince >= quietMs)
        this.layout.saveSettledWidth();
      events.abort();
      this.observer?.disconnect();
      window.clearTimeout(this.widthTimer);
      this.nodes.clear();
      this.removed.clear();
      this.activeInput = false;
      this.pane = undefined;
    };
  }

  /** React has committed the current tree. Reacquire nested rows by message
   * identity, including an orphan that just moved underneath its parent. */
  commit(model: ThreadLayoutModel, pins: readonly string[], active: boolean) {
    this.model = model;
    this.pins = pins;
    const reshown = active && !this.wasActive;
    this.wasActive = active;
    const mounted = new Map<string, HTMLElement>();
    const added = new Map<string, HTMLElement>();
    for (const node of this.list?.children ?? []) {
      if (!(node instanceof HTMLElement) || node.dataset.owner === undefined)
        continue;
      mounted.set(node.dataset.owner, node);
      if (this.nodes.get(node.dataset.owner) !== node) {
        added.set(node.dataset.owner, node);
        this.observer?.observe(node, { box: "border-box" });
      }
    }
    for (const [id, node] of this.nodes)
      if (mounted.get(id) !== node) {
        this.observer?.unobserve(node);
        this.removed.add(id);
      }
    this.nodes = mounted;
    // A flushSync mount during observer delivery registers its new nodes here.
    // Their first border boxes arrive in the next delivery before paint.
    if (!this.delivering || model !== this.applied || reshown)
      this.reconcile(undefined, reshown, added);
  }

  private max() {
    return this.pane
      ? Math.max(0, this.pane.scrollHeight - this.pane.clientHeight)
      : 0;
  }
  private legal() {
    return Math.max(0, Math.min(this.max(), this.pane?.scrollTop ?? 0));
  }
  private shown() {
    return !!(this.pane?.clientWidth && this.pane.clientHeight);
  }

  /** All programmatic movement of this scroller, including canceling a native
   * smooth animation. Record what the platform actually accepted. */
  private writeScroll(
    kind: "correct" | "instant" | "smooth" | "cancel",
    target: number,
  ) {
    const el = this.pane;
    if (!el || !this.shown()) return;
    const maxScroll = this.max();
    const next = Math.min(maxScroll, Math.max(0, Math.round(target)));
    if (kind === "cancel" || next !== Math.round(this.legal())) {
      if (kind === "correct") correctScrollTop(el, next - el.scrollTop);
      else
        el.scrollTo({
          top: next,
          behavior: kind === "smooth" ? "smooth" : "instant",
        });
    }
    this.ledger = { expected: this.legal(), maxScroll };
  }

  private classify(reshown = false) {
    const maxScroll = this.max(),
      top = this.legal();
    // Account for an implicit clamp before an asynchronous scroll event (the
    // range can already have grown again by the time that event is delivered).
    const expected =
      maxScroll < this.ledger.maxScroll
        ? Math.min(this.ledger.expected, maxScroll)
        : this.ledger.expected;
    const delta = top - expected;
    this.ledger = { expected: top, maxScroll };
    if (!delta || reshown || this.mode === "positioning") return 0;
    this.motion?.();
    if (this.mode === "jumping" && delta > 0) return 0;
    this.readerMovement(delta, maxScroll - top);
    return delta;
  }

  private readerMovement(delta: number, remaining: number) {
    this.beginInput();
    if (delta < 0) {
      this.upward -= delta;
      if (this.upward > 2) this.mode = "reading";
    } else if (remaining <= 2) {
      this.mode = "following";
      this.upward = 0;
    }
  }

  private capture(preferred?: HTMLElement, line = false) {
    if (this.pane && this.visible)
      this.anchor = captureLandmark(this.pane, preferred, line);
  }

  private reconcile(
    entries?: readonly ResizeObserverEntry[],
    reshown = false,
    added?: ReadonlyMap<string, HTMLElement>,
  ) {
    const el = this.pane,
      list = this.list,
      model = this.model;
    if (!el || !list || !model) return;
    const wasVisible = this.visible;
    this.visible = this.shown();
    if (!this.visible) return;
    const movement = this.classify(reshown || !wasVisible);
    // An input offset can reach the DOM just before a batched resize, with
    // its scroll event still queued. Preserve both the movement and the reflow.
    if (movement && this.anchor) this.anchor.top -= movement;
    const top = this.legal();
    const width = list.getBoundingClientRect().width || list.clientWidth;
    const changed = model !== this.applied || width !== this.layout.width;
    const oldOrigin = this.origin;
    const first = this.layout.getRangeForOffsets(
      top - oldOrigin + this.scrollShift,
      Infinity,
    ).start;
    const firstId = this.layout.key(first);
    const oldStart = this.layout.start(first);
    this.origin =
      list.getBoundingClientRect().top -
      el.getBoundingClientRect().top +
      el.scrollTop;
    for (const id of this.removed) this.layout.unmount(id);
    this.removed.clear();
    if (changed) {
      if (width !== this.layout.width) {
        if (this.layout.width && performance.now() - this.widthSince >= quietMs)
          this.layout.saveSettledWidth();
        this.widthSince = performance.now();
        window.clearTimeout(this.widthTimer);
        this.widthTimer = window.setTimeout(() => {
          if (this.shown()) this.layout.saveSettledWidth();
        }, quietMs);
      }
      this.layout.update(
        width,
        model.atWidth(width),
        new Set(this.nodes.keys()),
      );
      this.applied = model;
      this.transition = this.anchor && model.ownerOf.get(this.anchor.id);
    }
    if (entries && !changed) {
      for (const entry of entries) {
        const node = entry.target;
        if (
          !(node instanceof HTMLElement) ||
          node.dataset.owner === undefined ||
          this.nodes.get(node.dataset.owner) !== node
        )
          continue;
        this.layout.measure(
          node.dataset.owner,
          entry.borderBoxSize?.[0]?.blockSize ??
            node.getBoundingClientRect().height,
        );
      }
    } else if (changed || !wasVisible) {
      for (const [id, node] of this.nodes)
        this.layout.measure(id, node.getBoundingClientRect().height);
    } else {
      for (const [id, node] of added ?? [])
        this.layout.measure(id, node.getBoundingClientRect().height);
    }
    const tailHeight = this.tail?.getBoundingClientRect().height ?? 0;
    const anchor = this.anchor,
      row = anchor && findLandmark(el, anchor);
    if (
      anchor?.line &&
      this.following &&
      tailHeight > this.tailHeight &&
      this.max() - top > 2
    )
      this.mode = "reading";
    this.tailHeight = tailHeight;

    // Measure the nested landmark in the committed formatting context. Move
    // the boxes before reading it, but retain the absolute offset from before
    // the list height changes (a shrink may clamp it synchronously).
    this.positionRows();
    let target = top;
    if (this.mode === "reading") {
      if (row && anchor) {
        const h = row.getBoundingClientRect().height;
        const saved =
          !movement && h > 0 && anchor.top + h <= 0 ? 0 : anchor.top;
        target = this.legal() + landmarkOffset(el, row, anchor.line) - saved;
      } else if (
        firstId &&
        (changed || entries) &&
        top + el.clientHeight >= oldOrigin
      ) {
        const index = this.layout.indexOf(
          model.ownerOf.get(firstId) ?? firstId,
        );
        if (index !== undefined)
          target +=
            this.layout.start(index) - oldStart + this.origin - oldOrigin;
      }
    }
    if (
      this.mode === "reading" &&
      this.deferScrollCorrection &&
      this.activeInput &&
      (ownerElement(row ?? null) || (!row && firstId))
    ) {
      this.scrollShift += target - top;
      target = top;
    }
    if (this.nearShiftEdge() || (this.scrollShift && this.mode !== "reading")) {
      target += this.scrollShift;
      this.scrollShift = 0;
    }
    this.applyHeight();
    if (this.following && !this.upward) target = this.max();
    if (this.mode !== "jumping" && this.mode !== "positioning")
      this.writeScroll("correct", target);
    if (movement) this.capture();
    else if (row && anchor) this.capture(row, anchor.line);
    else if (!anchor || !model.ownerOf.has(anchor.id)) this.capture();
    this.publish(!wasVisible);
    this.transition = undefined;
  }

  private positionRows() {
    for (const [id, node] of this.nodes) {
      const index = this.layout.indexOf(id);
      if (index === undefined) continue;
      const top = `${this.layout.start(index) - this.scrollShift}px`;
      if (node.style.top !== top) node.style.top = top;
    }
  }
  private applyHeight() {
    this.positionRows();
    const height = `${this.layout.total - this.scrollShift}px`;
    if (this.list && this.list.style.height !== height)
      this.list.style.height = height;
  }
  private nearShiftEdge() {
    return (
      this.scrollShift !== 0 &&
      this.legal() - this.origin <= Math.abs(this.scrollShift) + lookahead
    );
  }
  private flushShift() {
    if (!this.scrollShift || !this.visible) return;
    const absolute = this.legal() + this.scrollShift;
    this.scrollShift = 0;
    this.applyHeight();
    this.writeScroll("correct", absolute);
  }

  private onScroll = () => {
    if (!this.shown()) return;
    const movement = this.classify();
    if (this.nearShiftEdge()) this.flushShift();
    if (movement) this.capture();
    this.publish();
  };

  private beginInput() {
    if (this.mode === "jumping") {
      this.writeScroll("cancel", this.legal());
      this.mode = "reading";
      this.runwayLength = undefined;
    }
    if (this.mode === "positioning") this.mode = "reading";
    if (!this.activeInput) {
      this.intentGen++;
      this.motion?.();
      this.upward = 0;
    }
    this.activeInput = true;
  }
  input = () => {
    if (!this.visible) return;
    this.beginInput();
    this.publish();
  };
  holdFirstReply() {
    if (
      this.mode !== "reading" ||
      this.anchor?.line ||
      !this.pane ||
      !this.list
    )
      return;
    // Paging while the root is visible should keep the first readable reply,
    // which can lose its byline or move under a late-arriving parent.
    if (this.anchor && this.model?.ownerOf.has(this.anchor.id)) return;
    const top = this.pane.getBoundingClientRect().top;
    const row = [
      ...this.list.querySelectorAll<HTMLElement>("[data-message-id]"),
    ].find((node) => node.getBoundingClientRect().bottom > top);
    if (row) this.capture(row);
  }

  read = () => {
    this.mode = "reading";
    this.anchor = undefined;
    this.capture();
    this.publish();
  };
  followLatest = () => {
    this.mode = "following";
    this.anchor = undefined;
    this.runwayLength = undefined;
    this.upward = 0;
    this.flushShift();
    this.writeScroll("correct", this.max());
    this.capture();
    this.publish();
  };

  placeRow(row: HTMLElement, savedTop: number, line = false) {
    this.mode = "reading";
    this.flushShift();
    const h = row.getBoundingClientRect().height;
    const shown = h && savedTop + h <= 0 ? 0 : savedTop;
    if (!this.pane) return;
    const target = this.legal() + landmarkOffset(this.pane, row, line) - shown;
    this.writeScroll("correct", target);
    if (line && target >= this.max() - 0.5) this.mode = "following";
    this.capture(row, line);
    this.publish();
  }
  reveal = (row: HTMLElement) => {
    if (!this.pane) return;
    const inset = landmarkOffset(row, row, false);
    this.placeRow(row, scrollCover(this.pane, row) + inset);
  };
  placeUnread(row: HTMLElement) {
    if (this.pane) this.placeRow(row, scrollCover(this.pane, row), true);
  }
  nearest = (row: HTMLElement) => {
    const pane = this.pane;
    if (!pane) return;
    const rect = row.getBoundingClientRect(),
      port = pane.getBoundingClientRect();
    const above = rect.top - port.top - scrollCover(pane, row),
      below = rect.bottom - port.bottom;
    const drift =
      above < 0 && below < 0
        ? Math.max(above, below)
        : above > 0 && below > 0
          ? Math.min(above, below)
          : 0;
    // Arrow-key selection scrolls a focused message through this gateway.
    // Its readback is an echo, so record the reader's direction here.
    const before = this.legal();
    this.writeScroll("correct", before + drift);
    const delta = this.legal() - before;
    if (delta && row.contains(document.activeElement))
      this.readerMovement(delta, this.max() - this.legal());
    this.capture(row.closest("[data-message-id]") ?? undefined);
    this.publish();
  };
  jumpToLatest = () => {
    const el = this.pane;
    if (!el || !this.shown()) return;
    el.focus({ preventScroll: true });
    this.flushShift();
    this.mode = "jumping";
    this.anchor = undefined;
    const reduced = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    this.runwayLength = reduced ? 0 : 1.5 * el.clientHeight;
    this.beforePaint(() => this.publish());
    // Measuring the destination can change the end during the synchronous mount.
    const landing = this.max() - this.runwayLength;
    if (reduced || landing > this.legal()) this.writeScroll("instant", landing);
    if (reduced) {
      this.followLatest();
      return;
    }
    this.writeScroll("smooth", this.max());
    this.motion?.();
  };

  private publish(force = false) {
    if (!this.pane || !this.visible) return;
    const vh = this.pane.clientHeight,
      buffer = Math.min(1200, Math.max(800, vh));
    const start = this.legal() - this.origin + this.scrollShift;
    const range = this.layout.getRangeForOffsets(
      start - buffer,
      start + vh + buffer,
    );
    const pins = this.browserPins?.(this.layout) ?? new Set<number>();
    for (const id of [...this.pins, this.transition]) {
      const i =
        id === undefined
          ? undefined
          : this.layout.indexOf(this.model?.ownerOf.get(id) ?? id);
      if (i !== undefined) pins.add(i);
    }
    if (this.runwayLength !== undefined) {
      const landing = this.layout.getRangeForOffsets(
        this.max() - this.runwayLength - this.origin - buffer,
        this.max() - this.origin + vh + buffer,
      );
      for (let i = landing.start; i < landing.end; i++) pins.add(i);
    }
    const rows = computeMountedIndices(range, pins).flatMap((index) => {
      const id = this.layout.key(index);
      return id === undefined
        ? []
        : [{ id, index, top: this.layout.start(index) - this.scrollShift }];
    });
    const height = this.layout.total - this.scrollShift;
    const showJump =
      this.mode !== "jumping" &&
      this.mode !== "positioning" &&
      this.max() - this.legal() >= 80;
    const old = this.frame;
    if (
      !force &&
      old.mode === this.mode &&
      old.shift === this.scrollShift &&
      old.showJump === showJump &&
      old.height === height &&
      old.rows.length === rows.length &&
      rows.every(
        (row, i) =>
          row.id === old.rows[i]?.id &&
          row.index === old.rows[i]?.index &&
          row.top === old.rows[i]?.top,
      )
    )
      return;
    this.frame = {
      rows,
      height,
      shift: this.scrollShift,
      mode: this.mode,
      showJump,
    };
    for (const listener of this.listeners) listener();
  }
}
