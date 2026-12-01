import { artifactChangeBuffer } from "./store";
import type { ArtifactCollectionChange, ArtifactWorker } from "./types";
import {
  type ArtifactWorkerAccess,
  type FromArtifactWorker,
  type ToArtifactWorker,
  type WorkerCollection,
  WORKER_READ_LIMIT,
} from "./worker-protocol";

type WorkerOptions = WorkerCollection &
  Readonly<{
    source: string;
    signal: AbortSignal;
    access: ArtifactWorkerAccess;
    current(): boolean;
    subscribeScope(listener: () => void): () => void;
    subscribeChanges(
      listener: (change: ArtifactCollectionChange) => void,
    ): () => void;
    ready(): Promise<unknown>;
  }>;

export function startArtifactWorker<ToWorker, FromWorker>({
  source,
  scope,
  owner,
  definition,
  signal,
  access,
  current,
  subscribeScope,
  subscribeChanges,
  ready,
}: WorkerOptions): ArtifactWorker<ToWorker, FromWorker> {
  signal.throwIfAborted();
  if (!source.trim()) throw new Error("Artifact worker source is empty");
  const worker = new Worker(
    new URL("./artifact-reader.worker.ts", import.meta.url),
    {
      type: "module",
    },
  );
  const controller = new AbortController();
  const cleanup: (() => void)[] = [];
  const listeners = new Set<(value: FromWorker) => void>();
  const delivered = new Set<string>();
  const withheld = new Set<string>();
  const changes = artifactChangeBuffer();
  let listening = false;
  let delivering = false;
  let module: string | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  const releaseModule = () => {
    clearTimeout(startupTimer);
    if (module) URL.revokeObjectURL(module);
    module = undefined;
  };
  const close = (reason = new Error("Artifact worker closed")) => {
    if (controller.signal.aborted) return;
    worker.terminate();
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    releaseModule();
    for (const stop of cleanup.splice(0)) stop();
    delivered.clear();
    withheld.clear();
    changes.take();
    listeners.clear();
    controller.abort(reason);
  };
  const checked = () => {
    if (
      !controller.signal.aborted &&
      (signal.aborted || !current() || !access.active())
    )
      close(new Error("Artifact worker scope changed"));
    return !controller.signal.aborted;
  };
  const send = (message: ToArtifactWorker) => worker.postMessage(message);
  const flushChanges = () => {
    if (!listening || delivering || !checked()) return;
    const hint = changes.take();
    if (!hint) return;
    delivering = true;
    send({ kind: "change", change: hint });
  };
  const change = (hint: ArtifactCollectionChange) => {
    if (!checked()) return;
    changes.add(hint);
    flushChanges();
  };
  const expireAccess = (ids?: readonly string[]) => {
    if (!checked()) return;
    for (const id of ids ?? delivered) {
      if (delivered.has(id) && !access.canRead(id)) {
        close(new Error("Artifact worker access changed"));
        return;
      }
    }
  };
  worker.onmessage = ({ data }: MessageEvent<FromArtifactWorker>) => {
    if (!checked()) return;
    switch (data?.kind) {
      case "ready":
        releaseModule();
        listening = true;
        flushChanges();
        break;
      case "change-delivered":
        delivering = false;
        flushChanges();
        break;
      case "failed":
        close(new Error(data.error));
        break;
      case "access": {
        if (
          !Number.isSafeInteger(data.request) ||
          !Array.isArray(data.channels) ||
          data.channels.length > WORKER_READ_LIMIT ||
          data.channels.some((id) => typeof id !== "string" || !id)
        ) {
          close(new Error("Invalid artifact worker access request"));
          return;
        }
        const allowed: string[] = [];
        for (const id of data.channels) {
          if (access.canRead(id)) {
            delivered.add(id);
            withheld.delete(id);
            allowed.push(id);
          } else {
            withheld.add(id);
          }
        }
        send({ kind: "access", request: data.request, allowed });
        break;
      }
      case "message":
        for (const listener of listeners) {
          if (!checked()) break;
          listener(data.value as FromWorker);
        }
        break;
      default:
        close(new Error("Invalid artifact worker response"));
    }
  };
  worker.onerror = () => close(new Error("Artifact worker failed"));
  worker.onmessageerror = () =>
    close(new Error("Artifact worker delivery failed"));
  try {
    const abort = () => close(new Error("Artifact worker scope changed"));
    signal.addEventListener("abort", abort, { once: true });
    cleanup.push(() => signal.removeEventListener("abort", abort));
    cleanup.push(subscribeScope(checked));
    cleanup.push(access.subscribeRevocations(expireAccess));
    cleanup.push(
      access.subscribeDiscovery((ids) => {
        if (!checked() || !withheld.size) return;
        let gained = false;
        for (const id of ids) {
          if (withheld.has(id) && access.canRead(id)) {
            withheld.delete(id);
            gained = true;
          }
        }
        if (gained) change({ reset: true });
      }),
    );
    cleanup.push(subscribeChanges(change));
    void ready()
      .then(() => {
        if (!checked()) return;
        module = URL.createObjectURL(
          new Blob([source], { type: "text/javascript" }),
        );
        startupTimer = setTimeout(
          () => close(new Error("Artifact worker start timed out")),
          10_000,
        );
        send({
          kind: "start",
          module,
          collection: { scope, owner, definition },
        });
      })
      .catch((error: unknown) => close(new Error(String(error))));
  } catch (error) {
    close(new Error(String(error)));
    throw error;
  }
  return {
    signal: controller.signal,
    close: () => close(),
    postMessage(value) {
      checked();
      controller.signal.throwIfAborted();
      send({ kind: "message", value });
    },
    subscribe(listener) {
      controller.signal.throwIfAborted();
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
