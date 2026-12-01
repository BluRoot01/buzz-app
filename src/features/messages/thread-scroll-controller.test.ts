// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { solveScrollTransition } from "./solve-scroll-transition";
import { ThreadScrollController } from "./thread-scroll-controller";
import { ThreadHeightCache, VirtualListLayout } from "./virtual-list-layout";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The fake browser owns legal offsets and border boxes. Row content moves
 * with its actual inline top, so missing or double corrections are visible. */
function fixture(
  options: {
    positioningPins?: string[];
    deferScrollCorrection?: boolean;
    layout?: VirtualListLayout;
  } = {},
) {
  let viewport = 500,
    width = 500,
    tailHeight = 0,
    top = 0,
    reduced = false;
  const pane = document.createElement("section"),
    list = document.createElement("ol");
  const header = document.createElement("header"),
    tail = document.createElement("footer");
  document.body.append(pane);
  pane.append(header, list, tail);
  const height = () => 100 + (parseFloat(list.style.height) || 0) + tailHeight;
  Object.defineProperties(pane, {
    clientHeight: { get: () => viewport },
    clientWidth: { get: () => width },
    scrollHeight: { get: () => Math.round(height()) },
    scrollTop: {
      get: () => (top = Math.max(0, Math.min(top, height() - viewport))),
      set: (value) => {
        top = Math.max(0, Math.min(value, height() - viewport));
      },
    },
  });
  list.getBoundingClientRect = () =>
    new DOMRect(
      0,
      100 - pane.scrollTop,
      width,
      parseFloat(list.style.height) || 0,
    );
  pane.getBoundingClientRect = () => new DOMRect(0, 0, width, viewport);
  tail.getBoundingClientRect = () => new DOMRect(0, 0, width, tailHeight);
  let deliver: (entries: Partial<ResizeObserverEntry>[]) => void = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: typeof deliver) {
        deliver = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  const controller = new ThreadScrollController(
    options.layout ?? new VirtualListLayout(),
  );
  const detach = controller.attach(pane, list, header, tail);
  const sizes = new Map<string, number>();
  const add = (id: string, before: Element | null = null) => {
    const li = document.createElement("li"),
      message = document.createElement("article");
    li.dataset.owner = id;
    message.dataset.messageId = id;
    message.textContent = id;
    li.append(message);
    list.insertBefore(li, before);
    sizes.set(id, 40);
    li.getBoundingClientRect = () =>
      new DOMRect(
        0,
        100 + (parseFloat(li.style.top) || 0) - pane.scrollTop,
        width,
        sizes.get(id),
      );
    message.getBoundingClientRect = li.getBoundingClientRect;
    return li;
  };
  const nodes = Array.from({ length: 180 }, (_, i) => add(String(i)));
  const node = (i: number) => {
    const el = nodes[i];
    if (!el) throw new Error(`Missing fixture row ${i}`);
    return el;
  };
  const ids = nodes.map((_, i) => String(i));
  const makeModel = () => ({
    atWidth: () =>
      ids.map((id) => ({ id, estimate: 40, volatile: false, sig: 0 })),
    ownerOf: new Map(ids.map((id) => [id, id])),
    deferScrollCorrection: options.deferScrollCorrection ?? true,
  });
  let model = makeModel();
  const commit = (active = true) =>
    controller.commit(model, options.positioningPins ?? [], active);
  const resize = (i: number, value: number) => {
    sizes.set(String(i), value);
    deliver([
      {
        target: node(i),
        borderBoxSize: [{ blockSize: value, inlineSize: width }],
      },
    ]);
  };
  const scroll = (to: number) => {
    pane.scrollTop = to;
    pane.dispatchEvent(new Event("scroll"));
  };
  const scrolls: {
    top: number;
    behavior: ScrollBehavior | undefined;
    mounted: string[];
  }[] = [];
  pane.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
    if (!options || typeof options === "number" || options.top === undefined)
      return;
    scrolls.push({
      top: options.top,
      behavior: options.behavior,
      mounted: controller.getSnapshot().rows.map((r) => r.id),
    });
    if (options.behavior !== "smooth") pane.scrollTop = options.top;
  });
  if (options.positioningPins) pane.setAttribute("data-positioning", "");
  commit();
  if (!options.positioningPins) controller.followLatest();
  scrolls.length = 0;
  return {
    pane,
    list,
    header,
    footer: tail,
    node,
    controller,
    resize,
    scroll,
    scrolls,
    commit,
    detach,
    mountOnly: (...indices: number[]) => {
      list.replaceChildren(...indices.map(node));
      commit();
    },
    prepend: (size = 40) => {
      ids.unshift("older");
      add("older", list.firstElementChild);
      sizes.set("older", size);
      model = makeModel();
      commit();
    },
    tail: (n: number) => {
      tailHeight = n;
      deliver([{ target: tail }]);
    },
    hide: (w: number, h: number) => {
      width = w;
      viewport = h;
      deliver([{ target: pane }]);
    },
    reduced: () => {
      reduced = true;
    },
    max: () => height() - viewport,
  };
}

it("keeps small upward nudges following, then recognizes cumulative reader movement and downward arrival", () => {
  const h = fixture();
  h.scroll(h.max() - 1);
  h.scroll(h.max() - 2);
  h.tail(60);
  expect(h.controller.mode).toBe("following");
  expect(h.max() - h.pane.scrollTop).toBe(62);
  vi.advanceTimersByTime(220);
  expect(h.max() - h.pane.scrollTop).toBe(0);
  h.scroll(h.max() - 2);
  h.scroll(h.max() - 3);
  expect(h.controller.mode).toBe("reading");
  h.scroll(h.max() - 2);
  expect(h.controller.mode).toBe("following");
  h.detach();
});

it("keeps the reader's intent when a shrink clamps the viewport and the range regrows before scroll delivery", () => {
  const h = fixture();
  h.tail(100);
  h.scroll(h.max() - 98);
  h.tail(0);
  expect(h.pane.scrollTop).toBe(h.max());
  const clamped = h.pane.scrollTop;
  h.tail(1000);
  h.pane.dispatchEvent(new Event("scroll"));
  expect(h.controller.mode).toBe("reading");
  expect(h.pane.scrollTop).toBe(clamped);
  h.detach();
});

it.each([35, -25])(
  "flushes signed shift %i before it reaches the interactive header",
  (delta) => {
    const h = fixture();
    h.scroll(2000);
    h.resize(0, 40 + delta);
    expect(h.controller.scrollShift).toBe(delta);
    h.scroll(100 + Math.max(0, -delta) + 95);
    expect(h.controller.scrollShift).toBe(0);
    expect(h.pane.scrollTop).toBe(100 + Math.max(0, -delta) + 95 + delta);
    h.scroll(180);
    h.resize(0, 40);
    expect(h.controller.scrollShift).toBe(0);
    h.detach();
  },
);

it("admits prepends immediately, preserving a nested content landmark through the quiet period", () => {
  const h = fixture();
  h.scroll(2100);
  const child = h.node(50).firstElementChild as HTMLElement;
  child.dataset.messageId = "nested";
  const base = child.getBoundingClientRect;
  let inset = 12;
  child.getBoundingClientRect = () =>
    new DOMRect(0, base().top + inset, 500, 20);
  h.controller.placeRow(child, 12);
  h.pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
  h.prepend();
  // A native scroll offset can precede its asynchronous event. The resize
  // must account for that input and the change inside the nested owner.
  h.pane.scrollTop += 2;
  inset = 6;
  h.resize(50, 34);
  expect(h.controller.scrollShift).toBe(34);
  expect(child.getBoundingClientRect().top).toBe(10);
  h.pane.dispatchEvent(new Event("scrollend"));
  vi.advanceTimersByTime(145);
  expect(h.controller.scrollShift).toBe(34);
  vi.advanceTimersByTime(65);
  expect(h.controller.scrollShift).toBe(0);
  expect(h.pane.scrollTop).toBe(2136);
  expect(child.getBoundingClientRect().top).toBe(10);
  h.detach();
});

it("holds a shift while a pointer is pressed and waits for a stationary offset on consecutive frames", () => {
  const h = fixture();
  h.scroll(1000);
  h.pane.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 4 }));
  h.prepend();
  vi.advanceTimersByTime(800);
  expect(h.controller.scrollShift).toBe(40);
  window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 4 }));
  vi.advanceTimersToNextFrame();
  h.pane.scrollTop -= 1;
  vi.advanceTimersToNextFrame();
  expect(h.controller.scrollShift).toBe(40);
  vi.advanceTimersByTime(200);
  expect(h.controller.scrollShift).toBe(0);
  h.detach();
});

it("settles sustained wheel noise at a stationary boundary after the watchdog", () => {
  const h = fixture();
  const wheel = () =>
    h.pane.dispatchEvent(new WheelEvent("wheel", { deltaY: 80 }));
  wheel();
  for (let t = 0; t < 480; t += 80) {
    vi.advanceTimersByTime(80);
    wheel();
  }
  expect(h.controller.activeInput).toBe(true);
  vi.advanceTimersByTime(60);
  expect(h.controller.activeInput).toBe(false);
  h.detach();
});

it("preserves a fitting unread divider when late setup expands the fixed tail", () => {
  const h = fixture();
  const line = h.node(175).firstElementChild as HTMLElement;
  line.setAttribute("data-new-messages-boundary", "");
  h.controller.placeUnread(line);
  expect(h.controller.mode).toBe("reading");
  vi.advanceTimersToNextFrame();
  expect(h.controller.mode).toBe("following");
  h.pane.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1 }));
  window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
  vi.advanceTimersByTime(220);
  const before = line.getBoundingClientRect().top;
  h.tail(360);
  expect(h.controller.mode).toBe("reading");
  expect(line.getBoundingClientRect().top).toBe(before);
  h.detach();
});

it("settles a deferred shrink at the absolute target captured before the native clamp", () => {
  const h = fixture();
  h.scroll(h.max() - 4);
  const before = h.pane.scrollTop;
  h.resize(0, 8);
  expect(h.controller.scrollShift).toBe(-32);
  vi.advanceTimersByTime(220);
  expect(h.pane.scrollTop).toBe(before - 32);
  h.detach();
});

it("mounts the landing runway before teleport, animates the final 1.5 viewports, and cancels on input", () => {
  const h = fixture();
  h.scroll(250);
  // The destination measures taller than its seed as soon as it mounts.
  const stop = h.controller.subscribe(() => {
    if (h.controller.mode === "jumping") {
      stop();
      h.resize(174, 200);
    }
  });
  h.controller.jumpToLatest();
  expect(h.scrolls).toHaveLength(0);
  vi.advanceTimersToNextFrame();
  expect(h.scrolls.map((s) => [s.behavior, s.top])).toEqual([
    ["instant", h.max() - 750],
    ["smooth", h.max()],
  ]);
  expect(h.scrolls[0]?.mounted).toEqual(expect.arrayContaining(["179", "150"]));
  h.scroll(h.max() - 340);
  h.pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
  vi.advanceTimersByTime(500);
  expect(h.pane.scrollTop).toBe(h.max() - 340);
  expect(h.controller.mode).toBe("reading");
  h.reduced();
  h.controller.jumpToLatest();
  expect(h.scrolls.at(-1)?.behavior).toBe("instant");
  expect(h.pane.scrollTop).toBe(h.max());
  expect(h.controller.mode).toBe("following");
  h.detach();
});

it("freezes the last mounted window and its sizes while either viewport dimension is zero", () => {
  const cache = new ThreadHeightCache().forThread({}, "thread");
  const h = fixture({ layout: new VirtualListLayout(() => cache) });
  h.scroll(1200);
  const before = h.controller.getSnapshot();
  for (const [w, v] of [
    [0, 500],
    [500, 0],
  ] as const) {
    h.hide(w, v);
    h.resize(5, 0);
    expect(h.controller.getSnapshot()).toBe(before);
  }
  expect(cache.read(500)?.get("5")?.height).toBe(40);
  h.resize(5, 145);
  h.hide(500, 500);
  vi.advanceTimersByTime(240);
  expect(h.controller.getSnapshot().height).toBe(before.height + 105);
  h.resize(5, 151);
  h.detach();
  expect(cache.read(500)?.get("5")?.height).toBe(151);
});

it("adds focus, all playing media, and the contiguous native selection to the buffered window", () => {
  const h = fixture();
  h.scroll(5700);
  const button = document.createElement("button");
  h.node(7).append(button);
  button.focus();
  const players = [11, 24].map((index, i) => {
    const player = document.createElement(i ? "video" : "audio");
    Object.defineProperty(player, "paused", { value: false });
    h.node(index).append(player);
    player.dispatchEvent(new Event("play"));
    return player;
  });
  const range = document.createRange();
  range.setStartBefore(h.node(50));
  range.setEndAfter(h.node(58).children[0] ?? h.node(58));
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  const mounted = () =>
    h.controller
      .getSnapshot()
      .rows.map((r) => Number(r.id))
      .filter((i) => i < 100);
  expect(mounted()).toEqual([7, 11, 24, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
  players[0]?.dispatchEvent(new Event("emptied"));
  document.getSelection()?.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  expect(mounted()).toEqual([7, 24]);
  h.detach();
});

it("holds the dragged-to owner across a sparse mount, then records the visible nested reply", () => {
  const h = fixture();
  h.mountOnly(0, 1, 169, 170, 171);
  h.scroll(4104);
  expect(h.controller.place).toMatchObject({ id: "100", top: -4 });
  const nested = h.node(100).firstElementChild as HTMLElement;
  nested.dataset.messageId = 'message"]';
  h.mountOnly(0, 100, 101, 170);
  expect(h.controller.place).toMatchObject({ id: 'message"]', top: -4 });
  // Back can precede delivery of the reflow that moved the old landmark away.
  const bounds = nested.getBoundingClientRect;
  nested.getBoundingClientRect = () => new DOMRect(0, -5100, 100, 40);
  expect(h.controller.place?.id).toBe("101");
  nested.getBoundingClientRect = bounds;
  nested.hidden = true;
  h.mountOnly(0, 100, 170);
  h.scroll(4105);
  expect(h.controller.place).toMatchObject({ id: "100", top: -5 });
  h.detach();
});

it("keeps a wheel destination when a range commit precedes the native scroll event", () => {
  const h = fixture();
  h.mountOnly(0, 1, 2);
  h.controller.placeRow(h.node(0).firstElementChild as HTMLElement, 0);
  h.pane.scrollTop = 4104;
  h.pane.dispatchEvent(new WheelEvent("wheel", { deltaY: 4004 }));
  h.commit();
  h.mountOnly(0, 100, 101);
  h.pane.dispatchEvent(new Event("scroll"));
  expect(h.pane.scrollTop).toBe(4104);
  expect(h.controller.place).toMatchObject({ id: "100", top: -4 });
  h.detach();
});

it("compares physical readbacks when the rounded maximum grows one pixel after a shrink clamp", () => {
  const h = fixture();
  h.tail(100);
  h.scroll(6802);
  h.tail(0.25);
  expect(h.pane.scrollTop).toBe(6800.25);
  h.tail(1.25);
  h.pane.dispatchEvent(new Event("scroll"));
  expect(h.controller.mode).toBe("reading");
  h.scroll(6801);
  expect(h.controller.mode).toBe("following");
  h.detach();
});

it("accumulates forty quarter-pixel upstream resizes at idle", () => {
  const h = fixture();
  h.scroll(2100);
  vi.advanceTimersByTime(220);
  for (let i = 1; i <= 40; i++) h.resize(0, 40 + i / 4);
  expect(h.pane.scrollTop).toBe(2110);
  expect(h.node(50).getBoundingClientRect().top).toBe(0);
  h.detach();
});

it("defers a 2500px prepend until the physical header edge and pages against the natural offset", () => {
  const h = fixture();
  h.scroll(1500);
  h.prepend(2500);
  expect(h.controller.scrollShift).toBe(2500);
  expect(h.controller.naturalScrollTop).toBe(4000);
  expect(h.controller.naturalMaxScroll).toBe(9300);
  h.scroll(197);
  expect(h.controller.scrollShift).toBe(2500);
  h.scroll(195);
  expect(h.controller.scrollShift).toBe(0);
  expect(h.pane.scrollTop).toBe(2695);
  h.detach();
});

it("releases a hidden reader's settled shift on reveal", () => {
  const h = fixture();
  h.scroll(1500);
  h.prepend();
  h.hide(500, 0);
  vi.advanceTimersByTime(240);
  h.hide(500, 500);
  expect(h.pane.scrollTop).toBe(1540);
  expect(h.controller.scrollShift).toBe(0);
  h.detach();
});

it("keeps following when typing appears long after the opening divider scrolled away", () => {
  const h = fixture();
  const line = h.node(175).firstElementChild as HTMLElement;
  line.setAttribute("data-new-messages-boundary", "");
  h.controller.placeUnread(line);
  vi.advanceTimersToNextFrame();
  h.resize(179, 1040);
  expect(line.getBoundingClientRect().bottom).toBeLessThan(0);
  h.tail(180);
  expect(h.controller.following).toBe(true);
  expect(h.pane.scrollTop).toBe(h.max());
  h.detach();
});

it.each(["blur", "contextmenu", "dragstart", "pointermove", "secondary"])(
  "settles after a lost pointer (%s)",
  (event) => {
    const h = fixture();
    h.scroll(1500);
    h.pane.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: event === "secondary" ? 2 : 0,
        pointerId: 3,
      }),
    );
    h.prepend();
    if (event !== "secondary")
      window.dispatchEvent(new PointerEvent(event, { buttons: 0 }));
    vi.advanceTimersByTime(240);
    expect(h.controller.scrollShift).toBe(0);
    h.detach();
  },
);

it.each(["header", "tail"])(
  "does not pin the entire list when a %s selection just touches its boundary",
  (side) => {
    const h = fixture();
    const outside = side === "header" ? h.header : h.footer;
    outside.textContent = "selected";
    const range = document.createRange();
    if (side === "header") {
      range.setStart(outside, 0);
      range.setEnd(h.list, 0);
    } else {
      range.setStart(h.list, h.list.childNodes.length);
      range.setEnd(outside, 1);
    }
    document.getSelection()?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    expect(h.controller.getSnapshot().rows.length).toBeLessThan(50);
    h.detach();
  },
);

it("cancels a staged jump on reader input before its teleport frame", () => {
  const h = fixture();
  h.scroll(250);
  h.controller.jumpToLatest();
  h.pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -5 }));
  vi.advanceTimersByTime(300);
  expect(h.pane.scrollTop).toBe(250);
  expect(h.controller.mode).toBe("reading");
  expect(h.scrolls.some((scroll) => scroll.behavior === "smooth")).toBe(false);
  h.detach();
});

it("restores following with an instant pin when the inactive pane lost its offset", () => {
  const h = fixture();
  h.commit(false);
  h.pane.scrollTop = 0;
  h.commit();
  expect(h.scrolls.at(-1)).toMatchObject({ behavior: "instant", top: h.max() });
  expect(h.controller.following).toBe(true);
  h.detach();
});

it("nearest releases a deferred correction and supersedes a pending jump", () => {
  const h = fixture();
  h.scroll(1200);
  h.prepend(120);
  const reply = h.node(32);
  h.controller.nearest(reply);
  expect(h.controller.scrollShift).toBe(0);
  const before = h.pane.scrollTop;
  h.controller.jumpToLatest();
  h.controller.nearest(reply);
  vi.advanceTimersByTime(350);
  expect(h.controller.mode).toBe("reading");
  expect(h.pane.scrollTop).toBe(before);
  expect(h.scrolls.some((s) => s.behavior === "smooth")).toBe(false);
  h.detach();
});

it("solves measured unread fit independently of native writes and late tail growth", () => {
  const base = {
    mode: "reading" as const,
    physicalReadback: 80,
    legalMax: 100,
    extentChange: 0,
    scrollShift: 0,
    origin: 0,
    total: 600,
    activeInput: false,
    deferCorrection: true,
    upward: 0,
    desiredLandmark: 120,
  };
  const line = {
    top: 60,
    cover: 20,
    measuredToEnd: false,
    tailGrew: false,
    viewport: 500,
  };
  expect(solveScrollTransition({ ...base, unread: line })).toEqual({
    mode: "reading",
    shift: 0,
    target: 120,
  });
  expect(
    solveScrollTransition({
      ...base,
      unread: { ...line, measuredToEnd: true },
    }),
  ).toEqual({ mode: "following", shift: 0, target: 100 });
  expect(
    solveScrollTransition({
      ...base,
      mode: "following",
      legalMax: 300,
      unread: { ...line, tailGrew: true },
    }).mode,
  ).toBe("reading");
  expect(
    solveScrollTransition({
      ...base,
      mode: "following",
      legalMax: 300,
      unread: { ...line, top: -10, tailGrew: true },
    }).mode,
  ).toBe("following");
});

it("measures siblings mounted during resize delivery before that frame finishes", () => {
  const h = fixture();
  h.mountOnly(179);
  h.resize(178, 165); // Not observed until it mounts.
  const stop = h.controller.subscribe(() => {
    stop();
    h.mountOnly(178, 179);
  });
  h.resize(179, 45);
  expect(h.controller.getSnapshot().height).toBe(7330);
  expect(h.pane.scrollTop).toBe(h.max());
  h.detach();
});

it("mounts only requested owners while initial positioning is hidden", () => {
  const h = fixture({ positioningPins: ["155"] });
  expect(h.controller.getSnapshot().rows.map((row) => row.id)).toEqual(["155"]);
  h.detach();
});

it("supports immediate reading corrections when deferral is disabled", () => {
  const h = fixture({ deferScrollCorrection: false });
  h.scroll(1500);
  h.prepend(500);
  expect(h.pane.scrollTop).toBe(2000);
  expect(h.controller.scrollShift).toBe(0);
  h.detach();
});

it("holds the first visible reply when an upward page is requested in a short thread", () => {
  const h = fixture();
  h.hide(500, 7300);
  h.controller.followLatest();
  h.node(0).hidden = true;
  h.controller.holdFirstReply();
  expect(h.controller.mode).toBe("reading");
  expect(h.controller.place?.id).toBe("1");
  h.prepend(500);
  expect(h.node(1).getBoundingClientRect().top).toBe(140);
  h.detach();
});

it("keeps an unread placement reading while the estimated landing still has unmounted replies", () => {
  const h = fixture();
  const line = h.node(175).firstElementChild as HTMLElement;
  line.setAttribute("data-new-messages-boundary", "");
  h.mountOnly(175);
  h.controller.placeUnread(line);
  vi.advanceTimersToNextFrame();
  expect(h.controller.mode).toBe("reading");
  h.resize(178, 1040);
  h.mountOnly(175, 176, 177, 178, 179);
  expect(h.controller.mode).toBe("reading");
  expect(line.getBoundingClientRect().top).toBe(0);
  h.detach();
});

it("solves negative measurement deltas in natural coordinates under a positive deferred shift", () => {
  const base = {
    mode: "reading" as const,
    physicalReadback: 400,
    legalMax: 6500,
    extentChange: -600,
    scrollShift: 2500,
    origin: 200,
    total: 10000,
    activeInput: true,
    deferCorrection: true,
    upward: 10,
    desiredLandmark: -200,
  };
  expect(solveScrollTransition(base)).toEqual({
    mode: "reading",
    shift: 1900,
    target: 400,
  });
  expect(
    solveScrollTransition({
      ...base,
      scrollShift: 100,
      desiredLandmark: -150,
    }),
  ).toEqual({
    mode: "reading",
    shift: 0,
    target: -50,
  });
});

it("does not mount upstream rows above the landing runway during a distant jump", () => {
  const h = fixture();
  h.scroll(200);
  h.controller.jumpToLatest();
  // Before teleport, currently visible rows stay mounted alongside the runway.
  const staged = h.controller.getSnapshot().rows.map((row) => row.index);
  expect(staged).toContain(3);
  expect(staged).toContain(179);
  vi.advanceTimersToNextFrame();
  h.pane.dispatchEvent(new Event("scroll"));
  const duringSmooth = h.controller.getSnapshot().rows.map((row) => row.index);
  expect(Math.min(...duringSmooth)).toBeGreaterThanOrEqual(140);
  expect(duringSmooth).toContain(179);
  h.detach();
});

it("pins through the end of the list when a selection ends on a list ancestor", () => {
  const h = fixture();
  h.scroll(200);
  const startRow = h.node(10).firstElementChild;
  if (!startRow) throw new Error("Missing start row");
  const range = document.createRange();
  range.setStart(startRow, 0);
  range.setEnd(h.pane, h.pane.childNodes.length);
  document.getSelection()?.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  const indices = h.controller.getSnapshot().rows.map((row) => row.index);
  expect(indices).toContain(10);
  expect(indices).toContain(179);
  h.detach();
});

it("keeps an unmeasured mountMessage target mounted across synchronous commit", () => {
  const h = fixture();
  h.scroll(200);
  h.mountOnly(...h.controller.getSnapshot().rows.map((row) => Number(row.id)));
  let calls = 0;
  const stop = h.controller.subscribe(() => {
    const ids = h.controller.getSnapshot().rows.map((row) => Number(row.id));
    h.mountOnly(...ids);
    if (++calls === 1) h.resize(150, 120);
  });
  const found = h.controller.mountMessage("150");
  stop();
  expect(found?.dataset.messageId).toBe("150");
  expect(h.controller.getSnapshot().rows.some((row) => row.id === "150")).toBe(
    true,
  );
  h.detach();
});

it("recaptures the destination without yanking when leaving follow mode via commit before scroll", () => {
  const h = fixture();
  h.controller.followLatest();
  h.tail(120);
  vi.advanceTimersByTime(220);
  const target = h.pane.scrollTop - 200;
  h.pane.scrollTop = target;
  h.commit();
  expect(h.controller.mode).toBe("reading");
  expect(h.pane.scrollTop).toBe(target);
  h.detach();
});

it("keeps unread protection across subpixel cover rounding and aligns covered sent replies", () => {
  const h = fixture();
  h.pane.style.scrollPaddingTop = "60px";
  const line = h.node(175).firstElementChild as HTMLElement;
  line.setAttribute("data-new-messages-boundary", "");
  expect(
    solveScrollTransition({
      mode: "following",
      physicalReadback: 80,
      legalMax: 300,
      extentChange: 0,
      scrollShift: 0,
      origin: 0,
      total: 600,
      activeInput: false,
      deferCorrection: true,
      upward: 0,
      desiredLandmark: 80,
      unread: {
        top: 59.75,
        cover: 60,
        measuredToEnd: true,
        tailGrew: true,
        viewport: 500,
      },
    }).mode,
  ).toBe("reading");

  h.scroll(3000);
  // Row 73 sits at 100 + 73*40 - 3000 = 20..60, completely under the 60px cover.
  h.controller.revealSent("73");
  expect(h.node(73).getBoundingClientRect().top).toBeGreaterThanOrEqual(60);

  // Navigating away cancels a pending reveal for an unrendered sent message.
  h.controller.revealSent("future-reply");
  h.controller.read();
  h.detach();
});
