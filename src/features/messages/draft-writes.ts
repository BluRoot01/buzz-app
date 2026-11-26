import type { ScheduledDraftRevision } from "../relay/scheduled-messages";

export type DraftSaveResult = "saved" | "changed" | "failed";
type FlushDraft = () => DraftSaveResult | undefined;
type MountedDraft = {
  flush: FlushDraft;
  retireScheduled(draft: ScheduledDraftRevision): void;
};
const pendingDraftSaves = new Map<string, Set<MountedDraft>>();

export function registerDraftSave(
  key: string,
  flush: FlushDraft,
  retireScheduled: MountedDraft["retireScheduled"],
) {
  let pending = pendingDraftSaves.get(key);
  if (!pending) {
    pending = new Set();
    pendingDraftSaves.set(key, pending);
  }
  const mounted = { flush, retireScheduled };
  pending.add(mounted);
  return () => {
    pending.delete(mounted);
    if (!pending.size) pendingDraftSaves.delete(key);
  };
}

/** Operations that retire or replace a saved draft must see pending edits. */
export function flushPendingDraft(scope: string, key: string) {
  for (const mounted of pendingDraftSaves.get(`${scope}:${key}`) ?? []) {
    const result = mounted.flush();
    if (result === "changed" || result === "failed") return false;
  }
  return true;
}
/** A confirmed schedule retires the submitting editor without touching a peer snapshot. */
export function retireMountedScheduledDraft(
  scope: string,
  draft: ScheduledDraftRevision,
) {
  for (const owner of pendingDraftSaves.get(`${scope}:${draft.key}`) ?? [])
    owner.retireScheduled(draft);
}
