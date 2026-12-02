import { scheduledTimeError } from "./scheduled-time";
import { SCHEDULE_EVENT_BYTES, scheduledResponseText } from "./scheduled-wire";
import {
  attachmentViewWasRetired,
  clearView,
  draftCoordinates,
  listViewKeys,
  readView,
  writeView,
  viewRevision,
} from "../../shared/view-state";
import type { EventTemplate } from "nostr-tools";
import { createEventVerifier, type RelayEvent } from "./events";
import { parseEvents } from "./transport";
import { threadReference } from "./thread-reference";
import { INVOCATION_INTENT_TAG } from "./contracts";
import type { UploadedAttachment } from "./attachments";
import type { MentionPicks } from "./messages";

export type ScheduledInput = Readonly<{
  destination: Readonly<{
    channelId: string;
    name: string;
    threadRootId?: string;
  }>;
  content: string;
  sendAt: number;
  mentions?: readonly string[];
  attachments?: readonly UploadedAttachment[];
  parentId?: string;
  references?: readonly string[];
  picks?: MentionPicks;
  mediaTargetUrl?: string;
  draft?: ScheduledDraftRevision;
}>;
export type ScheduledMessage = Readonly<{
  id: string;
  revision: string;
  destination: ScheduledInput["destination"];
  content: string;
  eventId?: string;
  sendAt: number;
  status: "scheduled" | "sent" | "failed";
  error?: string;
}>;
/** Native/broker-owned signing and one authenticated, fixed queue route. */
export interface ScheduledHost {
  sign(template: EventTemplate, signal: AbortSignal): Promise<RelayEvent>;
  request(body: unknown, signal: AbortSignal): Promise<Response>;
}
export type ScheduledMessages = ReturnType<typeof createScheduledMessages>;
export type ScheduledDraftRevision = Readonly<{
  key: string;
  revision: string | null;
  files: string | null;
}>;
type PreparedWrite = Readonly<{
  action: "create" | "update";
  id: string;
  revision?: number | undefined;
  event: RelayEvent;
  draft?: ScheduledDraftRevision | undefined;
  refused?: true;
}>;
const journalPrefix = "scheduled-write:";
type Template = Pick<EventTemplate, "kind" | "content" | "tags">;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const schedulingErrors: Readonly<Partial<Record<number, string>>> = {
  400: "The relay rejected this schedule. Check the message and send time.",
  401: "Sign in to this community again before scheduling.",
  403: "You no longer have permission to schedule messages here.",
  404: "This community does not support scheduled delivery right now.",
  409: "This message changed or the queue is full. Refresh before trying again.",
  413: "This message is too large to schedule. Shorten it and try again.",
  429: "The relay is limiting scheduling requests. Try again shortly.",
};

class ScheduledRequestError extends Error {
  constructor(readonly status: number) {
    super(
      schedulingErrors[status] ??
        "Could not reach scheduled delivery. Refresh to check whether the change was saved.",
    );
  }
}

/** A session owns authorization/lifetime; the relay owns persistence and clocks. */
export function createScheduledMessages(
  host: ScheduledHost,
  options: {
    viewer: string;
    scope?: string;
    retireDraft?(draft: ScheduledDraftRevision): void;
    verifyDestination?(
      event: RelayEvent,
      signal: AbortSignal,
    ): Promise<boolean>;
    signal: AbortSignal;
    prepare(input: ScheduledInput): Template;
    name(channelId: string): string;
  },
) {
  let readsStarted = 0;
  let readsApplied = 0;
  let verifiedRows: readonly ScheduledMessage[] = [];
  const events = new Map<
    string,
    { event: RelayEvent; revision: string; sent: boolean }
  >();
  const sendingNow = new Map<string, { id: string; event: RelayEvent }>();
  const ephemeral = new Map<string, PreparedWrite>();
  const accepted = new Set<string>();
  const inFlight = new Map<string, Promise<void>>();
  const scope = options.scope;
  const writes = () =>
    scope
      ? listViewKeys(scope, journalPrefix, 356)
          .map((key) =>
            readView<PreparedWrite | undefined>(scope, key, undefined),
          )
          .filter((value): value is PreparedWrite =>
            Boolean(
              value &&
                uuid.test(value.id) &&
                value.event?.pubkey === options.viewer &&
                (value.action === "create" ||
                  (value.action === "update" &&
                    Number.isSafeInteger(value.revision) &&
                    Number(value.revision) >= 1)) &&
                (!value.draft || draftCoordinates(value.draft.key)),
            ),
          )
      : [...ephemeral.values()];
  const writeKey = (write: PreparedWrite) =>
    `${journalPrefix}${write.id}:${write.revision ?? 0}`;
  function forget(write: PreparedWrite) {
    const key = writeKey(write);
    if (scope) clearView(scope, key);
    else ephemeral.delete(key);
    changed();
  }
  function withWriteLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    if (!scope || !globalThis.navigator?.locks) return run();
    return navigator.locks.request(
      `buzz-scheduled-write:${scope}:${key}`,
      { signal: options.signal },
      run,
    );
  }
  function remember(write: PreparedWrite) {
    const key = writeKey(write);
    if (scope && !writeView(scope, key, write))
      throw new Error("Could not save scheduling recovery on this device.");
    if (!scope) ephemeral.set(key, write);
    changed();
  }
  function sameDraft(
    left: ScheduledDraftRevision | undefined,
    right: ScheduledDraftRevision | undefined,
  ) {
    return (
      left &&
      right &&
      left.key === right.key &&
      left.revision === right.revision &&
      left.files === right.files
    );
  }
  function matchesSource(
    source: ScheduledDraftRevision | undefined,
    draft: ScheduledDraftRevision,
  ) {
    return (
      sameDraft(source, draft) ||
      (!!scope &&
        source?.key === draft.key &&
        source.revision === draft.revision &&
        draft.files === null &&
        attachmentViewWasRetired(scope, `${draft.key}:files`, source.files))
    );
  }
  function pendingDraft(draft: ScheduledDraftRevision) {
    return writes().find((write) => matchesSource(write.draft, draft));
  }
  function currentDraft(draft: ScheduledDraftRevision) {
    return (
      !scope ||
      (viewRevision(scope, draft.key) === draft.revision &&
        viewRevision(scope, `${draft.key}:files`) === draft.files)
    );
  }
  function matches(write: PreparedWrite, template: Template, sendAt: number) {
    return (
      write.event.created_at === Math.floor(sendAt / 1000) &&
      write.event.content === template.content &&
      JSON.stringify(write.event.tags) === JSON.stringify(template.tags)
    );
  }
  function currentPacket(write: PreparedWrite) {
    return writes().find(
      (saved) =>
        writeKey(saved) === writeKey(write) &&
        saved.event.id === write.event.id,
    );
  }
  function settle(write: PreparedWrite, apply: (saved: PreparedWrite) => void) {
    return withWriteLock(write.draft?.key ?? write.id, async () => {
      const saved = currentPacket(write);
      if (saved) apply(saved);
    });
  }
  function replay(
    write: PreparedWrite,
    recovering = false,
    wasPrepared = recovering,
  ) {
    const key = writeKey(write);
    const existing = inFlight.get(key);
    if (existing) return existing;
    const attempt = (async () => {
      const { action, id, revision, event } = write;
      await checkedEvent(event);
      try {
        await mutation({ action, id, revision, event });
      } catch (cause) {
        const status =
          cause instanceof ScheduledRequestError ? cause.status : undefined;
        // The relay only replays the current exact event. A newer returned
        // revision of this client-generated ID also proves create admission.
        const knownCreate =
          action === "create" &&
          write.draft &&
          wasPrepared &&
          (status === 400 || status === 409) &&
          (events.has(id) ||
            (await options.verifyDestination?.(event, signal())));
        if (!knownCreate) {
          await settle(write, (saved) => {
            if (status === 400 || status === 409) {
              if (action === "update") remember({ ...saved, refused: true });
              else if (status === 400 || !wasPrepared) forget(saved);
              // A replay conflict without positive admission evidence remains reserved.
            } else if (
              !wasPrepared &&
              status &&
              [401, 403, 404, 413, 429].includes(status)
            )
              forget(saved);
          });
          changed();
          throw cause;
        }
      }
      await settle(write, (saved) => {
        if (!saved.draft) forget(saved);
        else if (recovering) {
          options.retireDraft?.(saved.draft);
          forget(saved);
        } else {
          accepted.add(key);
          changed();
        }
      });
    })().finally(() => {
      inFlight.delete(key);
      changed();
    });
    inFlight.set(key, attempt);
    return attempt;
  }
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  function signal(extra?: AbortSignal) {
    const owned = AbortSignal.any([
      options.signal,
      AbortSignal.timeout(15_000),
      ...(extra ? [extra] : []),
    ]);
    owned.throwIfAborted();
    return owned;
  }
  async function request(body: unknown, extra?: AbortSignal) {
    const live = signal(extra);
    const response = await host.request(body, live);
    live.throwIfAborted();
    if (!response.ok) throw new ScheduledRequestError(response.status);
    const text = await scheduledResponseText(response);
    live.throwIfAborted();
    return JSON.parse(text) as unknown;
  }
  async function mutation(body: unknown, signal?: AbortSignal) {
    const ack = await request(body, signal);
    if (
      !ack ||
      typeof ack !== "object" ||
      !("accepted" in ack) ||
      ack.accepted !== true
    )
      throw new Error("The relay did not confirm this scheduling change.");
  }
  async function signed(
    input: ScheduledInput,
    template = options.prepare(input),
  ) {
    const error = scheduledTimeError(input.sendAt);
    if (error) throw new Error(error);
    return signApproved({
      ...template,
      created_at: Math.floor(input.sendAt / 1000),
    });
  }
  async function signApproved(template: EventTemplate) {
    const live = signal();
    const maxSigned = {
      ...template,
      pubkey: options.viewer,
      id: "0".repeat(64),
      sig: "0".repeat(128),
    };
    if (
      new TextEncoder().encode(JSON.stringify(maxSigned)).length >
      SCHEDULE_EVENT_BYTES
    )
      throw new ScheduledRequestError(413);
    const event = await host.sign(template, live);
    live.throwIfAborted();
    if (
      event.pubkey !== options.viewer ||
      event.kind !== 9 ||
      event.created_at !== template.created_at ||
      event.content !== template.content ||
      JSON.stringify(event.tags) !== JSON.stringify(template.tags)
    )
      throw new Error("The signed message did not match the approved draft.");
    await parseEvents([event], createEventVerifier(), live);
    return event;
  }
  async function checkedEvent(event: RelayEvent) {
    if (
      !event ||
      event.pubkey !== options.viewer ||
      event.kind !== 9 ||
      event.tags.filter(([name, id]) => name === "h" && id && uuid.test(id))
        .length !== 1
    )
      throw new Error("The scheduled event does not belong to this account.");
    await parseEvents([event], createEventVerifier(), signal());
  }
  function current(id: string, revision: string) {
    const row = events.get(id);
    if (!row || row.revision !== revision)
      throw new Error("Refresh before changing this message.");
    return row.event;
  }
  return Object.freeze({
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    event(id: string, revision: string) {
      return structuredClone(current(id, revision));
    },
    async list(extra: AbortSignal): Promise<readonly ScheduledMessage[]> {
      const read = ++readsStarted;
      const raw = (await request({ action: "list" }, extra)) as {
        messages?: unknown;
      };
      if (!Array.isArray(raw.messages) || raw.messages.length > 356)
        throw new Error("Invalid scheduled-message list.");
      await parseEvents(
        raw.messages.map((row) => row.event),
        createEventVerifier(),
        signal(extra),
      );
      const next = new Map<
        string,
        { event: RelayEvent; revision: string; sent: boolean }
      >();
      const rows = raw.messages.map((row): ScheduledMessage => {
        const event = row.event as RelayEvent;
        if (
          !uuid.test(row.id) ||
          !Number.isSafeInteger(row.revision) ||
          row.revision < 1 ||
          !event ||
          event.pubkey !== options.viewer ||
          event.kind !== 9 ||
          typeof event.content !== "string" ||
          !Array.isArray(event.tags) ||
          !Number.isSafeInteger(row.send_at) ||
          row.send_at !== event.created_at ||
          !["scheduled", "sent", "failed"].includes(row.status) ||
          next.has(row.id)
        )
          throw new Error("Invalid scheduled-message row.");
        const channelId = event.tags.find(([name]) => name === "h")?.[1];
        if (!channelId || !uuid.test(channelId))
          throw new Error("Invalid scheduled conversation.");
        const root = threadReference(event)?.rootId;
        next.set(row.id, {
          event,
          revision: String(row.revision),
          sent: row.status === "sent",
        });
        return Object.freeze({
          id: row.id,
          revision: String(row.revision),
          destination: Object.freeze({
            channelId,
            name: options.name(channelId),
            ...(root ? { threadRootId: root } : {}),
          }),
          content: event.content,
          eventId: event.id,
          sendAt: row.send_at * 1000,
          status: row.status,
          ...(typeof row.error === "string" ? { error: row.error } : {}),
        });
      });
      if (read > readsApplied) {
        readsApplied = read;
        verifiedRows = Object.freeze(rows);
        events.clear();
        for (const [id, row] of next) events.set(id, row);
      }
      return verifiedRows;
    },
    pendingWrites: () =>
      writes().filter((write) => !inFlight.has(writeKey(write))),
    acknowledgeCreate(draft: ScheduledDraftRevision) {
      for (const write of writes())
        if (accepted.has(writeKey(write)) && sameDraft(write.draft, draft)) {
          forget(write);
          accepted.delete(writeKey(write));
        }
    },
    async dismissWrite(write: PreparedWrite, signal?: AbortSignal) {
      return settle(write, (saved) => {
        signal?.throwIfAborted();
        if (saved.refused) forget(saved);
      });
    },
    retryWrite(write: PreparedWrite, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const saved = currentPacket(write);
      if (!saved || saved.refused)
        throw new Error("This scheduling operation has been resolved.");
      return replay(saved, true);
    },
    pendingDraftWrite: pendingDraft,
    hasPendingDraft(draft: ScheduledDraftRevision) {
      return !!pendingDraft(draft);
    },
    async withImmediateDraft<T>(
      draft: ScheduledDraftRevision,
      live: () => boolean,
      send: () => T | Promise<T>,
    ): Promise<T> {
      return withWriteLock(draft.key, async () => {
        if (!live() || !currentDraft(draft))
          throw new Error(
            "This draft changed before sending. Review it and try again.",
          );
        if (pendingDraft(draft))
          throw new Error("Retry scheduling before sending the same draft.");
        // Hold the lock until the existing send path records admission and
        // retires the draft or hands its files to the background upload owner.
        return send();
      });
    },
    async create(input: ScheduledInput, live?: () => boolean) {
      const template = options.prepare(input);
      if (template.tags.some(([name]) => name === INVOCATION_INTENT_TAG))
        throw new Error(
          "This reply uses agent delivery settings that cannot be scheduled.",
        );
      if (input.draft && scope && !globalThis.navigator?.locks)
        throw new Error(
          "This window cannot coordinate scheduling with other windows. Your draft is still here.",
        );
      const findPrepared = (pending: PreparedWrite[]) =>
        pending.find(
          (write) =>
            write.action === "create" &&
            (write.draft && input.draft
              ? matchesSource(write.draft, input.draft)
              : !write.draft &&
                !input.draft &&
                matches(write, template, input.sendAt)),
        );
      // Signing may cross a process boundary. Recheck the source and competing
      // admissions after signing, under the same lock as ordinary Send.
      const prior = findPrepared(writes());
      const event = prior ? undefined : await signed(input, template);
      const prepared = await withWriteLock(
        input.draft?.key ?? input.destination.channelId,
        async () => {
          if ((live && !live()) || (input.draft && !currentDraft(input.draft)))
            throw new Error(
              "This draft changed before scheduling. Review it and try again.",
            );
          const pending = writes();
          const saved = findPrepared(pending);
          if (saved) {
            if (
              (!input.draft || sameDraft(saved.draft, input.draft)) &&
              matches(saved, template, input.sendAt)
            )
              return { write: saved, existing: true };
            throw new Error(
              "Check the pending send time in Scheduled before scheduling this draft again.",
            );
          }
          if (!event)
            throw new Error("This scheduling change was already resolved.");
          if (pending.length >= 356)
            throw new Error(
              "Resolve pending scheduling changes to schedule again.",
            );
          const write: PreparedWrite = {
            action: "create",
            id: crypto.randomUUID(),
            event,
            draft: input.draft,
          };
          remember(write);
          return { write, existing: false };
        },
      );
      await replay(prepared.write, false, prepared.existing);
    },
    async update(
      id: string,
      revision: string,
      input: ScheduledInput,
      signal?: AbortSignal,
    ) {
      signal?.throwIfAborted();
      const previous = current(id, revision);
      const tags = previous.tags.map((tag) => [...tag]);
      let template: Template = { kind: 9, content: previous.content, tags };
      if (input.content !== previous.content || input.mentions !== undefined) {
        const next = options.prepare(input);
        const derived = new Set([
          "p",
          "mention",
          "emoji",
          INVOCATION_INTENT_TAG,
        ]);
        const nextRecipients = new Set(
          next.tags.filter(([name]) => name === "p").map(([, key]) => key),
        );
        const tagsToKeep = tags.filter(
          ([name, key]) =>
            !derived.has(name ?? "") &&
            ((name !== "model" && name !== "effort") ||
              nextRecipients.has(key)),
        );
        const rebuilt = next.tags.filter(([name]) => derived.has(name ?? ""));
        // Keep a verified invocation for an unchanged addressed agent even if
        // the editor has not opened that thread's source history.
        for (const tag of tags)
          if (
            tag[0] === INVOCATION_INTENT_TAG &&
            nextRecipients.has(tag[2]) &&
            !rebuilt.some(
              ([name, , agent]) =>
                name === INVOCATION_INTENT_TAG && agent === tag[2],
            )
          )
            rebuilt.push(tag);
        template = {
          kind: 9,
          content: next.content,
          tags: [...tagsToKeep, ...rebuilt],
        };
      }
      const prepared = await withWriteLock(id, async () => {
        signal?.throwIfAborted();
        current(id, revision);
        const pending = writes();
        const saved = pending.find(
          (write) =>
            write.action === "update" &&
            write.id === id &&
            write.revision === Number(revision),
        );
        if (saved && !saved.refused) {
          if (matches(saved, template, input.sendAt))
            return { write: saved, existing: true };
          throw new Error(
            "Resolve the pending change in Scheduled before editing again.",
          );
        }
        if (pending.length >= 356)
          throw new Error("Resolve pending scheduling changes to edit again.");
        const event = await signed(input, template);
        signal?.throwIfAborted();
        current(id, revision);
        const write = {
          action: "update",
          id,
          revision: Number(revision),
          event,
        } as const;
        remember(write);
        return { write, existing: false };
      });
      await replay(prepared.write, false, prepared.existing);
    },
    async cancel(id: string, revision: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      current(id, revision);
      await mutation(
        { action: "cancel", id, revision: Number(revision) },
        signal,
      );
      changed();
    },
    async replayCancel(id: string, revision: string, event: RelayEvent) {
      await checkedEvent(event);
      if (
        !uuid.test(id) ||
        !Number.isSafeInteger(Number(revision)) ||
        Number(revision) < 1
      )
        throw new Error("The saved cancellation is invalid.");
      await mutation({ action: "cancel", id, revision: Number(revision) });
      changed();
    },
    async wasDelivered(event: RelayEvent) {
      if (
        [...events.values()].some(
          (row) => row.event.id === event.id && row.sent,
        )
      )
        return true;
      return options.verifyDestination?.(event, signal()) ?? false;
    },
    async sendNow(id: string, revision: string) {
      const previous = current(id, revision);
      const key = JSON.stringify(["send_now", id, revision]);
      let operation = sendingNow.get(key);
      if (!operation) {
        operation = {
          id,
          event: await signApproved({
            kind: 9,
            content: previous.content,
            tags: previous.tags.map((t) => [...t]),
            created_at: Math.floor(Date.now() / 1000),
          }),
        };
        sendingNow.set(key, operation);
      }
      try {
        await mutation({
          action: "send_now",
          id,
          revision: Number(revision),
          event: operation.event,
        });
      } catch (cause) {
        if (cause instanceof ScheduledRequestError && cause.status === 400) {
          sendingNow.delete(key);
          throw new Error(
            "The relay rejected this attempt. Try Send now again to create a fresh request.",
          );
        }
        throw cause;
      }
      sendingNow.delete(key);
      changed();
    },
  });
}
