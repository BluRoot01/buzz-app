import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { traceDraft } from "./draft-diagnostics";

// View intent is durable and explicitly partitioned; connection generations are not storage keys.
type RemovedView = {
  key: string;
  revision: string;
  expectedFiles?: string | null;
  transferId?: string | undefined;
};
type ViewListener = (key?: string, removed?: readonly RemovedView[]) => void;
const viewListeners = new Map<string, Set<ViewListener>>();
const draftMovePrefix = "scheduled-move:";
export const draftMoveKey = (key: string) => `${draftMovePrefix}${key}`;
const draftKeyForMove = (key: string) =>
  key.startsWith(draftMovePrefix)
    ? key.slice(draftMovePrefix.length)
    : undefined;
const storageKeyOf = (scope: string, key: string) =>
  `buzz-view.v1:${JSON.stringify([scope, key])}`;
const scheduledCaptionPrefix = "buzz-scheduled-caption.v1:";
const scheduledCaptionKey = (scope: string, key: string) =>
  `${scheduledCaptionPrefix}${JSON.stringify([scope, key])}`;
type ScheduledCaption = {
  expected: string | null;
  replacement: string;
};
function scheduledCaption(scope: string, key: string) {
  if (!draftCoordinates(key)) return;
  const serialized = localStorage.getItem(scheduledCaptionKey(scope, key));
  if (serialized)
    return { ...(JSON.parse(serialized) as ScheduledCaption), serialized };
}
const uploadRetirementPrefix = "buzz-upload-retired.v1:";
const uploadRetirementKey = (scope: string, key: string) =>
  `${uploadRetirementPrefix}${JSON.stringify([scope, key])}`;
function uploadRetirement(scope: string, key: string) {
  const raw = localStorage.getItem(uploadRetirementKey(scope, key));
  return raw
    ? (JSON.parse(raw) as {
        expected: string | null;
        removed: string;
        transferId?: string;
      })
    : undefined;
}
const isDraftFiles = (key: string) =>
  key.endsWith(":files") && Boolean(draftCoordinates(key.slice(0, -6)));
type DraftMoveStage = Readonly<{ expected: string | null; revision: string }>;
function draftMoveStage(
  scope: string,
  key: string,
): DraftMoveStage | undefined {
  if (!draftCoordinates(key)) return;
  const raw = localStorage.getItem(storageKeyOf(scope, draftMoveKey(key)));
  if (!raw) return;
  let stage: DraftMoveStage | undefined;
  try {
    const move = JSON.parse(raw);
    if (move?.confirmed === true) stage = move.stage;
  } catch {
    return undefined;
  }
  if (
    stage &&
    (stage.expected === null || typeof stage.expected === "string") &&
    typeof stage.revision === "string"
  )
    return stage;
}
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
const newMessageDraftKey =
  /^direct-message:draft:([0-9a-f]{64}(?:\.[0-9a-f]{64}){0,7})$/;
/** Earlier builds' single New message draft, to whoever To held; now only
 * a draft to nobody yet, which those builds could leave. */
export const NEW_MESSAGE_DRAFT = "direct-message:new-draft";
/** Whom the New message page's shown draft is for, which names where it is
 * kept: its To, or while To is emptied to replace someone, the recipients
 * it last had. */
export const NEW_MESSAGE_DRAFT_FOR = "direct-message:draft-for";
/** Where a new direct message's draft is kept: under its recipients, since
 * it has no channel until its first send. */
export const newMessageDraftKeyFor = (
  pubkeys: readonly [string, ...string[]],
) => `direct-message:draft:${[...new Set(pubkeys)].sort().join(".")}`;
/** The recipients of a new direct message's waiting draft. */
export function newMessageDraftRecipients(key: string) {
  return newMessageDraftKey.exec(key)?.[1]?.split(".");
}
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
  const destination = key ? draftKeyForMove(key) : undefined;
  for (const listener of viewListeners.get(scope) ?? []) {
    listener(key, removed);
    if (destination) listener(destination);
    if (key && isDraftFiles(key)) listener(key.slice(0, -6));
  }
};
/** Same durable view keys as the composer; no parallel draft store or index. */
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
      if (event.key.startsWith(scheduledCaptionPrefix)) {
        const pair: unknown = JSON.parse(
          event.key.slice(scheduledCaptionPrefix.length),
        );
        if (
          Array.isArray(pair) &&
          pair[0] === scope &&
          typeof pair[1] === "string"
        ) {
          const key = pair[1];
          const retired = scheduledCaption(scope, key);
          notify(
            key,
            retired?.expected &&
              viewRevision(scope, key) === retired.replacement
              ? [{ key, revision: retired.expected }]
              : undefined,
          );
        }
        return;
      }
      if (event.key.startsWith(uploadRetirementPrefix)) {
        const pair: unknown = JSON.parse(
          event.key.slice(uploadRetirementPrefix.length),
        );
        if (
          Array.isArray(pair) &&
          pair[0] === scope &&
          typeof pair[1] === "string" &&
          event.newValue !== null
        ) {
          const key = pair[1];
          const retired = JSON.parse(event.newValue);
          if (typeof retired?.removed === "string") notify(key.slice(0, -6));
          notify(key, [
            {
              key,
              revision: retired.removed,
              expectedFiles: retired.expected,
              transferId: retired.transferId,
            },
          ]);
        }
        return;
      }
      const prefix = event.key.startsWith(draftRetirementPrefix)
        ? draftRetirementPrefix
        : "buzz-view.v1:";
      if (!event.key.startsWith(prefix)) return;
      const pair: unknown = JSON.parse(event.key.slice(prefix.length));
      if (Array.isArray(pair) && pair[0] === scope) {
        const key = typeof pair[1] === "string" ? pair[1] : undefined;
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
        const destination = key ? draftKeyForMove(key) : undefined;
        if (destination) notify(destination);
        if (key && isDraftFiles(key)) notify(key.slice(0, -6));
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
export function viewRevision(
  scope: string,
  key: string,
): string | null | undefined {
  try {
    const stored = localStorage.getItem(storageKeyOf(scope, key));
    if (
      stored !== null &&
      isDraftFiles(key) &&
      uploadRetirement(scope, key)?.expected === stored
    )
      return null;
    const stage = draftMoveStage(scope, key);
    const draft = stage?.expected === stored ? stage.revision : stored;
    const retired = scheduledCaption(scope, key);
    return retired &&
      retired.expected === draft &&
      viewRevision(scope, `${key}:files`) === null
      ? retired.replacement
      : draft;
  } catch {
    return undefined;
  }
}
export function writeView(scope: string, key: string, value: unknown) {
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
  expected?: string | null,
) {
  let phase: "write-failed" | "notify-failed" = "write-failed";
  try {
    traceDraft(scope, key, "write");
    const storageKey = storageKeyOf(scope, key);
    const stage = draftMoveStage(scope, key);
    const retiredCaption = scheduledCaption(scope, key);
    const adopting =
      stage &&
      stage.expected === localStorage.getItem(storageKey) &&
      (stage.revision === expected ||
        (retiredCaption?.expected === stage.revision &&
          retiredCaption.replacement === expected &&
          viewRevision(scope, key) === expected));
    localStorage.setItem(storageKey, revision);
    // An editor can explicitly write the same caption again as a new draft.
    if (
      retiredCaption?.expected === revision &&
      localStorage.getItem(storageKey) === revision &&
      localStorage.getItem(scheduledCaptionKey(scope, key)) ===
        retiredCaption.serialized
    )
      localStorage.removeItem(scheduledCaptionKey(scope, key));
    // A fresh attachment save may intentionally reuse the same descriptors.
    if (
      isDraftFiles(key) &&
      localStorage.getItem(storageKey) === revision &&
      uploadRetirement(scope, key)?.expected === revision
    )
      localStorage.removeItem(uploadRetirementKey(scope, key));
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
    // A normal draft save can adopt the staged move. A conflicting write
    // leaves the journal intact so its confirmed-cancelled payload survives.
    if (adopting && current !== stage?.revision) {
      localStorage.removeItem(storageKeyOf(scope, draftMoveKey(key)));
      changed(scope, draftMoveKey(key));
    }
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
  try {
    return writeViewRevision(
      scope,
      key,
      JSON.stringify(value),
      undefined,
      expected,
    )
      ? "saved"
      : "failed";
  } catch {
    return "failed";
  }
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
  return writeViewRevision(scope, key, revision, undefined, expected)
    ? "saved"
    : "failed";
}

/** Stage a cancelled schedule in the one ordinary draft slot. The journal
 * supplies the revision only while the underlying destination is unchanged.
 * A concurrent commit therefore wins without overwriting either draft. */
export function stageDraftMove(
  scope: string,
  key: string,
  expected: string | null,
  journal: object,
  revision: string,
) {
  if (viewRevision(scope, key) !== expected) return "changed";
  const stage: DraftMoveStage = { expected, revision };
  if (!writeView(scope, draftMoveKey(key), { ...journal, stage }))
    return "failed";
  return viewRevision(scope, key) === revision ? "saved" : "changed";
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
  return writeViewRevision(
    scope,
    key,
    replacement,
    expected ?? undefined,
    expected,
  )
    ? "saved"
    : "failed";
}

/** Retire only the caption whose submitted upload selection is now absent.
 * Peer uploads can appear before or after this receipt without losing their caption. */
export function retireScheduledCaption(
  scope: string,
  key: string,
  expected: string | null,
  replacement: string,
): "saved" | "changed" | "failed" {
  const current = viewRevision(scope, key);
  const files = viewRevision(scope, `${key}:files`);
  if (current === undefined || files === undefined) return "failed";
  if (current !== expected || files !== null) return "changed";
  try {
    localStorage.setItem(
      scheduledCaptionKey(scope, key),
      JSON.stringify({ expected, replacement }),
    );
    if (viewRevision(scope, key) !== replacement) return "changed";
    if (expected !== null) recordDraftRetirement(scope, key, expected);
    changed(
      scope,
      key,
      expected === null ? undefined : [{ key, revision: expected }],
    );
    return "saved";
  } catch {
    return "failed";
  }
}

export function scheduledCaptionWasRetired(
  scope: string,
  key: string,
  submitted: string,
) {
  try {
    const retired = scheduledCaption(scope, key);
    return (
      retired?.expected === submitted &&
      viewRevision(scope, key) === retired.replacement
    );
  } catch {
    return false;
  }
}

/** A new file selected on the cleared caption belongs to the next draft. An
 * upload that started on the submitted caption can still preserve its draft. */
export function materializeScheduledCaption(
  scope: string,
  key: string,
  seen: string | null,
) {
  try {
    const retired = scheduledCaption(scope, key);
    if (!retired || retired.replacement !== seen) return true;
    const stage = draftMoveStage(scope, key);
    const storageKey = storageKeyOf(scope, key);
    const stored = localStorage.getItem(storageKey);
    const source = stage?.expected === stored ? stage.revision : stored;
    // Once the user replaces the cleared caption, this receipt no longer
    // protects that source. A peer upload can still uncover the original.
    if (source !== retired.expected) return true;
    if (viewRevision(scope, key) !== seen) return false;
    if (replaceViewRevision(scope, key, seen, retired.replacement) !== "saved")
      return false;
    if (
      stage?.revision === retired.expected &&
      draftMoveStage(scope, key)?.revision === stage.revision
    )
      clearView(scope, draftMoveKey(key));
    const receiptKey = scheduledCaptionKey(scope, key);
    if (
      localStorage.getItem(storageKey) === retired.replacement &&
      localStorage.getItem(receiptKey) === retired.serialized
    )
      localStorage.removeItem(receiptKey);
    return true;
  } catch {
    return false;
  }
}

/** Recover a confirmed schedule interrupted between retiring files and the caption. */
export function attachmentViewWasRetired(
  scope: string,
  key: string,
  expected: string | null,
) {
  try {
    return (
      expected !== null &&
      uploadRetirement(scope, key)?.expected === expected &&
      localStorage.getItem(storageKeyOf(scope, key)) === expected
    );
  } catch {
    return false;
  }
}

/** Hide only the uploaded revision that was accepted. Keeping the underlying
 * value prevents a concurrent upload from being overwritten by retirement. */
export function retireAttachmentView(
  scope: string,
  key: string,
  expected: string | null,
  removed = expected,
  transferId?: string,
): "saved" | "changed" | "failed" {
  if (!isDraftFiles(key)) return "failed";
  const current = viewRevision(scope, key);
  if (current === undefined) return "failed";
  if (current !== expected) return "changed";
  if (removed === null) return "saved";
  try {
    localStorage.setItem(
      uploadRetirementKey(scope, key),
      JSON.stringify({ expected, removed, transferId }),
    );
    changed(scope, key, [
      { key, revision: removed, expectedFiles: expected, transferId },
    ]);
    return viewRevision(scope, key) === null ? "saved" : "changed";
  } catch {
    return "failed";
  }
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

/** Read a bounded collection of scoped recovery records. */
export function listViewKeys(scope: string, prefix: string, limit: number) {
  const base = `buzz-view.v1:${JSON.stringify([scope]).slice(0, -1)},`;
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length && keys.length < limit; i++) {
      const name = localStorage.key(i);
      if (!name?.startsWith(base)) continue;
      try {
        const key: unknown = JSON.parse(name.slice(base.length, -1));
        if (typeof key === "string" && key.startsWith(prefix)) keys.push(key);
      } catch {
        // Skip a malformed storage key without hiding other recovery records.
      }
    }
  } catch {
    // The next checked journal write reports inaccessible storage.
  }
  return keys;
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
  const seen = new Set<string>();
  let limited = false;
  let unavailable = 0;
  try {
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
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        pair[0] !== scope ||
        typeof pair[1] !== "string"
      )
        continue;
      const key = draftKeyForMove(pair[1]) ?? pair[1];
      if (seen.has(key) || !listedDraftKey(key)) continue;
      seen.add(key);
      const draft = parseDraftView(viewRevision(scope, key));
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
    listedDraftKey(selected) &&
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

const conflictDraftPrefix = "buzz-draft-conflict.v1:";
const draftRetirementPrefix = "buzz-ret.v1:";
const draftRetirementKey = (scope: string, key: string) =>
  `${draftRetirementPrefix}${JSON.stringify([scope, key])}`;
const maxRetiredRevisions = 32;
const viewScopePurgeKey = (scope: string) =>
  `buzz-view-purge.v1:${JSON.stringify(scope)}`;

/** A leave invalidates window-local recovery even when its editor is closed. */
export function viewScopePurgeToken(scope: string) {
  try {
    return localStorage.getItem(viewScopePurgeKey(scope));
  } catch {
    return undefined;
  }
}

export function conflictDraftKey(scope: string, key: string) {
  return `${conflictDraftPrefix}${JSON.stringify([scope, key])}`;
}

function retirementHistory(scope: string, key: string): [number, ...string[]] {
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

const revisionDigest = (revision: string) =>
  bytesToHex(sha256(utf8ToBytes(revision)));

export function draftWasRetired(
  scope: string,
  key: string,
  revision: string,
  cursor: number | undefined,
) {
  if (cursor === undefined) return false;
  try {
    const [end, ...revisions] = retirementHistory(scope, key);
    return revisions
      .slice(Math.max(0, cursor - end + revisions.length))
      .includes(revisionDigest(revision));
  } catch {
    return false;
  }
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
  let retry = false;
  try {
    localStorage.setItem(purgeKey, token);
  } catch {
    // Removing the old scope can free enough quota to record the purge.
    retry = true;
  }
  clearScopedStorage(localStorage, `buzz-view.v1:${keyPrefix}`);
  clearScopedStorage(localStorage, `${draftRetirementPrefix}${keyPrefix}`);
  clearScopedStorage(localStorage, `${uploadRetirementPrefix}${keyPrefix}`);
  clearScopedStorage(localStorage, `${scheduledCaptionPrefix}${keyPrefix}`);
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
  const removed: RemovedView[] = [];
  for (const key of keys) {
    const storageKey = `buzz-view.v1:${JSON.stringify([scope, key])}`;
    const revision = viewRevision(scope, key);
    const stage = draftMoveStage(scope, key);
    if (stage && stage.revision === revision) {
      localStorage.removeItem(storageKeyOf(scope, draftMoveKey(key)));
      changed(scope, draftMoveKey(key));
    }
    localStorage.removeItem(storageKey);
    if (isDraftFiles(key))
      localStorage.removeItem(uploadRetirementKey(scope, key));
    if (draftCoordinates(key))
      localStorage.removeItem(scheduledCaptionKey(scope, key));
    if (localStorage.getItem(storageKey) !== null)
      throw new Error("Could not clear the saved message. Try again.");
    if (revision != null) removed.push({ key, revision });
  }
  for (const { key, revision } of removed)
    if (draftCoordinates(key)) recordDraftRetirement(scope, key, revision);
  changed(scope, keys.length === 1 ? keys[0] : undefined, removed);
}
