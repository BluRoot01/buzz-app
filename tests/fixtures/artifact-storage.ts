import { Context } from "@deepseek-ai/cordis";
import { ArtifactStorageService } from "../../src/features/artifact-storage/service";
import { createArtifactStore } from "../../src/features/artifact-storage/store";
import type {
  ArtifactCollection,
  ArtifactCollectionDefinition,
  ArtifactWorker,
  HostArtifactCollection,
} from "../../src/features/artifact-storage/types";
const stores: ReturnType<typeof createArtifactStore>[] = [];
const definition: ArtifactCollectionDefinition = {
  name: "tasks",
  type: "test.task",
  version: 1,
  project({ record, preference }) {
    const data = record.current
      ? JSON.parse(record.current.content)
      : record.local;
    const prefs = preference as
      | { archived?: boolean; pinned?: boolean }
      | undefined;
    const value = prefs?.archived ?? data?.archived ?? false;
    return [
      { index: "archive", value: String(value), order: record.id },
      { index: "pin", value: String(prefs?.pinned ?? false), order: record.id },
    ];
  },
};

const workerSource = `
export function start({ artifacts, postMessage, subscribe }) {
  artifacts.subscribeChanges(async (change) => {
    if ("reset" in change) postMessage(change);
    else postMessage({ ...change, entries: await artifacts.getMany(change.ids) });
  });
  subscribe(async ({ method, argument }) => {
    try {
      const result = await artifacts[method](argument);
      postMessage({ result, inWorker: typeof document === "undefined" });
    } catch (error) {
      postMessage({ error: error.message });
    }
  });
}
`;

async function setupWorker() {
  const root = new Context();
  let viewer = "worker-viewer";
  let origin = "https://worker.test";
  let generation = 1;
  const granted = new Set(["allowed"]);
  const scopes = new Set<() => void>();
  const discovery = new Set<(ids: readonly string[]) => void>();
  const revocations = new Set<(ids: readonly string[]) => void>();
  const session = {
    artifacts: {
      workerAccess: {
        active: () => true,
        canRead: (id: string) => granted.has(id),
        subscribeRevocations(listener: (ids: readonly string[]) => void) {
          revocations.add(listener);
          return () => revocations.delete(listener);
        },
        subscribeDiscovery(listener: (ids: readonly string[]) => void) {
          discovery.add(listener);
          return () => discovery.delete(listener);
        },
      },
    },
  };
  function subscribe(listener: () => void) {
    scopes.add(listener);
    return () => scopes.delete(listener);
  }
  root.provide("relay", {
    snapshot: () => ({ viewer, origin, status: "ready", generation, session }),
    subscribe,
  });
  root.provide("communityReader", {
    snapshot: () => ({ viewer, selected: origin }),
    subscribe,
  });
  const storage = new ArtifactStorageService(root);
  let host!: HostArtifactCollection;
  storage.onOpen((entry) => {
    host = entry.collection;
  });
  const activation = root
    .extend({ pluginOwner: { id: "test.worker", revision: "one" } })
    .plugin({
      apply() {},
    });
  await activation.await();
  const plugin = activation.ctx;
  let collection = plugin.artifactStorage.open(definition);
  const refresh = await host.beginRefresh("test");
  const shared = [
    { id: "a", channelId: "denied" },
    { id: "b", channelId: "allowed" },
  ].map((record) => ({
    ...record,
    type: definition.type,
    revision: {
      id: `head-${record.id}`,
      content: JSON.stringify({ title: "Shared" }),
    },
  }));
  await host.applyBatch({
    source: "test",
    refresh,
    records: shared,
    availability: shared.map(({ id, revision }) => ({
      id,
      expectedRevision: revision.id,
      value: { state: "available" },
    })),
  });
  await collection.importBatch({
    records: [
      { id: "b", local: { title: "Saved" } },
      { id: "c", local: { title: "Local" } },
    ],
    preferences: [{ id: "b", value: { snapshot: { title: "Preferred" } } }],
  });
  let binding = new AbortController();
  const launch = (
    context = plugin,
    handle: ArtifactCollection = collection,
    source = workerSource,
  ) => {
    const storage = context.artifactStorage;
    if (!storage.openWorker) throw new Error("Artifact worker is unavailable");
    return storage.openWorker(handle, {
      source,
      signal: binding.signal,
    });
  };
  const receive = (worker: ArtifactWorker) =>
    new Promise((resolve, reject) => {
      worker.signal.throwIfAborted();
      const abort = () => {
        stop();
        reject(worker.signal.reason);
      };
      const stop = worker.subscribe((value) => {
        stop();
        worker.signal.removeEventListener("abort", abort);
        resolve(value);
      });
      worker.signal.addEventListener("abort", abort, { once: true });
    });
  return {
    launch,
    receive,
    ask(worker: ArtifactWorker, method: string, argument: unknown) {
      const response = receive(worker);
      worker.postMessage({ method, argument });
      return response;
    },
    otherPlugin() {
      const other = root.extend({
        pluginOwner: { id: "test.other", revision: "one" },
      });
      return launch(other);
    },
    grant(id: string) {
      granted.add(id);
      for (const listener of discovery) listener([id]);
    },
    revoke(id: string) {
      granted.delete(id);
      for (const listener of revocations) listener([id]);
    },
    pin() {
      return collection.preferences.update("b", () => ({ pinned: true }));
    },
    availability(state: "available" | "unavailable" | "deleted") {
      return host.applyBatch({
        source: "test",
        refresh,
        availability: [
          {
            id: "b",
            expectedRevision: "head-b",
            value: {
              state,
              ...(state !== "available" && { reason: "Protected" }),
            },
          },
        ],
      });
    },
    endBinding() {
      binding.abort();
      binding = new AbortController();
    },
    switchScope(nextViewer: string, nextOrigin: string) {
      viewer = nextViewer;
      origin = nextOrigin;
      generation++;
      for (const listener of scopes) listener();
      collection = plugin.artifactStorage.open(definition);
    },
    stopPlugin: () => activation.dispose(),
  };
}

const api = {
  setupWorker,
  open(
    viewer = "viewer",
    relay = "relay",
    owner = "test",
    overrides: Partial<ArtifactCollectionDefinition> = {},
  ) {
    const store = createArtifactStore(viewer, relay);
    stores.push(store);
    return store.collection(owner, { ...definition, ...overrides });
  },
  close() {
    for (const store of stores) store.close();
  },
};
declare global {
  interface Window {
    artifactTest: typeof api;
    collection: HostArtifactCollection;
    change: Promise<unknown>;
  }
}
window.artifactTest = api;
