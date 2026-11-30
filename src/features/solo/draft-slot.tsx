import { useEffect, useState, type ReactNode } from "react";

// Ordinary New chat has one writable editor per saved slot in this window.
// A waiting view mounts only after the previous editor's cleanup has run.
const slots = new Map<
  string,
  { owner?: { token: object }; waiting: Set<() => void> }
>();

export function DraftSlot({
  slot,
  children,
}: {
  slot: string;
  children: ReactNode;
}) {
  const [token] = useState(() => ({}));
  const [owned, setOwned] = useState(false);
  useEffect(() => {
    let live = true;
    const lease = { token };
    const entry = slots.get(slot) ?? { waiting: new Set<() => void>() };
    slots.set(slot, entry);
    const claim = () => {
      if (!live || (entry.owner && entry.owner.token !== token)) return;
      entry.owner = lease;
      entry.waiting.delete(claim);
      setOwned(true);
    };
    entry.waiting.add(claim);
    claim();
    return () => {
      live = false;
      entry.waiting.delete(claim);
      // Child composer cleanup flushes its draft before another editor reads it.
      if (entry.owner !== lease) return;
      delete entry.owner;
      for (const next of entry.waiting) {
        next();
        if (entry.owner) break;
      }
      if (!entry.owner && !entry.waiting.size) slots.delete(slot);
    };
  }, [slot, token]);
  return owned ? (
    children
  ) : (
    <p role="status">Waiting for the other New chat editor to close.</p>
  );
}
