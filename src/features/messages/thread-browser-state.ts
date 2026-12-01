import type { VirtualListLayout } from "./virtual-list-layout";

export const ownerElement = (node: Node | null) =>
  (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>(
    "[data-owner]",
  );

/** These holds belong to the browser. Read focus and the native selection at
 * admission, and retain each playing element until its own playback stops. */
export function watchThreadPins(
  pane: HTMLElement,
  list: HTMLElement,
  refresh: () => void,
  signal: AbortSignal,
) {
  const playing = new Set(
    [...pane.querySelectorAll<HTMLMediaElement>("audio, video")].filter(
      (media) => !media.paused && !media.ended,
    ),
  );
  const playback = (event: Event) => {
    if (!(event.target instanceof HTMLMediaElement)) return;
    if (event.type === "play") playing.add(event.target);
    else playing.delete(event.target);
    refresh();
  };
  for (const event of ["play", "pause", "ended"])
    pane.addEventListener(event, playback, { signal, capture: true });
  document.addEventListener("selectionchange", refresh, { signal });
  pane.addEventListener("focusin", refresh, { signal });
  pane.addEventListener("focusout", () => queueMicrotask(refresh), { signal });

  return (layout: VirtualListLayout) => {
    const pins = new Set<number>();
    const index = (node: Node | null) => {
      const owner = ownerElement(node);
      const id = owner?.dataset.owner;
      return id && list.contains(owner) ? layout.indexOf(id) : undefined;
    };
    const focused = index(document.activeElement);
    if (focused !== undefined) pins.add(focused);
    for (const media of playing) {
      if (!pane.contains(media)) playing.delete(media);
      const i = index(media);
      if (i !== undefined) pins.add(i);
    }
    const selection = document.getSelection();
    if (layout.count && selection?.rangeCount && !selection.isCollapsed) {
      const range = selection.getRangeAt(0);
      if (range.intersectsNode(list)) {
        // Selecting complete items puts the endpoints on the ol itself.
        const start =
          range.startContainer === list
            ? list.childNodes.item(range.startOffset)
            : range.startContainer;
        const end =
          range.endContainer === list
            ? list.childNodes.item(range.endOffset - 1)
            : range.endContainer;
        const first = index(start) ?? 0;
        const last = index(end) ?? layout.count - 1;
        for (let i = Math.min(first, last); i <= Math.max(first, last); i++)
          pins.add(i);
      }
    }
    return pins;
  };
}

/** scrollend is a hint. A held pointer, fresh wheel, or changing physical
 * offset vetoes settlement. Continuous wheel noise at an edge gets 500ms. */
export function watchThreadMotion(
  pane: HTMLElement,
  input: () => void,
  settle: () => void,
  signal: AbortSignal,
) {
  let wheel = 0,
    offset = 0,
    timer = 0,
    raf = 0,
    touches = 0,
    pending = false;
  const pointers = new Set<number>();
  const delay = () => {
    const edge =
      pane.scrollTop <= 0 ||
      pane.scrollTop >= pane.scrollHeight - pane.clientHeight;
    const deadline = Math.max(wheel, offset) + 150;
    return (
      (edge ? Math.min(deadline, offset + 500) : deadline) - performance.now()
    );
  };
  const check = () => {
    if (timer || raf || !pending || pointers.size || touches || signal.aborted)
      return;
    timer = window.setTimeout(
      () => {
        timer = 0;
        if (delay() > 0 || pointers.size || touches) return check();
        raf = requestAnimationFrame(() => {
          const before = pane.scrollTop;
          raf = requestAnimationFrame(() => {
            raf = 0;
            if (pane.scrollTop !== before) offset = performance.now();
            if (delay() > 0 || pointers.size || touches) return check();
            pending = false;
            settle();
          });
        });
      },
      Math.max(0, Math.ceil(delay())),
    );
  };
  const options = { signal, passive: true };
  pane.addEventListener("scrollend", check, options);
  pane.addEventListener(
    "wheel",
    () => {
      wheel = performance.now();
      input();
    },
    options,
  );
  pane.addEventListener(
    "pointerdown",
    (e) => {
      pointers.add(e.pointerId);
      input();
    },
    options,
  );
  const release = (e: PointerEvent) => {
    pointers.delete(e.pointerId);
    check();
  };
  window.addEventListener("pointerup", release, options);
  window.addEventListener("pointercancel", release, options);
  const touch = (e: TouchEvent) => {
    touches = e.touches?.length ?? 0;
    if (touches || e.type === "touchmove") input();
    else check();
  };
  for (const event of [
    "touchstart",
    "touchmove",
    "touchend",
    "touchcancel",
  ] as const)
    pane.addEventListener(event, touch, options);
  signal.addEventListener(
    "abort",
    () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(raf);
    },
    { once: true },
  );
  return () => {
    offset = performance.now();
    pending = true;
    check();
  };
}
