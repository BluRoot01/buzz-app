import { useCallback, useState } from "react";

export function useRowMountPins() {
  // Holders are counted per row: a report notice and an image viewer can hold
  // the same row, and releasing one must not drop the other's pin.
  const [pinnedIds, setPinnedIds] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const keepRowMounted = useCallback((id: string) => {
    setPinnedIds((ids) => new Map(ids).set(id, (ids.get(id) ?? 0) + 1));
    return () =>
      setPinnedIds((ids) => {
        const next = new Map(ids);
        const count = (ids.get(id) ?? 0) - 1;
        if (count > 0) next.set(id, count);
        else next.delete(id);
        return next;
      });
  }, []);
  return { pinnedIds, keepRowMounted };
}
