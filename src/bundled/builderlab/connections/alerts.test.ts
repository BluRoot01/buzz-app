import { expect, it, vi } from "vitest";
import { memoryStorage } from "../../../features/agents/test-fakes";
import type { OpenTarget } from "../../../features/navigation/targets";
import { startConnectionAlerts } from "./alerts";
import type { Connection } from "./client";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const target: OpenTarget = { version: 1, kind: "settings" };

function fakeStore(connections: readonly Connection[]) {
  let state = { connections, loading: false };
  const listeners = new Set<() => void>();
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    revalidate: vi.fn(async () => {}),
    set(next: readonly Connection[]) {
      state = { connections: next, loading: false };
      for (const listener of listeners) listener();
    },
  };
}

function start(
  store: ReturnType<typeof fakeStore>,
  {
    storage = memoryStorage(),
    account = "user",
    now = () => NOW,
    submit = vi.fn(async () => true),
  }: {
    storage?: Storage;
    account?: string;
    now?: () => number;
    submit?: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  } = {},
) {
  const stop = startConnectionAlerts({
    store,
    account: () => account,
    submit,
    target,
    storage,
    now,
  });
  return { submit, stop };
}
const titles = (submit: ReturnType<typeof vi.fn>) =>
  submit.mock.calls.map(([input]) => input.title);
const settle = () => new Promise((resolve) => setTimeout(resolve));

it("alerts once when a connection ends, not before, across restarts", async () => {
  const storage = memoryStorage();
  const expiresAt = NOW + 2 * DAY + 1;
  const store = fakeStore([
    { name: "google-calendar", expiresAt, expired: false },
    { name: "slack", expired: false },
  ]);
  let now = NOW;
  const first = start(store, { storage, now: () => now });
  await settle();
  expect(first.submit).not.toHaveBeenCalled();

  // The end passes, then the service drops the sign-in and its time.
  now = expiresAt + 1;
  store.set([{ name: "google-calendar", expiresAt, expired: false }]);
  await settle();
  store.set([{ name: "google-calendar", expired: true }]);
  await settle();
  expect(titles(first.submit)).toEqual(["Google Calendar connection expired"]);
  first.stop();

  const restarted = start(store, { storage, now: () => now });
  await settle();
  expect(restarted.submit).not.toHaveBeenCalled();
  restarted.stop();
});

it("offers an alert again when the host did not deliver it", async () => {
  const submit = vi
    .fn<() => Promise<boolean>>()
    .mockResolvedValueOnce(false)
    .mockResolvedValue(true);
  const store = fakeStore([{ name: "jira", expired: true }]);
  const { stop } = start(store, { submit });
  await settle();
  store.set([...store.snapshot().connections]);
  await settle();
  store.set([...store.snapshot().connections]);
  await settle();
  expect(submit).toHaveBeenCalledTimes(2);
  stop();
});

it("keeps each account's shown alerts apart", async () => {
  const storage = memoryStorage();
  const store = fakeStore([{ name: "jira", expired: true }]);
  const calls = [];
  for (const account of ["a", "b", "a"]) {
    const { submit, stop } = start(store, { storage, account });
    await settle();
    calls.push(submit.mock.calls.length);
    stop();
  }
  expect(calls).toEqual([1, 1, 0]);
});

it("re-reads the list hourly until stopped", () => {
  vi.useFakeTimers();
  try {
    const store = fakeStore([]);
    const { stop } = start(store);
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(store.revalidate).toHaveBeenCalledTimes(1);
    stop();
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(store.revalidate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
