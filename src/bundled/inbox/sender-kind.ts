import type { Profile } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";

/** Who wrote a message, as Activity's sender filters sort them. */
export type SenderKind = "agent" | "human" | "unknown";

/** One of your agents, or anyone whose profile says it is an agent, is an
 * agent; a valid profile without that is a human; otherwise unknown. */
export function senderKind(
  session: RelaySession,
  agentIds: ReadonlySet<string>,
  profiles: ReadonlyMap<string, Profile>,
  authorId: string,
): SenderKind {
  if (agentIds.has(authorId) || profiles.get(authorId)?.isAgent) return "agent";
  // foldProfiles supplies a fallback for malformed kind 0; require a valid
  // signed, parsed object before treating absent agent hints as human display evidence.
  const event = session.profiles.event?.(authorId);
  if (event) {
    try {
      const body: unknown = JSON.parse(event.content);
      if (body !== null && typeof body === "object" && !Array.isArray(body))
        return "human";
    } catch {
      /* Missing or malformed profile is unknown. */
    }
  }
  return "unknown";
}
