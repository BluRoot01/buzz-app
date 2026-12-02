import type { ConversationExtensions } from "../conversation/contracts";
import type { ScheduledMessage } from "../relay/scheduled-messages";
import type { RelaySession } from "../relay/session";
import { splitPartition } from "../relay/partition";
import { draftCoordinates, subscribeView } from "../../shared/view-state";
import { flushPendingDraft } from "./draft-writes";
import {
  discardStaleMove,
  prepareScheduledMove,
  recoverScheduledMove,
  scheduledMoves,
} from "./scheduled-draft";
import { ScheduledEditor } from "./ScheduledEditor";
import type {
  ScheduledQueueRef,
  ScheduledRecovery,
  SchedulingQueue,
} from "./scheduling-contract";

type Move = ReturnType<typeof scheduledMoves>[number];
const none = Object.freeze([]);

/** Adapt a session's verified queue to presentation and revision-checked operations. */
export function createSchedulingQueue(
  session: RelaySession,
  service: NonNullable<RelaySession["scheduledMessages"]>,
  extensions: ConversationExtensions,
  signal: AbortSignal,
): SchedulingQueue {
  const scope = splitPartition(session.scope);
  let rows = new Map<string, ScheduledMessage>();
  let readsStarted = 0;
  let readsApplied = 0;
  const recoveryListeners = new Set<() => void>();
  const current = ({ id, revision }: ScheduledQueueRef) => {
    signal.throwIfAborted();
    const item = rows.get(id);
    if (!item || item.revision !== revision || item.status === "sent")
      throw new Error("Refresh Scheduled before changing this message.");
    return item;
  };
  function openTarget(
    channelId: string,
    threadRootId?: string,
    messageId = threadRootId,
  ) {
    if (!scope) return undefined;
    return Object.freeze({
      version: 1 as const,
      kind: "conversation" as const,
      scope: Object.freeze(scope),
      channelId,
      ...(threadRootId ? { threadRootId } : {}),
      ...(messageId ? { messageId } : {}),
    });
  }
  function watch(
    listener: () => void,
    start: (notify: () => void) => () => void,
  ) {
    if (signal.aborted) return () => {};
    const stop = start(() => {
      try {
        listener();
      } catch (cause) {
        // Plugin presentation cannot interrupt a verified delivery or its cleanup.
        console.error("Scheduled message subscriber failed", cause);
      }
    });
    const dispose = () => {
      signal.removeEventListener("abort", dispose);
      stop();
    };
    signal.addEventListener("abort", dispose, { once: true });
    return dispose;
  }
  const active = (operation: AbortSignal) =>
    AbortSignal.any([signal, operation]);
  const editorHost = { session, service, extensions, signal, current };
  const retryMove = (move: Move) =>
    recoverScheduledMove(session, move, () =>
      flushPendingDraft(session.scope, move.draftKey),
    );
  const newerRow = (move: Move) => {
    const row = rows.get(move.id);
    return !move.confirmed &&
      row &&
      Number(row.revision) > Number(move.revision)
      ? row
      : undefined;
  };
  type Write = ReturnType<typeof service.pendingWrites>[number];
  type Record =
    | { kind: "move"; move: Move; summary: ScheduledRecovery }
    | { kind: "write"; write: Write; summary: ScheduledRecovery };
  let byIdentity = new Map<string, ScheduledRecovery>();
  let previous: readonly ScheduledRecovery[] = none;
  function records(): Record[] {
    if (signal.aborted) return [];
    const next = new Map<string, ScheduledRecovery>();
    function summary(
      identity: readonly unknown[],
      data: Omit<ScheduledRecovery, "handle">,
    ) {
      const key = JSON.stringify([...identity, data.state]);
      const entry =
        byIdentity.get(key) ??
        Object.freeze({ ...data, handle: crypto.randomUUID() });
      next.set(key, entry);
      return entry;
    }
    const result: Record[] = [
      ...scheduledMoves(session).map((move): Record => {
        const target = openTarget(
          move.destination.channelId,
          move.destination.threadRootId,
        );
        return {
          kind: "move",
          move,
          summary: summary(["move", move.id, move.revision, move.event.id], {
            id: move.id,
            content: move.draft.text,
            state: newerRow(move)
              ? "move-superseded"
              : move.confirmed
                ? "move-needs-space"
                : "move-unconfirmed",
            ...(target ? { openTarget: target } : {}),
          }),
        };
      }),
      ...service.pendingWrites().map((write): Record => {
        const coordinates = write.draft && draftCoordinates(write.draft.key);
        const target = coordinates
          ? openTarget(
              coordinates.channelId,
              coordinates.threadRootId,
              coordinates.subthreadId ?? coordinates.threadRootId,
            )
          : undefined;
        return {
          kind: "write",
          write,
          summary: summary(
            ["write", write.id, write.revision, write.event.id],
            {
              id: write.id,
              content: write.event.content,
              state: write.refused ? "write-refused" : "write-unconfirmed",
              ...(target ? { openTarget: target } : {}),
            },
          ),
        };
      }),
    ];
    byIdentity = next;
    return result;
  }
  function requireRecord(handle: string) {
    signal.throwIfAborted();
    const record = records().find(({ summary }) => summary.handle === handle);
    if (!record)
      throw new Error("This scheduling operation has been resolved.");
    return record;
  }

  const queue: SchedulingQueue = {
    async list(operation) {
      const lifetime = active(operation);
      lifetime.throwIfAborted();
      const read = ++readsStarted;
      const result = await service.list(lifetime);
      lifetime.throwIfAborted();
      if (read > readsApplied) {
        readsApplied = read;
        rows = new Map(result.map((row) => [row.id, row]));
        for (const notify of recoveryListeners) notify();
      }
      return [...rows.values()].map((row) => {
        const destination = row.destination;
        const target =
          row.status === "sent" && row.eventId
            ? openTarget(
                destination.channelId,
                destination.threadRootId,
                row.eventId,
              )
            : undefined;
        return Object.freeze({
          id: row.id,
          revision: row.revision,
          sendAt: row.sendAt,
          status: row.status,
          content: row.content,
          destinationName: destination.name,
          thread: !!destination.threadRootId,
          ...(row.error !== undefined ? { error: row.error } : {}),
          ...(target ? { openTarget: target } : {}),
        });
      });
    },
    subscribe(listener) {
      return watch(listener, (notify) => service.subscribe(notify));
    },
    async reschedule(ref, sendAt, operation) {
      const item = current(ref);
      await service.update(
        item.id,
        item.revision,
        {
          content: item.content,
          destination: item.destination,
          sendAt,
        },
        active(operation),
      );
    },
    async cancel(ref, operation) {
      const item = current(ref);
      await service.cancel(item.id, item.revision, active(operation));
    },
    async moveToDraft(ref, operation) {
      const move = await prepareScheduledMove(
        session,
        current(ref),
        active(operation),
      );
      // The destination journal now owns the operation, through cancellation and staging.
      await retryMove(move);
    },
    Editor: (props) => <ScheduledEditor {...props} host={editorHost} />,
    recovery() {
      const next = records().map(({ summary }) => summary);
      if (
        next.length === previous.length &&
        next.every((item, i) => item === previous[i])
      )
        return previous;
      previous = Object.freeze(next);
      return previous;
    },
    subscribeRecovery(listener) {
      return watch(listener, (notify) => {
        recoveryListeners.add(notify);
        const stopService = service.subscribe(notify);
        const stopView = subscribeView(
          session.scope,
          notify,
          (key) =>
            key.startsWith("scheduled-move:") ||
            key.startsWith("scheduled-write:") ||
            key.startsWith("draft:"),
        );
        return () => {
          recoveryListeners.delete(notify);
          stopService();
          stopView();
        };
      });
    },
    async retryRecovery(handle, operation) {
      const lifetime = active(operation);
      lifetime.throwIfAborted();
      const record = requireRecord(handle);
      if (record.kind === "move") {
        if (newerRow(record.move))
          throw new Error("This schedule has changed. Dismiss the old move.");
        await retryMove(record.move);
      } else {
        await service.retryWrite(record.write, lifetime);
      }
    },
    async dismissRecovery(handle) {
      const record = requireRecord(handle);
      if (record.kind === "move") {
        const newer = newerRow(record.move);
        if (newer) await discardStaleMove(session, record.move, newer, signal);
      } else {
        await service.dismissWrite(record.write, signal);
      }
    },
    async recoverOne(operation) {
      const lifetime = active(operation);
      lifetime.throwIfAborted();
      const move = scheduledMoves(session).find(
        (item) => !item.confirmed && !newerRow(item),
      );
      if (move) {
        await retryMove(move);
        return "move";
      }
      const write = service.pendingWrites().find((item) => !item.refused);
      if (write) {
        await service.retryWrite(write, lifetime);
        return "write";
      }
      return undefined;
    },
  };
  return Object.freeze(queue);
}
