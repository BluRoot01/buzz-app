import type { JsonValue } from "../navigation/targets";
import type { RelayEvent } from "../relay/events";

export type ArtifactRevision = Readonly<{
  id: string;
  content: string;
  event?: RelayEvent;
}>;
export type ArtifactAvailability = Readonly<{
  state: "unknown" | "available" | "unavailable" | "deleted";
  reason?: string;
}>;
export type SavedArtifact = Readonly<{
  id: string;
  channelId?: string;
  type?: string;
  current?: ArtifactRevision;
  /** Cached content does not establish current access. */
  availability: ArtifactAvailability;
  /** A plugin-owned snapshot, without shared revision proof. */
  local?: JsonValue;
}>;
export type ArtifactEntry = Readonly<{
  record: SavedArtifact;
  preference?: JsonValue;
}>;
export type ArtifactIndex = Readonly<{
  index: string;
  value: string;
  order: string;
}>;
export type ArtifactCollectionDefinition = Readonly<{
  name: string;
  /** The shared artifact type admitted by this collection. */
  type: string;
  /** Increase when the projection changes. Saved rows are reindexed atomically. */
  version: number;
  project(entry: ArtifactEntry): readonly ArtifactIndex[];
}>;
export type ArtifactPageQuery = Readonly<{
  index: string;
  value: string;
  limit?: number;
  after?: Readonly<{ order: string; id: string }>;
}>;
export type ArtifactMatchingPageQuery = ArtifactPageQuery &
  Readonly<{
    membership: Readonly<{ index: string; value: string }>;
  }>;
export type ArtifactPage = Readonly<{
  entries: readonly ArtifactEntry[];
  next?: Readonly<{ order: string; id: string }>;
}>;
export type ArtifactWorkerPageQuery = Omit<ArtifactPageQuery, "after"> &
  Readonly<{ after?: string }>;
export type ArtifactWorkerPage = Readonly<{
  entries: readonly ArtifactEntry[];
  /** An opaque cursor for the same index and value, in this worker only. */
  next?: string;
}>;
export type ArtifactWorker<
  ToWorker = unknown,
  FromWorker = unknown,
> = Readonly<{
  postMessage(message: ToWorker): void;
  subscribe(listener: (message: FromWorker) => void): () => void;
  /** Aborts on close, load failure or loss of the binding or its access. */
  signal: AbortSignal;
  close(): void;
}>;
export type ArtifactWorkerContext<
  FromHost = unknown,
  ToHost = unknown,
> = Readonly<{
  artifacts: Readonly<{
    scope: ArtifactCollection["scope"];
    /** At most 100 rows. Unavailable or deleted rows contain only ID and state.
     * A filtered page can be empty and still have a cursor. */
    page(query: ArtifactWorkerPageQuery): Promise<ArtifactWorkerPage>;
    /** At most 100 IDs, with the same redaction as page.
     * Missing entries and denied available entries are undefined in place. */
    getMany(
      ids: readonly string[],
    ): Promise<readonly (ArtifactEntry | undefined)[]>;
    /** Subscribe before reading. On reset, discard the resulting view and scan again. */
    subscribeChanges(
      listener: (change: ArtifactCollectionChange) => void,
    ): () => void;
  }>;
  postMessage(message: ToHost): void;
  subscribe(listener: (message: FromHost) => void): () => void;
}>;
/** Attach handlers before returning. The host queues input until startup settles. */
export type ArtifactWorkerStart<FromHost = unknown, ToHost = unknown> = (
  context: ArtifactWorkerContext<FromHost, ToHost>,
) => void | Promise<void>;
export type ArtifactImport = Readonly<{
  records?: readonly Readonly<{ id: string; local: JsonValue }>[];
  preferences?: readonly Readonly<{ id: string; value: JsonValue }>[];
  /** The final batch and this marker commit together. */
  marker?: string;
}>;
export type ArtifactCollectionChange =
  | Readonly<{ ids: readonly string[] }>
  | Readonly<{ reset: true }>;
export type ArtifactCollection = {
  readonly scope: Readonly<{
    viewer: string;
    relay: string;
    partition: string;
  }>;
  get(id: string): Promise<ArtifactEntry | undefined>;
  refreshError(): Promise<string | null>;
  page(query: ArtifactPageQuery): Promise<ArtifactPage>;
  /**
   * Page the ordering index after matching record IDs in the exact membership
   * index and value. Order and cursors follow page(). Optional on older hosts.
   */
  pageMatching?(query: ArtifactMatchingPageQuery): Promise<ArtifactPage>;
  /** Subscribe before the first read. Each notification requires a fresh read. */
  subscribe(listener: () => void): () => void;
  /**
   * Post-commit local invalidation hints, without content or access authority.
   * Subscribe before scanning; buffer IDs during the scan, then re-read with get.
   * Reset discards the scan/index. Rebuild after reopening or any delivery gap.
   * Optional on older hosts.
   */
  subscribeChanges?(
    listener: (change: ArtifactCollectionChange) => void,
  ): () => void;
  preferences: {
    get(id: string): Promise<JsonValue | undefined>;
    update(
      id: string,
      change: (current: JsonValue | undefined) => JsonValue,
    ): Promise<void>;
  };
  /** Inserts absent refreshs and preferences. Retries preserve later edits. */
  importBatch(batch: ArtifactImport): Promise<void>;
  imported(marker: string): Promise<boolean>;
  close(): void;
};
export type ReceivedArtifact = Readonly<{
  id: string;
  channelId: string;
  type: string;
  revision: ArtifactRevision;
}>;
export type ArtifactRefresh = Readonly<{
  source: string;
  generation: string;
}>;
export type ArtifactBatch = Readonly<{
  /** Exact authoritative query scope, defined by the sync owner. */
  source: string;
  refresh: ArtifactRefresh;
  records?: readonly ReceivedArtifact[];
  availability?: readonly Readonly<{
    id: string;
    /** The current ID observed locally, regardless of missed relay revisions. */
    expectedRevision: string | null;
    value: ArtifactAvailability;
  }>[];
}>;
/** Host-only writes. Plugins submit shared changes through the delivery service. */
export type HostArtifactCollection = ArtifactCollection & {
  pageMatching: NonNullable<ArtifactCollection["pageMatching"]>;
  subscribeChanges: NonNullable<ArtifactCollection["subscribeChanges"]>;
  applyBatch(batch: ArtifactBatch, signal?: AbortSignal): Promise<void>;
  checkpoint(): Promise<string | null>;
  knownIds(query: {
    after?: string;
    limit?: number;
    channelId?: string;
  }): Promise<{ ids: readonly string[]; next?: string }>;

  setRefreshError(
    refresh: ArtifactRefresh,
    message: string,
    signal?: AbortSignal,
  ): Promise<void>;
  beginRefresh(source: string): Promise<ArtifactRefresh>;
  /** Commit progress after all pages succeed. Unseen records stay unchanged. */
  completeRefresh(
    refresh: ArtifactRefresh,
    checkpoint: { expected: string | null; next: string },
    signal?: AbortSignal,
  ): Promise<void>;
};
