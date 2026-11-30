import { usePanelTabHost } from "../../features/panels/PanelWorkspace";
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { ChannelSummary } from "../../features/relay/contracts";
import {
  ChannelLifecycleUnconfirmed,
  type ChannelLifecycleCapability,
} from "../../features/relay/channel-lifecycle";
import { PublishNotSent, PublishRejected } from "../../features/relay/outbox";
import { managesCommunity } from "../../features/communities/roster";
import type { CommunityMembership } from "../moderation/membership";
import type { RelaySession } from "../../features/relay/session";
import { MessageMarkdown } from "../../features/messages/MessageMarkdown";
import { useReferenceDirectory } from "../../features/messages/ReferenceText";
import { channelIcon } from "../../features/channels/channel-icon";
import {
  generalAccessOptions,
  generalAccessValue,
  type GeneralAccess,
} from "../../features/channels/general-access";
import {
  GearIcon,
  CircleNotchIcon,
  CaretRightIcon,
  ClockIcon,
  CopyIcon,
  EyeIcon,
  GlobeIcon,
  LockIcon,
  PencilSimpleIcon,
  SparklesIcon,
  UsersIcon,
} from "../../shared/design-system/icons/index";
import { Tabs } from "../../shared/design-system/ui/Tabs";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
import { Panel } from "../../shared/design-system/ui/Panel";
import { PanelHeader } from "../../shared/design-system/ui/PanelHeader";
import { Switch } from "../../shared/design-system/ui/Switch";
import styles from "./Channels.module.css";
import type { ChannelDetailsCapability } from "../../features/relay/channel-details";
import {
  ChannelDetailsEditor,
  type ChannelDetailsAction,
} from "./ChannelDetailsEditor";
import { channelDurationLabel } from "./ChannelDurationField";
import { writeClipboardText } from "../../shared/clipboard";
import { diagnosticsAvailable } from "../../features/developer/mode";

function formatCreatedDate(unixSeconds: number) {
  const date = new Date(unixSeconds * 1000);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(date);
}

function channelSubtitle(channel: ChannelSummary) {
  const parts: string[] = [];
  if (
    (channel.channelType === "stream" || channel.channelType === "forum") &&
    channel.visibility
  )
    parts.push(
      generalAccessOptions[
        generalAccessValue({
          visibility: channel.visibility,
          joinRole: channel.joinRole,
        })
      ].label,
    );
  if (channel.archived) parts.push("Archived");
  if (
    typeof channel.createdAt === "number" &&
    Number.isFinite(channel.createdAt) &&
    channel.createdAt > 0
  )
    parts.push(`Created ${formatCreatedDate(channel.createdAt)}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function ChannelSettingsPanel({
  channel,
  scope,
  close,
  children,
  setupTools,
  details,
  lifecycle,
  membership,
  openMembers,
  session,
  canOpenLink,
  onOpenLink,
}: {
  channel: ChannelSummary | undefined;
  scope: string;
  close(): void;
  children: ReactNode;
  setupTools?: ReactNode;
  details?: ChannelDetailsCapability;
  /** With `membership`, offers the community owner/admin auto-join switch. */
  lifecycle?: ChannelLifecycleCapability | undefined;
  membership?: CommunityMembership | undefined;
  openMembers?(trigger: HTMLButtonElement): void;
  /** Links the description like a message; without these it stays plain text. */
  session?: RelaySession | undefined;
  canOpenLink?(target: string): boolean;
  onOpenLink?(url: string): boolean;
}) {
  const tabbed = !!usePanelTabHost();
  const header = useRef<HTMLDivElement>(null);
  const panelId = useId();
  useEffect(() => {
    if (tabbed) return;
    header.current
      ?.querySelector<HTMLElement>('[role="tab"]')
      ?.focus({ preventScroll: true });
  }, [tabbed]);
  const ChannelIcon = channelIcon(channel);
  const isGroupChannel =
    channel?.channelType === "stream" || channel?.channelType === "forum";
  const editable =
    !!channel &&
    isGroupChannel &&
    !channel.readOnly &&
    !channel.cached &&
    !channel.archived;
  const renderPanel = (
    edit?: ChannelDetailsAction,
    editStatus?: ReactNode,
    loading = false,
  ) => {
    const showDescription =
      !!channel &&
      channel.channelType !== "solo" &&
      channel.channelType !== "dm";
    const subtitle = channel ? channelSubtitle(channel) : undefined;
    const showAccess =
      !!channel?.visibility &&
      !!openMembers &&
      isGroupChannel &&
      !channel.cached &&
      !channel.archived &&
      (channel.readOnly || details?.available);
    const showDuration =
      !!channel &&
      isGroupChannel &&
      !channel.cached &&
      !channel.archived &&
      !channel.metadataPending &&
      (channel.ttlSeconds !== undefined ||
        channel.visibility !== undefined ||
        !!edit);
    const showAutoJoin =
      editable &&
      channel.channelType === "stream" &&
      channel.visibility === "public" &&
      !!lifecycle &&
      !!membership;
    const durationValue =
      channel?.ttlSeconds !== undefined
        ? channelDurationLabel(channel.ttlSeconds)
        : "Ongoing";
    return (
      <Panel
        as="aside"
        aria-label="Channel settings"
        aria-busy={loading}
        onKeyDown={(event) => {
          // Shift+Escape is Mark all as read, not a dismissal.
          // Portalled menus and cards bubble here through React but own their Escape.
          if (
            event.key === "Escape" &&
            !event.shiftKey &&
            !event.defaultPrevented &&
            event.currentTarget.contains(event.target as Node)
          ) {
            event.stopPropagation();
            close();
          }
        }}
      >
        <div ref={header} className={styles.settingsPanel}>
          {!tabbed && (
            <PanelHeader
              title={
                <Tabs
                  variant="navigation"
                  label="Panel tabs"
                  value="settings"
                  onValueChange={() => {}}
                  items={[
                    {
                      value: "settings",
                      label: "Channel settings",
                      icon: <GearIcon size="1rem" />,
                      panelId,
                      onClose: close,
                    },
                  ]}
                />
              }
            />
          )}
          <div
            id={tabbed ? undefined : panelId}
            {...(!tabbed
              ? { role: "tabpanel", "aria-labelledby": `${panelId}-tab` }
              : {})}
            className={styles.settingsContent}
          >
            {channel && (
              <>
                <div className={styles.settingsHeroCard}>
                  <div className={styles.settingsIdentity}>
                    <span className={styles.settingsIcon}>
                      <ChannelIcon size={20} aria-hidden="true" />
                    </span>
                    <div className={styles.settingsHeroCopy}>
                      <h3
                        className={`text-heading text-primary ${styles.settingsTitle}`}
                        aria-label={channel.name}
                      >
                        {edit ? (
                          <button
                            type="button"
                            className={styles.settingsTitleAction}
                            aria-label="Edit channel name"
                            disabled={edit.pending}
                            aria-busy={edit.pending}
                            aria-description={channel.name}
                            aria-haspopup="dialog"
                            onClick={(event) => edit.open(event.currentTarget)}
                          >
                            <span>
                              {channel.name}
                              {"\u2060"}
                              <span
                                className={styles.settingsTitlePencil}
                                aria-hidden="true"
                              >
                                {edit.pending ? (
                                  <CircleNotchIcon
                                    size={16}
                                    className="motion-safe:animate-spin"
                                  />
                                ) : (
                                  <PencilSimpleIcon size={16} />
                                )}
                              </span>
                            </span>
                          </button>
                        ) : (
                          channel.name
                        )}
                      </h3>
                      {subtitle && (
                        <p className={styles.settingsHeroMeta}>{subtitle}</p>
                      )}
                    </div>
                  </div>
                  {showDescription && (
                    <div className={styles.settingsHeroDescription}>
                      <div className={styles.settingsDescription}>
                        {channel.description && session && onOpenLink ? (
                          <ChannelDescription
                            channelId={channel.id}
                            content={channel.description}
                            session={session}
                            scope={scope}
                            onOpenLink={onOpenLink}
                            canOpenLink={canOpenLink}
                          />
                        ) : channel.description ? (
                          channel.description
                        ) : (
                          <span className={styles.settingsEmptyDescription}>
                            {channel.description === undefined
                              ? "Not available"
                              : "No description"}
                          </span>
                        )}
                      </div>
                      {edit && (
                        <button
                          type="button"
                          className={styles.settingsDescriptionEdit}
                          aria-label="Edit description"
                          aria-haspopup="dialog"
                          disabled={edit.pending}
                          aria-busy={edit.pending || undefined}
                          onClick={(event) =>
                            edit.open(event.currentTarget, "description")
                          }
                        >
                          <span
                            className={styles.settingsDetailIcon}
                            aria-hidden="true"
                          >
                            {edit.pending ? (
                              <CircleNotchIcon
                                size={14}
                                className="motion-safe:animate-spin"
                              />
                            ) : (
                              <PencilSimpleIcon size={14} />
                            )}
                          </span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {(channel.members ||
                  showAccess ||
                  showDuration ||
                  showAutoJoin) && (
                  <dl className={styles.settingsDetails}>
                    {channel.members && (
                      <SettingsRow
                        icon={<UsersIcon size={16} />}
                        label="Members"
                        value={String(channel.members.length)}
                        onOpen={openMembers}
                      />
                    )}
                    {showAccess && channel.visibility && openMembers && (
                      <AccessRow
                        access={generalAccessValue({
                          visibility: channel.visibility,
                          joinRole: channel.joinRole,
                        })}
                        canChange={!!edit}
                        onOpen={openMembers}
                      />
                    )}
                    {showDuration && (
                      <SettingsRow
                        icon={<ClockIcon size={16} />}
                        label="Duration"
                        value={durationValue}
                        actionLabel="Edit"
                        loading={edit?.pending}
                        onOpen={
                          edit
                            ? (trigger) => edit.open(trigger, "duration")
                            : undefined
                        }
                      />
                    )}
                    {showAutoJoin && (
                      <AutoJoinSetting
                        key={`auto-join:${channel.id}`}
                        channel={channel}
                        lifecycle={lifecycle}
                        membership={membership}
                      />
                    )}
                  </dl>
                )}
              </>
            )}
            {editStatus}
            {setupTools}
            {channel && <ChannelIdFooter key={channel.id} id={channel.id} />}
            {diagnosticsAvailable && (
              <details className={styles.settingsDiagnostics}>
                <summary>Diagnostics</summary>
                <div className={styles.settingsTools}>{children}</div>
              </details>
            )}
          </div>
        </div>
      </Panel>
    );
  };
  return editable && details?.available ? (
    <ChannelDetailsEditor
      channel={channel}
      capability={details}
      scope={scope}
      renderSurface={renderPanel}
    />
  ) : (
    renderPanel(
      undefined,
      editable ? <p>Editing is unavailable on this connection.</p> : undefined,
    )
  );
}

/**
 * The relay enforces who may flag a channel for new members (community
 * owners/admins on an active public stream channel); this gate only decides
 * whether to show the switch. No optimistic state: the switch follows the
 * signed metadata the lifecycle owner confirms.
 */
function AutoJoinSetting({
  channel,
  lifecycle,
  membership,
}: {
  channel: ChannelSummary;
  lifecycle: ChannelLifecycleCapability;
  membership: CommunityMembership;
}) {
  const role = useSyncExternalStore(
    membership.subscribe,
    () => membership.snapshot().role,
  );
  useEffect(() => membership.ensure(), [membership]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ enabled: boolean; message: string }>();
  // Once the signed flag shows what a failed toggle wanted, the change is in
  // effect, and "Try again" would flip it back.
  if (error && !!channel.autoJoin === error.enabled) setError(undefined);
  const operation = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => operation.current?.abort(), []);
  const control = useId();
  const description = useId();
  const alert = useId();
  if (!managesCommunity(role)) return null;
  const disabled = pending || !lifecycle.available;
  const toggle = async (enabled: boolean) => {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setPending(true);
    setError(undefined);
    try {
      await lifecycle.run(
        enabled ? "auto-join-on" : "auto-join-off",
        channel.id,
        controller.signal,
      );
    } catch (error) {
      if (!controller.signal.aborted)
        setError({
          enabled,
          message:
            // Setting the same value again is idempotent, so retrying is the check.
            error instanceof ChannelLifecycleUnconfirmed
              ? "Saved, but not confirmed yet. Try again to check."
              : // A rate limit or a write that never left this device, not a refusal.
                error instanceof PublishNotSent
                ? "Not sent. Try again."
                : error instanceof PublishRejected
                  ? (error.reason ??
                    "Only community owners and admins can change this.")
                  : error instanceof Error
                    ? error.message
                    : String(error),
        });
    } finally {
      operation.current = undefined;
      if (!controller.signal.aborted) setPending(false);
    }
  };
  return (
    <div
      className={styles.settingsSwitch}
      data-disabled={disabled || undefined}
    >
      <dt className={styles.settingsSwitchTerm}>
        <span className={styles.settingsRowIcon} aria-hidden="true">
          <SparklesIcon size={16} />
        </span>
        <span className={styles.settingsSwitchCopy}>
          <label htmlFor={control} className={styles.settingsSwitchLabel}>
            Starter channel
          </label>
          <span id={description} className={styles.settingsSwitchDescription}>
            New community members are added to this channel automatically.
          </span>
        </span>
      </dt>
      <dd className={styles.settingsSwitchControl}>
        <Switch
          id={control}
          aria-label="Starter channel for new members"
          aria-describedby={error ? `${description} ${alert}` : description}
          checked={!!channel.autoJoin}
          disabled={disabled}
          aria-busy={pending || undefined}
          onCheckedChange={(enabled) => void toggle(enabled)}
        />
      </dd>
      {error && (
        <dd className={styles.settingsSwitchError}>
          <p id={alert} role="alert" className="text-danger">
            {error.message}
          </p>
        </dd>
      )}
    </div>
  );
}

/** Only a linked description reads the reference directory, so its snapshots
 * re-render this value rather than the whole panel. */
function ChannelDescription({
  channelId,
  content,
  session,
  scope,
  onOpenLink,
  canOpenLink,
}: {
  channelId: string;
  content: string;
  session: RelaySession;
  scope: string;
  onOpenLink(url: string): boolean;
  canOpenLink?: ((target: string) => boolean) | undefined;
}) {
  const directory = useReferenceDirectory(session);
  return (
    <MessageMarkdown
      row={{
        id: "channel-description",
        authorId: "",
        createdAt: 0,
        channelId,
        content,
        mentions: [],
        participants: [],
        attachments: [],
        reactions: [],
        replyCount: 0,
      }}
      directory={directory}
      session={session}
      scope={scope}
      media={session.media}
      onOpenLink={onOpenLink}
      canOpenLink={canOpenLink}
    />
  );
}

const accessIcons = {
  public: GlobeIcon,
  "view-only": EyeIcon,
  private: LockIcon,
} as const;

/** Shows who can access the channel; Members changes it for people who can edit. */
function AccessRow({
  access,
  canChange,
  onOpen,
}: {
  access: GeneralAccess;
  canChange: boolean;
  onOpen(trigger: HTMLButtonElement): void;
}) {
  const Icon = accessIcons[access];
  const { label } = generalAccessOptions[access];
  return (
    <SettingsRow
      icon={<Icon size={16} />}
      label="Access"
      value={label}
      actionLabel="Change"
      onOpen={canChange ? onOpen : undefined}
    />
  );
}

/** Icon-led single-line row; a native button's ::after covers the row without losing list semantics. */
function SettingsRow({
  icon,
  label,
  value,
  actionLabel,
  loading = false,
  onOpen,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  actionLabel?: string | undefined;
  loading?: boolean | undefined;
  onOpen?: ((trigger: HTMLButtonElement) => void) | undefined;
}) {
  const term = (
    <span className={styles.settingsDetailLabel}>
      <span className={styles.settingsRowIcon} aria-hidden="true">
        {icon}
      </span>
      <span>{label}</span>
    </span>
  );
  return (
    <div className={styles.settingsRow}>
      <dt>
        {onOpen ? (
          <button
            type="button"
            className={styles.settingsDetailAction}
            aria-label={
              actionLabel
                ? `${actionLabel} ${label.toLowerCase()}`
                : `View ${label.toLowerCase()}`
            }
            aria-description={value}
            aria-haspopup="dialog"
            disabled={loading}
            aria-busy={loading || undefined}
            onClick={(event) => {
              if (!loading) onOpen(event.currentTarget);
            }}
          >
            {term}
          </button>
        ) : (
          term
        )}
      </dt>
      <dd className={styles.settingsRowValue}>
        <span>{value}</span>
        {onOpen && (
          <span className={styles.settingsRowChevron} aria-hidden="true">
            {loading ? (
              <CircleNotchIcon size={14} className="motion-safe:animate-spin" />
            ) : (
              <CaretRightIcon size={16} />
            )}
          </span>
        )}
      </dd>
    </div>
  );
}

function ChannelIdFooter({ id }: { id: string }) {
  const [state, setState] = useState<"idle" | "copying" | "copied" | "failed">(
    "idle",
  );
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  async function copy() {
    setFeedbackOpen(false);
    setState("copying");
    try {
      await writeClipboardText(id);
      setState("copied");
      setFeedbackOpen(true);
    } catch {
      setState("failed");
    }
  }
  return (
    <div className={styles.settingsFooter}>
      <Tooltip
        open={state === "copied" && feedbackOpen}
        closeOnClick={false}
        onOpenChange={(open) => {
          if (!open) setFeedbackOpen(false);
        }}
        disableHoverablePopup
        content={<span role="status">Channel ID copied</span>}
      >
        <button
          type="button"
          className={styles.settingsFooterAction}
          aria-label="Copy channel id"
          aria-description={id}
          aria-haspopup="false"
          aria-disabled={state === "copying" || undefined}
          onClick={() => {
            if (state !== "copying") void copy();
          }}
        >
          <span className={styles.settingsFooterCopy}>
            <span>Channel ID</span>
            <span className={styles.settingsFooterValue}>{id}</span>
          </span>
          <span className={styles.settingsDetailIcon} aria-hidden="true">
            <CopyIcon size={14} />
          </span>
        </button>
      </Tooltip>
      {state === "failed" && (
        <p role="alert" className="text-danger">
          Couldn’t copy channel ID. Try again.
        </p>
      )}
    </div>
  );
}
