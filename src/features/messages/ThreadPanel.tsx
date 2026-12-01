// biome-ignore-all lint/a11y/noNoninteractiveTabindex: The thread region supports keyboard scrolling and Escape.
import { DialogBarMaterial } from "../../shared/design-system/ui/DialogBarMaterial";
import { hostComposerProvenance } from "./mention-draft";
import { useComposerScope } from "./composer-overlay";
import { useSheetReady, useSheetReveal } from "./sheet-reveal";
import { AgentConnectionSetup } from "../agents/AgentConnectionSetup";
import { TypingIndicator, useLiveConversationAgents } from "./TypingIndicator";
import { ActivityExpansion } from "./ActivityExpansion";
import { ActivityGroupPreview } from "./ActivityGroupPreview";
import {
  activityPresentation,
  loadedHumanRequests,
  useActivityHistorySnapshot,
  useStableRowActivity,
} from "./activity-presentation";
import { activityRuns, relayedRuns } from "./activity-groups";
import { RelayedRunPreview } from "./RelayedRunPreview";
import { DayDivider, useMessageTimeVisible } from "./MessageTimestamp";
import { MessageLoading } from "./MessageLoading";
import { workflowLabel } from "../relay/workflow-attribution";
import { usePanelTabHost } from "../panels/PanelWorkspace";
import { moveMessageSelection } from "./message-selection";
import { MessageSelection } from "./use-message-selection";
import { MessageEditScope } from "./MessageEditScope";
import { useMessageSelectionCopy } from "./selection-copy";
import { ReplySummary } from "./ReplySummary";
import { ReplyBranch } from "./ReplyBranch";
import { replyTree } from "./reply-tree";
import { useChannelIdentityNames } from "../identity-names/react";
import { formatPublicKey } from "../../shared/identity/public-key";
import { Button } from "../../shared/design-system/ui/Button";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { avatarMedia } from "../../shared/avatar-source";
import { PanelHeader } from "../../shared/design-system/ui/PanelHeader";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { XIcon } from "../../shared/design-system/icons/index";
import type { ConversationExtensions } from "../conversation/contracts";
import type { ChannelMessage } from "../relay/contracts";
import { compareMessages } from "../relay/message-order";
import type { RelaySession } from "../relay/session";
import {
  threadFailure,
  type ThreadRetarget,
  type ThreadView,
} from "../relay/threads";
import { useProfileGeneration, useRowProfiles } from "../relay/react";
import { diffPreview, rowProfileIds } from "../relay/membership";
import { plainText } from "../notifications/content";
import { MessageRow, type MessageLinkOrigin } from "./MessageRow";
import { MessageContextMenus } from "./MessageActionBar";
import { publicMessageNeighbor } from "./message-grouping";
import { MessageComposer, type MessageComposerProps } from "./MessageComposer";
import { ChannelJoinNotice } from "./ChannelJoinNotice";
import { useListedChannel } from "../relay/listed-channel";
import { useComposerWrites } from "./composer-writes";
import type { CSSProperties } from "react";
import styles from "./Messages.module.css";
import { Reading, readingPositioned } from "./use-reading";
import { useMessageReveal } from "./use-message-reveal";
import { usePendingRequest } from "./use-pending-request";
import {
  replyTarget,
  retireReplyTarget,
  setReplyTarget,
  threadDraftKey,
  useReplyTarget,
} from "./reply-target";
import type { PageNavigation } from "../navigation/service";
import { messageViewKey } from "./view-key";
import { useKnownAgentPubkeys } from "../agents/use-known";
import { JumpToLatestButton } from "./JumpToLatestButton";
import { threadReplyItems, type ThreadReplyItem } from "./thread-reply-items";
import { useRowMountPins } from "./use-row-mount-pins";
import { messageElement } from "./message-landmark";
import {
  useThreadOwnerLabels,
  useThreadVirtualList,
} from "./use-thread-virtual-list";

export type ThreadPanelProps = {
  deferScrollCorrection?: boolean | undefined;
  intro?: ReactNode;
  extensions?: ConversationExtensions | undefined;
  session: RelaySession;
  scope: string;
  channelName: string;
  channelId: string;
  /** Solo agents answer at top level, so a Solo thread is read-only. */
  soloConversation?: boolean | undefined;
  disabled?: boolean | undefined;
  messageId: string;
  /** Display and compose only within this invocation's branch. */
  subthreadId?: string | undefined;
  sourceThreadId?: string | undefined;
  /** Channel workspaces retain the editor across same-thread link navigation. */
  retainThread?: boolean | undefined;
  /** The hosting tab strip owns the title, close and Escape. */
  tabbed?: boolean | undefined;
  /** Called with the reader's verified thread root once it is known. */
  onResolvedRoot?: ((rootId: string) => void) | undefined;
  /** Workspace identity is retained when a link's claimed root was wrong. */
  onDifferentThread?: ((requested: string, kept: string) => void) | undefined;
  /** Retry a failed routed opening with fresh navigation authority. */
  onRetryNavigation?: (() => void) | undefined;
  replyRequest?: number | undefined;
  /** Each new value focuses the reply box, keeping its target. */
  focusRequest?: number | undefined;
  /** A saved draft carries its cancellable target through a delayed root read. */
  autoFocus?: MessageComposerProps["autoFocus"];
  /** Inline Inbox visit retains and reveals its exact selected message. */
  revealSelected?: boolean | undefined;
  /** Reveal an inline target without taking focus from its host. */
  revealFocus?: boolean | undefined;
  /** With revealSelected: each new value reveals the selected message again. */
  revealRequest?: number | undefined;
  latestRequest?: AbortSignal | undefined;
  /** An opening that reads the thread as it opens it names the thread's read
   * time from before that read; each new request decides the divider again. */
  unreadRequest?: { readThrough: number } | undefined;
  headerActions?: ReactNode | undefined;
  /** Saved drafts may compose only against a verified matching root. */
  requireReadyRoot?: boolean | undefined;
  onDraftSaved?: (() => void) | undefined;
  /** The hosting preview may track delivery of this exact outgoing message. */
  onSend?: ((id: string) => void) | undefined;
  active?: boolean | undefined;
  /** Whether a retained tab shows this thread, apart from `active`, its read
   * policy: a preview is shown without reading. Its composer follows this. */
  shown?: boolean | undefined;
  navigation?: PageNavigation | undefined;
  /** Omit to embed the thread: no header or Escape dismissal; the owner supplies both. */
  close?: (() => void) | undefined;
  /** The conversation this thread lives in, named as Inbox rows name it, when
   * the host can show the thread there. */
  parent?: { label: string; open(): void } | undefined;
  onOpenLink(url: string, origin?: MessageLinkOrigin): boolean;
  onOpenMediaReview?(
    messageId: string,
    attachment: ChannelMessage["attachments"][number],
    seconds: number,
    hasComments?: boolean,
    attachments?: ChannelMessage["attachments"],
  ): void;
  canOpenLink?: ((target: string) => boolean) | undefined;
};

// Read errors are diagnostics, not copy; the notice says what happened.
const THREAD_FAILED = "This thread didn’t load.";

/** The ids of the folded group, activity or relayed, that holds a reply. */
function foldedGroupOf(tree: ReturnType<typeof replyTree>, id: string) {
  return [...tree.children.values()]
    .flatMap((rows) => [
      ...activityRuns(rows),
      ...relayedRuns(rows).map((run) => run.relayed),
    ])
    .find((group) => group.some((row) => row.id === id))
    ?.map((row) => row.id);
}

/** Safe to retarget through ordinary props; callers do not own internal remount keys. */
export function ThreadPanel(props: ThreadPanelProps) {
  useMessageSelectionCopy();
  const host = !!usePanelTabHost();
  const tabbed = props.tabbed ?? host;
  const { close } = props;
  const viewKey = messageViewKey(
    props.session,
    props.scope,
    props.channelId,
    props.retainThread ? undefined : props.messageId,
  );
  return (
    <aside
      className={
        close ? styles.thread : `${styles.thread} ${styles.embeddedThread}`
      }
      data-attachment-drop-zone=""
      data-reading-surface=""
      aria-label="Thread"
      onKeyDown={(event) => {
        // Portalled viewers bubble here through React but own their Escape.
        if (
          event.key === "Escape" &&
          !event.shiftKey &&
          !event.defaultPrevented &&
          !tabbed &&
          close &&
          event.currentTarget.contains(event.target as Node)
        ) {
          event.stopPropagation();
          close();
        }
      }}
    >
      {!tabbed && close && (
        <ThreadHeader
          key={`header:${viewKey}`}
          close={close}
          actions={props.headerActions}
        />
      )}
      {props.parent && (
        <p className={styles.threadParent}>
          In{" "}
          <Button variant="link" size="inline" onClick={props.parent.open}>
            {props.parent.label}
          </Button>
        </p>
      )}
      {props.retainThread && !props.subthreadId ? (
        <RetainedThreadPanel key={viewKey} {...props} />
      ) : (
        <OwnedThreadPanel key={viewKey} {...props} />
      )}
    </aside>
  );
}
function ThreadHeader({
  close,
  actions,
}: {
  close(): void;
  actions?: ReactNode;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeButton.current?.focus();
  }, []);
  return (
    <PanelHeader
      title="Thread"
      actions={
        <>
          {actions}
          <IconButton
            ref={closeButton}
            size="toolbar"
            aria-label="Close thread"
            onClick={close}
            icon={<XIcon size={18} aria-hidden="true" />}
          />
        </>
      }
    />
  );
}
type SelectionFailure = {
  unavailable: boolean;
  pending: boolean;
  retry(): void;
};
/** Where the reader left a routed visit: a row's offset, or else the end. */
type ThreadPlace = {
  anchor?: {
    id: string;
    top: number;
    owner?: true;
    ancestors: readonly string[];
  };
};
const THREAD_PLACE = "thread";
/** Reader lifetime follows the open thread; navigation owns only a reveal request. */
function RetainedThreadPanel(props: ThreadPanelProps) {
  type Opening = {
    view: ThreadView;
    messageId: string;
    navigation: PageNavigation | undefined;
    revealRequest: number | undefined;
    // Settles with its selection, so a retarget's line is decided for it.
    unreadRequest: ThreadPanelProps["unreadRequest"];
    revision: number;
  };
  const current = useRef<Opening | undefined>(undefined);
  const [opening, setOpening] = useState<Opening>();
  const [error, setError] = useState<string>();
  // A failure with its retry is all a quick-opening sheet will show.
  useSheetReady(!!error && !opening);
  const [failure, setFailure] = useState<{ unavailable: boolean }>();
  // Retry keeps its control mounted and focused until the new attempt settles.
  const [pending, setPending] = useState(false);
  const retrying = useRef(false);
  const [attempt, retry] = useState(0);
  // A route to the thread already shown waits while retarget confirms it.
  const [routing, setRouting] = useState<PageNavigation>();
  useEffect(
    () => () => {
      current.current?.view.dispose();
      current.current = undefined;
    },
    [],
  );
  const differentThread = useRef(props.onDifferentThread);
  differentThread.current = props.onDifferentThread;
  const {
    session,
    channelId,
    messageId,
    navigation,
    onRetryNavigation,
    revealSelected,
    revealRequest,
    unreadRequest,
  } = props;
  const retryNavigation = useCallback(() => {
    retrying.current = true;
    setPending(true);
    if (navigation && onRetryNavigation) onRetryNavigation();
    else retry((value) => value + 1);
  }, [navigation, onRetryNavigation]);
  // A new request never clears a previously opened editor while evidence loads.
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt retries the selected request; outer identity owns session/channel lifetime.
  useEffect(() => {
    if (navigation?.signal.aborted) return;
    const request = new AbortController();
    const signal = navigation
      ? AbortSignal.any([request.signal, navigation.signal])
      : request.signal;
    if (!retrying.current) {
      setError(undefined);
      setFailure(undefined);
    }
    const settle = (next?: { unavailable: boolean }, message?: string) => {
      retrying.current = false;
      setPending(false);
      setFailure(next);
      setError(message);
    };
    async function select() {
      const prior = current.current;
      if (
        prior &&
        !navigation &&
        prior.messageId === messageId &&
        prior.revealRequest === revealRequest &&
        !retrying.current
      ) {
        const next = { ...prior, navigation: undefined, unreadRequest };
        current.current = next;
        setOpening(next);
        return;
      }
      if (prior?.view.snapshot().root) {
        if (navigation) setRouting(navigation);
        let result: ThreadRetarget;
        try {
          result = await prior.view.retarget(messageId, signal);
        } finally {
          setRouting((routing) =>
            routing === navigation ? undefined : routing,
          );
        }
        if (signal.aborted || current.current !== prior) return;
        if (result === "selected") {
          const next = {
            ...prior,
            messageId,
            navigation,
            revealRequest,
            unreadRequest,
          };
          current.current = next;
          setOpening(next);
          settle();
          return;
        }
        if (result === "different" && differentThread.current) {
          settle();
          const kept = { ...prior, navigation: undefined };
          current.current = kept;
          setOpening(kept);
          differentThread.current(messageId, prior.messageId);
          return;
        }
        if (result !== "different") {
          settle({ unavailable: result === "unavailable" });
          navigation?.complete({
            status: "failed",
            reason: result === "unavailable" ? "not-found" : "unavailable",
            presented: true,
          });
          return;
        }
      }
      try {
        const exact =
          revealSelected ||
          (navigation?.target.kind === "conversation" &&
            navigation.target.threadRootId !== messageId);
        const view = session.thread(channelId, messageId, {
          exact,
          reading: true,
        });
        prior?.view.dispose();
        const next = {
          view,
          messageId,
          navigation,
          revealRequest,
          unreadRequest,
          revision: (prior?.revision ?? 0) + 1,
        };
        current.current = next;
        setOpening(next);
        settle();
        void view.refresh();
      } catch (error) {
        // An existing thread stays usable; its notice owns the retry.
        if (prior) settle({ unavailable: false });
        else settle(undefined, String(error));
        navigation?.complete({
          status: "failed",
          reason: "unavailable",
          presented: true,
        });
      }
    }
    void select();
    return () => request.abort();
  }, [
    session,
    channelId,
    messageId,
    navigation,
    revealSelected,
    revealRequest,
    unreadRequest,
    attempt,
  ]);
  return (
    <>
      {error && !opening && (
        <div role="alert" className={styles.empty}>
          <p>{THREAD_FAILED}</p>
          <Button loading={pending} onClick={retryNavigation}>
            Try again
          </Button>
        </div>
      )}
      {opening ? (
        <ThreadMessages
          {...props}
          key={opening.revision}
          view={opening.view}
          messageId={opening.messageId}
          navigation={opening.navigation}
          routePending={!!routing}
          revealRequest={opening.revealRequest}
          unreadRequest={opening.unreadRequest}
          selectionFailure={
            failure && { ...failure, pending, retry: retryNavigation }
          }
        />
      ) : (
        !error && (
          <MessageLoading label="Loading thread…" placeholders={false} />
        )
      )}
    </>
  );
}
function OwnedThreadPanel({
  intro,
  deferScrollCorrection,
  session,
  extensions,
  scope,
  channelName,
  channelId,
  messageId,
  subthreadId,
  sourceThreadId,
  navigation,
  onOpenLink,
  onOpenMediaReview,
  canOpenLink,
  soloConversation,
  disabled,
  replyRequest,
  focusRequest,
  autoFocus,
  active = true,
  shown,
  revealSelected,
  revealFocus,
  revealRequest,
  latestRequest,
  unreadRequest,
  requireReadyRoot,
  onDraftSaved,
  onSend,
  onResolvedRoot,
}: ThreadPanelProps) {
  const [view, setView] = useState<ThreadView>();
  const [error, setError] = useState<string>();
  useSheetReady(!!error);
  const [attempt, setAttempt] = useState(0);
  // Allocate in the effect, not render/useMemo: StrictMode must not leak owned views.
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is explicit recovery after view allocation fails.
  useEffect(() => {
    try {
      if (navigation?.signal.aborted) return;
      const exact =
        !!subthreadId ||
        requireReadyRoot ||
        revealSelected ||
        (navigation?.target.kind === "conversation" &&
          navigation.target.threadRootId !== messageId);
      const owned = session.thread(channelId, subthreadId ?? messageId, {
        exact,
        reading: true,
        ...(subthreadId ? { subthread: true } : {}),
      });
      const cancel = () => {
        owned.dispose();
        setView(undefined);
      };
      setError(undefined);
      setView(owned);
      navigation?.signal.addEventListener("abort", cancel, { once: true });
      if (subthreadId) void owned.refresh({ messageId, sourceThreadId });
      else void owned.refresh();
      return () => {
        navigation?.signal.removeEventListener("abort", cancel);
        owned.dispose();
      };
    } catch (error) {
      setError(String(error));
      navigation?.complete({
        status: "failed",
        reason: "unavailable",
        presented: true,
      });
    }
  }, [
    session,
    channelId,
    messageId,
    subthreadId,
    sourceThreadId,
    attempt,
    navigation,
    revealSelected,
    requireReadyRoot,
  ]);
  return error ? (
    <div className={styles.empty} role="alert">
      <p>{THREAD_FAILED}</p>
      <Button type="button" onClick={() => setAttempt((value) => value + 1)}>
        Try again
      </Button>
    </div>
  ) : view ? (
    <ThreadMessages
      intro={intro}
      deferScrollCorrection={deferScrollCorrection}
      soloConversation={soloConversation}
      disabled={disabled}
      extensions={extensions}
      session={session}
      scope={scope}
      channelId={channelId}
      channelName={channelName}
      view={view}
      navigation={navigation}
      messageId={messageId}
      replyRequest={replyRequest}
      focusRequest={focusRequest}
      autoFocus={autoFocus}
      active={active}
      shown={shown}
      revealSelected={revealSelected}
      revealFocus={revealFocus}
      revealRequest={subthreadId ? revealRequest : undefined}
      latestRequest={subthreadId ? latestRequest : undefined}
      unreadRequest={unreadRequest}
      requireReadyRoot={requireReadyRoot}
      subthreadId={subthreadId}
      onDraftSaved={onDraftSaved}
      onSend={onSend}
      onResolvedRoot={onResolvedRoot}
      onOpenLink={onOpenLink}
      onOpenMediaReview={onOpenMediaReview}
      canOpenLink={canOpenLink}
    />
  ) : (
    <MessageLoading label="Loading thread…" placeholders={false} />
  );
}
function ThreadMessages({
  intro,
  deferScrollCorrection = true,
  session,
  extensions,
  scope,
  channelId,
  channelName,
  messageId,
  view,
  navigation,
  onOpenLink,
  onOpenMediaReview,
  canOpenLink,
  soloConversation,
  disabled,
  replyRequest,
  focusRequest,
  autoFocus,
  active,
  shown: composerShown,
  revealSelected,
  revealFocus,
  revealRequest,
  latestRequest,
  unreadRequest,
  requireReadyRoot,
  subthreadId,
  onDraftSaved,
  onSend,
  selectionFailure,
  onResolvedRoot,
  routePending,
}: {
  intro?: ReactNode;
  deferScrollCorrection?: boolean | undefined;
  subthreadId?: string | undefined;
  onResolvedRoot?: ThreadPanelProps["onResolvedRoot"];
  /** A route to this reader is on its way: until it lands, a reader not yet
   * shown stays hidden and unread rather than showing a place the route
   * replaces. */
  routePending?: boolean | undefined;
  /** A same-thread link that couldn't open; the current thread stays usable. */
  selectionFailure?: SelectionFailure | undefined;
  /** Solo agents answer at top level, so a Solo thread is read-only. */
  soloConversation?: boolean | undefined;
  disabled?: boolean | undefined;
  extensions?: ConversationExtensions | undefined;
  session: RelaySession;
  scope: string;
  channelId: string;
  channelName: string;
  messageId: string;
  view: ThreadView;
  replyRequest?: number | undefined;
  focusRequest?: number | undefined;
  autoFocus?: ThreadPanelProps["autoFocus"];
  active?: boolean | undefined;
  shown?: ThreadPanelProps["shown"];
  revealSelected?: boolean | undefined;
  /** Reveal an inline target without taking focus from its host. */
  revealFocus?: boolean | undefined;
  revealRequest?: number | undefined;
  latestRequest?: AbortSignal | undefined;
  unreadRequest?: ThreadPanelProps["unreadRequest"];
  requireReadyRoot?: boolean | undefined;
  onDraftSaved?: ThreadPanelProps["onDraftSaved"];
  onSend?: ThreadPanelProps["onSend"];
  navigation?: PageNavigation | undefined;
  onOpenLink(url: string, origin?: MessageLinkOrigin): boolean;
  onOpenMediaReview?: ThreadPanelProps["onOpenMediaReview"];
  canOpenLink?: ((target: string) => boolean) | undefined;
}) {
  const channelAccess = useListedChannel(
    session.channels,
    channelId,
    (listed) => {
      const channel = listed ?? session.channels?.get?.(channelId);
      if (channel?.archived) return "archived";
      if (channel?.viewerRole === "guest") return "guest";
      if (channel?.readOnly && !channel.cached) {
        return channel.channelType === "stream" ||
          channel.channelType === "forum" ||
          (channel.channelType === "solo" && channel.joinRole === "guest")
          ? "joinable"
          : "preview";
      }
      return listed && !listed.readOnly ? "member" : "other";
    },
  );
  const preview =
    channelAccess === "joinable" ||
    channelAccess === "preview" ||
    channelAccess === "archived" ||
    channelAccess === "guest";
  const joinRole = useListedChannel(
    session.channels,
    channelId,
    (listed) => (listed ?? session.channels?.get?.(channelId))?.joinRole,
  );
  const [joinNoticeHeight, setJoinNoticeHeight] = useState(0);
  const [joining, setJoining] = useState(false);
  const snapshot = useSyncExternalStore(
    view.subscribe,
    view.snapshot,
    view.snapshot,
  );
  const activitySnapshot = useActivityHistorySnapshot(
    session.agentActivity,
    channelId,
  );
  const stableActivity = useStableRowActivity();
  const resolvedRoot = snapshot.root?.id;
  const reportRoot = useRef(onResolvedRoot);
  reportRoot.current = onResolvedRoot;
  useEffect(() => {
    if (resolvedRoot) reportRoot.current?.(resolvedRoot);
  }, [resolvedRoot]);
  // Read the current root only when sharing; paging must not invalidate every reply row.
  const getThreadRoot = useCallback(() => {
    const current = view.snapshot();
    return current.status === "ready" ? current.root : undefined;
  }, [view]);
  const tree = useMemo(
    () => replyTree(snapshot.replies, snapshot.root?.id),
    [snapshot.replies, snapshot.root?.id],
  );
  const subscribeUnread = useCallback(
    (listener: () => void) =>
      session.unread.subscribe(
        { kind: "thread", channelId, rootId: snapshot.root?.id ?? messageId },
        listener,
      ),
    [session.unread, channelId, snapshot.root?.id, messageId],
  );
  const unreadSnapshot = useCallback(
    () =>
      session.unread.snapshot({
        kind: "thread",
        channelId,
        rootId: snapshot.root?.id ?? messageId,
      }),
    [session.unread, channelId, snapshot.root?.id, messageId],
  );
  const threadUnread = useSyncExternalStore(
    subscribeUnread,
    unreadSnapshot,
    unreadSnapshot,
  );
  const [expandedActivity, setExpandedActivity] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const activityVisit = useRef<unknown[]>([]);
  useLayoutEffect(() => {
    if (!messageId || !snapshot.replies.some((row) => row.id === messageId))
      return;
    const group = foldedGroupOf(tree, messageId);
    // A target that joins a group later, as a relay does once its owner
    // verifies, opens that group. One that stays in a group stays as the
    // reader left it, even when paging or the unread line reshapes the group.
    const request = [messageId, navigation?.signal, revealRequest, !!group];
    if (request.every((part, index) => part === activityVisit.current[index]))
      return;
    activityVisit.current = request;
    // Every id, so a group split at the unread line opens where the target is.
    const ids = group ?? [];
    if (ids.length)
      setExpandedActivity((current) => new Set([...current, ...ids]));
  }, [messageId, navigation?.signal, revealRequest, snapshot.replies, tree]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  // The reply this thread's draft is aimed at is kept with that draft, under
  // the key the reply box saves it by, so it follows the thread from an
  // inline sheet to its tab and through a close and reopen.
  const targetKey = snapshot.root
    ? threadDraftKey(
        channelId,
        snapshot.root.id,
        subthreadId ? snapshot.root.threadRootId : undefined,
      )
    : undefined;
  const replyParent = useReplyTarget(session, scope, targetKey);
  const resolveName = useChannelIdentityNames(session, channelId);
  const senderName = (row: ChannelMessage) => {
    const id = row.workflowOwnerId ?? row.authorId;
    const name = resolveName(
      id,
      profiles.get(id)?.name ?? formatPublicKey(id) ?? "Unknown author",
    );
    return row.workflowOwnerId ? workflowLabel(name) : name;
  };
  // Never address the viewer: threads they started (every agent exchange) stay neutral.
  const replyPlaceholder = (root: ChannelMessage) =>
    (root.workflowOwnerId ?? root.authorId) === session.viewer
      ? "Reply in thread"
      : `Reply in thread to ${senderName(root)}`;
  const rows = useMemo(
    () =>
      snapshot.root ? [snapshot.root, ...snapshot.replies] : snapshot.replies,
    [snapshot.root, snapshot.replies],
  );
  // Remembered agents follow the viewer's latest message here, not the root.
  // Undefined until the first page lands: the seeded root is not yet the thread.
  const threadSeed = useMemo(
    () =>
      snapshot.status === "ready"
        ? rows.filter((row) => row.authorId === session.viewer).at(-1)
        : undefined,
    [snapshot.status, rows, session.viewer],
  );
  const authors = [...new Set(rows.flatMap(rowProfileIds))].sort().join(":");
  const profileGeneration = useProfileGeneration(session.profiles);
  useEffect(() => {
    void profileGeneration;
    if (authors)
      void session.profiles
        .ensure(authors.split(":"), "background", { withStatuses: true })
        .catch(() => {});
  }, [session.profiles, authors, profileGeneration]);
  const profiles = useRowProfiles(session.profiles, rows);
  const agentPubkeys = useKnownAgentPubkeys(session, profiles);
  const ownerLabels = useThreadOwnerLabels(
    session,
    rows,
    agentPubkeys,
    resolveName,
  );
  const scroller = useRef<HTMLElement>(null);
  const positioned = useRef(false);
  const positionedLatestRequest = useRef<AbortSignal | undefined>(undefined);
  const readingSettled = useRef(false);
  const [initialPositioned, setInitialPositioned] = useState(false);
  const previousReplies = useRef({
    ids: new Set(snapshot.replies.map((reply) => reply.id)),
    latestCreatedAt: Math.max(
      0,
      ...snapshot.replies.map((reply) => reply.createdAt),
    ),
    complete: snapshot.status === "ready" && !snapshot.canLoadMore,
  });
  const [newMessageCount, setNewMessageCount] = useState(0);
  // Back/Forward to a visit with a recorded place returns there instead of
  // replaying its opening, unless that place can no longer be shown.
  const [lostPlace, setLostPlace] = useState<AbortSignal>();
  const returning =
    !!navigation?.traversal &&
    lostPlace !== navigation.signal &&
    navigation.position(THREAD_PLACE) !== undefined;
  const restoredVisit = useRef<AbortSignal | undefined>(undefined);
  // The row Back/Forward restored. If it joins a folded group later, as a
  // relay does once its owner verifies, that group opens once to keep it shown;
  // the reader can close it again.
  const restoredRow = useRef<
    { signal: AbortSignal; id: string; grouped: boolean } | undefined
  >(undefined);
  const restored = restoredRow.current;
  if (restored && restored.signal === navigation?.signal) {
    const group = foldedGroupOf(tree, restored.id);
    if (!!group !== restored.grouped) {
      restored.grouped = !!group;
      if (group)
        setExpandedActivity((current) => new Set([...current, ...group]));
    }
  }
  const olderDemand = useRef(false);
  // A late ancestor reparents the exact row. Transfer only focus owned at detach,
  // within this commit/layout expansion; a later user expansion must not restore it.
  const selectedBranchRef = useMemo(() => {
    let restore = false;
    return (branch: HTMLElement | null) => {
      if (!branch) return;
      const row = branch.querySelector<HTMLElement>("[data-message-id]");
      if (
        restore &&
        row &&
        !navigation?.signal.aborted &&
        !branch.closest("[inert]") &&
        document.activeElement === document.body
      ) {
        row.tabIndex = -1;
        row.focus({ preventScroll: true });
      }
      restore = false;
      return () => {
        restore =
          row?.dataset.messageId === messageId &&
          document.activeElement === row;
        // Ancestor expansion happens synchronously in a layout effect. Do not
        // retain focus intent after this update (deletion or unmount).
        queueMicrotask(() => {
          restore = false;
        });
      };
    };
  }, [messageId, navigation?.signal]);
  // Each request reveals its ancestors once; a branch the reader then
  // collapses stays closed until the next request.
  const revealedAncestors = useRef({
    request: [] as unknown[],
    ids: new Set<string>(),
  });
  // A page may supply the parent of a reply shown without it. The reply stays
  // shown, in its parent's branch: commit that before restoring geometry.
  const shownTree = useRef(tree);
  useLayoutEffect(() => {
    const added = (shownTree.current.children.get(undefined) ?? []).flatMap(
      (row) => tree.parents.get(row.id) ?? [],
    );
    shownTree.current = tree;
    if (added.length)
      setExpanded((current) => {
        if (added.every((id) => current.has(id))) return current;
        return new Set([...current, ...added]);
      });
  }, [tree]);
  // Exact targets may precede their ancestors in bounded history. Reveal every
  // available ancestor as it arrives; missing parents remain visible at the top.
  useLayoutEffect(() => {
    if (navigation?.signal.aborted) return;
    const request = [messageId, navigation?.signal, revealRequest];
    if (
      request.some(
        (part, index) => part !== revealedAncestors.current.request[index],
      )
    )
      revealedAncestors.current = { request, ids: new Set() };
    const ancestors = tree
      .ancestors(messageId)
      .filter((id) => !revealedAncestors.current.ids.has(id));
    for (const id of ancestors) revealedAncestors.current.ids.add(id);
    if (ancestors.length)
      setExpanded((current) => {
        if (ancestors.every((id) => current.has(id))) return current;
        return new Set([...current, ...ancestors]);
      });
  }, [tree, messageId, navigation, revealRequest]);
  const rootTarget =
    navigation?.target.kind === "conversation" &&
    navigation.target.threadRootId === messageId;
  // Ordinary opens are positioned, not revealed; so is a return to a saved place.
  const positionedVisit = rootTarget || returning;
  // Reopening an already-shown thread selects nothing new, so its reader needs
  // a focus handoff to start reading. First positioning leaves the opening's
  // tab/composer focus handoff alone.
  // The signal identifies one request; the navigation object is re-bound per
  // relay snapshot, so a re-render of the same request must not refocus.
  const handledRequest = useRef(navigation?.signal);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new request moves focus; the others merely qualify it.
  useLayoutEffect(() => {
    if (handledRequest.current === navigation?.signal) return;
    handledRequest.current = navigation?.signal;
    const element = scroller.current;
    if (
      !navigation ||
      navigation.signal.aborted ||
      navigation.focus === "preserve" ||
      !positionedVisit ||
      !active ||
      !positioned.current ||
      !element
    )
      return;
    // Only focus the opener left behind (its control unmounted) moves in.
    // Focus the person has since placed anywhere, even a moment after a first
    // opening whose request arrived late, is not stolen.
    const focused = document.activeElement;
    if (!focused || focused === document.body)
      element.focus({ preventScroll: true });
  }, [navigation?.signal]);
  // Ordinary opens follow the latest reply after bounded history finishes.
  // Keep that first positioning invisible; exact-message navigation reveals itself.
  const positioning =
    !revealSelected &&
    !initialPositioned &&
    (!navigation || positionedVisit) &&
    snapshot.status !== "error";
  // Each ordinary opening starts at the first top-level reply with unread in
  // its branch, decided once before positioning so reading it does not move
  // the line. Undefined while deciding.
  const opening =
    (rootTarget && !returning ? navigation?.signal : undefined) ??
    unreadRequest;
  const [boundary, setBoundary] = useState<{
    opening?: object | undefined;
    id?: string | null;
    failed?: true;
    shown?: string | null | undefined;
  }>(() => ({ opening }));
  // A route can arrive after its opening already showed a line; keep that line
  // on screen until the new decision replaces it, rather than blinking it out.
  if (opening && opening !== boundary.opening)
    setBoundary({
      opening,
      shown: boundary.id === undefined ? boundary.shown : boundary.id,
    });
  const unreadBoundary = boundary.id;
  const shownBoundary =
    unreadBoundary === undefined ? boundary.shown : unreadBoundary;
  // The line stays with a reply that moved under its late parent.
  const lineRow = tree.parents.get(shownBoundary ?? "") ?? shownBoundary;
  const placed = useRef<typeof boundary>(undefined);
  const rootId = snapshot.root?.id;
  const rootPresentation = useMemo(
    () =>
      activityPresentation(
        snapshot.root?.audience === "agents"
          ? [snapshot.root, ...snapshot.replies]
          : snapshot.replies,
        activitySnapshot,
        agentPubkeys,
        rootId,
      ),
    [snapshot.root, snapshot.replies, activitySnapshot, agentPubkeys, rootId],
  );
  const rootActivity = rootId ? rootPresentation.byRow.get(rootId) : undefined;
  // A stopped note may follow only a reply that is always shown: collapsed
  // branches do not mount their rows.
  // Each displayed level is projected alone, but a signed claim may name a
  // request loaded at another level.
  const requests = useMemo(
    () => loadedHumanRequests(rows, agentPubkeys),
    [rows, agentPubkeys],
  );
  const rootReplies = useMemo(
    () =>
      activityPresentation(
        tree.children.get(undefined) ?? [],
        activitySnapshot,
        agentPubkeys,
        rootId,
        undefined,
        requests,
      ),
    [tree, activitySnapshot, agentPubkeys, rootId, requests],
  );
  const liveAgents = useLiveConversationAgents(session, channelId, rootId);
  const lastMessage = publicMessageNeighbor(rows, rows.length, -1);
  const joinsLive =
    !!lastMessage &&
    !lastMessage.membership &&
    lastMessage.audience !== "agents" &&
    lastMessage.authorId === liveAgents[0];

  const unreadAtOpening = useCallback(
    (id: string) => {
      // A read receipt can change the branch summary without replacing its messages.
      void threadUnread;
      return session.unread.attention(channelId, id, unreadRequest?.readThrough)
        .unread;
    },
    [threadUnread, session.unread, channelId, unreadRequest?.readThrough],
  );
  const projection = useMemo(
    () =>
      threadReplyItems({
        root: snapshot.root,
        tree,
        requests,
        seeking: !!snapshot.seeking,
        ownerLabels,
        activity: activitySnapshot,
        agents: agentPubkeys,
        expanded,
        expandedActivity,
        boundary: lineRow,
        unread: unreadAtOpening,
        liveNeighbor: joinsLive ? lastMessage?.id : undefined,
        name: (id) =>
          resolveName(id, profiles.get(id)?.name ?? formatPublicKey(id) ?? id),
      }),
    [
      snapshot.root,
      tree,
      requests,
      ownerLabels,
      snapshot.seeking,
      activitySnapshot,
      agentPubkeys,
      expanded,
      expandedActivity,
      lineRow,
      unreadAtOpening,
      joinsLive,
      lastMessage?.id,
      profiles,
      resolveName,
    ],
  );
  const restore =
    returning && restoredVisit.current !== navigation?.signal
      ? (navigation?.position(THREAD_PLACE) as ThreadPlace | undefined)?.anchor
      : undefined;
  const [inlineReveal, setInlineReveal] = useState<AbortSignal>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: each reveal request needs its own signal.
  useEffect(() => {
    if (!revealSelected) return;
    const request = new AbortController();
    setInlineReveal(request.signal);
    return () => request.abort();
  }, [revealSelected, revealRequest]);
  const revealSignal =
    (revealSelected ? inlineReveal : undefined) ??
    (positionedVisit ? undefined : navigation?.signal);
  const [revealedRequest, setRevealedRequest] = useState<AbortSignal>();
  const { pinnedIds, keepRowMounted } = useRowMountPins();
  const showTime = useMessageTimeVisible(session.channels, channelId);
  const virtual = useThreadVirtualList({
    session,
    channelId,
    view,
    scroller,
    projection,
    showTime,
    mediaReview: !!onOpenMediaReview && !!rootId,
    deferScrollCorrection,
    preserveMissing:
      snapshot.status !== "ready" ||
      !!snapshot.resumed ||
      snapshot.canLoadMore ||
      !!snapshot.seeking ||
      snapshot.limited,
  });
  const { controller } = virtual;
  const placementPins = [
    placed.current !== boundary ? lineRow : undefined,
    revealSignal && revealSignal !== revealedRequest ? messageId : undefined,
    restore?.id,
    ...(restore?.ancestors ?? []),
  ].filter((id): id is string => !!id);
  const pins = [...placementPins, ...pinnedIds.keys()];
  // Placement effects rerun when their requested owners enter the frame. Ordinary
  // changes to the overscan window are consumed only by ThreadVirtualReplyList.
  useSyncExternalStore(
    controller.subscribe,
    () => {
      const frame = controller.getSnapshot();
      const ready = placementPins.every((id) => {
        const owner = projection.ownerOf.get(id);
        return !owner || frame.rows.some((row) => row.id === owner);
      });
      return `${controller.visible}/${frame.mode}/${frame.showJump}/${ready}`;
    },
    () => "",
  );
  const expandDetails = controller.read;
  const showJumpToLatest = controller.getSnapshot().showJump;
  const keyboardNavigation = useMemo(
    () => ({
      displayed: projection.displayed,
      newest: projection.newest,
      mount: controller.mountMessage,
    }),
    [projection, controller],
  );
  useEffect(() => {
    if (!showJumpToLatest) setNewMessageCount(0);
  }, [showJumpToLatest]);
  const completeTarget = useCallback(() => {
    setInitialPositioned(true);
    setRevealedRequest(revealSignal);
    readingSettled.current = true;
    readingPositioned(scroller.current);
    navigation?.complete({ status: "opened" });
  }, [navigation, revealSignal]);
  // Focus as this panel opened, and whether pointer or keyboard input has
  // come since: either way the person owns focus now.
  const opened = useRef<{ focused: Element | null; interacted?: true }>({
    focused: null,
  });
  useLayoutEffect(() => {
    opened.current = { focused: document.activeElement };
    const interact = () => {
      opened.current.interacted = true;
    };
    document.addEventListener("pointerdown", interact, true);
    document.addEventListener("keydown", interact, true);
    return () => {
      document.removeEventListener("pointerdown", interact, true);
      document.removeEventListener("keydown", interact, true);
    };
  }, []);
  useEffect(() => {
    // Attention and read marks change without a new thread snapshot.
    void threadUnread;
    if (boundary.id !== undefined) {
      // A failed read decided nothing: decide again once it recovers, unless
      // the reader has left the latest reply since.
      if (
        boundary.failed &&
        snapshot.status === "ready" &&
        !snapshot.recovering
      )
        setBoundary(
          controller.following
            ? { opening: boundary.opening }
            : { opening: boundary.opening, id: null },
        );
      return;
    }
    if (
      revealSelected ||
      returning ||
      (latestRequest && positionedLatestRequest.current === latestRequest) ||
      (navigation && !rootTarget) ||
      (snapshot.status === "ready" && snapshot.root?.id !== messageId)
    ) {
      setBoundary({ ...boundary, id: null });
      return;
    }
    // A read waiting on recovery may wait long: show what is loaded.
    if (snapshot.status === "error" || snapshot.recovering) {
      setBoundary({ ...boundary, id: null, failed: true });
      return;
    }
    // Decide once positioning could proceed, but not while an older page this
    // decision asked for is in flight.
    if (
      snapshot.readKind === "older" ||
      (!(snapshot.root && snapshot.direction) &&
        (snapshot.status !== "ready" ||
          (snapshot.direction !== "older" && snapshot.canLoadMore)))
    )
      return;
    // An inactive reader reads nothing. Shown, it is a preview and gets no
    // line; in a covered tab, it decides once shown, so the line is measured.
    if (!active) {
      const shown =
        scroller.current &&
        (scroller.current.checkVisibility?.({ visibilityProperty: true }) ??
          true) &&
        !scroller.current.closest("[inert]");
      if (shown) setBoundary({ ...boundary, id: null });
      return;
    }
    // A requested read time outlasts the read that opened the thread: unread
    // is judged as of that time.
    const since = unreadRequest?.readThrough;
    const unread = (row: ChannelMessage): boolean => {
      const attention = session.unread.attention(channelId, row.id, since);
      return (
        attention.unread ||
        attention.forced ||
        (tree.children.get(row.id) ?? []).some(unread)
      );
    };
    const first = (tree.children.get(undefined) ?? []).find(unread);
    // A requested read time follows a read of the whole thread, so a nested
    // unread reply shows no new count: reveal it, as a reply target is.
    const nested = (row: ChannelMessage): ChannelMessage | undefined => {
      for (const child of tree.children.get(row.id) ?? []) {
        const attention = session.unread.attention(channelId, child.id, since);
        if (attention.unread || attention.forced) return child;
        const found = nested(child);
        if (found) return found;
      }
    };
    const revealed = since !== undefined && first && nested(first);
    const known =
      since !== undefined || !!first || (threadUnread?.observedCount ?? 0) > 0;
    // Resumed rows show at once; with unread known, the line waits for this
    // view's own rows.
    if (known && snapshot.resumed) return;
    // With unread known in the thread, only a thread-wide read reaching the
    // oldest loaded reply shows that older replies are read: one read alone,
    // or the viewer's own, does not. A legacy walk reads forward from the
    // oldest reply.
    const oldest = snapshot.replies[0];
    // A reply marked unread is unread whatever the frontier says; one the
    // store knows of outside the loaded rows is older than them.
    const loadedUnread = [snapshot.root, ...snapshot.replies].filter(
      (row) => row && session.unread.attention(channelId, row.id).unread,
    ).length;
    const unreadOlder = (threadUnread?.observedCount ?? 0) > loadedUnread;
    const readThrough =
      since ?? session.unread.threadReadThrough(channelId, messageId);
    if (
      known &&
      snapshot.direction === "older" &&
      (snapshot.canLoadMore || snapshot.limited) &&
      oldest &&
      (unreadOlder || oldest.createdAt > readThrough)
    ) {
      // Page to the frontier in one read, not one page per decision. Read
      // per page: a read synced mid-load can move it.
      if (snapshot.canLoadMore)
        void view.loadMore(
          () => since ?? session.unread.threadReadThrough(channelId, messageId),
        );
      // Past the page limit the first unread reply stays unknown.
      else setBoundary({ ...boundary, id: null });
      return;
    }
    if (revealed) {
      const ancestors = tree.ancestors(revealed.id);
      setExpanded((current) =>
        ancestors.every((id) => current.has(id))
          ? current
          : new Set([...current, ...ancestors]),
      );
    }
    setBoundary({ ...boundary, id: first?.id ?? null });
  }, [
    controller.following,
    boundary,
    active,
    unreadRequest,
    revealSelected,
    latestRequest,
    returning,
    navigation,
    rootTarget,
    snapshot,
    messageId,
    tree,
    session.unread,
    channelId,
    view,
    threadUnread,
  ]);
  const revealed = useMessageReveal({
    scroller,
    focus:
      revealFocus !== false &&
      !(
        navigation?.target.kind === "conversation" &&
        navigation.target.panel === "members"
      ),
    mark: !(
      navigation?.target.kind === "conversation" &&
      navigation.target.panel === "members"
    ),
    settled: positioned,
    messageId,
    signal: active ? revealSignal : undefined,
    ready:
      snapshot.targetStatus === "ready" && snapshot.target?.id === messageId,
    complete: completeTarget,
    prepare: controller.read,
    place: controller.reveal,
  });
  // Leaving a visit once it was presented, by navigating on, hiding or
  // unmounting, records where the reader was. A return counts only once
  // restored, so an unrestored return keeps the place it came back for. New
  // replies don't record one; a relay rebind does, mid-visit, but restoring
  // that place leaves the reader where they already are. A reader whose route
  // is withdrawn records again when it leaves, is hidden, is shown again or
  // the next route arrives, before that route can restore the place. No
  // reading is captured while it is hidden, and showing it again restores the
  // reading first, so an offset the browser dropped meanwhile is never saved.
  const leftTree = useRef(tree);
  leftTree.current = tree;
  const withdrawn = useRef<() => void>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: hiding or showing the reader again records its place too.
  useLayoutEffect(() => {
    if (!navigation) return withdrawn.current;
    withdrawn.current = undefined;
    return () => {
      const presented = returning
        ? restoredVisit.current === navigation.signal
        : (rootTarget && positioned.current) ||
          revealed.current === navigation.signal;
      if (!presented) return;
      const record = () => {
        const anchor = controller.place;
        navigation.savePosition(
          THREAD_PLACE,
          !controller.following && anchor
            ? {
                anchor: {
                  id: anchor.id,
                  top: anchor.top,
                  ...(anchor.owner && { owner: true }),
                  ancestors: leftTree.current.ancestors(anchor.id),
                },
              }
            : {},
        );
      };
      record();
      withdrawn.current = record;
    };
  }, [navigation, active, returning, rootTarget, revealed]);
  const failure = threadFailure(snapshot, rootTarget);
  useEffect(() => {
    if (!navigation || navigation.signal.aborted || !failure) return;
    // Each failure is shown in the thread, next to its own Try again.
    navigation.complete({ status: "failed", reason: failure, presented: true });
  }, [navigation, failure]);

  const [replyFocus, setReplyFocus] = useState(0);
  useEffect(() => {
    if (!joining || (channelAccess !== "member" && channelAccess !== "guest"))
      return;
    setJoining(false);
    if (active) {
      if (channelAccess === "guest")
        scroller.current?.focus({ preventScroll: true });
      else setReplyFocus((value) => value + 1);
    }
  }, [joining, channelAccess, active]);
  const focusReply = useCallback(() => {
    if (targetKey) setReplyTarget(session, scope, targetKey, undefined);
    setReplyFocus((value) => value + 1);
  }, [session, scope, targetKey]);
  const targetReply = useCallback(
    (id: string) => {
      if (targetKey)
        setReplyTarget(
          session,
          scope,
          targetKey,
          replyTarget(session, scope, targetKey) === id ? undefined : id,
        );
      setReplyFocus((value) => value + 1);
    },
    [session, scope, targetKey],
  );
  useEffect(() => {
    if (replyRequest) setReplyFocus((value) => value + 1);
  }, [replyRequest]);
  // A reply request answers the thread itself, so it drops a target kept
  // from before: once per request, when the root has named where it is kept.
  const untargeted = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!replyRequest || !targetKey || untargeted.current === replyRequest)
      return;
    untargeted.current = replyRequest;
    setReplyTarget(session, scope, targetKey, undefined);
  }, [replyRequest, session, scope, targetKey]);
  useEffect(() => {
    if (focusRequest) setReplyFocus((value) => value + 1);
  }, [focusRequest]);
  const pendingReplyFocus = usePendingRequest(replyFocus);
  const [mediaSeek, setMediaSeek] = useState<{
    seconds: number;
    request: number;
  }>();
  const hasMediaComments =
    (snapshot.root?.replyCount ?? 0) > 0 ||
    snapshot.replies.length > 0 ||
    (!!snapshot.target && snapshot.target.id !== rootId);
  const composerView = useComposerScope();
  // Links outside a message row, such as profiles in an activity preview,
  // open over this thread's view, as a row's do.
  const viewRoot = composerView?.rootId;
  const inView = !!composerView;
  const threadRoot = snapshot.root?.id ?? messageId;
  const openViewLink = useCallback(
    (url: string) =>
      onOpenLink(url, {
        rootId: threadRoot,
        ...(inView && { view: { rootId: viewRoot } }),
      }),
    [onOpenLink, threadRoot, inView, viewRoot],
  );
  const openRootMedia = useCallback(
    (
      _rowId: string,
      attachment: ChannelMessage["attachments"][number],
      seconds: number,
      _hasComments?: boolean,
      attachments?: ChannelMessage["attachments"],
    ) => {
      if (!rootId) return;
      onOpenMediaReview?.(
        _rowId,
        attachment,
        seconds,
        hasMediaComments,
        attachments,
      );
    },
    [rootId, onOpenMediaReview, hasMediaComments],
  );
  // Without a selected viewer, bare timecodes need one unambiguous video.
  const videoUrls = new Set(
    [snapshot.root, snapshot.target, ...snapshot.replies].flatMap(
      (row) =>
        row?.attachments
          .filter((item) => item.kind === "video")
          .map((item) => item.url) ?? [],
    ),
  );
  const videoOwner =
    videoUrls.size === 1
      ? [snapshot.root, snapshot.target, ...snapshot.replies].find((row) =>
          row?.attachments.some((item) => item.kind === "video"),
        )
      : undefined;
  const videoAttachment = videoOwner?.attachments.find(
    (item) => item.kind === "video",
  );
  const canSeekVideo =
    !!videoAttachment && (videoOwner?.id === rootId || !!onOpenMediaReview);
  const handleMediaTime = useCallback(
    (seconds: number) => {
      if (!videoOwner || !videoAttachment) return;
      if (onOpenMediaReview) {
        // Open the connected video at the comment, including root attachments.
        openRootMedia(videoOwner.id, videoAttachment, Math.max(0, seconds - 3));
        return;
      }
      setMediaSeek((current) => ({
        seconds,
        request: (current?.request ?? 0) + 1,
      }));
    },
    [videoOwner, videoAttachment, onOpenMediaReview, openRootMedia],
  );
  // Only legacy traversal is eager. Strict windows open at the newest page.
  useEffect(() => {
    if (
      snapshot.direction !== "older" &&
      snapshot.status === "ready" &&
      snapshot.canLoadMore
    )
      void view.loadMore();
  }, [view, snapshot]);
  useLayoutEffect(() => {
    const previous = previousReplies.current;
    const complete = snapshot.status === "ready" && !snapshot.canLoadMore;
    // Initial traversal has no baseline. Once complete, retain the last
    // observed replies through reconnect loading so recovery can reconcile them.
    if (!complete && !previous.complete) return;
    const arrivals =
      complete && previous.complete
        ? snapshot.replies.filter(
            (reply) =>
              !previous.ids.has(reply.id) &&
              reply.createdAt >= previous.latestCreatedAt,
          ).length
        : 0;
    if (complete)
      previousReplies.current = {
        ids: new Set(snapshot.replies.map((reply) => reply.id)),
        latestCreatedAt: Math.max(
          previous.latestCreatedAt,
          ...snapshot.replies.map((reply) => reply.createdAt),
        ),
        complete: true,
      };
    if (arrivals > 0 && !controller.following)
      setNewMessageCount((count) => count + arrivals);
  }, [
    controller.following,
    snapshot.status,
    snapshot.canLoadMore,
    snapshot.replies,
  ]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || navigation?.signal.aborted) return;
    // Restored background tabs and returning visits verify their target without
    // revealing it.
    if (
      navigation &&
      (!active || returning) &&
      snapshot.targetStatus === "ready" &&
      snapshot.target?.id === messageId &&
      revealed.current !== navigation.signal
    ) {
      revealed.current = navigation.signal;
      navigation.complete({ status: "opened" });
    }
    // A mounted ordinary thread acknowledges the visit before slow history can
    // exhaust navigation's deadline. Positioning still waits for bounded loading.
    if (
      rootTarget &&
      snapshot.status !== "error" &&
      snapshot.root?.id === messageId &&
      revealed.current !== navigation.signal
    ) {
      revealed.current = navigation.signal;
      navigation.complete({ status: "opened" });
    }
    if (!controller.visible) return;
    const openLatest =
      active &&
      element.clientHeight > 0 &&
      latestRequest &&
      !latestRequest.aborted &&
      positionedLatestRequest.current !== latestRequest;
    if (
      (revealSelected && !inlineReveal) ||
      (revealSignal && revealed.current !== revealSignal) ||
      // Seeded rows are not yet the thread: hold the loader until this view's
      // first page lands. Later pages and repairs keep presented rows showing.
      (!positioned.current &&
        !(snapshot.root && snapshot.direction) &&
        (snapshot.status !== "ready" ||
          (snapshot.direction !== "older" && snapshot.canLoadMore))) ||
      (!positioned.current && unreadBoundary === undefined && !openLatest)
    )
      return;
    // Back/Forward returns once to where this visit was left: its row, with
    // the branch holding it reopened, or else its nearest ancestor shown.
    // When neither is loaded the visit opens again as it first did.
    if (openLatest) {
      positionedLatestRequest.current = latestRequest;
      controller.followLatest();
    } else if (
      navigation &&
      returning &&
      restoredVisit.current !== navigation.signal
    ) {
      const { anchor } = navigation.position(THREAD_PLACE) as ThreadPlace;
      const closed = anchor
        ? tree.ancestors(anchor.id).filter((id) => !expanded.has(id))
        : [];
      if (closed.length) {
        setExpanded((current) => new Set([...current, ...closed]));
        return;
      }
      // A place inside a folded group reopens that group before it is
      // measured: every member, so either side of the unread line opens.
      const folded =
        anchor && !anchor.owner && !messageElement(element, anchor.id)
          ? foldedGroupOf(tree, anchor.id)
          : undefined;
      if (folded?.some((id) => !expandedActivity.has(id))) {
        setExpandedActivity((current) => new Set([...current, ...folded]));
        return;
      }
      if (
        anchor &&
        [anchor.id, ...anchor.ancestors].some((id) => {
          const owner = projection.ownerOf.get(id);
          return owner && !controller.ownerNode(owner);
        })
      )
        return;
      const row =
        anchor &&
        [anchor.id, ...anchor.ancestors]
          .map((id) =>
            anchor.owner && id === anchor.id
              ? controller.ownerNode(id)
              : messageElement(element, id),
          )
          .find((row) => row);
      if (anchor && !row) {
        revealed.current = undefined;
        setLostPlace(navigation.signal);
        return;
      }
      restoredVisit.current = navigation.signal;
      const restoredId = row?.dataset.messageId;
      restoredRow.current = restoredId
        ? {
            signal: navigation.signal,
            id: restoredId,
            grouped: !!foldedGroupOf(tree, restoredId),
          }
        : undefined;
      if (row && anchor) controller.placeRow(row, anchor.top);
      else controller.followLatest();
    }
    // Initial positioning waits for one strict page or the legacy bounded walk.
    // subsequent live changes follow only while the reader is at the bottom.
    // Each opening's line is placed once, when decided.
    const placing = unreadBoundary !== undefined && placed.current !== boundary;
    const line =
      !openLatest && placing && unreadBoundary
        ? element.querySelector<HTMLElement>("[data-new-messages-boundary]")
        : null;
    if (
      placing &&
      unreadBoundary &&
      !openLatest &&
      !line &&
      projection.ownerOf.has(unreadBoundary)
    )
      return;
    if (placing) placed.current = boundary;
    if (line) {
      controller.placeUnread(line);
      // Like a revealed message, the line is where a first opening's reading
      // starts, so content-focused navigation moves focus in: from where the
      // opening or navigation left it, not from where the person has since
      // moved it. A reopening keeps its own focus handoff.
      const focused = document.activeElement;
      if (
        active &&
        navigation &&
        navigation.focus !== "preserve" &&
        !positioned.current &&
        !opened.current.interacted &&
        (!focused ||
          focused === document.body ||
          focused === opened.current.focused ||
          focused === document.getElementById("main-content"))
      )
        element.focus({ preventScroll: true });
    }
    if (controller.mode === "positioning") controller.followLatest();
    positioned.current = true;
    if (!routePending) {
      setInitialPositioned(true);
      if (!initialPositioned || placing || openLatest)
        readingPositioned(element);
    }
  });
  // Main's retained presentation can be usable before the initial history walk
  // finishes. That is not yet automatic reading intent. Exact revealed targets
  // remain individually readable; later background refreshes keep earned readiness.
  // biome-ignore lint/correctness/useExhaustiveDependencies: active can complete an exact background visit, and a decided unread line can position one, in the preceding layout effect without changing the snapshot.
  useLayoutEffect(() => {
    if (
      !positioned.current ||
      readingSettled.current ||
      routePending ||
      (navigation && !rootTarget && revealed.current !== navigation.signal)
    )
      return;
    if (
      snapshot.status === "ready" &&
      (snapshot.direction === "older" || !snapshot.canLoadMore)
    ) {
      readingSettled.current = true;
      readingPositioned(scroller.current);
    }
  }, [
    active,
    navigation,
    routePending,
    rootTarget,
    revealed,
    snapshot,
    unreadBoundary,
  ]);
  const keepReadingPosition = () => {
    controller.input();
    olderDemand.current = true;
    setInitialPositioned(true);
    positioned.current = true;
  };
  function renderReply(
    item: ThreadReplyItem,
    position?: { top: number; index: number },
  ): ReactNode {
    const { row, group, presentation, requestRows, continuation, day, depth } =
      item;
    const children = tree.children.get(row.id);
    const descendants = children ?? [];
    const unreadCount = item.unreadCount;
    const unreadLabel = unreadCount
      ? `${unreadCount} new in available replies`
      : undefined;
    const renderMessage = (row: ChannelMessage, inside = false) => {
      const recordedActivity = presentation.byRow.get(row.id);
      const requestId = presentation.replyRequests.get(row.id);
      return (
        <MessageRow
          keepMounted={keepRowMounted}
          representedAgents={stableActivity.agents(
            row.id,
            presentation.representedAgents.get(row.id),
          )}
          repliedAgents={stableActivity.agents(
            `replied:${row.id}`,
            presentation.repliedAgents.get(row.id),
          )}
          stoppedRequest={requestId ? requestRows.get(requestId) : undefined}
          recordedActivity={stableActivity.activity(
            row.id,
            recordedActivity,
            group ? "history" : recordedActivity?.container,
          )}
          viewer={session.viewer}
          extensions={extensions}
          session={session}
          scope={scope}
          onReply={snapshot.root && !soloConversation ? targetReply : undefined}
          row={row}
          getThreadRoot={getThreadRoot}
          stackPrevious={inside || continuation}
          stackNext={inside || item.stackNext}
          profile={profiles.get(row.authorId)}
          participantProfiles={profiles}
          agentPubkeys={agentPubkeys}
          media={session.media}
          onOpenLink={onOpenLink}
          canOpenLink={canOpenLink}
          day={!inside && day}
          layout={continuation ? "continuation" : "thread"}
          compactAvatar={depth > 0}
          retry={session.messages.retry}
          onExpandDetails={expandDetails}
          {...(canSeekVideo ? { onMediaTime: handleMediaTime } : {})}
          {...(onOpenMediaReview && rootId
            ? { onOpenMediaReview: openRootMedia }
            : {})}
        />
      );
    };
    const renderHistory = (entry: ChannelMessage) => (
      <div ref={entry.id === messageId ? selectedBranchRef : undefined}>
        {renderMessage(entry, true)}
      </div>
    );
    const toggleGroup = () => {
      controller.read();
      setExpandedActivity((current) => {
        const next = new Set(current);
        const ids = group?.ids ?? [row.id];
        const opened = ids.some((id) => next.has(id));
        for (const id of ids) {
          if (opened) next.delete(id);
          else next.add(id);
        }
        return next;
      });
    };
    const message = (
      <ActivityExpansion
        open={!group}
        enabled={row.audience === "agents" || !!row.relayedFrom?.verified}
      >
        {renderMessage(row)}
      </ActivityExpansion>
    );
    return (
      <li
        key={row.id}
        data-owner={position ? row.id : undefined}
        data-first-owner={position?.index === 0 || undefined}
        aria-setsize={position ? projection.items.length : undefined}
        aria-posinset={position ? position.index + 1 : undefined}
        style={position ? { top: position.top } : undefined}
        ref={row.id === messageId && !group ? selectedBranchRef : undefined}
        className={styles.replyItem}
        data-layout={continuation ? "continuation" : "thread"}
      >
        {item.unread && (
          <div className={styles.newMessages} data-new-messages-boundary>
            <hr className="sr-only select-none" aria-label="New messages" />
            <span className="select-none" aria-hidden="true">
              New messages
            </span>
          </div>
        )}
        {/* Not while the root, or history that may hold the parent, loads. */}
        {item.orphanNote && (
          <p className={styles.threadNote}>
            Earlier reply unavailable in loaded history.
          </p>
        )}

        {group && (
          <>
            {/* A relayed run lists its lines without their own dividers. */}
            {day && ("relayed" in group || !item.openHistory) && (
              <DayDivider createdAt={row.createdAt} />
            )}
            {"relayed" in group ? (
              <RelayedRunPreview
                session={session}
                run={group}
                renderHistory={renderHistory}
                profiles={profiles}
                agentPubkeys={agentPubkeys}
                media={session.media}
                expanded={item.openHistory}
                onToggle={toggleGroup}
                extensions={extensions}
                scope={scope}
                onOpenLink={openViewLink}
                layout="thread"
              />
            ) : (
              <ActivityGroupPreview
                session={session}
                group={group}
                openActivity={openViewLink}
                canOpenActivity={canOpenLink}
                renderHistory={renderHistory}
                profiles={profiles}
                media={session.media}
                layout="thread"
                expanded={item.openHistory}
                onToggle={toggleGroup}
              />
            )}
          </>
        )}
        <ReplyBranch
          scrollNearest={controller.nearest}
          message={message}
          hasReplies={!!children?.length}
          layout={continuation ? "continuation" : "thread"}
          label={`View ${descendants.length} ${descendants.length === 1 ? "reply" : "replies"}${unreadLabel ? `. ${unreadLabel}` : ""}`}
          summary={
            <ReplySummary
              count={descendants.length}
              participants={[
                ...new Set(
                  descendants.map((reply) => reply.authorId).reverse(),
                ),
              ]}
              profiles={profiles}
              agentPubkeys={agentPubkeys}
              resolveName={resolveName}
              media={session.media}
              unreadLabel={unreadLabel}
              unreadCount={unreadCount}
            />
          }
          depth={depth}
          open={expanded.has(row.id)}
          onExpand={() => {
            controller.read();
            setExpanded((current) => new Set([...current, row.id]));
          }}
          collapseLabel={`Collapse ${descendants.length} ${descendants.length === 1 ? "reply" : "replies"}`}
          onCollapse={() => {
            controller.read();
            setExpanded(
              (current) => new Set([...current].filter((id) => id !== row.id)),
            );
          }}
        >
          {expanded.has(row.id) && (
            <ol className={styles.threadList}>
              {item.children.map((child) => renderReply(child))}
            </ol>
          )}
        </ReplyBranch>
      </li>
    );
  }
  const selectedParent = snapshot.replies.find((row) => row.id === replyParent);
  // A target kept from an earlier reader is judged once this one has read the
  // thread. Until then the reply box waits: it neither says the target is
  // gone nor sends to it.
  const targetMissing =
    !!replyParent &&
    !selectedParent &&
    (snapshot.status === "ready" || snapshot.status === "error") &&
    !snapshot.resumed;
  // The banner's one line about its target. `plainText` flattens CommonMark,
  // replaces control characters and cuts the result at 200 characters; GFM
  // that the row renders (strikethrough, tables, task-list boxes) still
  // reaches the banner as source. A diff's content is a raw patch, never
  // Markdown, so it gets the sidebar's summary instead. `diffPreview` prints
  // the diff's file and description tags as sent: no length bound and no
  // control-character cleanup.
  const selectedParentText = useMemo(
    () =>
      selectedParent?.diff
        ? diffPreview(selectedParent.diff)
        : plainText(selectedParent?.content ?? ""),
    [selectedParent?.diff, selectedParent?.content],
  );
  const loadOlder = () => {
    const element = scroller.current;
    if (
      !element ||
      !olderDemand.current ||
      snapshot.direction !== "older" ||
      snapshot.status !== "ready" ||
      !snapshot.canLoadMore ||
      controller.naturalScrollTop >
        Math.max(80, controller.naturalMaxScroll * 0.2)
    )
      return;
    olderDemand.current = false;
    controller.holdFirstReply();
    void view.loadMore();
  };
  const selectionNotice =
    selectionFailure && !snapshot.error ? selectionFailure : undefined;
  const showOlderPageStatus =
    snapshot.direction === "older" &&
    snapshot.readKind === "older" &&
    !!snapshot.root;
  const targetUnavailable =
    snapshot.targetStatus === "unavailable" && !selectionNotice;
  const historyError = !!snapshot.error && !showOlderPageStatus;
  const focusArchivedHistory = useCallback(() => {
    const history = scroller.current;
    if (
      session.channels?.get?.(channelId)?.archived &&
      history?.isConnected &&
      !history.closest("[inert]")
    )
      history.focus({ preventScroll: true });
  }, [session.channels, channelId]);
  // The reply composer, and the activity lane its TypingIndicator needs.
  const composerRoot =
    !preview &&
    !soloConversation &&
    (!requireReadyRoot ||
      (snapshot.root?.id === messageId && snapshot.targetStatus === "ready"))
      ? snapshot.root
      : undefined;
  // Layers over this thread wait for its reply box only while one is coming:
  // it shows, or may once the thread's read settles. A preview, a Solo
  // thread, a settled read without a root, or a connection that can only
  // read (whose composer is a footer without a box) has none.
  const { readingOnly } = useComposerWrites(
    session,
    channelId,
    soloConversation,
  );
  const composerExpected =
    !readingOnly &&
    (!!composerRoot ||
      (!preview &&
        !soloConversation &&
        (snapshot.status === "idle" ||
          snapshot.status === "loading" ||
          snapshot.targetStatus === "loading")));
  const composerHandle = composerView?.handle;
  useLayoutEffect(() => {
    composerHandle?.expect(composerExpected);
  }, [composerHandle, composerExpected]);
  // A first window that leaves less than a screen above the reader is demand
  // for the next page by itself: its root would otherwise sit right above the
  // newest replies, with the earlier ones missing between them until a
  // scroll. It reads once per thread, still following the latest reply.
  // Only then can a quick-opening sheet draw the thread: read, positioned,
  // and with its reply box mounted if one is coming.
  const filled = useRef<string | undefined>(undefined);
  const reveal = useSheetReveal();
  const placeholder = composerRoot ? replyPlaceholder(composerRoot) : undefined;
  useLayoutEffect(() => {
    if (placeholder) reveal?.placeholder(placeholder);
  }, [reveal, placeholder]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (
      filled.current !== messageId &&
      !revealSelected &&
      !snapshot.seeking &&
      snapshot.direction === "older" &&
      snapshot.status === "ready" &&
      snapshot.canLoadMore &&
      element.scrollHeight - element.clientHeight < element.clientHeight
    ) {
      filled.current = messageId;
      void view.loadMore();
      return;
    }
    if (
      reveal &&
      (snapshot.status === "ready" || snapshot.status === "error") &&
      !positioning &&
      (!composerExpected || composerRoot)
    )
      reveal.ready();
  });
  const sourceRootId = subthreadId ? composerRoot?.threadRootId : undefined;
  const retryThread = () => {
    if (showOlderPageStatus) {
      controller.holdFirstReply();
      void view.loadMore();
    } else void view.refresh();
  };
  return (
    <MessageEditScope>
      <Reading
        session={session}
        channelId={channelId}
        scroller={scroller}
        settled={readingSettled}
        // The thread opened bounds DM reads even before its root resolves. An
        // exact reply under an unavailable original shows alone, so it, not
        // its signed root, is the thread: its hidden siblings stay unread.
        rootId={snapshot.root?.id ?? messageId}
        // Projected branches and replies with unavailable roots only mark visible rows.
        // For a full thread, use display order to break same-second ties.
        latestMessageId={
          snapshot.root && !subthreadId
            ? snapshot.replies.reduce<ChannelMessage | undefined>(
                (latest, row) =>
                  !latest || compareMessages(row, latest) > 0 ? row : latest,
                undefined,
              )?.id
            : undefined
        }
      />
      {/* The reader's scrollport, with its edge material for a sheet. */}
      <div
        className={styles.threadHistoryFrame}
        data-thread-history-frame=""
        data-jump-visible={showJumpToLatest || undefined}
      >
        <section
          ref={scroller}
          data-message-scroller
          className={styles.threadHistory}
          style={
            {
              "--channel-preview-inset": preview
                ? `calc(${joinNoticeHeight}px + var(--space-3))`
                : "0px",
            } as CSSProperties
          }
          aria-label="Thread messages"
          aria-busy={positioning}
          data-positioning={positioning || undefined}
          data-jump-visible={showJumpToLatest || undefined}
          onScroll={loadOlder}
          onWheel={(event) => {
            keepReadingPosition();
            if (event.deltaY < 0) loadOlder();
          }}
          onTouchMove={() => {
            keepReadingPosition();
            loadOlder();
          }}
          onPointerDown={(event) => {
            if (event.button === 0) keepReadingPosition();
          }}
          onKeyDown={(event) => {
            moveMessageSelection(event);
            if (event.defaultPrevented) return;
            if (
              [
                "ArrowUp",
                "ArrowDown",
                "PageUp",
                "PageDown",
                "Home",
                "End",
                " ",
              ].includes(event.key)
            ) {
              keepReadingPosition();
              if (
                ["ArrowUp", "PageUp", "Home"].includes(event.key) ||
                (event.key === " " && event.shiftKey)
              )
                loadOlder();
            }
          }}
          tabIndex={0}
        >
          <JumpToLatestButton
            visible={showJumpToLatest}
            newMessageCount={newMessageCount}
            onClick={controller.jumpToLatest}
          />
          <MessageContextMenus>
            <div
              data-thread-rows=""
              data-activity-history-scope=""
              inert={positioning}
            >
              <div ref={virtual.header}>
                {snapshot.root && intro}
                {snapshot.root ? (
                  <div data-thread-root>
                    <MessageRow
                      viewer={session.viewer}
                      extensions={extensions}
                      session={session}
                      scope={scope}
                      onReply={soloConversation ? undefined : focusReply}
                      stackNext={
                        joinsLive && snapshot.root.id === lastMessage?.id
                      }
                      row={snapshot.root}
                      representedAgents={stableActivity.agents(
                        snapshot.root.id,
                        rootPresentation.representedAgents.get(
                          snapshot.root.id,
                        ),
                      )}
                      repliedAgents={stableActivity.agents(
                        `replied:${snapshot.root.id}`,
                        rootReplies.repliedAgents.get(snapshot.root.id),
                      )}
                      recordedActivity={stableActivity.activity(
                        snapshot.root.id,
                        rootActivity,
                        "history",
                      )}
                      profile={profiles.get(snapshot.root.authorId)}
                      participantProfiles={profiles}
                      agentPubkeys={agentPubkeys}
                      media={session.media}
                      onOpenLink={onOpenLink}
                      canOpenLink={canOpenLink}
                      day={false}
                      layout="thread"
                      retry={session.messages.retry}
                      mediaMode="thread"
                      {...(mediaSeek
                        ? {
                            mediaSeekTo: mediaSeek.seconds,
                            mediaSeekRequest: mediaSeek.request,
                          }
                        : {})}
                      {...(onOpenMediaReview
                        ? { onOpenMediaReview: openRootMedia }
                        : {})}
                    />
                  </div>
                ) : snapshot.status !== "loading" ? (
                  targetUnavailable ? (
                    // One notice, with its recovery beside it, when nothing loaded.
                    <div className={styles.threadNotice}>
                      <p role="status">This message isn’t available.</p>
                      {!historyError && (
                        <Button
                          type="button"
                          onClick={() => void view.refresh()}
                        >
                          Try again
                        </Button>
                      )}
                    </div>
                  ) : (
                    <p className={styles.empty}>
                      Original message unavailable.
                    </p>
                  )
                ) : null}
                {showOlderPageStatus && snapshot.error && (
                  <div className={styles.threadHistoryPageStatus}>
                    <p role="alert">{snapshot.error}</p>
                    <Button type="button" onClick={retryThread}>
                      Try again
                    </Button>
                  </div>
                )}
              </div>
              <ThreadVirtualReplyList
                virtual={virtual}
                pins={pins}
                active={!!active}
                renderReply={renderReply}
              />
            </div>
          </MessageContextMenus>
          <div data-thread-tail ref={virtual.tail}>
            <div data-thread-tail-content inert={positioning}>
              {!preview && composerRoot && (
                <AgentConnectionSetup
                  key={`${channelId}:${rootId}`}
                  session={session}
                  channel={session.channels?.get?.(channelId)}
                  rows={rows}
                />
              )}
              {rootId && (
                <TypingIndicator
                  audience="agents"
                  inFlow
                  session={session}
                  channelId={channelId}
                  threadRootId={rootId}
                  previousAuthor={joinsLive ? lastMessage?.authorId : undefined}
                  openActivity={onOpenLink}
                  canOpenActivity={canOpenLink}
                />
              )}
            </div>
            {requireReadyRoot &&
              snapshot.root &&
              snapshot.root.id !== messageId && (
                <p role="status">
                  This saved draft does not identify a thread root. Open its
                  origin to check the destination.
                </p>
              )}
            {positioning || (snapshot.status === "loading" && !rows.length) ? (
              <MessageLoading label="Loading thread…" placeholders={false} />
            ) : null}
            {selectionNotice && (
              <p role="alert">
                {selectionNotice.unavailable
                  ? "That message is no longer available."
                  : "Couldn’t open that message."}
              </p>
            )}
            {snapshot.limited && !snapshot.error && (
              <p className={styles.threadNote}>Thread history limit reached.</p>
            )}
            {(historyError || (targetUnavailable && snapshot.root)) && (
              <div className={styles.threadNotice}>
                {targetUnavailable && snapshot.root && (
                  <p role="status">Selected message unavailable.</p>
                )}
                {historyError && <p role="alert">{THREAD_FAILED}</p>}
                <Button type="button" onClick={() => void view.refresh()}>
                  Try again
                </Button>
              </div>
            )}
            {selectionNotice && !selectionNotice.unavailable && (
              <div className={styles.threadHistoryControls}>
                <Button
                  type="button"
                  loading={selectionNotice.pending}
                  onClick={selectionNotice.retry}
                >
                  Try again
                </Button>
              </div>
            )}
            <div
              className={styles.timelineEnd}
              data-thread-end=""
              aria-hidden="true"
            />
          </div>
        </section>
        <DialogBarMaterial className={styles.threadEdgeBottom} />
      </div>
      {/* After the scroller, so its ref is attached when this registers. */}
      <MessageSelection
        virtual={keyboardNavigation}
        list={scroller}
        scrollNearest={controller.nearest}
        rows={rows}
        session={session}
        conversationId={rootId}
      />
      {preview && (
        <ChannelJoinNotice
          ready={
            !positioning &&
            (snapshot.status === "ready" ||
              snapshot.status === "error" ||
              !!rows.length)
          }
          channelId={channelId}
          archived={channelAccess === "archived"}
          place={soloConversation ? "chat" : "channel"}
          guest={channelAccess === "guest"}
          joinRole={joinRole}
          lifecycle={session.channelLifecycle}
          joinable={channelAccess === "joinable"}
          onJoin={() => setJoining(true)}
          onHeightChange={setJoinNoticeHeight}
        />
      )}
      {composerRoot && (
        <MessageComposer
          evidenceOwner={hostComposerProvenance}
          onFocusedRemoval={focusArchivedHistory}
          key={`${scope}:${channelId}:${composerRoot.id}`}
          extensions={extensions}
          session={session}
          scope={scope}
          channelId={channelId}
          channelName={channelName}
          placeholder={replyPlaceholder(composerRoot)}
          threadRootId={composerRoot.id}
          sourceRootId={sourceRootId}
          shown={composerShown}
          threadSeed={threadSeed}
          replyParentId={
            replyParent ?? (sourceRootId ? composerRoot.id : undefined)
          }
          disabled={
            disabled ||
            (requireReadyRoot &&
              (snapshot.status !== "ready" || !!snapshot.error)) ||
            (!!replyParent && !selectedParent)
          }
          replyContext={
            targetMissing ? (
              <div className={styles.replyContext}>
                <span>Reply target is no longer available.</span>
                <Button size="sm" onClick={focusReply}>
                  Cancel reply target
                </Button>
              </div>
            ) : (
              selectedParent && (
                <div className={styles.replyContext}>
                  <Avatar
                    src={avatarMedia(
                      profiles.get(selectedParent.authorId)?.picture,
                      session.media,
                    )}
                    alt=""
                    fallback={senderName(selectedParent)}
                    size="default"
                  />
                  <div>
                    <span>Replying to {senderName(selectedParent)}</span>
                    {selectedParentText && <p>{selectedParentText}</p>}
                  </div>
                  <IconButton
                    size="sm"
                    aria-label="Cancel reply target"
                    onClick={focusReply}
                    icon={<XIcon size={16} aria-hidden="true" />}
                  />
                </div>
              )
            )
          }
          editMessages={rows}
          focusRequest={pendingReplyFocus ?? 0}
          autoFocus={autoFocus ?? false}
          onOpenLink={onOpenLink}
          canOpenLink={canOpenLink}
          onDraftSaved={onDraftSaved}
          onSend={(id) => {
            onSend?.(id);
            positioned.current = true;
            if (selectedParent) controller.read();
            else controller.followLatest();
            // Never count this composer's own send as a new arrival.
            previousReplies.current.ids.add(id);
            if (selectedParent)
              setExpanded(
                (current) =>
                  new Set([
                    ...current,
                    selectedParent.id,
                    ...tree.ancestors(selectedParent.id),
                  ]),
              );
            // A background send may publish after the user picked a new target.
            if (targetKey)
              retireReplyTarget(session, scope, targetKey, replyParent);
            controller.revealSent(id);
          }}
        />
      )}
    </MessageEditScope>
  );
}

function ThreadVirtualReplyList({
  virtual,
  pins,
  active,
  renderReply,
}: {
  virtual: ReturnType<typeof useThreadVirtualList>;
  pins: readonly string[];
  active: boolean;
  renderReply(
    item: ThreadReplyItem,
    position: { top: number; index: number },
  ): ReactNode;
}) {
  const { controller, model, byId } = virtual;
  const frame = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  useLayoutEffect(() => controller.commit(model, pins, active));
  return (
    <ol
      ref={virtual.list}
      className={styles.threadList}
      data-total-top-level={byId.size}
      style={{ height: frame.height }}
    >
      {frame.rows.map((position) => {
        const item = byId.get(position.id);
        return item && renderReply(item, position);
      })}
    </ol>
  );
}
