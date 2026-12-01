import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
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
  /** The page confirmed the target; held composers hand over their text. */
  releasing?: boolean;
  /** Where the main composer keeps text typed while held. */
  draftKey?: string | undefined;
};

const ReplyHoldContext = createContext<ReplyHold>({ held: false });
const WorkspaceDraft = createContext<string | undefined>(undefined);

export function useReplyHold() {
  return useContext(ReplyHoldContext);
}

/** Holds a workspace's replies. Text typed while held belongs to this
 * workspace `id`, not to the target it shows, until a release confirms one. */
export function ReplyHold({
  id,
  held,
  children,
}: {
  id: string;
  held: boolean;
  children: ReactNode;
}) {
  // A release takes one more commit, in which held composers hand their text
  // to the confirmed target before the released ones read it.
  const [shown, setShown] = useState(held);
  if (held && !shown) setShown(true);
  const releasing = shown && !held;
  useLayoutEffect(() => {
    if (releasing) setShown(false);
  }, [releasing]);
  return (
    <ReplyHoldContext value={{ held: shown, releasing }}>
      <WorkspaceDraft value={`reply-hold:${id}`}>{children}</WorkspaceDraft>
    </ReplyHoldContext>
  );
}

/** Marks the workspace's main composer, the one that keeps held text. */
export function HeldReplies({ children }: { children: ReactNode }) {
  const hold = useReplyHold();
  const draftKey = useContext(WorkspaceDraft);
  return (
    <ReplyHoldContext value={{ ...hold, draftKey }}>
      {children}
    </ReplyHoldContext>
  );
}

const untouched = (draft: MentionDraft) =>
  !draft.text.trim() &&
  !draft.recipients.length &&
  !draft.chatCards?.length &&
  !draft.gifs?.length &&
  !draft.forward;

/** Moves held text into the confirmed target's draft. A saved draft keeps its
 * content and formatting, and the held text follows it after an empty line.
 * Once moved, the held text is gone, so a repeated call adds nothing. */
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
