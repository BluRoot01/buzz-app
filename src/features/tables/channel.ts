import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { getConversationKey } from "nostr-tools/nip44";
import { getPublicKey } from "nostr-tools/pure";
import { bytesToHex } from "nostr-tools/utils";

type ChannelEvent = Readonly<{
  created_at: number;
  tags: readonly (readonly string[])[];
}>;
export type ReadEvents = (
  filters: readonly Readonly<Record<string, unknown>>[],
) => Promise<readonly ChannelEvent[]>;

/** An agent's tables channel: a UUID-shaped digest of its key, so every
 * session finds the same one. */
export const tablesChannel = (agent: string) =>
  digestId(`buzz.tables:channel:${agent}`);

export async function digestId(seed: string) {
  const hex = bytesToHex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)),
    ),
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((Number.parseInt(hex[16] ?? "0", 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The channel's relay metadata and roster, as `read` sees them. */
export async function channelState(read: ReadEvents, h: string) {
  const [meta, roster] = await Promise.all([
    read([{ kinds: [39000], "#d": [h] }]),
    read([{ kinds: [39002], "#d": [h] }]),
  ]);
  const newest = (events: readonly ChannelEvent[]) =>
    [...events].sort((a, b) => b.created_at - a.created_at)[0];
  const info = newest(meta);
  const members = newest(roster);
  return {
    exists: !!info,
    private: !!info?.tags.some(([k]) => k === "private"),
    rosterKnown: !!members,
    members: (members?.tags ?? [])
      .filter((t) => t[0] === "p" && t[1])
      .map((t) => `${t[1]}:${t[3] || "member"}`)
      .sort(),
  };
}

export type ChannelState = Awaited<ReturnType<typeof channelState>>;

/** Why the channel is not private with `agent` as its only member and
 * owner, or `undefined` when it is. */
export function channelProblem(state: ChannelState, agent: string) {
  return state.private &&
    state.members.length === 1 &&
    state.members[0] === `${agent}:owner`
    ? undefined
    : `private: ${state.private}; members: ${state.members.join(", ") || "unknown"}`;
}

/** The seed of an agent's fallback tables channel: an HMAC under its own
 * conversation key, as the desktop host computes it for a key it holds. */
export function tableChannelSeed(secret: Uint8Array) {
  return bytesToHex(
    hmac(
      sha256,
      getConversationKey(secret, getPublicKey(secret)),
      new TextEncoder().encode("buzz-tables/v1/channel\0"),
    ),
  );
}

/** The channel an agent's tables move to when its usual one is someone
 * else's. Only its key can name it, so nobody can take it first, and every
 * session names the same one. */
export const fallbackTablesChannel = (seed: string) =>
  digestId(`buzz.tables:fallback:${seed}`);

export type TablesChannels = Readonly<{
  usual: string;
  fallback: () => Promise<string>;
}>;

export const tablesChannels = async (
  agent: string,
  seed: () => Promise<string>,
): Promise<TablesChannels> => ({
  usual: await tablesChannel(agent),
  fallback: async () => fallbackTablesChannel(await seed()),
});

/** Where an agent's tables are now: its usual channel when that is its own,
 * else its fallback when that is. `undefined` when neither is yet; a channel
 * whose roster cannot be read stops the search, as it settles nothing. */
export async function findTablesChannel(
  read: ReadEvents,
  agent: string,
  channels: TablesChannels,
) {
  for (const h of [channels.usual, await channels.fallback()]) {
    const state = await settledState(read, h);
    if (state.exists && !state.rosterKnown)
      throw new Error(
        `Your tables channel ${h}'s members could not be read. Try again.`,
      );
    if (!channelProblem(state, agent)) return h;
  }
  return undefined;
}

/** The channel's state once its roster is readable: a channel another
 * session is creating publishes its metadata before its roster. */
export async function settledState(read: ReadEvents, h: string) {
  let state = await channelState(read, h);
  for (
    let attempt = 0;
    attempt < 9 && state.exists && !state.rosterKnown;
    attempt++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    state = await channelState(read, h);
  }
  return state;
}
