import {
  clearView,
  draftCoordinates,
  draftMoveKey,
  listViewKeys,
  materializeScheduledCaption,
  scheduledCaptionWasRetired,
  readView,
  stageDraftMove,
  viewRevision,
  writeView,
} from "../../shared/view-state";
import {
  attachmentMessage,
  type UploadedAttachment,
} from "../relay/attachments";
import { splitPartition } from "../relay/partition";
import type { RelayEvent } from "../relay/events";
import { foldMessages } from "../relay/fold";
import type { ScheduledMessage } from "../relay/scheduled-messages";
import type { RelaySession } from "../relay/session";
import { threadReference } from "../relay/thread-reference";
import { profileKey } from "../profiles/target";
import { attachmentDraft, uploadedDraftFiles } from "./attachment-draft";
import { draftCounts } from "./draft-places";
import {
  mentionDraft,
  type DraftRecipient,
  type MentionDraft,
} from "./mention-draft";
import { profileMentionParts } from "./profile-mentions";
import { threadDraftKey } from "./reply-target";

type Transfer = Readonly<{
  id: string;
  revision: string;
  event: RelayEvent;
  destination: ScheduledMessage["destination"];
  draft: MentionDraft;
  draftKey: string;
  attempted?: true;
  confirmed?: true;
  stage?: { expected: string | null; revision: string };
}>;
const prefix = "scheduled-move:";

function readMove(session: RelaySession, key: string) {
  const move = readView<Transfer | null>(session.scope, key, null);
  const coordinates = move && draftCoordinates(move.draftKey);
  if (
    !move ||
    !coordinates ||
    draftMoveKey(move.draftKey) !== key ||
    move.event?.pubkey !== session.viewer ||
    !Array.isArray(move.event?.tags) ||
    move.event.tags.find(([name]) => name === "h")?.[1] !==
      coordinates.channelId ||
    move.destination?.channelId !== coordinates.channelId ||
    coordinates.threadRootId !== threadReference(move.event)?.rootId ||
    mentionDraft(move.draft).scheduledTransfer?.id !== move.id
  )
    return null;
  return move;
}

export function scheduledMoves(session: RelaySession) {
  return listViewKeys(session.scope, prefix, 256).flatMap((key) => {
    const move = readMove(session, key);
    return move &&
      (!move.stage ||
        (viewRevision(session.scope, move.draftKey) !== move.stage.revision &&
          !scheduledCaptionWasRetired(
            session.scope,
            move.draftKey,
            move.stage.revision,
          )))
      ? [move]
      : [];
  });
}

function withDestinationLock<T>(
  session: RelaySession,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  if (!navigator.locks)
    return Promise.reject(
      new Error(
        "This window cannot coordinate moving scheduled messages across windows.",
      ),
    );
  const signal = session.lifetimeSignal;
  return navigator.locks.request(
    `buzz-scheduled-move:${session.scope}:${key}`,
    signal ? { signal } : {},
    run,
  );
}

export async function restoreScheduledMessage(
  session: RelaySession,
  item: ScheduledMessage,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const event = session.scheduledMessages?.event(item.id, item.revision);
  if (!event)
    throw new Error("Refresh Scheduled before changing this message.");
  const { channelId } = item.destination;
  const row = foldMessages(channelId, session.relayAuthor ?? "", [event], {
    includeReplies: true,
  })[0];
  if (!row) throw new Error("This message cannot be opened for editing.");
  const keys = event.tags.flatMap(([name, key]) =>
    (name === "p" || name === "mention") && key ? [key] : [],
  );
  if (keys.length) await session.profiles.ensure(keys);
  session.lifetimeSignal?.throwIfAborted();
  signal?.throwIfAborted();
  if (session.scheduledMessages?.event(item.id, item.revision).id !== event.id)
    throw new Error("Refresh Scheduled before changing this message.");
  const tags = event.tags.filter(([name]) => name === "imeta");
  const files: UploadedAttachment[] = tags.map((tag) => {
    const data = Object.fromEntries(
      tag.slice(1).map((field) => {
        const split = field.indexOf(" ");
        return [field.slice(0, split), field.slice(split + 1)];
      }),
    );
    if (!data.url || !data.m || !data.x || !data.filename)
      throw new Error(
        "This attachment uses metadata the editor cannot restore.",
      );
    return {
      name: data.filename,
      url: data.url,
      type: data.m,
      size: Number(data.size),
      sha256: data.x,
      ...(data.dim ? { dim: data.dim } : {}),
    };
  });
  let content = event.content;
  let canMoveFiles = true;
  if (files.length) {
    const origin = splitPartition(session.scope)?.communityOrigin;
    const prepared = attachmentMessage("", files, origin);
    const parts = content.split("\n\n");
    const links = parts.splice(parts.length - files.length);
    if (
      files.length > 10 ||
      links.length !== files.length ||
      links.some((link, index) => {
        const url = files[index]?.url;
        return (
          !/^!?\[.*\]\([^\n]+\)$/.test(link) ||
          !(link.endsWith(`(${url})`) || link.endsWith(`(<${url}>)`))
        );
      })
    )
      throw new Error(
        "This message contains attachment formatting the editor cannot restore.",
      );
    const comparable = (values: readonly (readonly string[])[]) =>
      JSON.stringify(values.map((value) => [...value].sort()));
    canMoveFiles = comparable(prepared.tags) === comparable(tags);
    content = parts.join("\n\n");
  }
  const recipients: DraftRecipient[] = [];
  let text = "";
  for (const part of profileMentionParts(
    {
      content,
      mentions: row.mentions,
      ...(row.mentionReferences
        ? { mentionReferences: row.mentionReferences }
        : {}),
      ...(row.mentionLabels ? { mentionLabels: row.mentionLabels } : {}),
    },
    session.profiles.snapshot(),
    session.agentChoices.snapshot().identities,
  )) {
    const pubkey = part.target ? profileKey(part.target) : undefined;
    const name = pubkey
      ? part.text.slice(1).replace(/ \([0-9a-f]{64}\)$/i, "")
      : undefined;
    const start = text.length;
    text += name ? `@${name}` : part.text;
    if (pubkey && name)
      recipients.push({ pubkey, name, start, end: text.length });
  }
  const draft = mentionDraft({ text, recipients });
  const implicit = keys.filter(
    (key) => !draft.recipients.some((person) => person.pubkey === key),
  );
  const channel = session.channels
    .list()
    .channels.find((channel) => channel.id === channelId);
  const partner =
    channel?.channelType === "dm" &&
    channel.members?.length === 2 &&
    channel.members.includes(session.viewer ?? "")
      ? channel.members.find((key) => key !== session.viewer)
      : undefined;
  const dmAgent =
    partner &&
    implicit.includes(partner) &&
    session.profiles.snapshot().get(partner)?.isAgent &&
    event.tags.some(([name, key]) => name === "p" && key === partner)
      ? partner
      : undefined;
  // A DM's automatically addressed agent and a composer's recipient toolbar
  // can intentionally add a p tag without a prose label. A prose mention that
  // cannot bind to its signed identity must be resolved before editing.
  if (
    implicit.length &&
    /(^|\s)@\S/.test(text) &&
    implicit.some((key) => key !== session.viewer && key !== dmAgent)
  ) {
    throw new Error(
      "A signed mention could not be matched to its original text. You can still change the send time.",
    );
  }
  return {
    draft,
    files,
    implicit,
    dmAgent,
    event,
    canMoveFiles,
    destination: item.destination,
    thread: threadReference(event),
  };
}

export async function prepareScheduledMove(
  session: RelaySession,
  item: ScheduledMessage,
  signal?: AbortSignal,
) {
  const restored = await restoreScheduledMessage(session, item, signal);
  if (!restored.canMoveFiles)
    throw new Error(
      "This message contains attachment details drafts cannot preserve. It is still scheduled.",
    );
  if (
    restored.event.tags.some(
      ([name]) =>
        !["h", "e", "p", "mention", "imeta", "emoji"].includes(name ?? ""),
    )
  )
    throw new Error(
      "This message uses delivery settings that drafts cannot preserve. It is still scheduled.",
    );
  if (
    restored.implicit.some((key) => key !== restored.dmAgent) ||
    (restored.draft.text.startsWith("/") && !restored.draft.recipients.length)
  )
    throw new Error(
      "This message has recipients or a command that cannot be restored in this draft. It is still scheduled.",
    );
  const { channelId } = item.destination;
  const draftKey = restored.thread
    ? threadDraftKey(channelId, restored.thread.rootId)
    : `draft:${channelId}`;
  const move: Transfer = {
    id: item.id,
    revision: item.revision,
    event: restored.event,
    destination: item.destination,
    draftKey,
    draft: {
      ...restored.draft,
      scheduledTransfer: {
        id: item.id,
        files: restored.files,
        ...(restored.dmAgent ? { dmAgent: restored.dmAgent } : {}),
        ...(restored.thread &&
        restored.thread.parentId !== restored.thread.rootId
          ? { parent: restored.thread.parentId }
          : {}),
        references: restored.event.tags.flatMap(([name, key]) =>
          name === "mention" && key ? [key] : [],
        ),
      },
    },
  };
  return withDestinationLock(session, draftKey, async () => {
    session.lifetimeSignal?.throwIfAborted();
    signal?.throwIfAborted();
    session.scheduledMessages?.event(item.id, item.revision);
    const key = draftMoveKey(draftKey);
    let existing = readMove(session, key);
    if (
      existing?.stage &&
      scheduledCaptionWasRetired(
        session.scope,
        draftKey,
        existing.stage.revision,
      )
    ) {
      const current = viewRevision(session.scope, draftKey);
      if (
        current !== undefined &&
        materializeScheduledCaption(session.scope, draftKey, current)
      )
        existing = readMove(session, key);
    }
    if (existing) {
      if (existing.id === item.id && existing.revision === item.revision)
        return existing;
      throw new Error(
        "Resolve the previous move for this draft before moving another message.",
      );
    }
    eligibleDestination(session, move);
    if (
      listViewKeys(session.scope, prefix, 256).length >= 256 ||
      !writeView(session.scope, key, move)
    )
      throw new Error(
        "Could not save the pending move on this device. The message is still scheduled.",
      );
    return move;
  });
}

function eligibleDestination(session: RelaySession, move: Transfer) {
  const revision = viewRevision(session.scope, move.draftKey);
  const files = uploadedDraftFiles(session.scope, move.draftKey);
  const fileRevision = viewRevision(session.scope, `${move.draftKey}:files`);
  if (revision === undefined) throw new Error("Draft storage is unavailable.");
  const current = readView(session.scope, move.draftKey, null);
  if (mentionDraft(current).scheduledTransfer?.id === move.id) return revision;
  if (
    files.length ||
    (fileRevision !== null && fileRevision !== "[]") ||
    draftCounts(session, move.draftKey, current)
  )
    throw new Error(
      "This conversation already has a draft. Open it and send or clear it before moving this message.",
    );
  return revision;
}

export async function recoverScheduledMove(
  session: RelaySession,
  move: Transfer,
  flush: () => boolean,
) {
  const service = session.scheduledMessages;
  if (!service) throw new Error("Scheduled delivery is unavailable.");
  const key = draftMoveKey(move.draftKey);
  return withDestinationLock(session, move.draftKey, async () => {
    const saved = readMove(session, key);
    if (!saved || saved.id !== move.id || saved.revision !== move.revision)
      throw new Error("This move has already been resolved.");
    session.lifetimeSignal?.throwIfAborted();
    if (!saved.confirmed) {
      if (!saved.attempted) {
        if (!flush())
          throw new Error(
            "Resolve the destination draft before moving this message.",
          );
        eligibleDestination(session, saved);
        if (!writeView(session.scope, key, { ...saved, attempted: true }))
          throw new Error(
            "Could not save the pending move. The message is still scheduled.",
          );
      }
      try {
        await service.replayCancel(saved.id, saved.revision, saved.event);
      } catch (cause) {
        if (await service.wasDelivered(saved.event)) {
          clearView(session.scope, key);
          throw new Error("This message was already sent.");
        }
        throw cause;
      }
      if (!writeView(session.scope, key, { ...saved, confirmed: true }))
        throw new Error(
          "Cancellation was confirmed. Retry saving the draft on this device.",
        );
    }
    session.lifetimeSignal?.throwIfAborted();
    if (!flush())
      throw new Error(
        "Resolve the destination draft before saving this message.",
      );
    const expected = eligibleDestination(session, saved);
    if (expected === undefined)
      throw new Error("Draft storage is unavailable.");
    const draft = readView<unknown>(session.scope, saved.draftKey, null);
    if (
      mentionDraft(draft).scheduledTransfer?.id !== saved.id &&
      stageDraftMove(
        session.scope,
        saved.draftKey,
        expected,
        { ...saved, confirmed: true },
        JSON.stringify(saved.draft),
      ) !== "saved"
    )
      throw new Error(
        "Cancellation was confirmed. Retry saving the draft on this device.",
      );
    attachmentDraft(
      session,
      `${session.scope}:${saved.draftKey}`,
      saved.destination.channelId,
      false,
      [session.scope, `${saved.draftKey}:files`],
    ).restoreTransferred();
  });
}

export async function discardStaleMove(
  session: RelaySession,
  move: Transfer,
  current: ScheduledMessage,
  signal?: AbortSignal,
) {
  await withDestinationLock(session, move.draftKey, async () => {
    signal?.throwIfAborted();
    const key = draftMoveKey(move.draftKey);
    const saved = readMove(session, key);
    if (
      saved &&
      !saved.confirmed &&
      saved.id === move.id &&
      saved.event.id === move.event.id &&
      saved.revision === move.revision &&
      saved.id === current.id &&
      Number(current.revision) > Number(saved.revision)
    )
      clearView(session.scope, key);
  });
}

export function scheduledDestinationLink(
  destination: ScheduledMessage["destination"],
  messageId?: string,
) {
  const { channelId, threadRootId } = destination;
  return messageId || threadRootId
    ? `buzz://message?${new URLSearchParams({
        channel: channelId,
        id: messageId ?? threadRootId ?? "",
        ...(threadRootId ? { thread: threadRootId } : {}),
      })}`
    : `buzz://channel/${encodeURIComponent(channelId)}`;
}
