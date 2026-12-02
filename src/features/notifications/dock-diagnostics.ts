import { invoke } from "@tauri-apps/api/core";

export type DockUnreadReport = Readonly<{
  status: "inactive" | "loading" | "ready";
  total: number;
  contributors: readonly Readonly<{
    channelId: string;
    muted: boolean;
    unread: number | null;
    attention: number | null;
    threadCount: number;
    markedCount: number;
    manual: "none" | "local-only" | "remote";
  }>[];
}>;

/** Keep one write in flight and skip snapshots already saved. */
export function createDockDiagnosticsPublisher() {
  let latest = "";
  let saved = "";
  let writing = false;
  const flush = async () => {
    writing = true;
    let failed: string | undefined;
    while (latest !== saved) {
      const attempted = latest;
      try {
        await invoke("dock_diagnostics_save", {
          report: JSON.parse(attempted),
        });
        saved = attempted;
        failed = undefined;
      } catch (error) {
        if (failed === attempted && latest === attempted) {
          console.warn("Could not save Dock badge diagnostics", error);
          break;
        }
        failed = attempted;
        if (latest === attempted) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    }
    writing = false;
  };
  return (report: DockUnreadReport) => {
    latest = JSON.stringify(report);
    if (!writing && latest !== saved) void flush();
  };
}
