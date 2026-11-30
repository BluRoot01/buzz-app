import { MatchRank } from "./match";
import { matchTier, normalizeName, peopleSearch } from "./person-match";
import { searchOrder, type SearchUsage } from "./usage";
import { typedPublicKey } from "../../shared/identity/public-key";

export type PersonCandidate = {
  pubkey: string;
  /** The name shown, after namesake qualification. */
  label: string;
  /** The kind-0 handle, shown beside the label, when it differs from it. */
  username?: string | undefined;
  /** A community-verified full name, shown beside the label's detail. */
  fullName?: string | undefined;
  /** A managed agent's own name, matched but not shown, as in mentions. */
  agentName?: string | undefined;
  /** The profile name and handle the directory found this person by, matched
   * but not shown once a verified name replaces them. */
  profileNames?: readonly string[] | undefined;
  agent: boolean;
  /** peopleRelationships rank: lower is closer. */
  relationship: number;
  /** Search usage keys that lift this person: their own and their DM's. */
  usageKeys: readonly string[];
};

export const personKey = (pubkey: string) => `person:${pubkey}`;

/**
 * How well a person matches the typed text, or undefined. The shown label,
 * username and verified full name use the shared name rule (person-match). A
 * hidden agent or profile name ranks after every shown name (a hidden tier 0 is
 * 5, after the shown tiers 0 to 4), as `mentionMatch` ranks hidden aliases.
 */
function personMatch(
  person: PersonCandidate,
  folded: readonly string[] | undefined,
) {
  // Blank suggestions have no exact name; relationship and usage order them.
  if (!folded) return 1;
  const tier = (name: string | undefined) =>
    name === undefined ? undefined : matchTier(name, folded, peopleSearch);
  const shown = [
    tier(person.label),
    tier(person.username),
    tier(person.fullName),
  ].filter((value) => value !== undefined);
  if (shown.length) return Math.min(...shown);
  const hidden = [
    tier(person.agentName),
    ...(person.profileNames ?? []).map(tier),
  ].filter((value) => value !== undefined);
  return hidden.length ? 5 + Math.min(...hidden) : undefined;
}

/** A `personMatch` tier on the `MatchRank` scale. The person rule never
 * matches inside a word, so its later-word and any-order tiers are words in
 * the name, and a hidden name is only part of a name. */
const asMatchRank = (tier: number): MatchRank =>
  tier === 0
    ? MatchRank.exact
    : tier === 1
      ? MatchRank.prefix
      : tier <= 4
        ? MatchRank.wordStart
        : MatchRank.substring;

/**
 * Command-K order for people and agents, as New message orders recipients:
 * the shared search order (an exact name, then the earlier choice for this
 * text, then relationship bands lifted by usage). Ties keep the given order,
 * so callers list the directory's rows first, in the order the relay ranked
 * them. `rank` is the match alone as a `MatchRank`, the scale every search
 * row uses: exact, a shown name starts with the text, words in a shown name
 * (a later word, or the words in any order), or part of a name (a hidden name
 * only). `score` is the search order of that rank without the band, so a
 * caller can place the whole group among other groups. `place` is `order`
 * without the band, for rows a caller lists beside a person, such as an
 * agent's DM and chats.
 */
export function rankPeople<T extends PersonCandidate>(
  people: readonly T[],
  needle: string,
  usage: SearchUsage,
  picked: string | undefined,
) {
  // A pasted public key names its person exactly, though no name matches it.
  const key = typedPublicKey(needle);
  // Fold the query once, not once per person.
  const folded = needle.trim() ? [...normalizeName(needle)] : undefined;
  return people
    .flatMap((person) => {
      const tier = person.pubkey === key ? 0 : personMatch(person, folded);
      if (tier === undefined) return [];
      const rank = asMatchRank(tier);
      const row = {
        key: personKey(person.pubkey),
        usageKeys: person.usageKeys,
      };
      return [
        {
          person,
          rank,
          // People among people keep the finer tiers, as New message does.
          order: searchOrder(usage, picked, {
            ...row,
            rank: tier,
            band: person.relationship,
          }),
          place: searchOrder(usage, picked, { ...row, rank: tier }),
          score: searchOrder(usage, picked, { ...row, rank }),
        },
      ];
    })
    .sort((a, b) => a.order - b.order);
}
