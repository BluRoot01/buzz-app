import type { EventData } from "./events";
import { threadReference } from "./thread-reference";

/** Prototype: a signed `["working-thread", "1"]` tag on a top-level message
 * says it starts a working thread. The conversation leaves it out; it shows as
 * a bubble beside the conversation instead. */
export const WORKING_THREAD_TAG = "working-thread";

/** One well-formed claim on a top-level kind 9, or none. */
export function workingThreadClaim(
  event: Pick<EventData, "kind" | "tags">,
): boolean {
  if (event.kind !== 9 || threadReference(event)) return false;
  const claims = event.tags.filter(([name]) => name === WORKING_THREAD_TAG);
  return claims.length === 1 && claims[0]?.length === 2 && claims[0][1] === "1";
}

let starting = false;
/** The first top-level `send` that `publish` makes synchronously starts a
 * working thread, as `signMessageTokens` binds its chips. */
export function startWorkingThread<T>(enabled: boolean, publish: () => T): T {
  if (!enabled) return publish();
  const previous = starting;
  starting = true;
  try {
    return publish();
  } finally {
    starting = previous;
  }
}
/** The tag for the send `startWorkingThread` is publishing, if any. The first
 * caller takes it. */
export function startedWorkingThreadTags(): string[][] {
  if (!starting) return [];
  starting = false;
  return [[WORKING_THREAD_TAG, "1"]];
}
