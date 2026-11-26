import { flushPendingDraft } from "./draft-writes";
import {
  readView,
  replaceView,
  subscribeView,
  viewRevision,
} from "../../shared/view-state";
import type { MentionDraft } from "./mention-draft";
import { useCallback, useSyncExternalStore } from "react";

/** The key a thread's reply box saves its draft under: the thread's root, or
 * one invocation's branch (`threadRootId`) of the thread `sourceRootId`. */
export const threadDraftKey = (
  channelId: string,
  threadRootId: string,
  sourceRootId?: string | undefined,
) =>
  sourceRootId
    ? `draft:${channelId}:thread:${sourceRootId}:subthread:${threadRootId}`
    : `draft:${channelId}:thread:${threadRootId}`;

/** The reply a thread's draft is aimed at ("Replying to …"), kept beside
 * that draft: per session, under the draft's scope and key. Every reader of
 * the thread shares it, so it follows the draft from an inline sheet to a tab
 * and through a close and reopen. It is held in memory only, so a reload
 * starts without one. */
type Targets = {
  ids: Map<
    string,
    { id?: string; suppressedRevision?: string | null | undefined }
  >;
  subscribe(listener: () => void): () => void;
  changed(): void;
};
const targets = new WeakMap<object, Targets>();
function targetsFor(session: object) {
  let held = targets.get(session);
  if (!held) {
    const listeners = new Set<() => void>();
    held = {
      ids: new Map(),
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      changed() {
        for (const listener of [...listeners]) listener();
      },
    };
    targets.set(session, held);
  }
  return held;
}
const name = (scope: string, draftKey: string) => `${scope}:${draftKey}`;

const movedDraft = (scope: string, draftKey: string) =>
  readView<Pick<MentionDraft, "scheduledTransfer"> | null>(
    scope,
    draftKey,
    null,
  )?.scheduledTransfer;

export function replyTarget(session: object, scope: string, draftKey: string) {
  const target = targets.get(session)?.ids.get(name(scope, draftKey));
  const moved = movedDraft(scope, draftKey);
  if (!moved) return target?.id;
  if (
    target &&
    target.suppressedRevision !== undefined &&
    target.suppressedRevision === viewRevision(scope, draftKey)
  )
    return undefined;
  return moved?.parent && /^[a-f0-9]{64}$/.test(moved.parent)
    ? moved.parent
    : undefined;
}

/** Aims the draft at the reply `id`, or at its thread when undefined. */
export function setReplyTarget(
  session: object,
  scope: string,
  draftKey: string,
  id: string | undefined,
) {
  if (replyTarget(session, scope, draftKey) === id) return true;
  const moved = movedDraft(scope, draftKey);
  if (moved) {
    if (!flushPendingDraft(scope, draftKey)) return false;
    const revision = viewRevision(scope, draftKey);
    const current = readView<MentionDraft | null>(scope, draftKey, null);
    if (
      !current?.scheduledTransfer ||
      current.scheduledTransfer.id !== moved.id
    )
      return false;
    const { parent: _oldParent, ...transfer } = current.scheduledTransfer;
    const scheduledTransfer = { ...transfer, ...(id ? { parent: id } : {}) };
    if (
      replaceView(scope, draftKey, revision, {
        ...current,
        scheduledTransfer,
      }) !== "saved"
    )
      return false;
  }
  const held = targetsFor(session);
  if (id && !moved) held.ids.set(name(scope, draftKey), { id });
  else held.ids.delete(name(scope, draftKey));
  held.changed();
  return true;
}

/** A send answered `id`: the draft it cleared no longer aims at it. A target
 * chosen since, while that send was publishing, stays. */
export function retireReplyTarget(
  session: object,
  scope: string,
  draftKey: string,
  id: string | undefined,
) {
  if (!id || replyTarget(session, scope, draftKey) !== id) return;
  const held = targetsFor(session);
  const moved = movedDraft(scope, draftKey);
  if (moved)
    held.ids.set(name(scope, draftKey), {
      suppressedRevision: viewRevision(scope, draftKey),
    });
  else held.ids.delete(name(scope, draftKey));
  held.changed();
}

/** The target of the draft at `draftKey`; none until the key is known. */
export function useReplyTarget(
  session: object,
  scope: string,
  draftKey: string | undefined,
) {
  const read = () =>
    draftKey === undefined ? undefined : replyTarget(session, scope, draftKey);
  const subscribe = useCallback(
    (listener: () => void) => {
      const stop = targetsFor(session).subscribe(listener);
      const stopDraft = draftKey
        ? subscribeView(scope, listener, draftKey)
        : undefined;
      return () => {
        stop();
        stopDraft?.();
      };
    },
    [session, scope, draftKey],
  );
  return useSyncExternalStore(subscribe, read, read);
}
