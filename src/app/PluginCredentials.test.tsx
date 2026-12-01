// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { SavedCredentials } from "../features/host/secrets";
import { PluginCredentials } from "./PluginCredentials";

const slot = (id: string, label: string) => ({
  id,
  label,
  origins: ["https://api.example.test"],
  header: "authorization",
  scheme: "Bearer",
});
afterEach(cleanup);
const BUSY = "Saved plugin credentials are in use; try again in a moment";

function credentials(status: SavedCredentials["status"]): SavedCredentials & {
  [K in keyof SavedCredentials]: ReturnType<typeof vi.fn>;
} {
  return {
    status: vi.fn(status),
    open: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    reset: vi.fn(async () => {}),
  } as never;
}
const row = (label: string) =>
  screen.getByText(label).closest(".buzz-preference-row") as HTMLElement;

it("shows each declared credential's state and never reports a failure as not set", async () => {
  const user = userEvent.setup();
  const answers: Record<string, () => Promise<"saved" | "missing">> = {
    api: async () => "saved",
    backup: () => Promise.reject(BUSY),
    old: async () => "missing",
  };
  const native = credentials(async ({ slot }) => {
    const answer = answers[slot];
    if (!answer) throw new Error(`Undeclared ${slot}`);
    return answer();
  });
  render(
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[
        slot("api", "API key"),
        slot("backup", "Backup key"),
        slot("old", "Old key"),
      ]}
      credentials={native}
      onRevealed={() => {}}
    />,
  );
  expect(screen.getByText("Not used by requests yet.")).toBeVisible();
  expect(await within(row("API key")).findByText("Saved")).toBeVisible();
  expect(await within(row("Backup key")).findByText(BUSY)).toBeVisible();
  expect(await within(row("Old key")).findByText("Not set")).toBeVisible();
  expect(
    within(row("Backup key")).queryByRole("button", { name: /Set|Clear/ }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Clear Old key" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Clear API key" }));
  expect(native.clear).toHaveBeenCalledExactlyOnceWith({
    id: "example.keys",
    revision: "one",
    slot: "api",
  });
  await user.click(screen.getByRole("button", { name: "Set Old key" }));
  expect(native.open).toHaveBeenCalledExactlyOnceWith({
    id: "example.keys",
    revision: "one",
    slot: "old",
  });

  answers.backup = async () => "missing";
  await user.click(
    within(row("Backup key")).getByRole("button", { name: "Try again" }),
  );
  expect(await within(row("Backup key")).findByText("Not set")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Reset/ })).toBeNull();
});

it("offers Reset only for an unreadable credential, after confirming it covers this identity", async () => {
  const user = userEvent.setup();
  let state: "unreadable" | "missing" = "unreadable";
  const native = credentials(async () => state);
  render(
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[slot("api", "API key")]}
      credentials={native}
      onRevealed={() => {}}
    />,
  );
  expect(await screen.findByText("Can’t be read")).toBeVisible();
  expect(within(row("API key")).queryByRole("button")).toBeNull();

  await user.click(
    screen.getByRole("button", { name: "Reset saved credentials" }),
  );
  const dialog = screen.getByRole("alertdialog");
  expect(dialog).toHaveTextContent(
    "this identity’s saved plugin credentials across its profiles",
  );
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(native.reset).not.toHaveBeenCalled();

  state = "missing";
  await user.click(
    screen.getByRole("button", { name: "Reset saved credentials" }),
  );
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Reset",
    }),
  );
  expect(native.reset).toHaveBeenCalledOnce();
  expect(await screen.findByText("Not set")).toBeVisible();
});

it("keeps only the current plugin's answers and refreshes when Buzz regains focus", async () => {
  let late!: (state: "saved") => void;
  const native = credentials(({ revision }) =>
    revision === "one"
      ? new Promise((resolve) => {
          late = resolve;
        })
      : Promise.resolve("missing"),
  );
  const view = (revision: string) => (
    <PluginCredentials
      id="example.keys"
      revision={revision}
      slots={[slot("api", "API key")]}
      credentials={native}
      onRevealed={() => {}}
    />
  );
  const { rerender } = render(view("one"));
  rerender(view("two"));
  expect(await screen.findByText("Not set")).toBeVisible();
  await act(async () => late("saved"));
  expect(screen.getByText("Not set")).toBeVisible();

  native.status.mockClear();
  fireEvent.focus(window);
  expect(native.status).toHaveBeenCalledExactlyOnceWith({
    id: "example.keys",
    revision: "two",
    slot: "api",
  });
});

it("checks one credential at a time and folds repeated refreshes into one more pass", async () => {
  const pending: Array<{
    revision: string;
    slot: string;
    answer(state: "saved"): void;
  }> = [];
  const native = credentials(
    ({ revision, slot }) =>
      new Promise((answer) => {
        pending.push({ revision, slot, answer });
      }),
  );
  const slots = Array.from({ length: 16 }, (_, n) =>
    slot(`key${n}`, `Key ${n}`),
  );
  const view = (revision: string) => (
    <PluginCredentials
      id="example.keys"
      revision={revision}
      slots={slots}
      credentials={native}
      onRevealed={() => {}}
    />
  );
  const { rerender } = render(view("one"));
  const answerNext = async () => {
    expect(pending).toHaveLength(1);
    await act(async () => pending.shift()?.answer("saved"));
  };
  for (const n of slots.keys()) {
    if (n === 3) {
      for (let i = 0; i < 5; i++) fireEvent.focus(window);
    }
    await answerNext();
  }
  expect(screen.getAllByText("Saved")).toHaveLength(16);
  // The focus storm asked for one more pass, no more.
  for (const _ of slots) await answerNext();
  expect(pending).toHaveLength(0);
  expect(native.status).toHaveBeenCalledTimes(32);

  // Showing another plugin's revision stops the old pass dispatching.
  fireEvent.focus(window);
  expect(pending.map((p) => p.revision)).toEqual(["one"]);
  rerender(view("two"));
  await act(async () => pending.shift()?.answer("saved"));
  expect(pending.map((p) => [p.revision, p.slot])).toEqual([["two", "key0"]]);
  expect(screen.queryByText("Saved")).toBeNull();
});
