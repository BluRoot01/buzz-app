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

/** Keep one write in flight. An unchanged snapshot doesn't touch the disk. */
export function createDockDiagnosticsPublisher() {
  let latest = "";
  let writing = false;
  const flush = async () => {
    writing = true;
    let attempted: string;
    do {
      attempted = latest;
      try {
        await invoke("dock_diagnostics_save", {
          report: JSON.parse(attempted),
        });
      } catch (error) {
        console.warn("Could not save Dock badge diagnostics", error);
      }
    } while (latest !== attempted);
    writing = false;
  };
  return (report: DockUnreadReport) => {
    const serialized = JSON.stringify(report);
    if (serialized === latest) return;
    latest = serialized;
    if (!writing) void flush();
  };
}
