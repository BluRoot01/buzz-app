import { scheduledTimeError } from "../relay/scheduled-time";
import { useLayoutEffect, useRef, useState } from "react";
import type { ConversationExtensions } from "../conversation/contracts";
import type { ScheduledMessage } from "../relay/scheduled-messages";
import type { RelaySession } from "../relay/session";
import { MessageComposer } from "./MessageComposer";
import { MessageEditScope } from "./MessageEditScope";
import { ComposerScopeProvider } from "./composer-overlay";
import { restoreScheduledMessage } from "./scheduled-draft";
import type {
  ScheduledEditorProps,
  ScheduledQueueRef,
} from "./scheduling-contract";

type EditorHost = {
  session: RelaySession;
  service: NonNullable<RelaySession["scheduledMessages"]>;
  extensions: ConversationExtensions;
  signal: AbortSignal;
  current(item: ScheduledQueueRef): ScheduledMessage;
};

export function ScheduledEditor({
  host,
  ...props
}: ScheduledEditorProps & { host: EditorHost }) {
  return (
    <Editor
      key={JSON.stringify([props.item.id, props.item.revision])}
      host={host}
      {...props}
    />
  );
}

function Editor({
  host,
  ...props
}: ScheduledEditorProps & { host: EditorHost }) {
  const { session, service, extensions, signal, current } = host;
  const { id, revision } = props.item;
  const callbacks = useRef(props);
  useLayoutEffect(() => {
    callbacks.current = props;
  });
  const mount = useRef<AbortSignal>(undefined);
  const [restored, setRestored] =
    useState<Awaited<ReturnType<typeof restoreScheduledMessage>>>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const unmount = new AbortController();
    const active = AbortSignal.any([signal, unmount.signal]);
    mount.current = active;
    void Promise.resolve()
      .then(() =>
        restoreScheduledMessage(session, current({ id, revision }), active),
      )
      .then(
        (value) => {
          if (!active.aborted) setRestored(value);
        },
        (cause) => {
          if (active.aborted) return;
          setFailed(true);
          callbacks.current.onError(
            cause instanceof Error
              ? cause.message
              : "Could not open this scheduled message.",
          );
        },
      );
    return () => unmount.abort();
  }, [session, signal, current, id, revision]);

  if (signal.aborted) return null;
  if (!restored) return failed ? null : <p role="status">Loading message…</p>;
  const { channelId, name } = restored.destination;
  const { draft, files, implicit, thread } = restored;
  return (
    <>
      {files.length > 0 && (
        <p className="text-body-sm">
          {files.map((file) => file.name).join(", ")}
        </p>
      )}
      <ComposerScopeProvider local rootId={thread?.rootId}>
        <MessageEditScope>
          <MessageComposer
            session={session}
            scope={session.scope}
            extensions={extensions}
            channelId={channelId}
            channelName={name}
            label="Scheduled message"
            autoFocus
            {...(thread
              ? { threadRootId: thread.rootId, replyParentId: thread.parentId }
              : {})}
            submission={{
              draftKey: `scheduled-editor:${id}`,
              initialDraft: draft,
              locked: busy,
              disabled:
                props.sendAt !== undefined &&
                !!scheduledTimeError(props.sendAt),
              scheduledEdit: {
                attachments: files,
                recipients: implicit,
                references: restored.event.tags.flatMap(([name, key]) =>
                  name === "mention" && key ? [key] : [],
                ),
                async save(input) {
                  const active = mount.current;
                  if (!active || active.aborted) return;
                  const sendAt =
                    callbacks.current.sendAt ??
                    restored.event.created_at * 1000;
                  if (scheduledTimeError(sendAt)) {
                    callbacks.current.onNeedsTime();
                    return;
                  }
                  setBusy(true);
                  callbacks.current.onBusyChange(true);
                  try {
                    const item = current({ id, revision });
                    await service.update(
                      id,
                      revision,
                      {
                        ...input,
                        sendAt,
                        destination: item.destination,
                        attachments: files,
                        ...(thread ? { parentId: thread.parentId } : {}),
                      },
                      active,
                    );
                  } catch (cause) {
                    if (!active.aborted) {
                      setBusy(false);
                      callbacks.current.onBusyChange(false);
                      callbacks.current.onError(
                        cause instanceof Error
                          ? cause.message
                          : "Could not save this scheduled message.",
                      );
                    }
                    return;
                  }
                  if (!active.aborted) {
                    setBusy(false);
                    callbacks.current.onBusyChange(false);
                    callbacks.current.onSaved();
                  }
                },
              },
            }}
          />
        </MessageEditScope>
      </ComposerScopeProvider>
    </>
  );
}
