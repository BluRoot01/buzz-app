import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import {
  createDockDiagnosticsPublisher,
  type DockUnreadReport,
} from "./dock-diagnostics";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("updates the saved badge report after a transient failure without another unread change", async () => {
  const publish = createDockDiagnosticsPublisher();
  let saved: DockUnreadReport | undefined;
  vi.mocked(invoke).mockImplementation(async (_command, args) => {
    saved = (args as { report: DockUnreadReport }).report;
    return undefined as never;
  });

  publish({ status: "loading", total: 0, contributors: [] });
  await vi.waitFor(() => expect(saved?.status).toBe("loading"));

  vi.mocked(invoke).mockRejectedValueOnce(new Error("temporary write failure"));
  publish({ status: "inactive", total: 0, contributors: [] });
  await vi.waitFor(() => expect(saved?.status).toBe("inactive"));
});
