import { useSyncExternalStore } from "react";
import type { FeedSender } from "./ActivityFeed";

/** Whose conversations the sidebar's Activity card shows. Kept on this
 * device and shared across windows, as its layout is. */
const ACTIVITY_SENDER_KEY = "buzz-activity-sender.v1";
const senders: readonly FeedSender[] = ["all", "humans", "agents", "you"];

const listeners = new Set<() => void>();
const read = (): FeedSender => {
  try {
    const saved = globalThis.localStorage?.getItem(ACTIVITY_SENDER_KEY);
    return senders.find((sender) => sender === saved) ?? "all";
  } catch {
    return "all";
  }
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === ACTIVITY_SENDER_KEY) listener();
  };
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener?.("storage", onStorage);
  };
};

export function selectActivitySender(sender: FeedSender) {
  try {
    if (sender === "all")
      globalThis.localStorage?.removeItem(ACTIVITY_SENDER_KEY);
    else globalThis.localStorage?.setItem(ACTIVITY_SENDER_KEY, sender);
  } catch {
    // The choice holds for this window only.
  }
  for (const listener of listeners) listener();
}

export const useActivitySender = () =>
  useSyncExternalStore(subscribe, read, () => "all" as const);
