import { useSyncExternalStore } from "react";

/** Prototype: whether channel timelines show agent messages in a side rail. */
const KEY = "buzz:split-agent-rail";
const listeners = new Set<() => void>();
const read = () => {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
};
let current = read();

export function setSplitAgents(on: boolean) {
  current = on;
  try {
    localStorage.setItem(KEY, on ? "1" : "0");
  } catch {
    // Storage is optional for the prototype.
  }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = () => current;

export function useSplitAgents() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
