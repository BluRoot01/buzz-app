import { traceDraft } from "./draft-diagnostics";
import {
  createDraftStorage,
  isStoredDraft,
  isDraftAddress,
  NEW_MESSAGE_RECIPIENTS,
  NEW_MESSAGE_ADDRESSED_AT,
  NEW_MESSAGE_DRAFT_FOR,
  NEW_MESSAGE_DRAFT,
  newMessageDraftRecipients,
  revisionDigest,
  type DraftRecord,
  type RetirementHistory,
} from "./draft-storage";

// View intent is durable and explicitly partitioned; connection generations are not storage keys.
type RemovedView = { key: string; revision: string };
type ViewListener = (key?: string, removed?: readonly RemovedView[]) => void;
const viewListeners = new Map<string, Set<ViewListener>>();
const composerDraftKey =
  /^draft:([a-zA-Z0-9][a-zA-Z0-9._-]{0,255})(?::thread:([0-9a-f]{64})(?::subthread:([0-9a-f]{64}))?)?$/;
export function draftCoordinates(key: string) {
  const match = composerDraftKey.exec(key);
  return match?.[1]
    ? {
        channelId: match[1],
        ...(match[2] ? { threadRootId: match[2] } : {}),
        ...(match[3] ? { subthreadId: match[3] } : {}),
      }
    : undefined;
}
export {
  NEW_MESSAGE_DRAFT,
  NEW_MESSAGE_RECIPIENTS,
  NEW_MESSAGE_DRAFT_FOR,
  NEW_MESSAGE_ADDRESSED_AT,
  newMessageDraftRecipients,
};
/** Where a new direct message's draft is kept: under its recipients, since
 * it has no channel until its first send. */
export const newMessageDraftKeyFor = (
  pubkeys: readonly [string, ...string[]],
) => `direct-message:draft:${[...new Set(pubkeys)].sort().join(".")}`;
/** Drafts that Drafts & sent lists: a conversation's, or a new message's. */
export const listedDraftKey = (key: string) =>
  key === NEW_MESSAGE_DRAFT ||
  !!draftCoordinates(key) ||
  !!newMessageDraftRecipients(key);
// `key` names the one key that changed; undefined means any key may have.
const changed = (
  scope: string,
  key?: string,
  removed?: readonly RemovedView[],
) => {
  if (key) traceDraft(scope, key, "notify");
  for (const listener of viewListeners.get(scope) ?? []) listener(key, removed);
};
let draftStorage: ReturnType<typeof createDraftStorage> | undefined;
let draftsLoaded = false;
let initialDrafts: Promise<void> | undefined;

export function initializeDraftStorage() {
  if (typeof indexedDB === "undefined") return;
  draftStorage ??= createDraftStorage(changed);
  initialDrafts ??= draftStorage.ready.then(
    async () => {
      draftsLoaded = true;
      await restoreAcceptedDrafts();
      await restoreDraftHandoffs();
      for (const scope of viewListeners.keys()) changed(scope);
    },
    () => {
      // The next explicit attempt can reopen IndexedDB without using localStorage.
      initialDrafts = undefined;
    },
  );
  return initialDrafts;
}

export function refreshDraftView(scope: string, key: string) {
  if (draftStorage && isStoredDraft(key))
    return draftStorage.refresh(scope, key);
}

export function writeDraftView(
  scope: string,
  key: string,
  value: unknown,
  purge = viewScopePurgeToken(scope),
) {
  if (!draftStorage || !isStoredDraft(key)) return writeView(scope, key, value);
  try {
    const revision = JSON.stringify(value);
    return draftStorage
      .update(scope, key, (record, token) =>
        purge === token
          ? { record: { ...record, revision }, result: true }
          : { result: false },
      )
      .catch(() => {
        traceDraft(scope, key, "write-failed");
        return false;
      });
  } catch {
    traceDraft(scope, key, "write-failed");
    return false;
  }
}

type DraftAddress = { recipients: unknown; owner: unknown; at?: number };

function addressRecords(
  scope: string,
  { recipients, owner, at }: DraftAddress,
) {
  return [
    {
      scope,
      key: NEW_MESSAGE_RECIPIENTS,
      revision: JSON.stringify(recipients),
    },
    { scope, key: NEW_MESSAGE_DRAFT_FOR, revision: JSON.stringify(owner) },
    ...(at === undefined
      ? []
      : [
          {
            scope,
            key: NEW_MESSAGE_ADDRESSED_AT,
            revision: JSON.stringify(at),
          },
        ]),
  ];
}

export function writeDraftAddress(
  scope: string,
  address: DraftAddress,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return false;
  const storage = draftStorage;
  if (storage) {
    const save = () =>
      draftsLoaded &&
      storage.writeAddresses(
        scope,
        storage.purgeToken(scope),
        addressRecords(scope, address),
        signal,
      );
    return draftsLoaded
      ? save()
      : (initializeDraftStorage()?.then(save) ?? false);
  }
  return (
    writeView(scope, NEW_MESSAGE_RECIPIENTS, address.recipients) &&
    writeView(scope, NEW_MESSAGE_DRAFT_FOR, address.owner) &&
    (address.at === undefined ||
      writeView(scope, NEW_MESSAGE_ADDRESSED_AT, address.at))
  );
}

export function moveDraftViews(
  scope: string,
  from: string,
  to: string,
  empty: unknown,
  address?: DraftAddress,
  signal?: AbortSignal,
) {
  if (
    from === to ||
    !draftStorage ||
    !isStoredDraft(from) ||
    !isStoredDraft(to)
  )
    return;
  return draftStorage.move(
    scope,
    from,
    to,
    viewScopePurgeToken(scope),
    JSON.stringify(empty),
    (record) =>
      record.revision === null
        ? record
        : { ...rememberRetirement(record, record.revision), revision: null },
    address ? addressRecords(scope, address) : [],
    signal,
  );
}

type DraftSaveResult = "saved" | "changed" | "failed";
type DraftBaseline = string | null | (string | null)[];

async function changeDraft(
  scope: string,
  key: string,
  expected: DraftBaseline | undefined,
  revision: string | null,
  purge: string | null | undefined,
  mutation?:
    | { type: "retire" | "replay"; cursor: number | undefined }
    | { type: "accept"; cursor: number | undefined; digest: string },
): Promise<DraftSaveResult> {
  if (expected === undefined || purge === undefined) return "failed";
  try {
    return (
      (await draftStorage?.update<DraftSaveResult>(
        scope,
        key,
        (record, token) => {
          if (purge !== token) return { result: "changed" };
          const same = record.revision === revision;
          const matches =
            mutation?.type === "accept"
              ? record.revision !== null &&
                revisionDigest(record.revision) === mutation.digest
              : Array.isArray(expected)
                ? expected.includes(record.revision)
                : record.revision === expected;
          const result = same || matches ? "saved" : "changed";
          const history = record.history ?? [0];
          if (
            mutation?.type === "replay" &&
            revision !== null &&
            (wasRetired(history, revision, mutation.cursor) ||
              // An erased draft looks absent again. That absence cannot
              // authorize a handoff staged before the erase.
              (record.revision === null &&
                mutation.cursor !== undefined &&
                history[0] > mutation.cursor))
          ) {
            if (wasRetired(history, revision, mutation.cursor))
              return { result: same ? "saved" : "changed" };
            if (!key.endsWith(":files")) return { result: "changed" };
          }
          if (mutation?.type === "replay" && key.endsWith(":files")) {
            const base = Array.isArray(expected) ? expected[0] : expected;
            const retired =
              typeof base === "string" &&
              wasRetired(history, base, mutation.cursor);
            if (retired || !matches) {
              const stored = attachmentEntries(record.revision);
              const before = attachmentEntries(base);
              const after = attachmentEntries(revision);
              if (!stored || !before || !after) return { result: "changed" };
              // Once the original list has been retired, the delta only owns
              // its additions. A subsequent window may have added a file back.
              const merged = mergeDraftAttachments(
                stored,
                before,
                retired ? [...before, ...after] : after,
              );
              return merged === undefined
                ? { result: "changed" }
                : {
                    result: "saved",
                    ...(merged !== record.revision && {
                      record: { ...record, revision: merged },
                    }),
                  };
            }
          }
          const retiredDigest =
            mutation?.type === "accept"
              ? mutation.digest
              : mutation?.type === "retire" &&
                  typeof expected === "string" &&
                  expected !== revision
                ? revisionDigest(expected)
                : undefined;
          if (retiredDigest && mutation) {
            if (wasDigestRetired(history, retiredDigest, mutation.cursor))
              return { result: same ? "saved" : "changed" };
            return {
              result,
              record: rememberRetirementDigest(
                matches ? { ...record, revision } : record,
                retiredDigest,
              ),
            };
          }
          return matches && !same
            ? { result, record: { ...record, revision } }
            : { result };
        },
      )) ?? "failed"
    );
  } catch {
    traceDraft(scope, key, "write-failed");
    return "failed";
  }
}

export function saveDraftRevision(
  scope: string,
  key: string,
  expected: string | null | undefined,
  revision: string | null,
  purge: string | null | undefined,
) {
  if (draftStorage && isStoredDraft(key))
    return changeDraft(scope, key, expected, revision, purge);
  const current = viewRevision(scope, key);
  if (current === revision) return "saved";
  if (revision !== null)
    return replaceViewRevision(scope, key, expected, revision);
  if (current === undefined) return "failed";
  if (current !== expected) return "changed";
  try {
    clearView(scope, key);
    return "saved";
  } catch {
    return "failed";
  }
}

export function retireDraftRevision(
  scope: string,
  key: string,
  expected: string | null | undefined,
  replacement: string,
  cursor: number | undefined,
  purge = viewScopePurgeToken(scope),
) {
  return draftStorage && isStoredDraft(key)
    ? changeDraft(scope, key, expected, replacement, purge, {
        type: "retire",
        cursor,
      })
    : retireViewDraft(scope, key, expected, replacement, cursor);
}

/** Notifications cover only the requested view coordinates. */
export function subscribeView(
  scope: string,
  listener: ViewListener,
  keys?: string | readonly string[] | ((key: string) => boolean),
) {
  const notify: ViewListener = (key, removed) => {
    if (
      key === undefined ||
      keys === undefined ||
      (typeof keys === "string"
        ? key === keys
        : typeof keys === "function"
          ? keys(key)
          : keys.includes(key))
    ) {
      if (removed?.length) listener(key, removed);
      else listener(key);
    }
  };
  let listeners = viewListeners.get(scope);
  if (!listeners) {
    listeners = new Set();
    viewListeners.set(scope, listeners);
  }
  listeners.add(notify);
  const onStorage = (event: StorageEvent) => {
    try {
      if (event.storageArea !== localStorage) return;
      if (event.key === null) {
        notify();
        return;
      }
      if (event.key === viewScopePurgeKey(scope)) {
        notify();
        return;
      }
      const prefix = event.key.startsWith(draftRetirementPrefix)
        ? draftRetirementPrefix
        : "buzz-view.v1:";
      if (!event.key.startsWith(prefix)) return;
      const pair: unknown = JSON.parse(event.key.slice(prefix.length));
      if (Array.isArray(pair) && pair[0] === scope) {
        const key = typeof pair[1] === "string" ? pair[1] : undefined;
        if (key && draftStorage && isStoredDraft(key)) return;
        if (key) traceDraft(scope, key, "storage");
        notify(
          key,
          prefix === "buzz-view.v1:" &&
            key &&
            event.newValue === null &&
            event.oldValue !== null
            ? [{ key, revision: event.oldValue }]
            : undefined,
        );
      }
    } catch {
      /* Storage may be unavailable while a window is closing. */
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener("storage", onStorage);
    listeners?.delete(notify);
    if (!listeners?.size) viewListeners.delete(scope);
  };
}

export function readView<T>(scope: string, key: string, fallback: T): T {
  try {
    return JSON.parse(viewRevision(scope, key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
/** Exact serialized revision; undefined means storage could not be read. */
export function viewRevision(scope: string, key: string) {
  if (draftStorage && isStoredDraft(key)) {
    if (!draftsLoaded) return undefined;
    const record = draftStorage.record(scope, key);
    // A database created before addresses migrated can still have a legacy
    // address. A stored tombstone prevents that fallback after a send.
    if (record || !isDraftAddress(key)) return record?.revision ?? null;
  }
  try {
    return localStorage.getItem(`buzz-view.v1:${JSON.stringify([scope, key])}`);
  } catch {
    return undefined;
  }
}
export function writeView(scope: string, key: string, value: unknown) {
  if (draftStorage && isStoredDraft(key)) return false;
  try {
    return writeViewRevision(scope, key, JSON.stringify(value));
  } catch {
    traceDraft(scope, key, "serialize-failed");
    return false;
  }
}

function writeViewRevision(
  scope: string,
  key: string,
  revision: string,
  retired?: string,
) {
  let phase: "write-failed" | "notify-failed" = "write-failed";
  try {
    traceDraft(scope, key, "write");
    const storageKey = `buzz-view.v1:${JSON.stringify([scope, key])}`;
    localStorage.setItem(storageKey, revision);
    const current = viewRevision(scope, key);
    if (current !== revision) {
      traceDraft(scope, key, "write-mismatch", 0, {
        expected: revision,
        current,
        next: revision,
        flags: 0,
      });
      return false;
    }
    phase = "notify-failed";
    if (retired !== undefined) recordDraftRetirement(scope, key, retired);
    changed(
      scope,
      key,
      retired === undefined ? undefined : [{ key, revision: retired }],
    );
    return true;
  } catch {
    traceDraft(scope, key, phase);
    // Ordinary view callers remain usable in memory; recovery callers check this.
    return false;
  }
}

/** Foreground comparison, not a cross-window transaction or lock. */
export function replaceView(
  scope: string,
  key: string,
  expected: string | null | undefined,
  value: unknown,
): "saved" | "changed" | "failed" {
  const current = viewRevision(scope, key);
  if (current === undefined) return "failed";
  if (current !== expected) return "changed";
  return writeView(scope, key, value) ? "saved" : "failed";
}

/** Compare and save a draft that already holds its exact serialized revision. */
export function replaceViewRevision(
  scope: string,
  key: string,
  expected: string | null | undefined,
  revision: string,
): "saved" | "changed" | "failed" {
  const current = viewRevision(scope, key);
  if (current === undefined) return "failed";
  if (current !== expected) return "changed";
  return writeViewRevision(scope, key, revision) ? "saved" : "failed";
}

/** Outbox admission retires the sent revision without overwriting peer edits. */
export function retireViewDraft(
  scope: string,
  key: string,
  expected: string | null | undefined,
  replacement: string,
  cursor: number | undefined,
): "saved" | "changed" | "failed" {
  const current = viewRevision(scope, key);
  if (current === undefined || expected === undefined) return "failed";
  if (expected !== null && draftWasRetired(scope, key, expected, cursor))
    return current === replacement ? "saved" : "changed";
  if (current === replacement || current !== expected) {
    // An empty follow-up could belong to a different accepted send.
    if (expected !== null && expected !== replacement) {
      recordDraftRetirement(scope, key, expected);
      changed(scope, key, [{ key, revision: expected }]);
    }
    return current === replacement ? "saved" : "changed";
  }
  return writeViewRevision(scope, key, replacement, expected ?? undefined)
    ? "saved"
    : "failed";
}

// Rich snapshots contain structure as well as text (up to 32,001 nodes).
// Keep a receiver bound, not the old text-sized 128 KiB envelope cutoff.
const MAX_DRAFT_VIEW_LENGTH = 8 * 1024 * 1024;

/** A saved draft record as `listDraftViews` reads it: the parsed value,
 * "oversized" past the receiver bound, or undefined when absent, empty or
 * malformed. */
export function parseDraftView(
  raw: string | null | undefined,
): { value: unknown } | "oversized" | undefined {
  if (!raw) return undefined;
  if (raw.length > MAX_DRAFT_VIEW_LENGTH) return "oversized";
  try {
    return { value: JSON.parse(raw) };
  } catch {
    return undefined;
  }
}

/** Snapshot of a viewer's existing composer drafts, never other view coordinates. */
export function listDraftViews(
  scope: string,
  meaningful: (value: unknown, key: string) => boolean,
  selected?: string,
): Readonly<{
  entries: readonly Readonly<{ key: string; value: unknown }>[];
  limited: boolean;
  unavailable: number;
}> {
  const prefix = "buzz-view.v1:";
  const drafts: { key: string; value: unknown }[] = [];
  let limited = false;
  let unavailable = 0;
  try {
    const entries =
      draftStorage?.entries(scope) ?? legacyDraftEntries(scope, prefix);
    for (const { key, revision } of entries) {
      if (!listedDraftKey(key)) continue;
      const draft = parseDraftView(revision);
      if (draft === "oversized") {
        unavailable++;
        continue;
      }
      if (!draft) continue;
      try {
        if (!meaningful(draft.value, key)) continue;
        if (drafts.length === 500) {
          limited = true;
          break;
        }
        drafts.push({ key, value: draft.value });
      } catch {
        /* Malformed old draft. */
      }
    }
  } catch {
    /* Storage unavailable; composer remains usable in memory. */
  }
  // Direct scoped lookup preserves an emptied selected editor even beyond the cap.
  if (
    selected &&
    draftCoordinates(selected) &&
    !drafts.some((entry) => entry.key === selected)
  ) {
    try {
      const raw = viewRevision(scope, selected);
      if (raw && raw.length <= MAX_DRAFT_VIEW_LENGTH)
        drafts.push({ key: selected, value: JSON.parse(raw) });
    } catch {
      /* Missing/malformed/removed draft has no list summary. */
    }
  }
  return { entries: drafts, limited, unavailable };
}

function* legacyDraftEntries(scope: string, prefix: string) {
  for (let i = 0; i < localStorage.length; i++) {
    const storageKey = localStorage.key(i);
    if (!storageKey?.startsWith(prefix)) continue;
    let pair: unknown;
    try {
      pair = JSON.parse(storageKey.slice(prefix.length));
    } catch {
      continue;
    }
    if (
      Array.isArray(pair) &&
      pair.length === 2 &&
      pair[0] === scope &&
      typeof pair[1] === "string" &&
      listedDraftKey(pair[1])
    )
      yield { key: pair[1], revision: localStorage.getItem(storageKey) };
  }
}

const conflictDraftPrefix = "buzz-draft-conflict.v1:";
const draftRetirementPrefix = "buzz-ret.v1:";
const draftRetirementKey = (scope: string, key: string) =>
  `${draftRetirementPrefix}${JSON.stringify([scope, key])}`;
const maxRetiredRevisions = 32;
const viewScopePurgeKey = (scope: string) =>
  `buzz-view-purge.v1:${JSON.stringify(scope)}`;

/** A leave invalidates window-local recovery even when its editor is closed. */
export function viewScopePurgeToken(scope: string) {
  if (draftStorage)
    return draftsLoaded ? draftStorage.purgeToken(scope) : undefined;
  try {
    return localStorage.getItem(viewScopePurgeKey(scope));
  } catch {
    return undefined;
  }
}

export function conflictDraftKey(scope: string, key: string) {
  return `${conflictDraftPrefix}${JSON.stringify([scope, key])}`;
}

const draftHandoffSuffix = ".pending";
const acceptedDraftSuffix = ".accepted";
const unpromotedDraftConflicts = new Map<
  string,
  { pending: string; raw: string }
>();

/** Reload checked the revision, but the existing handoff still holds the only copy. */
export function readUnpromotedDraftConflict(conflictKey: string) {
  const entry = unpromotedDraftConflicts.get(conflictKey);
  if (!entry) return;
  const backupKey = conflictKey + draftHandoffSuffix;
  if (sessionStorage.getItem(backupKey) !== entry.pending) {
    unpromotedDraftConflicts.delete(conflictKey);
    return;
  }
  return {
    raw: entry.raw,
    retire() {
      if (sessionStorage.getItem(backupKey) === entry.pending)
        sessionStorage.removeItem(backupKey);
      if (unpromotedDraftConflicts.get(conflictKey) === entry)
        unpromotedDraftConflicts.delete(conflictKey);
    },
  };
}

/** An older open tab may have saved again since migration. Offer its text
 * as a conflict so it cannot silently replace an IndexedDB revision. */
export function readLegacyDraftConflict(scope: string, key: string) {
  if (
    !draftStorage ||
    !isStoredDraft(key) ||
    isDraftAddress(key) ||
    key.endsWith(":files")
  )
    return;
  const storageKey = `buzz-view.v1:${JSON.stringify([scope, key])}`;
  const legacy = localStorage.getItem(storageKey);
  const purge = viewScopePurgeToken(scope);
  if (
    legacy === null ||
    purge === undefined ||
    purge !== localStorage.getItem(viewScopePurgeKey(scope)) ||
    legacy === viewRevision(scope, key) ||
    revisionDigest(legacy) ===
      draftStorage.record(scope, key)?.importedDigest ||
    draftWasRetired(scope, key, legacy, 0)
  )
    return;
  const cursor = draftRetirementCursor(scope, key);
  return {
    raw: `${JSON.stringify([purge, cursor])}\n${legacy}`,
    retire() {
      if (localStorage.getItem(storageKey) === legacy)
        localStorage.removeItem(storageKey);
    },
  };
}

export function stageDraftHandoff(
  scope: string,
  key: string,
  expected: DraftBaseline | undefined,
  revision: string | null,
  purge: string | null | undefined,
  cursor: number | undefined,
) {
  if (
    !draftStorage ||
    !isStoredDraft(key) ||
    expected === undefined ||
    purge === undefined
  )
    return;
  return stageDraftReceipt(
    conflictDraftKey(scope, key) + draftHandoffSuffix,
    JSON.stringify([purge, cursor, expected, revision]),
  );
}

/** Capture only the handoff inherited from the previous editor in this tab. */
export function captureDraftHandoff(scope: string, key: string) {
  const backupKey = conflictDraftKey(scope, key) + draftHandoffSuffix;
  try {
    const inherited = sessionStorage.getItem(backupKey);
    if (inherited === null) return;
    let retire = true;
    return () => {
      if (!retire) return;
      retire = false;
      removeDraftReceipt(backupKey, inherited);
    };
  } catch {
    // The tab can still read and write its canonical draft.
  }
}

/** Keep a compact receipt until the accepted revision is retired in IndexedDB. */
export function stageAcceptedDraft(
  scope: string,
  key: string,
  expected: string | null | undefined,
  replacement: string,
  purge: string | null | undefined,
  cursor: number | undefined,
) {
  if (
    !draftStorage ||
    !isStoredDraft(key) ||
    expected == null ||
    expected === replacement ||
    purge === undefined ||
    viewScopePurgeToken(scope) !== purge ||
    draftWasRetired(scope, key, expected, cursor)
  )
    return;
  return stageDraftReceipt(
    conflictDraftKey(scope, key) + acceptedDraftSuffix,
    JSON.stringify([purge, cursor, revisionDigest(expected), replacement]),
  );
}

function stageDraftReceipt(backupKey: string, value: string) {
  try {
    sessionStorage.setItem(backupKey, value);
    return () => removeDraftReceipt(backupKey, value);
  } catch {
    /* A normal draft flush can still commit in IndexedDB. */
  }
}

function removeDraftReceipt(key: string, expected: string) {
  try {
    if (sessionStorage.getItem(key) === expected)
      sessionStorage.removeItem(key);
  } catch {
    /* The saved revision is authoritative. */
  }
}

async function restoreAcceptedDrafts() {
  try {
    const receipts = Object.keys(sessionStorage).filter(
      (key) =>
        key.startsWith(conflictDraftPrefix) &&
        key.endsWith(acceptedDraftSuffix),
    );
    for (const receipt of receipts) {
      const raw = sessionStorage.getItem(receipt);
      if (raw === null) continue;
      let scope: string, key: string, digest: string, replacement: string;
      let purge: string | null, cursor: number | null;
      try {
        [scope, key] = JSON.parse(
          receipt.slice(
            conflictDraftPrefix.length,
            -acceptedDraftSuffix.length,
          ),
        );
        [purge, cursor, digest, replacement] = JSON.parse(raw);
      } catch {
        sessionStorage.removeItem(receipt);
        continue;
      }
      if (
        typeof scope === "string" &&
        typeof key === "string" &&
        isStoredDraft(key) &&
        typeof digest === "string" &&
        /^[a-f0-9]{64}$/.test(digest) &&
        typeof replacement === "string" &&
        viewScopePurgeToken(scope) === purge &&
        (await changeDraft(scope, key, null, replacement, purge, {
          type: "accept",
          digest,
          cursor: cursor ?? undefined,
        })) === "failed"
      )
        continue;
      if (sessionStorage.getItem(receipt) === raw)
        sessionStorage.removeItem(receipt);
    }
  } catch {
    /* IndexedDB remains authoritative when session storage is unavailable. */
  }
}

export const MAX_DRAFT_ATTACHMENTS = 10;

/** Apply only this editor's additions and removals to the saved attachment list. */
export function mergeDraftAttachments<T>(
  stored: readonly T[],
  before: readonly T[],
  after: readonly T[],
) {
  const prior = new Set(before.map((file) => JSON.stringify(file)));
  const wanted = new Set(after.map((file) => JSON.stringify(file)));
  const merged = stored.filter((file) => {
    const item = JSON.stringify(file);
    return !prior.has(item) || wanted.has(item);
  });
  const known = new Set(merged.map((file) => JSON.stringify(file)));
  for (const file of after) {
    const item = JSON.stringify(file);
    if (!prior.has(item) && !known.has(item)) {
      merged.push(file);
      known.add(item);
    }
  }
  if (merged.length <= MAX_DRAFT_ATTACHMENTS)
    return merged.length ? JSON.stringify(merged) : null;
}

function attachmentEntries(revision: string | null | undefined) {
  if (revision === null) return [];
  const draft = parseDraftView(revision);
  return draft && draft !== "oversized" && Array.isArray(draft.value)
    ? (draft.value as unknown[])
    : undefined;
}

// IndexedDB may abort when the document unloads before the debounce commits.
// Reopen the same tab with its last edit, using the original revision fence.
async function restoreDraftHandoffs() {
  try {
    const pending = Object.keys(sessionStorage).filter(
      (key) =>
        key.startsWith(conflictDraftPrefix) && key.endsWith(draftHandoffSuffix),
    );
    for (const backupKey of pending) {
      const conflictKey = backupKey.slice(0, -draftHandoffSuffix.length);
      const raw = sessionStorage.getItem(backupKey);
      if (raw === null) continue;
      let scope: string,
        key: string,
        revision: string | null,
        cursor: number | undefined;
      let purge: string | null, expected: DraftBaseline;
      try {
        [scope, key] = JSON.parse(
          conflictKey.slice(conflictDraftPrefix.length),
        );
        [purge, cursor, expected, revision] = JSON.parse(raw);
      } catch {
        sessionStorage.removeItem(backupKey);
        continue;
      }
      if (
        typeof scope === "string" &&
        typeof key === "string" &&
        isStoredDraft(key) &&
        (revision === null || typeof revision === "string") &&
        (expected === null ||
          typeof expected === "string" ||
          (Array.isArray(expected) &&
            expected.every(
              (value) => value === null || typeof value === "string",
            ))) &&
        viewScopePurgeToken(scope) === purge &&
        (revision === null ||
          !draftWasRetired(scope, key, revision, cursor ?? undefined))
      ) {
        const result = await changeDraft(
          scope,
          key,
          expected,
          revision,
          purge,
          {
            type: "replay",
            cursor: cursor ?? undefined,
          },
        );
        const attachmentEdit = key.endsWith(":files");
        if (
          attachmentEdit &&
          result !== "saved" &&
          viewScopePurgeToken(scope) === purge
        )
          continue;
        if (
          result !== "saved" &&
          revision !== null &&
          !attachmentEdit &&
          viewScopePurgeToken(scope) === purge &&
          !draftWasRetired(scope, key, revision, cursor ?? undefined)
        ) {
          const conflict = `${JSON.stringify([purge, cursor])}\n${revision}`;
          try {
            sessionStorage.setItem(conflictKey, conflict);
          } catch {
            // Full storage can hold the existing handoff even when it cannot
            // duplicate it. Let the editor use that copy and replay other keys.
            unpromotedDraftConflicts.set(conflictKey, {
              pending: raw,
              raw: conflict,
            });
            continue;
          }
        }
      }
      sessionStorage.removeItem(backupKey);
    }
  } catch {
    /* Keep the handoff if session storage can't rewrite it. */
  }
}

function retirementHistory(scope: string, key: string): RetirementHistory {
  if (draftStorage && isStoredDraft(key))
    return draftStorage.record(scope, key)?.history ?? [0];
  return JSON.parse(
    localStorage.getItem(draftRetirementKey(scope, key)) ?? "[0]",
  );
}

export function draftRetirementCursor(scope: string, key: string) {
  try {
    return retirementHistory(scope, key)[0];
  } catch {
    return undefined;
  }
}

export function draftWasRetired(
  scope: string,
  key: string,
  revision: string,
  cursor: number | undefined,
) {
  try {
    return wasRetired(retirementHistory(scope, key), revision, cursor);
  } catch {
    return false;
  }
}

function wasRetired(
  history: RetirementHistory,
  revision: string,
  cursor: number | undefined,
) {
  return wasDigestRetired(history, revisionDigest(revision), cursor);
}

function wasDigestRetired(
  [end, ...revisions]: RetirementHistory,
  digest: string,
  cursor: number | undefined,
) {
  return (
    cursor !== undefined &&
    revisions
      .slice(Math.max(0, cursor - end + revisions.length))
      .includes(digest)
  );
}

function rememberRetirement(
  record: DraftRecord,
  revision: string,
): DraftRecord {
  return rememberRetirementDigest(record, revisionDigest(revision));
}

function rememberRetirementDigest(
  record: DraftRecord,
  digest: string,
): DraftRecord {
  const [end, ...previous] = record.history ?? [0];
  return {
    ...record,
    history: [end + 1, ...previous.slice(1 - maxRetiredRevisions), digest],
  };
}

function recordDraftRetirement(scope: string, key: string, revision: string) {
  try {
    const [end, ...previous] = retirementHistory(scope, key);
    const digest = revisionDigest(revision);
    const recent = previous.slice(1 - maxRetiredRevisions);
    for (const revisions of [[...recent, digest], [digest]]) {
      try {
        localStorage.setItem(
          draftRetirementKey(scope, key),
          JSON.stringify([end + 1, ...revisions]),
        );
        return;
      } catch {
        // Retry with one exact receipt. Keep prior receipts if it cannot fit.
      }
    }
  } catch {
    // Storage failure must not prevent clearing the draft itself.
  }
}

function clearScopedStorage(storage: Storage, prefix: string) {
  const stale: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) stale.push(key);
  }
  for (const key of stale) storage.removeItem(key);
}

/** Forgets every key saved under one scope, for a community the viewer has left. */
export function clearViewScope(scope: string) {
  const keyPrefix = `${JSON.stringify([scope]).slice(0, -1)},`;
  const purgeKey = viewScopePurgeKey(scope);
  const token = crypto.randomUUID();
  if (draftStorage) {
    for (const key of unpromotedDraftConflicts.keys())
      if (key.startsWith(`${conflictDraftPrefix}${keyPrefix}`))
        unpromotedDraftConflicts.delete(key);
    const cleanups = [
      draftStorage.purge(scope, token),
      Promise.resolve().then(() => {
        clearScopedStorage(localStorage, `buzz-view.v1:${keyPrefix}`);
        clearScopedStorage(
          localStorage,
          `${draftRetirementPrefix}${keyPrefix}`,
        );
      }),
      Promise.resolve().then(() => {
        if (typeof sessionStorage !== "undefined")
          clearScopedStorage(
            sessionStorage,
            `${conflictDraftPrefix}${keyPrefix}`,
          );
      }),
    ];
    return Promise.allSettled(cleanups).then((results) => {
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    });
  }
  let retry = false;
  try {
    localStorage.setItem(purgeKey, token);
  } catch {
    // Removing the old scope can free enough quota to record the purge.
    retry = true;
  }
  clearScopedStorage(localStorage, `buzz-view.v1:${keyPrefix}`);
  clearScopedStorage(localStorage, `${draftRetirementPrefix}${keyPrefix}`);
  try {
    if (retry) localStorage.setItem(purgeKey, token);
  } finally {
    changed(scope);
    if (typeof sessionStorage !== "undefined")
      clearScopedStorage(sessionStorage, `${conflictDraftPrefix}${keyPrefix}`);
  }
}

/** Forgets one key in every scope where it holds `value`, as when the thing it
 * names is deleted. */
export function clearViewValue(key: string, value: unknown) {
  const revision = JSON.stringify(value);
  const scopes: string[] = [];
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const storageKey = localStorage.key(index);
      if (!storageKey?.startsWith("buzz-view.v1:")) continue;
      let pair: unknown;
      try {
        pair = JSON.parse(storageKey.slice("buzz-view.v1:".length));
      } catch {
        continue;
      }
      if (
        Array.isArray(pair) &&
        typeof pair[0] === "string" &&
        pair[1] === key &&
        localStorage.getItem(storageKey) === revision
      )
        scopes.push(pair[0]);
    }
    for (const scope of scopes)
      localStorage.removeItem(`buzz-view.v1:${JSON.stringify([scope, key])}`);
  } catch {
    /* Storage unavailable; nothing was saved to forget. */
  }
  for (const scope of scopes) changed(scope, key);
}

/** Recovery callers must confirm cleanup before retiring their durable operation. */
export function clearView(scope: string, ...keys: string[]) {
  if (draftStorage && keys.some(isStoredDraft)) {
    const drafts = keys.filter(isStoredDraft);
    const metadata = keys.filter((key) => !isStoredDraft(key));
    return draftStorage
      .erase(scope, drafts, (record) => ({
        ...rememberRetirement(record, record.revision ?? ""),
        revision: null,
      }))
      .then(() => {
        if (metadata.length) clearView(scope, ...metadata);
      });
  }
  const removed: RemovedView[] = [];
  for (const key of keys) {
    const storageKey = `buzz-view.v1:${JSON.stringify([scope, key])}`;
    const revision = localStorage.getItem(storageKey);
    localStorage.removeItem(storageKey);
    if (localStorage.getItem(storageKey) !== null)
      throw new Error("Could not clear the saved message. Try again.");
    if (revision !== null) removed.push({ key, revision });
  }
  for (const { key, revision } of removed)
    if (draftCoordinates(key)) recordDraftRetirement(scope, key, revision);
  changed(scope, keys.length === 1 ? keys[0] : undefined, removed);
}
