import { ScheduleDateTime } from "./ScheduleDateTime";
import { scheduleError, scheduleZoneLabel } from "./schedule-time";
import { useEffect, useRef, useState } from "react";
import {
  ClockIcon,
  PencilSimpleIcon,
  FileTextIcon,
  TrashIcon,
} from "../../shared/design-system/icons";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { subscribeView } from "../../shared/view-state";
import type { ConversationExtensions } from "../conversation/contracts";
import type { ScheduledMessage } from "../relay/scheduled-messages";
import type { RelaySession } from "../relay/session";
import { MessageComposer, flushPendingDraft } from "./MessageComposer";
import { ScheduleMessageDialog } from "./ScheduleMessageDialog";
import { scheduledLabel } from "./schedule-time";
import {
  discardStaleMove,
  prepareScheduledMove,
  recoverScheduledMove,
  restoreScheduledMessage,
  scheduledDestinationLink,
  scheduledMoves,
} from "./scheduled-draft";
import { useScheduledMessages } from "./useScheduledMessages";
import { messageViewKey } from "./view-key";
import styles from "./ScheduledMessages.module.css";

type Action = {
  item: ScheduledMessage;
  kind: "edit" | "reschedule" | "move" | "cancel";
};
type Recovered = Awaited<ReturnType<typeof restoreScheduledMessage>>;
type Move = ReturnType<typeof scheduledMoves>[number];
type Props = {
  session: RelaySession;
  extensions?: ConversationExtensions | undefined;
  onOpenLink?: ((link: string) => boolean) | undefined;
  requestKey?: string | undefined;
};

function message(cause: unknown) {
  return cause instanceof Error
    ? cause.message
    : "Could not update this message.";
}

export function ScheduledMessagesPanel(props: Props) {
  return (
    <ScheduledMessagesList
      key={messageViewKey(props.session, props.session.scope, "scheduled")}
      {...props}
    />
  );
}

function ScheduledMessagesList({
  session,
  extensions,
  onOpenLink,
  requestKey,
}: Props) {
  const service = session.scheduledMessages;
  const { items, loading, error, refresh, revalidate } =
    useScheduledMessages(service);
  const [action, setAction] = useState<Action>();
  const [editor, setEditor] = useState<Recovered>();
  const [editTime, setEditTime] = useState<number>();
  const newEditTime = () =>
    Math.ceil((Date.now() + 60_000) / 900_000) * 900_000;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [moves, setMoves] = useState(() => scheduledMoves(session));
  const pending = useRef(false);
  const actionGeneration = useRef(0);
  const keep = useRef<HTMLButtonElement>(null);
  const rows = [...items].sort(
    (a, b) =>
      Number(a.status === "sent") - Number(b.status === "sent") ||
      (a.status === "sent" && b.status === "sent"
        ? b.sendAt - a.sendAt
        : a.sendAt - b.sendAt),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: A navigation visit may reopen the same queue.
  useEffect(() => revalidate(), [revalidate, requestKey]);
  useEffect(() => {
    function load() {
      setMoves(scheduledMoves(session));
    }
    load();
    return subscribeView(
      session.scope,
      load,
      (key) => key.startsWith("scheduled-move:") || key.startsWith("draft:"),
    );
  }, [session]);

  useEffect(() => {
    const move = scheduledMoves(session).find((item) => !item.confirmed);
    const service = session.scheduledMessages;
    const write = service?.pendingWrites?.().find((item) => !item.refused);
    // Recover one unfinished operation on entry. The rest can be retried
    // individually, including confirmed moves waiting for room in Drafts.
    let live = true;
    const work = move
      ? recoverScheduledMove(session, move, () =>
          flushPendingDraft(session.scope, move.draftKey),
        )
      : write && service
        ? service.retryWrite(write)
        : undefined;
    if (!work) return;
    void work.then(
      () => {
        if (live)
          setNotice(
            move ? "Message moved to drafts." : "Scheduling change saved.",
          );
      },
      (cause) => {
        if (live && !session.lifetimeSignal?.aborted) setNotice(message(cause));
      },
    );
    return () => {
      live = false;
    };
  }, [session]);

  function dismiss() {
    actionGeneration.current++;
    setAction(undefined);
  }

  function choose(item: ScheduledMessage, kind: Action["kind"]) {
    const generation = ++actionGeneration.current;
    const current = () =>
      generation === actionGeneration.current &&
      !session.lifetimeSignal?.aborted;
    setFailure(undefined);
    setEditor(undefined);
    setEditTime(
      kind === "edit" && scheduleError(item.sendAt) ? newEditTime() : undefined,
    );
    setAction({ item, kind });
    if (kind === "edit")
      void restoreScheduledMessage(session, item).then(
        (value) => {
          if (current()) setEditor(value);
        },
        (cause) => {
          if (current()) setFailure(message(cause));
        },
      );
  }

  function open(link: string) {
    if (!onOpenLink?.(link)) setNotice("The conversation could not be opened.");
  }

  async function retryMove(move: Move) {
    await recoverScheduledMove(session, move, () =>
      flushPendingDraft(session.scope, move.draftKey),
    );
    setNotice("Message moved to drafts.");
  }

  async function perform(operation: () => Promise<void>) {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      await operation();
      dismiss();
      return true;
    } catch (cause) {
      if (session.lifetimeSignal?.aborted) return false;
      setFailure(message(cause));
      if (!action) setNotice(message(cause));
      revalidate();
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  if (!service) return null;
  const writes = service.pendingWrites?.() ?? [];
  return (
    <>
      {notice && (
        <p role="status" className={styles.notice}>
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className={styles.notice}>
          {error}{" "}
          <Button size="sm" onClick={refresh}>
            Try again
          </Button>
        </p>
      )}
      {loading && !rows.length ? (
        <p className={styles.notice} role="status">
          Loading scheduled messages…
        </p>
      ) : !rows.length && !error && !moves.length && !writes.length ? (
        <EmptyState
          icon={<ClockIcon size={24} />}
          title="No scheduled messages"
          description="Use the arrow beside Send to schedule a message."
        />
      ) : null}
      {(rows.length > 0 || moves.length > 0 || writes.length > 0) && (
        <ul className={styles.list} aria-label="Scheduled messages">
          {moves.map((move) => {
            const newer =
              !move.confirmed &&
              rows.find(
                (row) =>
                  row.id === move.id &&
                  Number(row.revision) > Number(move.revision),
              );
            return (
              <li key={`move:${move.id}`} className={styles.row}>
                <div className={styles.body}>
                  <strong className="text-label-sm text-standard">
                    {newer
                      ? "The schedule changed"
                      : move.confirmed
                        ? "Draft needs space"
                        : "Cancellation unconfirmed"}
                  </strong>
                  <p className={styles.content}>
                    {move.draft.text || "Attachment"}
                  </p>
                </div>
                <div className={styles.actions}>
                  <Button
                    size="sm"
                    onClick={() =>
                      open(scheduledDestinationLink(move.destination))
                    }
                  >
                    Open draft
                  </Button>
                  {newer ? (
                    <Button
                      size="sm"
                      onClick={() =>
                        void perform(() =>
                          discardStaleMove(session, move, newer),
                        )
                      }
                    >
                      Dismiss move
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void perform(() => retryMove(move))}
                    >
                      Retry move
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
          {writes.map((write) => (
            <li key={`write:${write.id}`} className={styles.row}>
              <div className={styles.body}>
                <strong className="text-label-sm text-standard">
                  {write.refused
                    ? "Message change was refused"
                    : "Schedule change unconfirmed"}
                </strong>
                <p className={styles.content}>
                  {write.event.content || "Attachment"}
                </p>
              </div>
              {write.refused ? (
                <Button
                  size="sm"
                  onClick={() =>
                    void perform(() => service.dismissWrite(write))
                  }
                >
                  Dismiss change
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void perform(() => service.retryWrite(write))}
                >
                  Retry change
                </Button>
              )}
            </li>
          ))}
          {rows.map((item) => (
            <li key={item.id} className={styles.row}>
              <div className={styles.body}>
                <div className={styles.meta}>
                  <strong className="text-label-sm text-standard">
                    {item.destination.name}
                    {item.destination.threadRootId ? " · Thread" : ""}
                  </strong>
                  <time dateTime={new Date(item.sendAt).toISOString()}>
                    {scheduledLabel(item.sendAt)}
                  </time>
                </div>
                <p className={styles.content}>{item.content || "Attachment"}</p>
                {item.status === "failed" && (
                  <p className="text-body-sm text-danger">
                    {item.error ?? "Delivery failed."}
                  </p>
                )}
              </div>
              <div className={styles.actions}>
                {item.status === "sent" ? (
                  <Button
                    size="sm"
                    onClick={() =>
                      open(
                        scheduledDestinationLink(
                          item.destination,
                          item.eventId,
                        ),
                      )
                    }
                  >
                    Sent
                  </Button>
                ) : (
                  <>
                    <IconButton
                      aria-label="Edit scheduled message"
                      title="Edit"
                      size="sm"
                      icon={<PencilSimpleIcon size={16} />}
                      disabled={
                        busy || moves.some((move) => move.id === item.id)
                      }
                      onClick={() => choose(item, "edit")}
                    />
                    <IconButton
                      aria-label="Reschedule message"
                      title="Change time"
                      size="sm"
                      icon={<ClockIcon size={16} />}
                      disabled={
                        busy || moves.some((move) => move.id === item.id)
                      }
                      onClick={() => choose(item, "reschedule")}
                    />
                    <IconButton
                      aria-label="Move to drafts"
                      title="Move to drafts"
                      size="sm"
                      icon={<FileTextIcon size={16} />}
                      disabled={
                        busy || moves.some((move) => move.id === item.id)
                      }
                      onClick={() => choose(item, "move")}
                    />
                    <IconButton
                      aria-label="Cancel scheduled message"
                      title="Cancel schedule"
                      size="sm"
                      icon={<TrashIcon size={16} />}
                      disabled={
                        busy || moves.some((move) => move.id === item.id)
                      }
                      onClick={() => choose(item, "cancel")}
                    />
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {action?.kind === "edit" && (
        <Dialog
          open
          size="wide"
          title="Edit scheduled message"
          description={`Scheduled for ${scheduledLabel(action.item.sendAt)}`}
          preventClose={busy}
          dismissOnOutsideClick={false}
          onOpenChange={(open) => {
            if (!open) dismiss();
          }}
        >
          {editor ? (
            <>
              {!!editor.files.length && (
                <p className="text-body-sm">
                  {editor.files.map((file) => file.name).join(", ")}
                </p>
              )}
              <MessageComposer
                key={`${action.item.id}:${action.item.revision}`}
                session={session}
                scope={session.scope}
                extensions={extensions}
                channelId={action.item.destination.channelId}
                channelName={action.item.destination.name}
                label="Scheduled message"
                autoFocus
                {...(editor.thread
                  ? {
                      threadRootId: editor.thread.rootId,
                      replyParentId: editor.thread.parentId,
                    }
                  : {})}
                submission={{
                  draftKey: `scheduled-editor:${action.item.id}`,
                  initialDraft: editor.draft,
                  locked: busy,
                  disabled: editTime !== undefined && !!scheduleError(editTime),
                  scheduledEdit: {
                    attachments: editor.files,
                    recipients: editor.implicit,
                    references: editor.event.tags.flatMap(([name, key]) =>
                      name === "mention" && key ? [key] : [],
                    ),

                    async save(input) {
                      const sendAt = editTime ?? action.item.sendAt;
                      if (scheduleError(sendAt)) {
                        if (editTime === undefined) setEditTime(newEditTime());
                        setFailure(
                          "Choose a new send time before saving this message.",
                        );
                        return;
                      }
                      await perform(() =>
                        service.update(action.item.id, action.item.revision, {
                          ...input,
                          sendAt,
                          destination: action.item.destination,
                          attachments: editor.files,
                          ...(editor.thread
                            ? { parentId: editor.thread.parentId }
                            : {}),
                        }),
                      );
                    },
                  },
                }}
              />
              {editTime !== undefined && (
                <div className="grid gap-2">
                  <p className="text-body-sm">
                    Choose a new send time for this edit. Time zone:{" "}
                    {scheduleZoneLabel(editTime)}
                  </p>
                  <ScheduleDateTime
                    value={editTime}
                    onChange={setEditTime}
                    disabled={busy}
                  />
                </div>
              )}
            </>
          ) : (
            !failure && <p role="status">Loading message…</p>
          )}
          {failure && (
            <p role="alert" className="text-body-sm text-danger">
              {failure}
            </p>
          )}
        </Dialog>
      )}
      {action?.kind === "reschedule" && (
        <ScheduleMessageDialog
          title="Reschedule message"
          initialTime={action.item.sendAt}
          close={dismiss}
          schedule={(time) =>
            perform(() =>
              service.update(action.item.id, action.item.revision, {
                destination: action.item.destination,
                content: action.item.content,
                sendAt: time,
              }),
            )
          }
          error={failure}
        />
      )}
      {(action?.kind === "cancel" || action?.kind === "move") && (
        <AlertDialog
          title={
            action.kind === "move"
              ? "Move this message to drafts?"
              : "Cancel this scheduled message?"
          }
          description={
            action.kind === "move"
              ? "Buzz cancels the scheduled send before saving a draft on this device."
              : "This removes the message from the queue."
          }
          initialFocus={keep}
          pending={busy}
          onClose={dismiss}
          actions={
            <>
              <Button ref={keep} disabled={busy} onClick={dismiss}>
                Keep scheduled
              </Button>
              <Button
                variant={action.kind === "move" ? "prominent" : "destructive"}
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    if (action.kind === "cancel")
                      return service.cancel(
                        action.item.id,
                        action.item.revision,
                      );
                    await retryMove(
                      await prepareScheduledMove(session, action.item),
                    );
                  })
                }
              >
                {action.kind === "move"
                  ? busy
                    ? "Moving…"
                    : "Move to drafts"
                  : busy
                    ? "Cancelling…"
                    : "Cancel message"}
              </Button>
            </>
          }
        >
          {failure && (
            <p role="alert" className="text-body-sm text-danger">
              {failure}{" "}
              {action.kind === "move" && (
                <Button
                  size="sm"
                  onClick={() =>
                    open(scheduledDestinationLink(action.item.destination))
                  }
                >
                  Open draft
                </Button>
              )}
            </p>
          )}
        </AlertDialog>
      )}
    </>
  );
}
