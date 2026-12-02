import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type EventTemplate,
} from "nostr-tools";
import {
  hasTag,
  type ReadFilter,
  type RelayEvent,
  type SignatureVerifier,
} from "./events";
import { PublishRejected } from "./outbox";
import { authTagOwner } from "../agents/owner-attestation";
import type { ThreadCursor } from "./thread-window";
import type { ReadTransport, Signer } from "./transport";

/** Test-only signing helpers. Real signatures so the transport's verification stays on. */
export function keypair() {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
}
export type Key = ReturnType<typeof keypair>;
export function signed(
  key: Key,
  template: Omit<EventTemplate, "created_at"> & { created_at?: number },
): RelayEvent {
  return finalizeEvent({ created_at: 1_700_000_000, ...template }, key.secret);
}
/** A real NIP-OA delegation on an agent's signed profile. */
export async function ownedProfile(
  agent: Key,
  owner: Key,
  name?: string,
): Promise<RelayEvent> {
  const conditions = "kind=0";
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`nostr:agent-auth:${agent.pubkey}:${conditions}`),
  );
  return signed(agent, {
    kind: 0,
    content: JSON.stringify(name ? { name } : {}),
    tags: [
      [
        "auth",
        owner.pubkey,
        conditions,
        bytesToHex(schnorr.sign(new Uint8Array(digest), owner.secret)),
      ],
    ],
  });
}
/** The native `relay_verify_signatures` command, with real BIP-340 checks. */
export const nativeSignatureChecks = (args: unknown) =>
  (
    args as { claims: { id: string; pubkey: string; sig: string }[] }
  ).claims.map(({ id, pubkey, sig }) =>
    schnorr.verify(hexToBytes(sig), hexToBytes(id), hexToBytes(pubkey)),
  );
/** Real BIP-340 `SignatureVerifier` for unit tests and mocked hosts. */
export const verifyTestSignatures: SignatureVerifier = async (claims) =>
  nativeSignatureChecks({ claims });
/** Production-shaped host signer: the host authenticates and sends the exact
 * bytes, as the native adapter does. The default host forwards to the test's
 * stubbed `fetch`; credentials never reach JavaScript. */
export function hostSigner(
  key: Key = keypair(),
  request: Signer["request"] = (url, body, signal) =>
    fetch(url, { method: "POST", body, signal: signal ?? null }),
  verifySignatures: SignatureVerifier = verifyTestSignatures,
) {
  return {
    key,
    getPublicKey: async () => key.pubkey,
    signEvent: async (template: Parameters<typeof signed>[1]) =>
      signed(key, template),
    request,
    verifySignatures,
  };
}
export function message(
  key: Key,
  channelId: string,
  content: string,
  created_at: number,
  extraTags: string[][] = [],
): RelayEvent {
  return signed(key, {
    kind: 9,
    content,
    created_at,
    tags: [["h", channelId], ...extraTags],
  });
}
export function bounds(
  relay: Key,
  channelId: string,
  cursorSuffix: string,
  body: {
    has_more: boolean;
    next_cursor: { created_at: number; id: string } | null;
  },
): RelayEvent {
  return signed(relay, {
    kind: 39006,
    content: JSON.stringify(body),
    tags: [
      ["h", channelId],
      ["d", `${channelId}:${cursorSuffix}`],
    ],
  });
}
/** A fixture relay as a strict thread read sees it: the key that signs its
 * bounds, the community origin the transport names as `scope`, and the reader. */
export type ThreadRelay = Readonly<{
  relay: Key;
  scope: string;
  viewer: string;
}>;
const CHANNEL_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT_ID = /^[0-9a-f]{64}$/;
/** The relay's conversation rows: the only kinds a thread window serves, as
 * its root or as a reply. */
const THREAD_ROW_KINDS = [9, 40002, 45001, 45003];
/** What `include_aux` adds for the root and each row: deletions, reactions and
 * edits, then the deletions of those. */
const THREAD_AUX_KINDS = [5, 7, 9005, 40003];
const THREAD_AUX_DELETE_KINDS = [5, 9005];
const THREAD_WINDOW_FIELDS = [
  "thread_window",
  "#h",
  "#e",
  "kinds",
  "limit",
  "depth_limit",
  "until",
  "before_id",
  "include_aux",
];
/** A strict thread filter as the relay parses it. The relay answers 400 to
 * what throws here, so a fixture never signs bounds for a request the real
 * one refuses. */
function threadWindowRequest(
  { scope, viewer }: ThreadRelay,
  filter: ReadFilter,
) {
  const refuse = (reason: string): never => {
    throw new Error(`thread_window: ${reason}`);
  };
  const extra = Object.entries(filter).find(
    ([key, value]) =>
      value !== undefined && !THREAD_WINDOW_FIELDS.includes(key),
  );
  if (extra) refuse(`unsupported filter field ${extra[0]}`);
  if (filter.thread_window !== true) refuse("the filter must opt in");
  const [channelId = "", ...channels] = filter["#h"] ?? [];
  if (channels.length || !CHANNEL_UUID.test(channelId))
    refuse("#h must be one lowercase channel UUID");
  const [rootId = "", ...roots] = filter["#e"] ?? [];
  if (roots.length || !EVENT_ID.test(rootId))
    refuse("#e must be one lowercase 64-hex event id");
  const inRange = (value: number, max: number) =>
    Number.isInteger(value) && value >= 1 && value <= max;
  const limit = filter.limit ?? 50;
  const depth = filter.depth_limit ?? 100;
  if (!inRange(limit, 200)) refuse("limit must be in 1..=200");
  if (!inRange(depth, 100)) refuse("depth_limit must be in 1..=100");
  const kinds = [...new Set(filter.kinds)].sort((a, b) => a - b);
  if (!kinds.length || kinds.some((kind) => !THREAD_ROW_KINDS.includes(kind)))
    refuse("kinds must be conversation row kinds");
  if ((filter.until === undefined) !== (filter.before_id === undefined))
    refuse("until and before_id come together");
  const cursor =
    filter.until === undefined || filter.before_id === undefined
      ? null
      : { created_at: filter.until, id: filter.before_id };
  if (
    cursor &&
    (!Number.isInteger(cursor.created_at) ||
      cursor.created_at < 0 ||
      !EVENT_ID.test(cursor.id))
  )
    refuse("the cursor must be nonnegative seconds and a 64-hex event id");
  if (!EVENT_ID.test(viewer)) refuse("the reader must be a 64-hex public key");
  const url = new URL(scope);
  if (
    !["https:", "http:", "wss:", "ws:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    refuse("the scope must be a relay origin");
  // The relay binds its normalized host, never one the filter supplies.
  const authority = url.host
    .toLowerCase()
    .replace(/:(80|443)$/, "")
    .replace(/\.$/, "");
  return {
    channelId,
    rootId,
    limit,
    kinds,
    cursor,
    includeAux: filter.include_aux ?? false,
    binding: [
      "tw",
      1,
      "older",
      authority,
      viewer,
      channelId,
      rootId,
      limit,
      depth,
      kinds,
      cursor && [cursor.created_at, cursor.id],
      filter.include_aux ?? false,
    ],
  };
}
/** The relay-signed kind 39007 that closes a strict thread window: `cursor` is
 * where the next older page starts, or null at the thread's oldest reply.
 * Encodes the request binding itself, not with the client's implementation. */
export async function threadWindowBounds(
  by: ThreadRelay,
  filter: ReadFilter,
  cursor: ThreadCursor | null = null,
): Promise<RelayEvent> {
  const request = threadWindowRequest(by, filter);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(request.binding)),
  );
  return signed(by.relay, {
    kind: 39007,
    tags: [
      ["d", `tw:1:${bytesToHex(new Uint8Array(digest))}`],
      ["h", request.channelId],
      ["e", request.rootId],
    ],
    content: JSON.stringify({
      version: 1,
      direction: "older",
      has_more: cursor !== null,
      next_cursor: cursor,
    }),
  });
}
/** The root a reply names, by the relay's ingest rule: the last valid marked
 * `root` and `reply` win, and without a `reply` marker it is no reply. */
function threadRoot(event: RelayEvent) {
  let root: string | undefined;
  let reply: string | undefined;
  for (const [name, value, , marker] of event.tags) {
    const id = value?.toLowerCase();
    if (name !== "e" || !id || !EVENT_ID.test(id)) continue;
    if (marker === "root") root = id;
    if (marker === "reply") reply = id;
  }
  return reply && (root ?? reply);
}
/** A strict thread window as the relay answers it from `events`, the live
 * events it holds: the newest replies to the root below the request's cursor,
 * their auxiliary events when asked for, and the signed bounds.
 *
 * Empty, with no bounds, unless the root is a conversation row in the
 * request's channel: the relay signs nothing for a root that is missing, in
 * another channel or of another kind, such as a kind 40008 diff. Reply depth
 * is not modelled. `cursor` overrides the bounds' cursor, for a relay whose
 * scan position is not its last served row. */
export async function threadWindowPage(
  by: ThreadRelay,
  filter: ReadFilter,
  events: readonly RelayEvent[],
  { cursor }: { cursor?: ThreadCursor | null } = {},
): Promise<RelayEvent[]> {
  const request = threadWindowRequest(by, filter);
  const held = [...new Map(events.map((event) => [event.id, event])).values()];
  const row = (event: RelayEvent, kinds: readonly number[]) =>
    kinds.includes(event.kind) && hasTag(event, "h", request.channelId);
  if (
    !held.some(
      (event) => event.id === request.rootId && row(event, THREAD_ROW_KINDS),
    )
  )
    return [];
  const below = request.cursor;
  const replies = held
    .filter(
      (event) =>
        row(event, request.kinds) &&
        event.id !== request.rootId &&
        threadRoot(event) === request.rootId &&
        (!below ||
          event.created_at < below.created_at ||
          (event.created_at === below.created_at && event.id > below.id)),
    )
    .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  const rows = replies.slice(0, request.limit);
  const last = rows.at(-1);
  const aux: RelayEvent[] = [];
  if (request.includeAux) {
    let targets = new Set([request.rootId, ...rows.map((event) => event.id)]);
    for (const kinds of [THREAD_AUX_KINDS, THREAD_AUX_DELETE_KINDS]) {
      const hop = held.filter(
        (event) =>
          kinds.includes(event.kind) &&
          !aux.includes(event) &&
          event.tags.some(
            ([name, value]) => name === "e" && !!value && targets.has(value),
          ),
      );
      aux.push(...hop);
      targets = new Set(hop.map((event) => event.id));
    }
  }
  return [
    ...rows,
    ...aux,
    await threadWindowBounds(
      by,
      filter,
      cursor !== undefined
        ? cursor
        : replies.length > rows.length && last
          ? { created_at: last.created_at, id: last.id }
          : null,
    ),
  ];
}
export function summary(
  relay: Key,
  channelId: string,
  rowId: string,
  body: Record<string, unknown>,
): RelayEvent {
  return signed(relay, {
    kind: 39005,
    content: JSON.stringify(body),
    tags: [
      ["e", rowId],
      ["d", rowId],
      ["h", channelId],
    ],
  });
}
export function roster(
  relay: Key,
  channelId: string,
  members: readonly string[],
  created_at = 1_700_000_000,
): RelayEvent {
  return signed(relay, {
    kind: 39002,
    content: "",
    created_at,
    tags: [["d", channelId], ...members.map((member) => ["p", member])],
  });
}
export function metadata(
  relay: Key,
  channelId: string,
  name: string,
  created_at = 1_700_000_000,
  extra: readonly string[][] = [],
): RelayEvent {
  return signed(relay, {
    kind: 39000,
    content: JSON.stringify({ name }),
    created_at,
    tags: [["d", channelId], ["name", name], ...extra],
  });
}
export function profile(
  key: Key,
  body: Record<string, unknown>,
  created_at = 1_700_000_000,
): RelayEvent {
  return signed(key, {
    kind: 0,
    content: JSON.stringify(body),
    created_at,
    tags: [],
  });
}

/** Unsigned kind 0s named `${label}${index}` for large rosters. The profile
 * directory folds without checking signatures, and signing thousands of
 * profiles makes a test slow under a loaded run. Use only where nothing
 * checks the signature. */
export function unsignedProfiles(count: number, label = "P"): RelayEvent[] {
  return Array.from({ length: count }, (_, index) => {
    const tag = [...label].map((c) => c.charCodeAt(0).toString(16)).join("");
    const pubkey = tag.padEnd(32, "0") + index.toString(16).padStart(32, "0");
    return {
      id: pubkey,
      pubkey,
      kind: 0,
      created_at: 1_700_000_000,
      tags: [],
      content: JSON.stringify({ name: `${label}${index}` }),
      sig: "0".repeat(128),
    } as unknown as RelayEvent;
  });
}

export type Scripted = {
  filters: readonly ReadFilter[];
  respond: (events: RelayEvent[]) => void;
  fail: (error: unknown) => void;
  signal: AbortSignal | undefined;
};
/** A window's separate membership notice read (see `noticeFilter`). */
export const isNoticeRead = (filters: readonly ReadFilter[]) =>
  filters.length > 0 &&
  filters.every(
    (filter) => filter.kinds?.length === 1 && filter.kinds[0] === 40099,
  );
/** A status read alone, such as the one beside each byline profile read. */
export const isStatusRead = (filters: readonly ReadFilter[]) =>
  filters.length > 0 &&
  filters.every(
    (filter) => filter.kinds?.length === 1 && filter.kinds[0] === 30315,
  );
/** A transport whose responses the test releases explicitly, so ordering and cancellation are observable.
 * Membership notice and status reads answer empty at once unless `notices` or
 * `statuses` scripts them too. `scope` names the community origin, which a
 * strict thread read needs; without it the transport has none. */
export function scriptedTransport(
  viewer: string,
  relayAuthor: string,
  {
    notices = false,
    statuses = false,
    scope,
  }: { notices?: boolean; statuses?: boolean; scope?: string } = {},
) {
  const pending: Scripted[] = [];
  const transport: ReadTransport = {
    viewer,
    relayAuthor,
    ...(scope ? { scope } : {}),
    media: (url) => (/^https:\/\//.test(url) ? url : undefined),
    query(filters, signal) {
      if (!notices && isNoticeRead(filters)) return Promise.resolve([]);
      if (!statuses && isStatusRead(filters)) return Promise.resolve([]);
      return new Promise<RelayEvent[]>((resolve, reject) => {
        const entry: Scripted = {
          filters,
          respond: resolve,
          fail: reject,
          signal,
        };
        signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
        pending.push(entry);
      });
    },
  };
  return {
    transport,
    pending,
    next: () => {
      const entry = pending.shift();
      if (!entry) throw new Error("No pending query");
      return entry;
    },
  };
}
/** Answer the pending channel head reads as the channel's whole history:
 * `history`'s rows in that channel, or none, so that only the rows the live
 * stream delivered show. */
export function completeHeads(
  wire: { pending: Scripted[] },
  relay: Key,
  history: readonly RelayEvent[] = [],
) {
  for (const entry of [...wire.pending]) {
    const [filter] = entry.filters;
    const channelId = filter?.["#h"]?.[0];
    if (!filter?.top_level || !channelId || filter.until !== undefined)
      continue;
    wire.pending.splice(wire.pending.indexOf(entry), 1);
    entry.respond([
      ...history.filter((event) => hasTag(event, "h", channelId)),
      bounds(relay, channelId, "head", { has_more: false, next_cursor: null }),
    ]);
  }
}
export const flush = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));
/** Fixture relay for NIP-IA requests: applies accepted 9035/9036 events to its
 * relay-signed 13535 snapshot. `hold`/`fail`/`apply` script the publish outcome.
 * `channels` maps channel IDs to relay-signed 39002 members; `removal` scripts
 * accepted 9001 removals the same way. */
export function archiveRelay(
  viewer: Key,
  relay: Key,
  profiles: readonly RelayEvent[] = [],
  roles: Readonly<Record<string, string>> = {},
  channels: Record<string, string[]> = {},
) {
  /** Profiles as the relay holds them; `publishProfile` adds a newer one. */
  const live = [...profiles];
  const archived = new Set<string>();
  /** Channel IDs whose metadata is archived; the relay refuses 9001 there. */
  const archivedChannels = new Set<string>();
  /** NIP-09 coordinates the relay accepted for deletion. */
  const deleted = new Set<string>();
  const published: RelayEvent[] = [];
  const signedBy: string[] = [];
  const script: { hold?: Promise<void>; fail?: Error; apply: boolean } = {
    apply: true,
  };
  /** `failKind` limits `fail` to one writer kind, such as 5 or 9001. */
  const removal: {
    hold?: Promise<void>;
    fail?: Error;
    failKind?: number;
    apply: boolean;
  } = {
    apply: true,
  };
  let time = 1;
  const roster = (id: string) =>
    signed(relay, {
      kind: 39002,
      created_at: time,
      content: "",
      tags: [["d", id], ...(channels[id] ?? []).map((key) => ["p", key])],
    });
  const snapshot = () =>
    signed(relay, {
      kind: 13535,
      created_at: time,
      content: "",
      tags: [["-"], ...[...archived].map((key) => ["p", key])],
    });
  const transport: ReadTransport = {
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    archiveAuthority: relay.pubkey,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) => {
        if (filter.kinds?.includes(13535)) return [snapshot()];
        if (filter.kinds?.includes(13534))
          return [
            signed(relay, {
              kind: 13534,
              content: "",
              tags: Object.entries(roles).map(([key, role]) => [
                "member",
                key,
                role,
              ]),
            }),
          ];
        if (filter.kinds?.includes(0))
          return live.filter((event) => filter.authors?.includes(event.pubkey));
        if (filter.kinds?.includes(39000))
          return Object.keys(channels)
            .filter((id) => !filter["#d"] || filter["#d"].includes(id))
            .map((id) =>
              signed(relay, {
                kind: 39000,
                created_at: time,
                content: "",
                tags: [
                  ["d", id],
                  ["name", id.slice(0, 8)],
                  ...(archivedChannels.has(id) ? [["archived", "true"]] : []),
                ],
              }),
            );
        if (filter.kinds?.includes(39002))
          return Object.keys(channels)
            .filter(
              (id) =>
                (!filter["#d"] || filter["#d"].includes(id)) &&
                (!filter["#p"] ||
                  filter["#p"].some((key) => channels[id]?.includes(key))),
            )
            .map(roster);
        return [];
      }),
    writer: {
      kinds: [9001, 5, 30177],
      async sign(template) {
        return finalizeEvent({ ...template }, viewer.secret);
      },
      async publish(event) {
        await removal.hold;
        if (
          removal.fail &&
          (removal.failKind === undefined || removal.failKind === event.kind)
        )
          throw removal.fail;
        published.push(event);
        if (!removal.apply || event.kind === 30177) return;
        if (event.kind === 5) {
          for (const [name, value] of event.tags)
            if (name === "a" && value) deleted.add(value);
          return;
        }
        const tag = (name: string) =>
          event.tags.find(([key]) => key === name)?.[1] ?? "";
        if (archivedChannels.has(tag("h"))) {
          published.pop();
          throw new PublishRejected("invalid: channel is archived");
        }
        channels[tag("h")] = (channels[tag("h")] ?? []).filter(
          (key) => key !== tag("p"),
        );
        time += 1;
      },
    },
    identityArchive: {
      async sign(template) {
        signedBy.push(viewer.pubkey);
        return finalizeEvent(template, viewer.secret);
      },
      async publish(event) {
        await script.hold;
        if (script.fail) throw script.fail;
        const target = event.tags.find(([name]) => name === "p")?.[1] ?? "";
        if (!(await consents(event, target)))
          throw new PublishRejected("invalid: missing auth tag");
        published.push(event);
        if (!script.apply) return;
        if (event.kind === 9035) archived.add(target);
        else archived.delete(target);
        time += 1;
      },
    },
  };
  /** The relay's owner-consent rule: an owner or admin role stands alone;
   * otherwise the request and the target's latest profile both carry an
   * owner proof naming the requester. */
  async function consents(event: RelayEvent, target: string) {
    const requester = event.pubkey;
    if (requester === target) return true;
    if (roles[requester] === "owner" || roles[requester] === "admin")
      return true;
    const names = async (tags: readonly string[][] | undefined) => {
      const auth = tags?.find(([name]) => name === "auth");
      return !!auth && (await authTagOwner(target, auth)) === requester;
    };
    const profile = live
      .filter((item) => item.kind === 0 && item.pubkey === target)
      .reduce<RelayEvent | undefined>(
        (newest, item) =>
          !newest || item.created_at > newest.created_at ? item : newest,
        undefined,
      );
    return (await names(event.tags)) && (await names(profile?.tags));
  }
  const publishProfile = (event: RelayEvent) => {
    live.push(event);
  };
  /** An out-of-band relay change publishes a newer snapshot, never a same-time fork. */
  const archiveExternally = (target: string) => {
    archived.add(target);
    time += 1;
  };
  const unarchiveExternally = (target: string) => {
    archived.delete(target);
    time += 1;
  };
  return {
    transport,
    archived,
    publishProfile,
    archiveExternally,
    unarchiveExternally,
    published,
    signedBy,
    script,
    channels,
    archivedChannels,
    removal,
    deleted,
  };
}
