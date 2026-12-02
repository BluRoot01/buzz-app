import {
  captureLandmark,
  findLandmark,
  landmarkOffset,
  messageElement,
  intersectsViewport,
  scrollCover,
  type Landmark,
} from "./message-landmark";
import {
  ownerElement,
  watchThreadMotion,
  watchThreadPins,
} from "./thread-browser-state";
import { watchThreadMeasurements } from "./thread-measurements";
import { correctScrollTop } from "./scroll-correction";
import {
  computeMountedIndices,
  type VirtualListLayout,
  type LayoutItem,
} from "./virtual-list-layout";

import {
  nearShiftEdge,
  solveScrollTransition,
  type ThreadScrollMode,
} from "./solve-scroll-transition";
export type ThreadLayoutModel = {
  atWidth(width: number): readonly LayoutItem[];
  ownerOf: ReadonlyMap<string, string>;
  envKey?: string;
  deferScrollCorrection?: boolean;
  preserveMissing?: boolean;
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
  private measurements?: ReturnType<typeof watchThreadMeasurements>;
  private browserPins?: ReturnType<typeof watchThreadPins>;
  private motion?: ReturnType<typeof watchThreadMotion>;
  private nodes = new Map<string, HTMLElement>();
  private model?: ThreadLayoutModel;
  private applied?: ThreadLayoutModel;
  private pins: readonly string[] = [];
  private ledger = { physical: 0, maxScroll: 0 };
  private anchor: Landmark | undefined;
  private origin = 0;
  private tailHeight = 0;
  private upward = 0;
  private widthSince = 0;
  private widthTimer = 0;
  private transition: string | undefined;
  private holdingTransition = false;
  private sent: string | undefined;
  private runwayLength: number | undefined;
  private wasActive = false;
  private hadLayout = false;

  constructor(
    private layout: VirtualListLayout,
    private beforePaint = identity,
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
  get naturalScrollTop() {
    return this.legal() + this.scrollShift;
  }
  get naturalMaxScroll() {
    return this.max() + this.scrollShift;
  }
  get place() {
    const place = this.anchor?.messagePlace ?? this.anchor;
    const pane = this.pane;
    if (!pane || !this.wasActive || !this.shown()) return place;
    const row =
      place &&
      (place.owner ? this.ownerNode(place.id) : messageElement(pane, place.id));
    if (
      this.ledger.physical !== pane.scrollTop ||
      !row ||
      !intersectsViewport(pane, row)
    )
      return this.readingLandmark(pane);
    return place;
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
      (generation) => {
        if (generation !== this.intentGen) return;
        this.activeInput = false;
        this.upward = 0;
        this.flushShift();
        if (this.mode === "jumping") this.followLatest();
        else this.reconcile();
      },
      signal,
    );
    this.measurements = watchThreadMeasurements(
      pane,
      list,
      header,
      tail,
      this.nodes,
      (entries) => this.beforePaint(() => this.reconcile(entries)),
      signal,
    );
    if (this.model) this.commit(this.model, this.pins, this.wasActive);
    return () => {
      if (this.layout.width > 0) this.layout.saveSettledWidth();
      this.intentGen++;
      events.abort();
      window.clearTimeout(this.widthTimer);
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
    const added = this.measurements?.sync();
    if (
      !this.measurements?.delivering ||
      model !== this.applied ||
      reshown ||
      added?.size
    )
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
    const el = this.pane;
    if (!el) return false;
    if (el.clientWidth && el.clientHeight) {
      this.hadLayout = true;
      return true;
    }
    return (
      !this.hadLayout &&
      !document.documentElement.clientWidth &&
      !el.closest("[hidden]")
    );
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
    this.ledger = { physical: el.scrollTop, maxScroll };
  }

  private classify(reshown = false) {
    const maxScroll = this.max();
    const physical = this.pane?.scrollTop ?? 0;
    const top = this.legal();
    // Compare both physical samples in today's legal range. scrollHeight rounds
    // to an integer even when the platform clamps scrollTop at a fractional end.
    const expected = Math.max(0, Math.min(maxScroll, this.ledger.physical));
    const clamped =
      maxScroll < this.ledger.maxScroll &&
      this.ledger.physical >= maxScroll &&
      Math.abs(physical - maxScroll) <= 0.5;
    const delta = clamped ? 0 : top - expected;
    this.ledger = { physical, maxScroll };
    if (!delta || reshown || this.mode === "positioning") return 0;
    this.motion?.(this.intentGen);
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
    if (
      !this.pane ||
      !this.visible ||
      this.mode === "positioning" ||
      this.mode === "jumping"
    )
      return;
    this.anchor = preferred
      ? captureLandmark(this.pane, preferred, line)
      : this.readingLandmark(this.pane);
  }

  private landmarkElement(pane: HTMLElement, anchor: Landmark) {
    return anchor.owner
      ? this.nodes.get(anchor.id)
      : findLandmark(pane, anchor);
  }

  private readingLandmark(pane: HTMLElement): Landmark | undefined {
    const visible = captureLandmark(pane);
    if (visible) return visible;
    // A thumb drag can outrun React. Keep the destination owner's offset until
    // its committed subtree supplies the actual intersecting message.
    const offset = this.naturalScrollTop - this.origin;
    const i = this.layout.getRangeForOffsets(
      offset,
      offset + pane.clientHeight,
    ).start;
    const id = this.layout.key(i);
    if (id && offset + pane.clientHeight > 0)
      return {
        id,
        top: this.layout.start(i) - offset,
        owner: true,
        line: false,
      };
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
    if (!this.visible) {
      if (wasVisible && this.layout.width > 0) this.layout.saveSettledWidth();
      return;
    }
    if (reshown && wasVisible && el.scrollTop !== this.ledger.physical) {
      this.activeInput = false;
      this.writeScroll(
        this.mode === "reading" ? "correct" : "instant",
        this.ledger.physical,
      );
    }
    const wasFollowing = this.following;
    const movement = this.classify(reshown || !wasVisible);
    if (movement && this.anchor) {
      if (wasFollowing) this.capture();
      else {
        this.anchor.top -= movement;
        // A wheel or thumb can move the viewport before its scroll event. A
        // commit between them must anchor the destination, even if only the old
        // window has mounted so far.
        const row = this.landmarkElement(el, this.anchor);
        if (!row || !intersectsViewport(el, row)) this.capture();
      }
    }
    const geometry = this.ingestMeasurements(
      el,
      list,
      model,
      !wasVisible,
      entries,
      added,
    );
    const solution = solveScrollTransition(geometry);
    this.applyScrollAndPublish(solution, geometry.row, movement, !wasVisible);
  }

  private ingestMeasurements(
    el: HTMLElement,
    list: HTMLElement,
    model: ThreadLayoutModel,
    revealed: boolean,
    entries?: readonly ResizeObserverEntry[],
    added?: ReadonlyMap<string, HTMLElement>,
  ) {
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
        model.preserveMissing,
        model.envKey,
      );
      this.applied = model;
      this.transition = this.anchor && model.ownerOf.get(this.anchor.id);
    }
    this.measurements?.ingest(this.layout, changed || revealed, entries, added);
    const tailHeight = this.tail?.getBoundingClientRect().height ?? 0;
    const tailGrew = tailHeight > this.tailHeight;
    this.tailHeight = tailHeight;
    const anchor = this.anchor;
    const row = anchor && this.landmarkElement(el, anchor);
    const deferCorrection =
      !anchor?.line &&
      model.deferScrollCorrection !== false &&
      !!(ownerElement(row ?? null) || (!row && firstId));
    // During a gesture the solve can offset a shrinking list with a shift.
    // Keep the old extent until then, so an intermediate height cannot clamp it.
    this.positionRows();
    if (!deferCorrection || !this.activeInput || this.mode !== "reading")
      this.applyHeight();
    const physicalReadback = el.scrollTop;
    let desiredLandmark = top;
    let unread: Parameters<typeof solveScrollTransition>[0]["unread"];
    if (anchor && row) {
      const at = landmarkOffset(el, row, anchor.line || !!anchor.owner);
      const h = row.getBoundingClientRect().height;
      const desiredTop =
        h > 0 && anchor.top + h <= 0 && !anchor.owner ? 0 : anchor.top;
      desiredLandmark = physicalReadback + at - desiredTop;
      if (anchor.line) {
        const cover = scrollCover(el, row);
        let measuredToEnd = physicalReadback + at - cover >= this.max() - 0.5;
        for (
          let i = this.layout.indexOf(anchor.id) ?? this.layout.count;
          measuredToEnd && i < this.layout.count;
          i++
        )
          measuredToEnd = this.nodes.has(this.layout.key(i) ?? "");
        unread = {
          top: at,
          cover,
          measuredToEnd,
          tailGrew,
          viewport: el.clientHeight,
        };
      }
    } else if (firstId && top + el.clientHeight >= oldOrigin) {
      const index = this.layout.indexOf(model.ownerOf.get(firstId) ?? firstId);
      if (index !== undefined)
        desiredLandmark +=
          this.layout.start(index) - oldStart + this.origin - oldOrigin;
    }
    return {
      row,
      mode: this.mode,
      physicalReadback,
      legalMax: this.max(),
      extentChange:
        this.layout.total -
        this.scrollShift -
        (parseFloat(list.style.height) || 0),
      scrollShift: this.scrollShift,
      origin: this.origin,
      total: this.layout.total,
      activeInput: this.activeInput,
      deferCorrection,
      upward: this.upward,
      desiredLandmark,
      unread,
    };
  }

  private applyScrollAndPublish(
    solution: ReturnType<typeof solveScrollTransition>,
    row: HTMLElement | null | undefined,
    movement: number,
    revealed: boolean,
  ) {
    this.mode = solution.mode;
    if (this.scrollShift !== solution.shift) {
      this.scrollShift = solution.shift;
      this.positionRows();
    }
    this.applyHeight();
    const { target } = solution;
    if (this.mode === "following" || this.mode === "reading")
      this.writeScroll(this.following ? "instant" : "correct", target);
    else this.ledger.maxScroll = this.max();
    const anchor = this.anchor;
    const owner = anchor && this.model?.ownerOf.get(anchor.id);
    if (movement || !anchor || (anchor.owner && row)) this.capture();
    else if (anchor.line && this.following && row && this.pane) {
      if (
        landmarkOffset(this.pane, row, true) <
        scrollCover(this.pane, row) - 0.5
      )
        this.capture();
      else this.capture(row, true);
    } else if (row && !anchor.line && (target < 0 || target > this.max()))
      this.capture(row, anchor.line);
    else if (!row && (this.following || !owner || this.nodes.has(owner)))
      this.capture();
    if (this.sent && this.pane) {
      const sent = this.sent;
      const reply = messageElement(this.pane, sent);
      if (reply) {
        const port = this.pane.getBoundingClientRect(),
          box = reply.getBoundingClientRect(),
          coverTop = port.top + scrollCover(this.pane, reply);
        const clipped =
          (box.top < coverTop && box.bottom < port.bottom) ||
          (box.top > coverTop && box.bottom > port.bottom);
        if (clipped) this.alignNearest(reply);
        const after = reply.getBoundingClientRect();
        this.sent =
          after.bottom > coverTop && after.top < port.bottom ? undefined : sent;
      }
    }
    this.publish(revealed);
    if (!this.holdingTransition) this.transition = undefined;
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
    const height = `${this.layout.total - this.scrollShift}px`;
    if (this.list && this.list.style.height !== height)
      this.list.style.height = height;
  }
  private nearShiftEdge() {
    return nearShiftEdge(
      this.scrollShift,
      this.legal(),
      this.origin,
      this.layout.total,
    );
  }
  private flushShift() {
    if (!this.scrollShift || !this.visible) return;
    const absolute = this.legal() + this.scrollShift;
    this.scrollShift = 0;
    this.positionRows();
    this.applyHeight();
    this.writeScroll("correct", absolute);
    if (absolute < 0 || absolute > this.max()) this.capture();
  }

  private onScroll = () => {
    if (!this.shown()) return;
    const movement = this.classify();
    if (!this.activeInput || this.mode !== "reading" || this.nearShiftEdge())
      this.flushShift();
    if (movement) this.capture();
    this.publish();
  };

  private beginInput() {
    if (this.mode === "jumping") {
      this.writeScroll("cancel", this.legal());
      this.mode = "reading";
      this.runwayLength = undefined;
      this.capture();
    }
    if (this.mode === "positioning") this.mode = "reading";
    if (!this.activeInput) {
      this.intentGen++;
      this.motion?.(this.intentGen);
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
      (this.mode !== "reading" && this.max() > 2) ||
      this.anchor?.line ||
      !this.pane ||
      !this.list
    )
      return;
    // Paging while the root is visible should keep the first readable reply,
    // which can lose its byline or move under a late-arriving parent.
    if (
      this.mode === "reading" &&
      this.anchor &&
      this.model?.ownerOf.has(this.anchor.id)
    )
      return;
    const pane = this.pane;
    const row = [
      ...this.list.querySelectorAll<HTMLElement>("[data-message-id]"),
    ].find(
      (node) => !node.closest("[hidden]") && intersectsViewport(pane, node),
    );
    if (row) {
      this.mode = "reading";
      this.capture(row);
    }
  }

  private navigate(mode: ThreadScrollMode) {
    this.intentGen++;
    if (this.mode === "jumping") this.writeScroll("cancel", this.legal());
    this.flushShift();
    this.mode = mode;
    this.activeInput = false;
    this.upward = 0;
    this.runwayLength = undefined;
    this.sent = undefined;
    this.anchor = undefined;
    this.ledger = {
      physical: this.pane?.scrollTop ?? 0,
      maxScroll: this.max(),
    };
  }

  read = () => {
    this.navigate("reading");
    this.capture();
    this.publish();
  };
  followLatest = () => {
    this.navigate("following");
    this.writeScroll("instant", this.max());
    this.capture();
    this.publish();
  };
  placeRow(row: HTMLElement, savedTop: number, line = false) {
    if (!this.pane) return;
    this.navigate("reading");
    const h = row.getBoundingClientRect().height;
    const shown = h && savedTop + h <= 0 ? 0 : savedTop;
    const target =
      this.pane.scrollTop +
      landmarkOffset(this.pane, row, line || row.dataset.owner !== undefined) -
      shown;
    this.writeScroll("instant", target);
    this.capture(row, line);
    if (this.anchor) {
      if (line) this.anchor.top = shown;
      else if (target >= 0 && target <= this.max())
        this.anchor.top += this.legal() - target;
    }
    this.publish();
    if (line) {
      const intent = this.intentGen;
      requestAnimationFrame(() => {
        if (intent === this.intentGen) this.reconcile();
      });
    }
  }
  reveal = (row: HTMLElement) => {
    if (!this.pane) return;
    const inset = landmarkOffset(row, row, false);
    this.placeRow(row, scrollCover(this.pane, row) + inset);
  };
  placeUnread(row: HTMLElement) {
    if (this.pane) this.placeRow(row, scrollCover(this.pane, row), true);
  }
  revealSent(id: string) {
    this.sent = id;
    this.reconcile();
  }
  nearest = (row: HTMLElement) => {
    this.alignNearest(row);
    this.publish();
  };
  private alignNearest(row: HTMLElement) {
    const pane = this.pane;
    if (!pane) return;
    this.navigate(this.following ? "following" : "reading");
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
    this.writeScroll("instant", before + drift);
    const delta = this.legal() - before;
    if (delta && row.contains(document.activeElement))
      this.readerMovement(delta, this.max() - this.legal());
    if (delta && this.max() - this.legal() > 2) this.mode = "reading";
    this.capture();
  }
  jumpToLatest = () => {
    const el = this.pane;
    if (!el || !this.shown()) return;
    el.focus({ preventScroll: true });
    this.navigate("jumping");
    const intent = this.intentGen;
    const reduced = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    this.runwayLength = reduced ? 0 : 1.5 * el.clientHeight;
    this.beforePaint(() => this.publish());
    // Measuring the destination can change the end during the synchronous mount.
    if (reduced) return this.followLatest();
    const run = () => {
      if (this.intentGen !== intent || this.mode !== "jumping") return;
      const landing = this.max() - (this.runwayLength ?? 0);
      if (landing > this.legal()) this.writeScroll("instant", landing);
      this.writeScroll("smooth", this.max());
      this.motion?.(intent);
    };
    if (this.max() - this.runwayLength > this.legal())
      requestAnimationFrame(run);
    else run();
  };

  ownerNode(id: string) {
    return this.nodes.get(this.model?.ownerOf.get(id) ?? id);
  }

  mountMessage = (id: string) => {
    if (!this.pane) return;
    const owner = this.model?.ownerOf.get(id);
    if (owner && !this.nodes.has(owner)) {
      this.transition = owner;
      this.holdingTransition = true;
      try {
        this.beforePaint(() => this.publish());
      } finally {
        this.holdingTransition = false;
      }
    }
    return findLandmark(this.pane, { id, top: 0, line: false });
  };

  private publish(force = false) {
    if (!this.pane || !this.visible) return;
    const vh = this.pane.clientHeight,
      buffer = Math.min(1200, Math.max(800, vh));
    const start = this.legal() - this.origin + this.scrollShift;
    const landingFloor =
      this.mode === "jumping" &&
      this.runwayLength !== undefined &&
      this.legal() >= this.max() - this.runwayLength - 1
        ? this.max() - this.runwayLength - this.origin - 160
        : -Infinity;
    const range =
      this.mode === "positioning" && this.pane.hasAttribute("data-positioning")
        ? { start: 0, end: 0 }
        : this.layout.getRangeForOffsets(
            Math.max(start - buffer, landingFloor),
            start + vh + buffer,
          );
    const pins = this.browserPins?.(this.layout) ?? new Set<number>();
    for (const id of [...this.pins, this.sent, this.transition]) {
      const i =
        id === undefined
          ? undefined
          : this.layout.indexOf(this.model?.ownerOf.get(id) ?? id);
      if (i !== undefined) pins.add(i);
    }
    if (this.runwayLength !== undefined) {
      const landing = this.layout.getRangeForOffsets(
        this.max() - this.runwayLength - this.origin - 160,
        Infinity,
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
    this.pane.dataset.scrollMode = this.mode;
    this.pane.dataset.scrollShift = String(this.scrollShift);
    this.pane.dataset.mountedTopLevel = String(rows.length);
    for (const listener of this.listeners) listener();
  }
}
