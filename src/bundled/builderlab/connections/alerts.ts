import type { OpenTarget } from "../../../features/navigation/targets";
import type { NotificationInput } from "../../../features/notifications/service";
import { connectionLabel, connectionStatus } from "./status";
import type { ConnectionsStore } from "./store";

export const RECHECK_MS = 60 * 60 * 1000;

function readShown(storage: Storage, key: string): Set<string> {
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? "[]");
    return new Set(
      Array.isArray(value)
        ? value.filter((v): v is string => typeof v === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

/** Alerts once when a connection ends, per account and across restarts. An alert the host did not deliver, such
 * as one a notification gate refused, is offered again at the next check.
 * Re-reads hourly while the app runs. */
export function startConnectionAlerts({
  store,
  account,
  submit,
  target,
  storage = localStorage,
  now = Date.now,
}: {
  store: Pick<ConnectionsStore, "snapshot" | "subscribe" | "revalidate">;
  /** The signed-in account's subject, which scopes what was shown. */
  account(): string | undefined;
  submit(input: NotificationInput): Promise<boolean>;
  target: OpenTarget;
  storage?: Storage;
  now?: () => number;
}) {
  const pending = new Set<string>();
  const check = () => {
    const { connections } = store.snapshot();
    const subject = account();
    if (!connections || !subject) return;
    const key = `builderlab:connection-alerts:${subject}`;
    const at = now();
    const due = new Map<string, NotificationInput>();
    for (const connection of connections) {
      const status = connectionStatus(connection, at);
      if (status.kind === "connected") continue;
      // An end is one event whether the service still lists its time or has
      // dropped the sign-in.
      const sourceKey = `${connection.name}:expired`;
      due.set(sourceKey, {
        sourceKey,
        target,
        title: `${connectionLabel(connection.name)} connection expired`,
        body: "Reconnect it so your agents can keep using it.",
      });
    }
    // Keys no longer due are forgotten, so the same state later alerts again.
    const save = (shown: Set<string>) => {
      try {
        storage.setItem(
          key,
          JSON.stringify([...shown].filter((k) => due.has(k))),
        );
      } catch {
        /* Storage full or unavailable: alerts may repeat next launch. */
      }
    };
    const shown = readShown(storage, key);
    save(shown);
    for (const [sourceKey, input] of due) {
      if (shown.has(sourceKey) || pending.has(sourceKey)) continue;
      pending.add(sourceKey);
      void submit(input)
        .then((delivered) => {
          if (!delivered) return;
          const latest = readShown(storage, key);
          latest.add(sourceKey);
          save(latest);
        })
        .catch(() => {})
        .finally(() => pending.delete(sourceKey));
    }
  };
  const stop = store.subscribe(check);
  check();
  const timer = setInterval(() => void store.revalidate(), RECHECK_MS);
  return () => {
    clearInterval(timer);
    stop();
  };
}
