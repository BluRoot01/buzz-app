import { useEffect, useMemo, useRef, useState } from "react";
import { avatarMedia } from "../../shared/avatar-source";
import { XIcon } from "../../shared/design-system/icons/index";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
import { useChannelIdentityNames } from "../../features/identity-names/react";
import { useChannelWindow, useRowProfiles } from "../../features/relay/react";
import type { ChannelMessage } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import styles from "./WorkingThreadRail.module.css";

const closedKey = (channelId: string) =>
  `buzz:prototype:working-threads-closed:${channelId}`;
function readClosed(channelId: string): ReadonlySet<string> {
  try {
    const value = JSON.parse(localStorage.getItem(closedKey(channelId)) ?? "");
    return new Set(Array.isArray(value) ? value : []);
  } catch {
    return new Set();
  }
}

/** Who posted last: the relay lists the newest replier first. */
const latestPoster = (row: ChannelMessage) =>
  row.participants[0] ?? row.authorId;

const preview = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

/** Prototype: the channel's working threads, as a vertical stack of round
 * avatars beside the conversation. Each shows whoever posted in it last and
 * opens its thread inline; closing one removes it from this view. */
export function WorkingThreadRail({
  session,
  channelId,
  openRootId,
  onOpen,
}: {
  session: RelaySession;
  channelId: string;
  openRootId?: string | undefined;
  onOpen(rootId: string): void;
}) {
  const window = useChannelWindow(session.channels, channelId);
  const [closed, setClosed] = useState(() => readClosed(channelId));
  useEffect(() => setClosed(readClosed(channelId)), [channelId]);
  const threads = useMemo(
    () => window.rows.filter((row) => row.workingThread && !closed.has(row.id)),
    [window.rows, closed],
  );
  const profiles = useRowProfiles(session.profiles, threads);
  const resolveName = useChannelIdentityNames(session, channelId);
  // Reply counts the viewer has seen, so new activity elsewhere shows a dot.
  const seen = useRef(new Map<string, number>());
  const [, rerender] = useState(0);
  for (const row of threads)
    if (!seen.current.has(row.id) || row.id === openRootId)
      seen.current.set(row.id, row.replyCount);
  const close = (rootId: string) => {
    const next = new Set(closed).add(rootId);
    localStorage.setItem(closedKey(channelId), JSON.stringify([...next]));
    setClosed(next);
  };
  if (!threads.length) return null;
  return (
    <nav
      className={styles.rail}
      aria-label="Working threads"
      data-working-thread-rail=""
    >
      {threads.map((row) => {
        const poster = latestPoster(row);
        const profile = profiles.get(poster);
        const name = resolveName(poster, profile?.name ?? poster.slice(0, 8));
        const fresh = row.replyCount > (seen.current.get(row.id) ?? 0);
        const open = row.id === openRootId;
        return (
          <div
            key={row.id}
            className={styles.item}
            data-working-thread={row.id}
            data-open={open || undefined}
          >
            <Tooltip
              side="bottom"
              content={
                <span className={styles.tip}>
                  <strong>{name}</strong>
                  <span>{preview(row.content)}</span>
                  <span className={styles.count}>
                    {row.replyCount
                      ? `${row.replyCount} ${row.replyCount === 1 ? "reply" : "replies"}`
                      : "No replies yet"}
                  </span>
                </span>
              }
            >
              <button
                type="button"
                className={styles.bubble}
                aria-label={`Open working thread: ${preview(row.content)}`}
                aria-pressed={open}
                onClick={() => {
                  seen.current.set(row.id, row.replyCount);
                  rerender((value) => value + 1);
                  onOpen(row.id);
                }}
              >
                <Avatar
                  src={avatarMedia(profile?.picture, session.media)}
                  alt=""
                  fallback={name}
                  size="fill"
                />
                {fresh && !open && (
                  <span className={styles.dot} aria-label="New replies" />
                )}
              </button>
            </Tooltip>
            <button
              type="button"
              className={styles.close}
              aria-label={`Close working thread: ${preview(row.content)}`}
              onClick={() => close(row.id)}
            >
              <XIcon size={10} />
            </button>
          </div>
        );
      })}
    </nav>
  );
}
