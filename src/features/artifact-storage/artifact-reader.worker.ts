import { openArtifactReader } from "./store";
import type {
  ArtifactCollectionChange,
  ArtifactEntry,
  ArtifactPage,
  ArtifactWorkerPageQuery,
  ArtifactWorkerStart,
} from "./types";
import {
  type FromArtifactWorker,
  type ToArtifactWorker,
  WORKER_READ_LIMIT,
  WORKER_START_QUEUE_LIMIT,
} from "./worker-protocol";

const send = (message: FromArtifactWorker) => self.postMessage(message);
const fail = (error: unknown) => send({ kind: "failed", error: String(error) });
const messages = new Set<(value: unknown) => void>();
const changes = new Set<(change: ArtifactCollectionChange) => void>();
const pendingMessages: unknown[] = [];
const requests = new Map<number, (allowed: readonly string[]) => void>();
let nextRequest = 0;
let started = false;
let loading = false;

async function readable(entries: readonly (ArtifactEntry | undefined)[]) {
  const channels = [
    ...new Set(
      entries.flatMap((entry) =>
        entry?.record.channelId &&
        entry.record.availability.state === "available"
          ? [entry.record.channelId]
          : [],
      ),
    ),
  ];
  const allowed = new Set(
    channels.length
      ? await new Promise<readonly string[]>((resolve) => {
          const request = ++nextRequest;
          requests.set(request, resolve);
          send({ kind: "access", request, channels });
        })
      : [],
  );
  return entries.map((entry) => {
    const record = entry?.record;
    if (!record) return undefined;
    const { state } = record.availability;
    if (state === "unavailable" || state === "deleted")
      return { record: { id: record.id, availability: { state } } };
    if (record.channelId === undefined && record.current === undefined)
      return entry;
    if (
      record.channelId &&
      state === "available" &&
      allowed.has(record.channelId)
    )
      return entry;
    return undefined;
  });
}

async function start({
  module,
  collection,
}: Extract<ToArtifactWorker, { kind: "start" }>) {
  if (loading) throw new Error("Artifact worker already started");
  loading = true;
  const reader = openArtifactReader(
    collection.scope,
    collection.owner,
    collection.definition,
  );
  const plugin = (await import(/* @vite-ignore */ module)) as {
    start?: ArtifactWorkerStart;
  };
  if (typeof plugin.start !== "function")
    throw new Error("Artifact worker module must export start(context)");
  const cursors = new Map<
    string,
    {
      index: string;
      value: string;
      after: NonNullable<ArtifactPage["next"]>;
    }
  >();
  let nextCursor = 0;
  const startup = plugin.start({
    artifacts: {
      scope: Object.freeze(collection.scope),
      async page(query: ArtifactWorkerPageQuery) {
        const { index, value, limit = WORKER_READ_LIMIT } = query;
        if (!index || typeof index !== "string" || typeof value !== "string")
          throw new Error("Invalid artifact worker page query");
        if (
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > WORKER_READ_LIMIT
        )
          throw new Error("Artifact worker page limit must be 1 to 100");
        const cursor =
          query.after === undefined ? undefined : cursors.get(query.after);
        if (
          query.after !== undefined &&
          (cursor?.index !== index || cursor.value !== value)
        )
          throw new Error("Invalid or expired artifact worker cursor");
        const result = await reader.page({
          index,
          value,
          limit,
          ...(cursor && { after: cursor.after }),
        });
        const entries = (await readable(result.entries)).filter(
          (entry) => entry !== undefined,
        );
        if (!result.next) return { entries };
        const next = String(++nextCursor);
        if (cursors.size === 128) {
          const oldest = cursors.keys().next();
          if (!oldest.done) cursors.delete(oldest.value);
        }
        cursors.set(next, { index, value, after: result.next });
        return { entries, next };
      },
      async getMany(ids) {
        if (
          !Array.isArray(ids) ||
          ids.length > WORKER_READ_LIMIT ||
          ids.some((id) => typeof id !== "string" || !id)
        )
          throw new Error("Artifact worker getMany needs at most 100 IDs");
        return readable(await reader.getMany(ids));
      },
      subscribeChanges(listener) {
        changes.add(listener);
        return () => changes.delete(listener);
      },
    },
    postMessage: (value) => send({ kind: "message", value }),
    subscribe(listener) {
      messages.add(listener);
      return () => messages.delete(listener);
    },
  });
  started = true;
  send({ kind: "ready" });
  void Promise.resolve(startup).catch(fail);
  for (const value of pendingMessages.splice(0))
    for (const listener of messages) listener(value);
}

self.onmessage = ({ data }: MessageEvent<ToArtifactWorker>) => {
  switch (data.kind) {
    case "start":
      void start(data).catch(fail);
      break;
    case "change":
      for (const listener of changes) listener(data.change);
      send({ kind: "change-delivered" });
      break;
    case "access": {
      const resolve = requests.get(data.request);
      requests.delete(data.request);
      resolve?.(data.allowed);
      break;
    }
    case "message":
      if (started) {
        for (const listener of messages) listener(data.value);
      } else if (pendingMessages.length < WORKER_START_QUEUE_LIMIT) {
        pendingMessages.push(data.value);
      } else {
        fail(new Error("Artifact worker startup queue is full"));
      }
  }
};
self.onmessageerror = () => fail(new Error("Artifact worker delivery failed"));
self.addEventListener("unhandledrejection", (event) => fail(event.reason));
