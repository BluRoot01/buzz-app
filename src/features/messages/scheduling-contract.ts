import type { ComponentType } from "react";
import type { OpenTarget } from "../navigation/targets";

/** The result of submitting a draft through the host's scheduling command. */
export type ScheduledSubmitResult =
  | { status: "accepted"; draft: "retired" | "newer-kept" | "recovery-needed" }
  | { status: "blocked"; reason?: string }
  | { status: "inactive" };

/** A verified schedule and the exact relay revision the user saw. */
export type ScheduledQueueRef = Readonly<{ id: string; revision: string }>;
type ConversationTarget = Extract<OpenTarget, { kind: "conversation" }>;

/** Display facts for a scheduled, delivered, or failed message. */
export type ScheduledQueueRow = Readonly<
  ScheduledQueueRef & {
    sendAt: number;
    status: "scheduled" | "sent" | "failed";
    content: string;
    destinationName: string;
    thread: boolean;
    error?: string;
    openTarget?: ConversationTarget;
  }
>;

/** A saved scheduling operation that can be recovered on this device. */
export type ScheduledRecovery = Readonly<{
  /** Opaque, valid only for this queue and the current saved operation. */
  handle: string;
  id: string;
  state:
    | "move-unconfirmed"
    | "move-needs-space"
    | "move-superseded"
    | "write-unconfirmed"
    | "write-refused";
  content: string;
  openTarget?: ConversationTarget;
}>;

/** Mount one editor per row revision. Changing sendAt keeps its text. */
export type ScheduledEditorProps = Readonly<{
  item: ScheduledQueueRef;
  sendAt?: number;
  onNeedsTime(): void;
  onSaved(): void;
  onError(message: string): void;
  onBusyChange(busy: boolean): void;
}>;

/** Queue and verified editor scoped to this plugin activation and relay session. */
export type SchedulingQueue = Readonly<{
  list(signal: AbortSignal): Promise<readonly ScheduledQueueRow[]>;
  subscribe(listener: () => void): () => void;
  reschedule(
    item: ScheduledQueueRef,
    sendAt: number,
    signal: AbortSignal,
  ): Promise<void>;
  cancel(item: ScheduledQueueRef, signal: AbortSignal): Promise<void>;
  moveToDraft(item: ScheduledQueueRef, signal: AbortSignal): Promise<void>;
  Editor: ComponentType<ScheduledEditorProps>;
  recovery(): readonly ScheduledRecovery[];
  subscribeRecovery(listener: () => void): () => void;
  retryRecovery(handle: string, signal: AbortSignal): Promise<void>;
  dismissRecovery(handle: string): Promise<void>;
  recoverOne(signal: AbortSignal): Promise<"move" | "write" | undefined>;
}>;
