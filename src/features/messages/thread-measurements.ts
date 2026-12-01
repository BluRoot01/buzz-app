import type { VirtualListLayout } from "./virtual-list-layout";

/** One observer feeds the controller all thread geometry. React may mount another
 * window synchronously inside its delivery, at the same depth as the first. */
export function watchThreadMeasurements(
  pane: HTMLElement,
  list: HTMLElement,
  header: HTMLElement,
  tail: HTMLElement,
  nodes: Map<string, HTMLElement>,
  deliver: (entries: readonly ResizeObserverEntry[]) => void,
  signal: AbortSignal,
) {
  let delivering = false,
    frame = 0;
  const pending = new Set<HTMLElement>();
  const observer =
    typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver((entries) => {
          delivering = true;
          try {
            deliver(entries);
          } finally {
            delivering = false;
          }
        });
  const observe = (node: HTMLElement) =>
    observer?.observe(node, { box: "border-box" });
  for (const node of [pane, header, tail]) observe(node);
  signal.addEventListener(
    "abort",
    () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      pending.clear();
      nodes.clear();
    },
    { once: true },
  );

  return {
    get delivering() {
      return delivering;
    },
    sync() {
      const added = new Map<string, HTMLElement>();
      for (const [id, node] of nodes) {
        if (node.parentElement === list && node.dataset.owner === id) continue;
        observer?.unobserve(node);
        pending.delete(node);
        nodes.delete(id);
      }
      for (const node of list.children) {
        if (!(node instanceof HTMLElement)) continue;
        const id = node.dataset.owner;
        if (id === undefined || nodes.get(id) === node) continue;
        nodes.set(id, node);
        added.set(id, node);
        if (delivering) pending.add(node);
        else observe(node);
      }
      // The controller measures added siblings in this commit. Register their
      // continuous observations after this delivery's depth limit is gone.
      if (pending.size && !frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          for (const node of pending) observe(node);
          pending.clear();
        });
      return added;
    },
    ingest(
      layout: VirtualListLayout,
      all: boolean,
      entries?: readonly ResizeObserverEntry[],
      added?: ReadonlyMap<string, HTMLElement>,
    ) {
      if (all || !entries) {
        for (const [id, node] of (all ? nodes : added) ?? [])
          layout.measure(id, node.getBoundingClientRect().height);
        return;
      }
      for (const entry of entries) {
        const node = entry.target;
        if (!(node instanceof HTMLElement)) continue;
        const id = node.dataset.owner;
        if (id !== undefined && nodes.get(id) === node)
          layout.measure(
            id,
            entry.borderBoxSize?.[0]?.blockSize ??
              node.getBoundingClientRect().height,
          );
      }
    },
  };
}
