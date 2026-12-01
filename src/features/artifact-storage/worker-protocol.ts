import type {
  ArtifactCollection,
  ArtifactCollectionChange,
  ArtifactCollectionDefinition,
} from "./types";

export const WORKER_READ_LIMIT = 100;
export const WORKER_START_QUEUE_LIMIT = 100;

export type WorkerCollection = Readonly<{
  scope: ArtifactCollection["scope"];
  owner: string;
  definition: Omit<ArtifactCollectionDefinition, "project">;
}>;

export type ToArtifactWorker =
  | { kind: "start"; module: string; collection: WorkerCollection }
  | { kind: "change"; change: ArtifactCollectionChange }
  | { kind: "access"; request: number; allowed: readonly string[] }
  | { kind: "message"; value: unknown };

export type FromArtifactWorker =
  | { kind: "ready" }
  | { kind: "change-delivered" }
  | { kind: "failed"; error: string }
  | { kind: "access"; request: number; channels: readonly string[] }
  | { kind: "message"; value: unknown };

export type ArtifactWorkerAccess = {
  active(): boolean;
  canRead(id: string): boolean;
  subscribeRevocations(listener: (ids?: readonly string[]) => void): () => void;
  subscribeDiscovery(listener: (ids: readonly string[]) => void): () => void;
};
