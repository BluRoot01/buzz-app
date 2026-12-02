import { validateRecording, type VoiceRecording } from "../relay/voice-media";
import { useState, useSyncExternalStore } from "react";
import type { ComposerSession } from "./composer-session";
import {
  UPLOAD_MAX_BYTES,
  UploadError,
  isUploadedAttachment,
  type UploadedAttachment,
  type UploadProgress,
} from "../relay/attachments";
import { prepareAttachment } from "./prepare-attachment";
import {
  draftRetirementCursor,
  draftWasRetired,
  initializeDraftStorage,
  MAX_DRAFT_ATTACHMENTS,
  mergeDraftAttachments,
  parseDraftView,
  readView,
  saveDraftRevision,
  stageDraftHandoff,
  subscribeView,
  viewRevision,
  viewScopePurgeToken,
} from "../../shared/view-state";

export type DraftAttachment = Readonly<{
  id: string;
  file: File;
  voice?: UploadedAttachment["voice"];
  status: "queued" | "preparing" | "uploading" | "ready" | "error";
  uploaded?: UploadedAttachment;
  error?: string | undefined;
  missingEncoder?: boolean | undefined;
  /** The relay refused this file's type, so the same bytes cannot upload. */
  unsupported?: true | undefined;
  /** Host-reported bytes for the current prepared transfer. */
  transfer?: Readonly<{ sent: number; total: number }> | undefined;
}>;
export type AttachmentDraft = {
  snapshot(): readonly DraftAttachment[];
  storageFailed(): boolean;
  waitForSave(): boolean | Promise<boolean>;
  captureClear(): () => void;
  retrySave(): void;
  subscribe(listener: () => void): () => void;
  /** Admits the files that fit, in order. A lone file that does not fit throws
   * why; otherwise one sentence per reason names the first files left out
   * and counts the rest. `folders` are the files a drop found to be folders. */
  add(
    files: readonly File[],
    recording?: VoiceRecording,
    folders?: ReadonlySet<File>,
  ): readonly string[];
  addUploaded(attachment: UploadedAttachment): void;
  adopt(files: readonly DraftAttachment[]): boolean;
  prepareForSend(signal: AbortSignal): Promise<readonly UploadedAttachment[]>;
  remove(id: string): void;
  retry(id: string): void;
  cancel(): void;
  resume(): void;
  clear(): void;
};
type UploadTask = {
  controller: AbortController;
  settled(): void;
  update(id: string, change: Partial<DraftAttachment>): void;
};
type DraftWork = {
  items: readonly DraftAttachment[];
  active: Map<string, UploadTask>;
  pending: Map<string, Promise<UploadedAttachment>>;
};
const handoffs = new WeakMap<
  AttachmentDraft,
  {
    syncSavedFiles(): void;
    take(): DraftWork;
    receive(work: DraftWork, movedStorage: boolean): void;
  }
>();

/** Send transfers the existing upload owner; clearing the composer cannot abort it. */
export function transferAttachmentDraft(
  source: AttachmentDraft,
  target: AttachmentDraft,
  movedStorage = false,
) {
  if (source === target || target.snapshot().length)
    throw new Error("Attachment upload handoff unavailable");
  const from = handoffs.get(source),
    to = handoffs.get(target);
  const files = source.snapshot();
  if (!movedStorage && files.every((item) => item.uploaded)) {
    target.adopt(files);
    source.clear();
    return;
  }
  if (!from || !to) throw new Error("Attachment upload handoff unavailable");
  if (movedStorage) {
    from.syncSavedFiles();
    to.syncSavedFiles();
  }
  to.receive(from.take(), movedStorage);
}

const drafts = new WeakMap<ComposerSession, Map<string, AttachmentDraft>>();

/** Files held for a composer `key`, without creating its draft. */
export function attachmentDraftCount(session: ComposerSession, key: string) {
  return drafts.get(session)?.get(key)?.snapshot().length ?? 0;
}
const countListeners = new WeakMap<ComposerSession, Set<() => void>>();
/** Hear when any of the session's drafts gains or loses files, including
 * drafts whose composer is no longer mounted. */
export function subscribeAttachmentDraftCounts(
  session: ComposerSession,
  listener: () => void,
) {
  let listeners = countListeners.get(session);
  if (!listeners) {
    listeners = new Set();
    countListeners.set(session, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const MAX_ATTACHMENT_FILES = MAX_DRAFT_ATTACHMENTS;
const MAX_RETAINED_BYTES = 2 * UPLOAD_MAX_BYTES;
/** A refusal names this many files, then counts the rest. */
const NAMED_REFUSALS = 3;
const FOLDER = "Folders can’t be attached.";
const listed = (names: readonly string[]) =>
  names.length > NAMED_REFUSALS
    ? `${names.slice(0, NAMED_REFUSALS).join(", ")} and ${names.length - NAMED_REFUSALS} more`
    : names.join(", ");
/** One sentence for the files the relay refused for their type. */
export const unsupportedTypes = (names: readonly string[]) =>
  `${listed(names)} ${names.length === 1 ? "isn’t a supported file type" : "aren’t supported file types"}.`;

/** A composer's view scope and key for its uploaded files. */
type SavedFiles = readonly [scope: string, key: string];

const uploadedItem = (attachment: UploadedAttachment): DraftAttachment => ({
  id: crypto.randomUUID(),
  file: new File([], attachment.name, { type: attachment.type }),
  status: "ready",
  uploaded: attachment,
  ...(attachment.voice ? { voice: attachment.voice } : {}),
});

function storedAttachments(value: unknown) {
  return (Array.isArray(value) ? value : []).filter(isUploadedAttachment);
}

function restoreFiles([scope, key]: SavedFiles) {
  return storedAttachments(readView(scope, key, []));
}

/** Tab-local files survive navigation. With `saved`, uploaded files also
 * survive reload; local bytes still upload in this tab only. Delivery remains
 * outbox-owned. A new chat's draft uploads before its channel exists. */
export function attachmentDraft(
  session: ComposerSession,
  key: string,
  channelId: string,
  newChat = false,
  saved?: SavedFiles,
): AttachmentDraft {
  let partition = drafts.get(session);
  if (!partition) {
    partition = new Map();
    drafts.set(session, partition);
  }
  const existing = partition.get(key);
  if (existing) return existing;
  const owners = partition;
  let items: readonly DraftAttachment[] = saved
    ? restoreFiles(saved).slice(0, MAX_ATTACHMENT_FILES).map(uploadedItem)
    : [];
  const listeners = new Set<() => void>();
  let paused = false;
  let active = new Map<string, UploadTask>();
  let pending = new Map<string, Promise<UploadedAttachment>>();
  const uploadedFiles = () =>
    items.flatMap((item) => (item.uploaded ? [item.uploaded] : []));
  // Keep this window's last committed set separate from peer additions.
  let savedFiles = uploadedFiles();
  let filesRevision = saved && viewRevision(...saved);
  let retirementCursor = saved && draftRetirementCursor(...saved);
  let purgeToken = saved && viewScopePurgeToken(saved[0]);
  let saving: Promise<void> | undefined;
  let savingRevision: string | null | undefined;
  let scheduled: string | undefined;
  let retireHandoff: (() => void) | undefined;
  let storageFailed = false;
  let stopWatchingStorage: (() => void) | undefined;
  function releaseIdleOwner() {
    // A reopened composer must still see removals while storage catches up.
    if (
      !listeners.size &&
      !items.length &&
      !saving &&
      !storageFailed &&
      owners.get(key) === store
    )
      owners.delete(key);
  }
  const merge = (
    base: string | null | undefined,
    files: readonly UploadedAttachment[],
  ) => {
    const parsed = parseDraftView(base);
    const records = storedAttachments(
      parsed && parsed !== "oversized" ? parsed.value : undefined,
    );
    return mergeDraftAttachments(records, savedFiles, files);
  };
  const stageLatest = () => {
    if (!saved || filesRevision === undefined) return;
    const next = merge(filesRevision, uploadedFiles());
    if (next === undefined) return;
    retireHandoff =
      stageDraftHandoff(
        ...saved,
        savingRevision === undefined
          ? filesRevision
          : [filesRevision, savingRevision],
        next,
        purgeToken,
        retirementCursor,
      ) ?? retireHandoff;
  };
  const save = () => {
    if (!saved) return;
    const revision = JSON.stringify(uploadedFiles());
    if (
      saving
        ? scheduled === revision
        : revision === JSON.stringify(savedFiles) && !storageFailed
    )
      return;
    scheduled = revision;
    // Uploaded descriptors and removals can outlive the composer while their
    // IndexedDB transaction is queued. Stage the latest visible revision now.
    if (saving) stageLatest();
    const persist = () => {
      let files = uploadedFiles();
      if (
        JSON.stringify(files) === JSON.stringify(savedFiles) &&
        !storageFailed
      )
        return;
      const update = (
        result: "saved" | "changed" | "failed",
        stored: string | null,
      ) => {
        savingRevision = undefined;
        if (result === "saved") {
          savedFiles = files;
          filesRevision = stored;
          retirementCursor = draftRetirementCursor(...saved);
          if (JSON.stringify(files) === JSON.stringify(uploadedFiles())) {
            retireHandoff?.();
            retireHandoff = undefined;
          } else stageLatest();
        }
        const failed = result !== "saved";
        if (storageFailed !== failed) {
          storageFailed = failed;
          for (const listener of listeners) listener();
        }
      };
      const write = (next: string | null) => {
        savingRevision = next;
        stageLatest();
        return saveDraftRevision(...saved, filesRevision, next, purgeToken);
      };
      const next = merge(filesRevision, files);
      if (next === undefined) return update("failed", null);
      const result = write(next);
      if (result instanceof Promise)
        return result.then(async (result) => {
          if (result !== "changed") return update(result, next);
          if (viewScopePurgeToken(saved[0]) !== purgeToken)
            return update("changed", next);
          const current = viewRevision(...saved);
          if (
            typeof filesRevision === "string" &&
            draftWasRetired(...saved, filesRevision, retirementCursor)
          ) {
            const retired = new Set(
              savedFiles.map((file) => JSON.stringify(file)),
            );
            items = items.filter(
              (item) =>
                !item.uploaded || !retired.has(JSON.stringify(item.uploaded)),
            );
            files = uploadedFiles();
            savedFiles = [];
            announce();
          }
          filesRevision = current;
          retirementCursor = draftRetirementCursor(...saved);
          savingRevision = undefined;
          const merged = merge(current, files);
          if (merged === undefined) return update("failed", null);
          update(await write(merged), merged);
        });
      update(result, next);
    };
    const pending = saving ? saving.then(persist) : persist();
    if (pending) {
      const tracked = pending.finally(() => {
        if (saving === tracked) {
          saving = undefined;
          releaseIdleOwner();
        }
      });
      saving = tracked;
    }
  };
  let count = items.length;
  const announce = () => {
    for (const listener of listeners) listener();
    if (items.length === count) return;
    count = items.length;
    for (const listener of countListeners.get(session) ?? []) listener();
  };
  const emit = () => {
    announce();
    save();
  };
  const replace = (id: string, change: Partial<DraftAttachment>) => {
    items = items.map((item) =>
      item.id === id
        ? {
            ...item,
            ...change,
            ...("error" in change && change.error === undefined
              ? { error: undefined }
              : {}),
          }
        : item,
    );
    emit();
  };
  function cancelActive(retryRequired = true) {
    paused = true;
    for (const task of active.values()) task.controller.abort();
    active.clear();
    pending.clear();
    items = items.map((item) =>
      item.status === "queued" ||
      item.status === "preparing" ||
      item.status === "uploading"
        ? {
            ...item,
            status: retryRequired ? "error" : "queued",
            error: retryRequired
              ? "Upload paused. Retry to continue."
              : undefined,
            transfer: undefined,
          }
        : item,
    );
    emit();
  }
  function abortReason(signal: AbortSignal) {
    return signal.reason instanceof Error
      ? signal.reason
      : new DOMException("Upload cancelled.", "AbortError");
  }
  function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(abortReason(signal));
      signal.addEventListener("abort", abort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener("abort", abort);
          if (signal.aborted) reject(abortReason(signal));
          else resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      );
    });
  }
  async function prepareOne(
    item: DraftAttachment,
    signal: AbortSignal,
  ): Promise<UploadedAttachment> {
    if (item.uploaded) return item.uploaded;
    const attachments = session.attachments;
    const upload = newChat
      ? attachments?.uploadForNewChat
      : attachments &&
        ((file: File, signal: AbortSignal, progress: UploadProgress) =>
          attachments.upload(file, channelId, signal, progress));
    if (!attachments || !upload) throw new UploadError("unavailable");
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    const owner = active;
    const task: UploadTask = { controller, update: replace, settled: pump };
    owner.set(item.id, task);
    task.update(item.id, {
      status: "preparing",
      error: undefined,
      transfer: undefined,
    });
    try {
      const prepared = await (attachments.prepare ?? prepareAttachment)(
        item.file,
        combined,
      );
      combined.throwIfAborted();
      task.update(item.id, { status: "uploading" });
      const result = await abortable(
        upload(prepared, combined, (sent, total) => {
          if (
            !combined.aborted &&
            owner.get(item.id) === task &&
            Number.isSafeInteger(sent) &&
            Number.isSafeInteger(total) &&
            total > 0 &&
            sent >= 0 &&
            sent <= total
          )
            task.update(item.id, { transfer: { sent, total } });
        }),
        combined,
      );
      combined.throwIfAborted();
      const uploaded = item.voice ? { ...result, voice: item.voice } : result;
      task.update(item.id, { status: "ready", uploaded });
      return uploaded;
    } catch (error) {
      if (combined.aborted) {
        if (signal.aborted && !controller.signal.aborted)
          task.update(item.id, {
            status: "queued",
            error: undefined,
            transfer: undefined,
          });
      } else
        task.update(item.id, {
          status: "error",
          transfer: undefined,
          error:
            error instanceof Error
              ? error.message
              : "Upload failed. Retry or remove this file.",
          missingEncoder:
            error instanceof UploadError && error.code === "ffmpeg",
          unsupported:
            (error instanceof UploadError && error.code === "type") ||
            undefined,
        });
      throw error;
    } finally {
      if (owner.get(item.id) === task) owner.delete(item.id);
      task.settled();
    }
  }
  function pump() {
    if (paused || active.size) return;
    const next = items.find((item) => item.status === "queued");
    if (next) start(next);
  }
  function start(item: DraftAttachment, signal = new AbortController().signal) {
    if (item.status === "error")
      return Promise.reject(
        new Error(item.error || "Retry or remove this file."),
      );
    const existing = pending.get(item.id);
    if (existing && active.has(item.id)) return abortable(existing, signal);
    const work = prepareOne(item, signal);
    const owner = pending;
    owner.set(item.id, work);
    // Eager work has no awaiting caller; errors are already visible on the item.
    void work
      .catch(() => {})
      .finally(() => {
        if (owner.get(item.id) === work) owner.delete(item.id);
      });
    return work;
  }
  function removeFiles(ids: ReadonlySet<string>) {
    const removed = items.filter(({ id }) => ids.has(id));
    if (!removed.length) return;
    for (const { id, uploaded } of removed) {
      if (uploaded) session.attachments?.release?.(uploaded);
      active.get(id)?.controller.abort();
      active.delete(id);
      pending.delete(id);
    }
    items = items.filter(({ id }) => !ids.has(id));
    emit();
    pump();
    releaseIdleOwner();
  }
  function recoverSavedFiles() {
    if (!saved || purgeToken !== undefined) return;
    const token = viewScopePurgeToken(saved[0]);
    const revision = viewRevision(...saved);
    if (token === undefined || revision === undefined) return;
    purgeToken = token;
    filesRevision = revision;
    retirementCursor = draftRetirementCursor(...saved);
    savedFiles = restoreFiles(saved);
    const urls = new Set(uploadedFiles().map((file) => file.url));
    items = [
      ...savedFiles.filter((file) => !urls.has(file.url)).map(uploadedItem),
      ...items,
    ];
    stopWatchingStorage?.();
    stopWatchingStorage = undefined;
    emit();
  }
  const store: AttachmentDraft = {
    snapshot: () => items,
    storageFailed: () => storageFailed,
    waitForSave() {
      return saving ? saving.then(() => store.waitForSave()) : !storageFailed;
    },
    captureClear() {
      const ids = new Set(items.map(({ id }) => id));
      return () => removeFiles(ids);
    },
    retrySave() {
      if (!saved || purgeToken !== undefined) {
        save();
        return;
      }
      void Promise.resolve(initializeDraftStorage()).then(recoverSavedFiles);
    },
    subscribe(listener: () => void) {
      owners.set(key, store);
      listeners.add(listener);
      if (listeners.size === 1) {
        if (saved && purgeToken === undefined) {
          stopWatchingStorage = subscribeView(
            saved[0],
            recoverSavedFiles,
            saved[1],
          );
          recoverSavedFiles();
        }
        store.resume();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          stopWatchingStorage?.();
          stopWatchingStorage = undefined;
          cancelActive(false);
          releaseIdleOwner();
        }
      };
    },
    add(
      files: readonly File[],
      recording?: VoiceRecording,
      folders?: ReadonlySet<File>,
    ) {
      if (recording) {
        validateRecording(recording);
        if (files.length !== 1 || files[0] !== recording.file)
          throw new Error("Invalid voice note attachment");
      }
      if (!session.attachments) throw new UploadError("unavailable");
      let retained = [...owners.values()]
        .flatMap((owner) => owner.snapshot())
        .reduce((sum, item) => sum + item.file.size, 0);
      const admitted: File[] = [];
      // Reason → the files it left out. Folders share the FOLDER reason and
      // empty files the "" reason.
      const refused = new Map<string, string[]>();
      for (const file of files) {
        const folder = folders?.has(file);
        const reason = folder
          ? new Error(`${file.name} is a folder. ${FOLDER}`)
          : !file.size
            ? new Error(`${file.name} is empty.`)
            : items.length + admitted.length >= MAX_ATTACHMENT_FILES
              ? new Error(
                  `Attach at most ${MAX_ATTACHMENT_FILES} files per message.`,
                )
              : file.size > UPLOAD_MAX_BYTES
                ? new UploadError("size")
                : retained + file.size > MAX_RETAINED_BYTES
                  ? new Error(
                      "Attachment drafts are full (1,000 MiB). Send or remove some files first.",
                    )
                  : undefined;
        if (!reason) {
          admitted.push(file);
          retained += file.size;
        } else if (files.length === 1) throw reason;
        else {
          const key = folder ? FOLDER : file.size ? reason.message : "";
          refused.set(key, [...(refused.get(key) ?? []), file.name]);
        }
      }
      const left = Array.from(refused, ([reason, names]) => {
        const one = names.length === 1;
        return reason === FOLDER
          ? `${listed(names)} ${one ? "is a folder" : "are folders"}. ${FOLDER}`
          : reason
            ? `${listed(names)}: ${reason}`
            : `${listed(names)} ${one ? "is" : "are"} empty.`;
      });
      if (!admitted.length) return left;
      items = [
        ...items,
        ...admitted.map(
          (file): DraftAttachment => ({
            id: crypto.randomUUID(),
            file,
            status: "queued",
            ...(recording
              ? {
                  voice: {
                    duration: recording.duration,
                    waveform: recording.waveform.map((n) =>
                      Math.round(n * 100),
                    ),
                  },
                }
              : {}),
          }),
        ),
      ];
      owners.set(key, store);
      emit();
      paused = false;
      pump();
      return left;
    },
    addUploaded(attachment: UploadedAttachment) {
      if (!session.attachments) throw new UploadError("unavailable");
      if (items.some((item) => item.uploaded?.url === attachment.url)) return;
      if (items.length >= MAX_ATTACHMENT_FILES)
        throw new Error(
          `Attach at most ${MAX_ATTACHMENT_FILES} files per message.`,
        );
      // No local bytes are retained. Send reuses the already uploaded descriptor.
      items = [...items, uploadedItem(attachment)];
      owners.set(key, store);
      emit();
    },
    /** Moves already admitted files, with their results and errors, into an empty draft. */
    adopt(files: readonly DraftAttachment[]) {
      if (items.length || !files.length) return false;
      items = files;
      owners.set(key, store);
      emit();
      return true;
    },
    async prepareForSend(signal: AbortSignal) {
      paused = false;
      if (!items.length) return [];
      if (items.length > MAX_ATTACHMENT_FILES)
        throw new Error(
          `Attach at most ${MAX_ATTACHMENT_FILES} files per message.`,
        );
      const uploaded: UploadedAttachment[] = [];
      try {
        for (const item of items) {
          signal.throwIfAborted();
          const current = items.find((candidate) => candidate.id === item.id);
          if (!current) throw new UploadError("cancelled");
          uploaded.push(await start(current, signal));
        }
      } catch (error) {
        // Eager siblings share this send owner. Freeze retryable state before
        // recovery adopts the snapshot, including transfers not yet awaited.
        cancelActive();
        throw error;
      }
      return uploaded;
    },
    remove(id: string) {
      removeFiles(new Set([id]));
    },
    retry(id: string) {
      if (!items.some((item) => item.id === id && item.status === "error"))
        return;
      replace(id, {
        status: "queued",
        error: undefined,
        transfer: undefined,
        missingEncoder: undefined,
        unsupported: undefined,
      });
      paused = false;
      pump();
    },
    cancel: () => cancelActive(false),
    resume() {
      paused = false;
      pump();
    },
    clear() {
      for (const item of items)
        if (item.uploaded) session.attachments?.release?.(item.uploaded);
      cancelActive();
      items = [];
      emit();
      releaseIdleOwner();
    },
  };
  handoffs.set(store, {
    syncSavedFiles() {
      retireHandoff?.();
      retireHandoff = undefined;
      filesRevision = saved && viewRevision(...saved);
      retirementCursor = saved && draftRetirementCursor(...saved);
      savedFiles = [];
    },
    take() {
      paused = true;
      const work = { items, active, pending };
      items = [];
      active = new Map();
      pending = new Map();
      emit();
      return work;
    },
    receive(work, movedStorage) {
      paused = false;
      items = work.items;
      if (movedStorage && saved) {
        const durable = restoreFiles(saved);
        const urls = new Set(uploadedFiles().map((file) => file.url));
        const peers = durable.filter((file) => !urls.has(file.url));
        items = [
          ...items,
          ...peers
            .slice(0, Math.max(0, MAX_ATTACHMENT_FILES - items.length))
            .map(uploadedItem),
        ];
        const shown = new Set(
          uploadedFiles().map((file) => JSON.stringify(file)),
        );
        savedFiles = durable.filter((file) => shown.has(JSON.stringify(file)));
      }
      active = work.active;
      pending = work.pending;
      for (const task of active.values()) {
        task.update = replace;
        task.settled = pump;
      }
      owners.set(key, store);
      emit();
    },
  });
  return store;
}

/** A confirmed deletion discards only this session's exact scoped composer files.
 * A missing store is a no-op; do not allocate a draft merely to clear it. */
export function clearAttachmentDraft(session: ComposerSession, key: string) {
  drafts.get(session)?.get(key)?.clear();
}

/** Discard only the files selected when an asynchronous clear starts. */
export function captureAttachmentDraftClear(
  session: ComposerSession,
  key: string,
) {
  return drafts.get(session)?.get(key)?.captureClear();
}

export function useAttachmentDraft(
  session: ComposerSession,
  key: string,
  channelId: string,
  newChat = false,
  saved?: SavedFiles,
) {
  // Composer's destination key remounts this hook on a session/channel/thread change.
  const [store] = useState(() =>
    attachmentDraft(session, key, channelId, newChat, saved),
  );
  const items = useSyncExternalStore(
    store.subscribe,
    store.snapshot,
    store.snapshot,
  );
  return {
    store,
    items,
    storageFailed: useSyncExternalStore(store.subscribe, store.storageFailed),
    blocked: items.some((item) => item.status === "error"),
  };
}
