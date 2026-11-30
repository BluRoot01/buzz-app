import {
  type RefObject,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";

/** Which message's video or audio clip a player plays, and whether it is the
 * player of the reader that opens the message whole rather than of its brief
 * in the chat. */
export type PlaybackHandoff = Readonly<{
  messageId: string;
  reader?: boolean;
}>;

/** The one live player of a video or clip of a message: its brief's. A reader
 * of the message borrows it rather than load a second copy, so the clip plays
 * on through opening and closing with nothing to hand over: one position,
 * play state, sound and frame. */
type Live = Readonly<{
  /** The brief's mount that owns it. */
  owner: object;
  media: HTMLMediaElement;
  /** A video's, which moves into a reader and back. React renders the video
   * into it through a portal and never inserts it anywhere itself, so moving
   * it is invisible to React. An audio clip draws nothing and stays put. */
  host?: HTMLElement | undefined;
  /** Where the brief draws the host. */
  home?: HTMLElement | null | undefined;
  /** Where the brief shows the frame its video left on, while it is away. */
  still?: HTMLElement | null | undefined;
  /** Whether a reader has it. */
  lent: boolean;
}>;

const lives = new Map<string, Live>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function update(key: string, live: Live | undefined) {
  if (live) lives.set(key, live);
  else lives.delete(key);
  for (const listener of listeners) listener();
}
const useLive = (key: string | undefined) =>
  useSyncExternalStore(
    subscribe,
    () => (key ? lives.get(key) : undefined),
    () => undefined,
  );

/** Keys a player to its message's clip. */
export const liveKey = (handoff: PlaybackHandoff, url: string) =>
  `${handoff.messageId}\n${url}`;

/** Moves `host` to the end of `parent`, playing on. `moveBefore` moves it
 * atomically. A plain move takes it out of the document only within this
 * task: a media element pauses only if it is still out once the task ends. */
function place(
  host: HTMLElement,
  parent: HTMLElement,
  media: HTMLMediaElement,
) {
  if (host.parentNode === parent) return;
  const playing = !media.paused;
  const atomic = (
    parent as HTMLElement & {
      moveBefore?(node: Node, child: Node | null): void;
    }
  ).moveBefore;
  if (atomic && host.isConnected && parent.isConnected)
    try {
      atomic.call(parent, host, null);
      return;
    } catch {
      // Not movable atomically here: moved plainly below.
    }
  parent.append(host);
  if (playing && media.paused) void media.play().catch(() => {});
}

/** Draws the frame a video shows into `into`, so its brief keeps its picture
 * while the video plays in a reader. */
function keepStill(
  media: HTMLMediaElement,
  into: HTMLElement | null | undefined,
) {
  if (
    !into ||
    !(media instanceof HTMLVideoElement) ||
    media.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
    !media.videoWidth ||
    !media.videoHeight
  )
    return;
  const scale = Math.min(1, 640 / media.videoWidth);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(media.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(media.videoHeight * scale));
  try {
    canvas
      .getContext("2d", { alpha: false })
      ?.drawImage(media, 0, 0, canvas.width, canvas.height);
  } catch {
    // A tainted frame: the brief shows its dark backdrop instead.
    return;
  }
  into.replaceChildren(canvas);
}

/** A brief's player: the live one for its key while it is mounted. Returns
 * the host to portal a video into, and whether a reader has borrowed it. */
export function useLiveMediaOwner(
  key: string | undefined,
  media: RefObject<HTMLMediaElement | null>,
  {
    home,
    still,
    onLent,
  }: {
    home?: RefObject<HTMLElement | null>;
    still?: RefObject<HTMLElement | null>;
    /** Must be stable. */
    onLent?: ((lent: boolean) => void) | undefined;
  } = {},
) {
  const [{ owner, host }] = useState(() => {
    if (!home || typeof document === "undefined") return { owner: {} };
    const element = document.createElement("span");
    element.style.display = "contents";
    return { owner: {}, host: element };
  });
  const live = useLive(key);
  const lent = live?.owner === owner && live.lent;
  useLayoutEffect(() => {
    const element = media.current;
    if (!key || !element) return;
    const slot = home?.current;
    if (host && slot) slot.append(host);
    update(key, {
      owner,
      media: element,
      host,
      home: slot,
      still: still?.current,
      lent: false,
    });
    return () => {
      if (lives.get(key)?.owner === owner) update(key, undefined);
    };
  }, [key, media, owner, host, home, still]);
  useLayoutEffect(() => {
    if (!lent) return;
    onLent?.(true);
    return () => onLent?.(false);
  }, [lent, onLent]);
  return { host, lent };
}

/** A reader's player: the live one of its brief, moved into `slot` while the
 * reader is mounted, or undefined when there is none to borrow and the reader
 * plays its own. Decided as the reader mounts: one that opened with its own
 * player keeps it. */
export function useBorrowedMedia(
  key: string | undefined,
  slot?: RefObject<HTMLElement | null>,
) {
  const live = useLive(key);
  const [borrows] = useState(() => !!live);
  const borrowed = borrows ? live : undefined;
  const media = borrowed?.media;
  useLayoutEffect(() => {
    if (!key || !media) return;
    const taken = lives.get(key);
    if (taken?.media !== media) return;
    const target = slot?.current;
    if (taken.host && target) {
      keepStill(media, taken.still);
      place(taken.host, target, media);
    }
    update(key, { ...taken, lent: true });
    return () => {
      const back = lives.get(key);
      // A brief gone since took its player with it.
      if (back?.media !== media) return;
      if (back.host && back.home) place(back.host, back.home, media);
      back.still?.replaceChildren();
      update(key, { ...back, lent: false });
    };
  }, [key, media, slot]);
  return media;
}

/** Marks the list of a brief's attachments with its message, for
 * `quietBriefs` to find. */
export const briefOf = "data-brief-of";

/** Pauses what plays in a message's briefs outside its live players, for a
 * reader on screen. A player a plugin draws is its own: the reader's copy of
 * it starts afresh, so the one in the chat must not sound on under it. */
export function quietBriefs(messageId: string) {
  const live = new Set([...lives.values()].map(({ media }) => media));
  for (const list of document.querySelectorAll(`[${briefOf}]`)) {
    if (list.getAttribute(briefOf) !== messageId) continue;
    for (const media of list.querySelectorAll<HTMLMediaElement>("audio, video"))
      if (!live.has(media) && !media.paused) media.pause();
  }
}
