import { useContext, useRef, useState } from "react";
import type { ComposerSession } from "./composer-session";
import {
  canAddMembers,
  canAddToDirectMessage,
} from "../channel-members/members";
import {
  addAgentsToDirectMessage,
  directMessageAddsAgents,
  FixedDirectMessage,
} from "./mention-admission";
import type { MentionRecipient } from "./mention-draft";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Button } from "../../shared/design-system/ui/Button";

type Pending = {
  people: readonly MentionRecipient[];
  signal: AbortSignal;
  current(): boolean;
  finish(references: readonly string[] | null): void;
  busy: boolean;
  error?: string;
};

/** One consent decision for a captured send. The session owns durable
 * additions. In a DM it is asked only about agents, which join it in place. */
export function useNonmemberMentions(
  session: ComposerSession,
  channelId: string,
  restoreFocus: () => void,
) {
  const [pending, setPending] = useState<Pending>();
  const adding = useRef(false);
  // Mentioning someone outside the channel usually means you want them here,
  // so Enter right after Send invites. Escape and Close keep the draft unsent.
  const inviteAction = useRef<HTMLButtonElement>(null);
  const channel = session.channels
    .list()
    .channels.find((item) => item.id === channelId);
  const fixed = useContext(FixedDirectMessage);
  const dm = channel?.channelType === "dm";
  const canAdd = dm
    ? directMessageAddsAgents(session, channel, fixed)
    : !!channel && canAddMembers(session, channel);
  const place = dm ? "DM" : "channel";
  // A DM whose tags add no one may still add from its Access dialog.
  const access =
    dm &&
    canAddToDirectMessage(
      {
        viewer: session.viewer,
        relayAuthor: session.relayAuthor,
        directMessages: { available: !!session.directMessages.available },
      },
      channel,
    );
  async function add() {
    if (!pending || adding.current || !canAdd) return;
    adding.current = true;
    const request = pending;
    const check = () => {
      request.signal.throwIfAborted();
      if (!request.current())
        throw new Error("The draft changed. Close this dialog and send again.");
    };
    setPending({ ...request, busy: true });
    try {
      check();
      const keys = request.people.map((person) => person.pubkey);
      if (dm)
        await addAgentsToDirectMessage(
          session,
          channelId,
          keys,
          request.signal,
        );
      else {
        // Requested together, so they go to the relay together.
        const failed = (
          await Promise.allSettled(
            keys.map((key) => session.memberAdditions.add(channelId, key)),
          )
        ).find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      }
      check();
      request.finish([]);
    } catch (reason) {
      if (!request.signal.aborted)
        setPending({
          ...request,
          busy: false,
          error: reason instanceof Error ? reason.message : String(reason),
        });
    } finally {
      adding.current = false;
    }
  }
  return {
    prepare(
      people: readonly MentionRecipient[],
      signal: AbortSignal,
      current: () => boolean,
    ) {
      signal.throwIfAborted();
      return new Promise<readonly string[] | null>((resolve) => {
        const finish = (references: readonly string[] | null) => {
          signal.removeEventListener("abort", abort);
          setPending(undefined);
          resolve(references);
        };
        const abort = () => finish(null);
        signal.addEventListener("abort", abort, { once: true });
        setPending({ people, signal, current, finish, busy: false });
      });
    },
    dialog: (
      <Dialog
        size="compact"
        open={!!pending}
        onOpenChange={(open) => {
          if (!open) pending?.finish(null);
        }}
        title={`Mention ${dm ? "agents" : "people"} outside this ${place}?`}
        description={pending && describe(pending.people, canAdd, place, access)}
        preventClose={!!pending?.busy}
        initialFocus={canAdd ? inviteAction : undefined}
        finalFocus={() => {
          restoreFocus();
          return false;
        }}
        actions={
          <>
            <Button
              type="button"
              disabled={pending?.busy}
              onClick={() =>
                pending?.finish(pending.people.map((person) => person.pubkey))
              }
            >
              {canAdd ? "Do nothing" : "Send anyway"}
            </Button>
            {canAdd && (
              <Button
                ref={inviteAction}
                type="button"
                variant="prominent"
                disabled={pending?.busy}
                onClick={() => void add()}
              >
                {pending?.busy ? "Inviting…" : "Invite"}
              </Button>
            )}
          </>
        }
      >
        {pending?.error ? (
          <p role="alert">
            {pending.error} Your draft is kept.
            {/* A DM's add changes everyone or no one. */}
            {dm ? null : " Some people may already have been added."}
          </p>
        ) : null}
      </Dialog>
    ),
  };
}

/** Match block/buzz desktop: name the people, then the available outcome. */
function describe(
  people: readonly MentionRecipient[],
  canAdd: boolean,
  place: string,
  access: boolean,
) {
  const names = people.map((person) => person.name).join(", ");
  const verb = people.length === 1 ? "is" : "are";
  return `${names} ${verb} not in this ${place}. ${
    canAdd
      ? place === "DM"
        ? people.length === 1
          ? "Invite it to the DM, where it can read earlier messages, or send without inviting it."
          : "Invite them to the DM, where they can read earlier messages, or send without inviting them."
        : `Invite them to the ${place}, or send without inviting them.`
      : access
        ? people.length === 1
          ? "Tagging can't add it here. Add it from the DM's Access, or send without inviting it."
          : "Tagging can't add them here. Add them from the DM's Access, or send without inviting them."
        : `You cannot add people to this ${place}. You can still send without inviting them.`
  }`;
}
