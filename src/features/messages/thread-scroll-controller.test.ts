// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThreadScrollController } from "./thread-scroll-controller";
import { VirtualListLayout } from "./virtual-list-layout";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The fake browser owns legal offsets and border boxes. Row content moves
 * with its actual inline top, so missing or double corrections are visible. */
function fixture() {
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
    scrollHeight: { get: height },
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
  const controller = new ThreadScrollController(new VirtualListLayout());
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
  const commit = () => {
    const ids = Array.from(
      list.children,
      (el) => el.getAttribute("data-owner") ?? "",
    );
    controller.commit(
      {
        atWidth: () =>
          ids.map((id) => ({ id, estimate: 40, volatile: false, sig: 0 })),
        ownerOf: new Map(ids.map((id) => [id, id])),
      },
      [],
      true,
    );
  };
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
  commit();
  controller.followLatest();
  return {
    pane,
    list,
    node,
    controller,
    resize,
    scroll,
    scrolls,
    commit,
    detach,
    prepend: () => {
      add("older", list.firstElementChild);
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
    h.scroll(100 + Math.abs(delta) + 95);
    expect(h.controller.scrollShift).toBe(0);
    expect(h.pane.scrollTop).toBe(100 + Math.abs(delta) + 95 + delta);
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
  expect(h.controller.mode).toBe("following");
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
  const h = fixture();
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
  h.resize(5, 40);
  h.hide(500, 500);
  expect(h.controller.getSnapshot().height).toBe(before.height);
  h.detach();
});

it("adds focus, all playing media, and the contiguous native selection to the buffered window", () => {
  const h = fixture();
  h.scroll(5700);
  const button = document.createElement("button");
  h.node(7).append(button);
  button.focus();
  const players = [11, 24].map((index, i) => {
    const player = document.createElement(i ? "video" : "audio");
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
  players[0]?.dispatchEvent(new Event("pause"));
  document.getSelection()?.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  expect(mounted()).toEqual([7, 24]);
  h.detach();
});
