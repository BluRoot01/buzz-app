const MAX_AHEAD_MS = 120 * 86_400_000;

/** Relay timestamps are integer seconds and must be in the supported horizon. */
export function scheduledTimeError(time: number, now = Date.now()) {
  return !Number.isFinite(time) ||
    Math.floor(time / 1000) <= Math.floor(now / 1000) ||
    time > now + MAX_AHEAD_MS
    ? "Choose a future time within 120 days."
    : undefined;
}
