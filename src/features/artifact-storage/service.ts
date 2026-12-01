import { Service, type Context } from "@deepseek-ai/cordis";
import type {} from "../communities/service";
import { communityDestination } from "../communities/destination";
import { createArtifactStore, type ArtifactStore } from "./store";
import { startArtifactWorker } from "./worker";
import type {
  ArtifactCollection,
  ArtifactCollectionDefinition,
  ArtifactWorker,
  HostArtifactCollection,
} from "./types";

export type ArtifactStorage = {
  /** Captures the current identity and relay. Close the handle on scope changes. */
  open(definition: ArtifactCollectionDefinition): ArtifactCollection;
  /** Run one read worker for this plugin collection in the current relay session. */
  openWorker?<ToWorker = unknown, FromWorker = unknown>(
    collection: ArtifactCollection,
    options: Readonly<{
      /** A self-contained JavaScript module with a named start(context) export. */
      source: string;
      signal: AbortSignal;
    }>,
  ): ArtifactWorker<ToWorker, FromWorker>;
};
export type OpenArtifactCollection = Readonly<{
  viewer: string;
  relay: string;
  owner: string;
  definition: ArtifactCollectionDefinition;
  collection: HostArtifactCollection;
  signal: AbortSignal;
}>;
declare module "@deepseek-ai/cordis" {
  interface Context {
    artifactStorage: ArtifactStorage;
  }
}

export class ArtifactStorageService extends Service implements ArtifactStorage {
  private stores = new Map<string, ArtifactStore>();
  private opened = new Set<(entry: OpenArtifactCollection) => void>();
  private workerCollections = new WeakMap<
    ArtifactCollection,
    {
      owner: NonNullable<Context["pluginOwner"]>;
      collection: HostArtifactCollection;
      definition: Omit<ArtifactCollectionDefinition, "project">;
      signal: AbortSignal;
    }
  >();
  private workers = new Set<string>();
  constructor(ctx: Context) {
    super(ctx, "artifactStorage");
    ctx.effect(() => () => {
      for (const store of this.stores.values()) store.close();
      this.stores.clear();
      this.opened.clear();
    });
  }
  /** Host-only attachment point for the shared sync service. */
  onOpen(listener: (entry: OpenArtifactCollection) => void) {
    this.opened.add(listener);
    return () => {
      this.opened.delete(listener);
    };
  }
  openWorker<ToWorker, FromWorker>(
    collection: ArtifactCollection,
    options: { source: string; signal: AbortSignal },
  ): ArtifactWorker<ToWorker, FromWorker> {
    const binding = this.workerCollections.get(collection);
    if (!binding || binding.owner !== this.ctx.pluginOwner)
      throw new Error(
        "Artifact worker needs a collection owned by this plugin",
      );
    const signal = AbortSignal.any([binding.signal, options.signal]);
    signal.throwIfAborted();
    const relay = this.ctx.relay;
    const connection = relay.snapshot();
    const { scope } = binding.collection;
    const current = () => {
      const now = relay.snapshot();
      return (
        now.status === "ready" &&
        !now.cached &&
        now.session === connection.session &&
        now.generation === connection.generation &&
        now.viewer === scope.viewer &&
        now.origin === scope.relay
      );
    };
    const access = connection.session.artifacts.workerAccess;
    if (!current() || !access.active())
      throw new Error("Artifact worker needs the matching ready relay");
    const key = JSON.stringify([
      scope.partition,
      binding.owner.id,
      binding.definition.name,
    ]);
    if (this.workers.has(key))
      throw new Error("An artifact worker is already open for this collection");
    const worker = startArtifactWorker<ToWorker, FromWorker>({
      source: options.source,
      signal,
      owner: binding.owner.id,
      definition: binding.definition,
      scope,
      access,
      current,
      subscribeScope: (listener) => relay.subscribe(listener),
      subscribeChanges: (listener) =>
        binding.collection.subscribeChanges(listener),
      ready: () => binding.collection.refreshError(),
    });
    this.workers.add(key);
    worker.signal.addEventListener("abort", () => this.workers.delete(key), {
      once: true,
    });
    return worker;
  }
  open(definition: ArtifactCollectionDefinition): ArtifactCollection {
    const pluginOwner = this.ctx.pluginOwner;
    const owner = pluginOwner?.id;
    const capture = () => {
      const { viewer, selected } = this.ctx.communityReader.snapshot();
      return {
        viewer,
        origin: selected ? communityDestination(selected).url : undefined,
      };
    };
    const { viewer, origin } = capture();
    if (!owner || !viewer || !origin)
      throw new Error("Artifact storage needs a plugin, identity and relay");
    const scope = JSON.stringify([viewer, origin]);
    let store = this.stores.get(scope);
    if (!store) {
      store = createArtifactStore(viewer, origin);
      this.stores.set(scope, store);
    }
    const collection = store.collection(owner, definition);
    const controller = new AbortController();
    let unsubscribe: (() => void) | undefined;
    let removeEffect: (() => void) | undefined;
    const close = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      unsubscribe?.();
      collection.close();
      removeEffect?.();
    };
    const valid = () => {
      const now = capture();
      if (
        controller.signal.aborted ||
        now.viewer !== viewer ||
        now.origin !== origin
      )
        throw new Error("Artifact storage scope changed");
    };
    unsubscribe = this.ctx.communityReader.subscribe(() => {
      const now = capture();
      if (now.viewer !== viewer || now.origin !== origin) close();
    });
    const checked = async <T>(operation: Promise<T>) => {
      const result = await operation;
      valid();
      return result;
    };
    const facade: ArtifactCollection = {
      scope: collection.scope,
      refreshError() {
        valid();
        return checked(collection.refreshError());
      },
      get(id) {
        valid();
        return checked(collection.get(id));
      },
      page(query) {
        valid();
        return checked(collection.page(query));
      },
      pageMatching(query) {
        valid();
        return checked(collection.pageMatching(query));
      },
      subscribe(listener) {
        valid();
        return collection.subscribe(listener);
      },
      subscribeChanges(listener) {
        valid();
        return collection.subscribeChanges(listener);
      },
      preferences: {
        get(id) {
          valid();
          return checked(collection.preferences.get(id));
        },
        update(id, change) {
          valid();
          return collection.preferences.update(id, change);
        },
      },
      importBatch(batch) {
        valid();
        return collection.importBatch(batch);
      },
      imported(marker) {
        valid();
        return checked(collection.imported(marker));
      },
      close,
    };
    this.workerCollections.set(facade, {
      owner: pluginOwner,
      collection,
      definition: {
        name: definition.name,
        type: definition.type,
        version: definition.version,
      },
      signal: controller.signal,
    });
    removeEffect = this.ctx.effect(() => close);
    for (const listener of this.opened)
      listener({
        viewer,
        relay: origin,
        owner,
        definition,
        collection,
        signal: controller.signal,
      });
    return facade;
  }
}
