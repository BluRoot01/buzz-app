import { createContext, useContext, useMemo, type ReactNode } from "react";
import { clearView, readView, writeView } from "../../shared/view-state";
import {
  composerSchema,
  projectComposerDocument,
  readComposerDocument,
} from "./composer-document";
import {
  MAX_DRAFT_GIFS,
  mentionDraft,
  type MentionDraft,
} from "./mention-draft";

type ReplyHold = {
  /** Nothing under the workspace sends while its page confirms the target. */
  held: boolean;
  /** Where the main composer keeps text typed while held. */
  draftKey?: string | undefined;
  /** Identifies a release. While set, the confirmed target's main composer takes
   * the held text when it mounts, however late its conversation loads. */
  release?: number | undefined;
};

const ReplyHoldContext = createContext<ReplyHold>({ held: false });
const WorkspaceDraft = createContext<Omit<ReplyHold, "held">>({});

export function useReplyHold() {
  return useContext(ReplyHoldContext);
}

type Visit = { held: boolean; release?: { visit: string; count: number } };
// A page often renders the release with a new workspace tree, so the hold
// and its release outlive the components that show them.
const workspaces = new Map<string, Visit>();
// Each release is a new token, so a composer that carried an earlier release
// of the same workspace still carries the next one.
let releases = 0;

/** Holds a workspace's replies. Text typed while held belongs to this
 * workspace `id`, not to the target it shows, until a release confirms one. */
export function ReplyHold({
  id,
  held,
  target,
  children,
}: {
  id: string;
  held: boolean;
  /** Identifies the target shown; a release confirms only this one. */
  target: string;
  children: ReactNode;
}) {
  const visit = `${id}\n${target}`;
  const last = workspaces.get(id);
  let release = last?.release;
  if (last && held !== last.held)
    release = held ? undefined : { visit, count: ++releases };
  // A later move was never confirmed.
  else if (release && release.visit !== visit) release = undefined;
  if (!held && !release) workspaces.delete(id);
  else if (held !== last?.held || release !== last?.release)
    workspaces.set(id, { held, ...(release ? { release } : {}) });
  // Every message row reads the hold, so its value changes only with it.
  const hold = useMemo(() => ({ held }), [held]);
  const count = release?.count;
  const draft = useMemo(
    () => ({ draftKey: `reply-hold:${id}`, release: count }),
    [id, count],
  );
  return (
    <ReplyHoldContext value={hold}>
      <WorkspaceDraft value={draft}>{children}</WorkspaceDraft>
    </ReplyHoldContext>
  );
}

/** Keeps a released composer held for the commit that moves its text. */
export function StillHeld({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const hold = useReplyHold();
  const value = useMemo(
    () => (active ? { ...hold, held: true } : hold),
    [active, hold],
  );
  return <ReplyHoldContext value={value}>{children}</ReplyHoldContext>;
}

/** Marks the workspace's main composer, the one that keeps held text. */
export function HeldReplies({ children }: { children: ReactNode }) {
  const { held } = useReplyHold();
  const workspace = useContext(WorkspaceDraft);
  const value = useMemo(() => ({ held, ...workspace }), [held, workspace]);
  return <ReplyHoldContext value={value}>{children}</ReplyHoldContext>;
}

/** Gives a composer other than the main one its own draft. It stays held. */
export function OwnDraft({ children }: { children: ReactNode }) {
  const { held } = useReplyHold();
  const value = useMemo(() => ({ held }), [held]);
  return <ReplyHoldContext value={value}>{children}</ReplyHoldContext>;
}

/** Leaves released text in its slot until the page shows which composer is
 * the confirmed target's main one. */
export function CarryWhen({
  known,
  children,
}: {
  known: boolean;
  children: ReactNode;
}) {
  const hold = useReplyHold();
  const value = useMemo(
    () =>
      known || hold.release === undefined
        ? hold
        : { held: hold.held, draftKey: hold.draftKey },
    [known, hold],
  );
  return <ReplyHoldContext value={value}>{children}</ReplyHoldContext>;
}

const untouched = (draft: MentionDraft) =>
  !draft.text.trim() &&
  !draft.recipients.length &&
  !draft.chatCards?.length &&
  !draft.gifs?.length &&
  !draft.forward;

/** Moves held text into the confirmed target's draft. A saved draft keeps its
 * content and formatting, and the held text follows it after an empty line.
 * The held text is removed only after the draft has it, so a repeated call
 * adds nothing and a failed write loses nothing. */
export function carryHeldDraft(scope: string, from: string, to: string) {
  const stored = readView<unknown>(scope, from, null);
  if (stored === null) return;
  const held = mentionDraft(stored);
  if (!untouched(held)) {
    const saved = mentionDraft(readView<unknown>(scope, to, ""));
    if (!writeView(scope, to, untouched(saved) ? stored : append(saved, held)))
      return;
  }
  try {
    clearView(scope, from);
  } catch {
    // Storage that cannot clear keeps the held text; the draft already has it.
  }
}

function append(saved: MentionDraft, held: MentionDraft): MentionDraft {
  const first = readComposerDocument(saved, saved.recipients);
  const second = readComposerDocument(held, held.recipients);
  const doc = composerSchema.nodes.doc.create(
    null,
    first.content
      .addToEnd(composerSchema.nodes.paragraph.create())
      .append(second.content),
  );
  const { pending: _pending, ...draft } = projectComposerDocument(doc).draft;
  const chatCards = [
    ...new Set([...(saved.chatCards ?? []), ...(held.chatCards ?? [])]),
  ];
  const gifs = [...(saved.gifs ?? []), ...(held.gifs ?? [])].slice(
    0,
    MAX_DRAFT_GIFS,
  );
  const forward = saved.forward ?? held.forward;
  return {
    ...draft,
    ...(chatCards.length ? { chatCards } : {}),
    ...(gifs.length ? { gifs } : {}),
    ...(forward ? { forward } : {}),
  };
}
