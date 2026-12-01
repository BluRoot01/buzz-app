import { byteSize } from "./budget";
import { createCacheDatabase } from "./cache-idb";
import { eventDto, newer, tag, type RelayEvent } from "./events";

const CHANNELS = "channels";
const MANIFEST = "manifest";
const OBSERVED = "observed";
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_AGE = 24 * 60 * 60 * 1000;
const REFRESH = 10 * 60 * 1000;

type SavedDiscovery = {
  savedAt: number;
  relayAuthor: string;
  events: unknown[];
};

export type LegacyRoster = {
  discovery?: SavedDiscovery;
  rosterEpoch?: string;
};

type Source = Pick<SavedDiscovery, "savedAt" | "relayAuthor">;
type Manifest = Source & {
  scope: string;
  epoch: string;
  bytes: number;
  count: number;
  checkedAt?: number;
};

type Version = Pick<RelayEvent, "id" | "created_at">;
export type ConfirmedRoster = {
  events: readonly RelayEvent[];
  observedAt: number;
};
export type RosterRemoval = { observedAt: number; version?: Version };
export type CompleteRoster = { ids: ReadonlySet<string>; startedAt: number };

type Channel = ConfirmedRoster & {
  scope: string;
  channelId: string;
  bytes: number;
};
type RemovalFence = { version?: Version; through?: number };
type Tombstone = Pick<Channel, "scope" | "channelId"> & {
  removed: RemovalFence;
};
type Row = Channel | Tombstone;

function fresh(savedAt: number, now: number) {
  return Number.isFinite(savedAt) && savedAt <= now && now - savedAt <= MAX_AGE;
}

function usable(saved: Manifest | undefined, now: number): saved is Manifest {
  return (
    !!saved &&
    fresh(saved.savedAt, now) &&
    Number.isSafeInteger(saved.bytes) &&
    saved.bytes >= 0 &&
    saved.bytes <= MAX_BYTES
  );
}

function legacyChannels(saved: SavedDiscovery) {
  const channels = new Map<string, RelayEvent[]>();
  if (!Array.isArray(saved.events) || byteSize(saved) > MAX_BYTES)
    return new Map<string, ConfirmedRoster>();
  for (const value of saved.events) {
    const event = value as RelayEvent;
    if (!Array.isArray(event?.tags)) continue;
    if (event.kind !== 9007 && event.pubkey !== saved.relayAuthor) continue;
    const coordinate = event.kind === 9007 ? "h" : "d";
    const id = event.tags.find(
      (entry) => Array.isArray(entry) && entry[0] === coordinate,
    )?.[1];
    if (typeof id !== "string" || !id) continue;
    const events = channels.get(id);
    if (event.kind === 39002) channels.set(id, [event]);
    else if (event.kind === 39000 || event.kind === 9007) events?.push(event);
  }
  // Restore still verifies every record before it can authorize a cache hit.
  return new Map(
    [...channels].map(([id, events]) => [
      id,
      { events, observedAt: saved.savedAt },
    ]),
  );
}

function mergeEvents(
  events: readonly RelayEvent[],
  old: Channel | undefined,
  relayAuthor: string,
) {
  if (!Array.isArray(old?.events)) return events;
  const byKind = new Map(events.map((event) => [event.kind, event]));
  for (const event of old.events as readonly RelayEvent[]) {
    if (!event) continue;
    const incoming = byKind.get(event.kind);
    if (incoming?.id === event.id) continue;
    if (!incoming || newer(incoming, event) === event) {
      try {
        const verified = eventDto(event);
        if (
          verified.kind === 9007
            ? tag(verified, "h") === old.channelId
            : (verified.kind === 39000 || verified.kind === 39002) &&
              verified.pubkey === relayAuthor &&
              tag(verified, "d") === old.channelId
        )
          byKind.set(event.kind, verified);
      } catch {
        // Invalid disk data cannot win against a verified live event.
      }
    }
  }
  return [...byKind.values()];
}

export function createChannelRosterPersistence(
  scope: string,
  legacy: {
    read(): Promise<LegacyRoster | undefined>;
    mark(previous: LegacyRoster | undefined, epoch: string): Promise<boolean>;
  },
) {
  const database = createCacheDatabase("buzz-channel-roster-v1", 2, (db) => {
    // The unreleased format has no per-record observation to use as a fence.
    for (const name of [CHANNELS, MANIFEST])
      if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
    const channels = db.createObjectStore(CHANNELS, {
      keyPath: ["scope", "channelId"],
    });
    // Omission can release the exact bytes without cloning any signed events.
    channels.createIndex(OBSERVED, [
      "scope",
      "observedAt",
      "channelId",
      "bytes",
    ]);
    db.createObjectStore(MANIFEST, { keyPath: "scope" });
  });
  // A scalar second key always sorts before an array second key.
  const range = (key: string) => IDBKeyRange.bound([key], [key, []]);
  type State = { epoch: string | undefined; manifest: Manifest | undefined };
  let state: State | undefined;
  type Baseline = { signature: string; observedAt: number; blocked?: boolean };
  let previous: Map<string, Baseline> | undefined;
  let tail = Promise.resolve();
  const signatures = (events: readonly RelayEvent[]) =>
    events.map((event) => event?.id).join();
  function enqueue<T>(work: () => Promise<T>) {
    const result = tail.then(work);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  // The legacy marker and the new records cannot share an IDB transaction.
  // Serialize reconciliation among new builds. The legacy compare in mark()
  // still detects an older build that clears or writes during migration.
  function reconcile<T>(work: () => Promise<T>) {
    return typeof navigator !== "undefined" && navigator.locks
      ? navigator.locks.request(`buzz-channel-roster:${scope}`, work)
      : work();
  }
  function readManifest() {
    return database.transact<Manifest | undefined>(
      "readonly",
      MANIFEST,
      (tx, done, then) => then(tx.objectStore(MANIFEST).get(scope), done),
    );
  }
  function erase() {
    return database.transact<void>("readwrite", [MANIFEST, CHANNELS], (tx) => {
      tx.objectStore(MANIFEST).delete(scope);
      tx.objectStore(CHANNELS).delete(range(scope));
    });
  }

  function commit(
    epoch: string,
    source: Source,
    changes: ReadonlyMap<string, ConfirmedRoster>,
    removals: ReadonlyMap<string, RosterRemoval>,
    expected?: Manifest,
    complete?: CompleteRoster,
    replace = false,
  ) {
    return database.transact<{
      manifest: Manifest;
      skipped: string[];
      blocked: string[];
    }>("readwrite", [MANIFEST, CHANNELS], (tx, done, then) => {
      const manifests = tx.objectStore(MANIFEST);
      const channels = tx.objectStore(CHANNELS);
      then(manifests.get(scope), (current: Manifest | undefined) => {
        if (
          !replace &&
          (current
            ? current.epoch !== epoch ||
              (expected && current.relayAuthor !== expected.relayAuthor)
            : expected)
        ) {
          tx.abort();
          return;
        }
        const reset = replace || current?.relayAuthor !== source.relayAuthor;
        if (reset && current) channels.delete(range(scope));
        let bytes = reset ? 0 : (current?.bytes ?? 0);
        let count = reset ? 0 : (current?.count ?? 0);
        const checkedAt = Math.max(
          (reset ? undefined : current?.checkedAt) ?? 0,
          complete?.startedAt ?? 0,
        );
        const growth: { row: Channel; delta: number; added: boolean }[] = [];
        const blocked: string[] = [];
        const finish = () => {
          // Deletions and shrinking rows release room before any growth.
          const skipped: string[] = [];
          for (const { row, delta, added } of growth.sort(
            (a, b) => Number(a.added) - Number(b.added),
          )) {
            if (bytes + delta > MAX_BYTES) {
              skipped.push(row.channelId);
              continue;
            }
            channels.put(row);
            bytes += delta;
            if (added) count++;
          }
          const next = {
            scope,
            ...source,
            savedAt: Math.max(
              source.savedAt,
              (reset ? undefined : current?.savedAt) ?? 0,
            ),
            epoch,
            bytes,
            count,
            checkedAt,
          };
          manifests.put(next);
          if (bytes > (current?.bytes ?? 0))
            then(manifests.getAll(), (rows: Manifest[]) => {
              let total = rows.reduce((sum, row) => sum + row.bytes, 0);
              for (const row of rows.sort((a, b) => a.savedAt - b.savedAt)) {
                if (total <= MAX_BYTES) break;
                if (row.scope === scope) continue;
                manifests.delete(row.scope);
                channels.delete(range(row.scope));
                total -= row.bytes;
              }
            });
          done({ manifest: next, skipped, blocked });
        };
        const setChannel = (channelId: string, existing: Row | undefined) => {
          let old = existing && "events" in existing ? existing : undefined;
          const prior =
            existing && "removed" in existing ? existing.removed : undefined;
          let removed = prior;
          const removal = removals.get(channelId);
          if (removal?.version) {
            const version = old?.events[0] ?? removed?.version;
            if (newer(version, removal.version) === removal.version) {
              const { id, created_at } = removal.version;
              removed = { ...removed, version: { id, created_at } };
            }
          }
          const through = Math.max(
            removal && !removal.version ? removal.observedAt : 0,
            complete && !complete.ids.has(channelId) ? complete.startedAt : 0,
          );
          if (
            through > (removed?.through ?? 0) &&
            (!old || old.observedAt < through)
          )
            removed = { ...removed, through };
          if (removed && removed !== prior) {
            channels.put({ scope, channelId, removed } satisfies Tombstone);
            if (old) {
              bytes -= old.bytes;
              count--;
              old = undefined;
            }
          }
          const incoming = changes.get(channelId);
          if (!incoming) return;
          const roster = incoming.events[0];
          if (
            !roster ||
            !fresh(incoming.observedAt, source.savedAt) ||
            // An older queued grant may not have been on disk when the scan ran.
            (!old && incoming.observedAt < checkedAt) ||
            (removed?.through !== undefined &&
              incoming.observedAt <= removed.through) ||
            (removed?.version && newer(removed.version, roster) !== roster)
          ) {
            blocked.push(channelId);
            return;
          }
          const events = mergeEvents(incoming.events, old, source.relayAuthor);
          const observedAt =
            events[0]?.id === roster.id
              ? Math.max(
                  incoming.observedAt,
                  old?.events[0]?.id === roster.id ? old.observedAt : 0,
                )
              : (old?.observedAt ?? incoming.observedAt);
          const data = { scope, channelId, events, observedAt };
          const row = { ...data, bytes: byteSize(data) };
          const delta = row.bytes - (old?.bytes ?? 0);
          if (delta > 0 || !old) growth.push({ row, delta, added: !old });
          else {
            channels.put(row);
            bytes += delta;
          }
        };
        const ids = new Set([...removals.keys(), ...changes.keys()]);
        const writeChanges = () => {
          if (reset) {
            for (const id of ids) setChannel(id, undefined);
            finish();
            return;
          }
          let pending = ids.size;
          if (!pending) finish();
          for (const id of ids)
            then(channels.get([scope, id]), (old: Row | undefined) => {
              setChannel(id, old);
              if (!--pending) finish();
            });
        };
        if (!complete || reset) {
          writeChanges();
          return;
        }
        // The shorter upper key excludes observations from the scan start on.
        // Use the disk's keys, including rows this window has never seen.
        const older = IDBKeyRange.bound([scope], [scope, complete.startedAt]);
        then(channels.index(OBSERVED).openKeyCursor(older), (cursor) => {
          if (!cursor) {
            writeChanges();
            return;
          }
          const [, , channelId, size] = cursor.key as [
            string,
            number,
            string,
            number,
          ];
          // A signed removal still needs the row's signed version for comparison.
          if (
            !complete.ids.has(channelId) &&
            !removals.get(channelId)?.version
          ) {
            channels.put({
              scope,
              channelId,
              removed: { through: complete.startedAt },
            } satisfies Tombstone);
            bytes -= size;
            count--;
          }
          cursor.continue();
        });
      });
    });
  }
  async function prepare(forWrite = false): Promise<State> {
    if (state && (!forWrite || state.epoch)) return state;
    state = await reconcile(async () => {
      const data = await legacy.read();
      const current = await readManifest();
      if (data?.discovery !== undefined) {
        const epoch = crypto.randomUUID();
        const saved = data.discovery;
        let manifest: Manifest | undefined;
        if (
          saved &&
          typeof saved.relayAuthor === "string" &&
          fresh(saved.savedAt, Date.now())
        ) {
          ({ manifest } = await commit(
            epoch,
            { relayAuthor: saved.relayAuthor, savedAt: saved.savedAt },
            legacyChannels(saved),
            new Map(),
            undefined,
            undefined,
            true,
          ));
        } else if (current) await erase();
        // A crash before this commit leaves the legacy snapshot authoritative.
        if (!(await legacy.mark(data, epoch)))
          throw new Error("Legacy roster changed during migration");
        return { epoch, manifest };
      }
      const epoch = data?.rosterEpoch;
      if (current && epoch && current.epoch === epoch)
        return { epoch, manifest: current };
      if (current) await erase();
      if (epoch || !forWrite) return { epoch, manifest: undefined };
      const next = crypto.randomUUID();
      if (!(await legacy.mark(data, next)))
        throw new Error("Legacy roster changed during initialization");
      return { epoch: next, manifest: undefined };
    });
    return state;
  }
  async function readChannels(epoch: string, relayAuthor: string, now: number) {
    return database.transact<Channel[] | undefined>(
      "readonly",
      [MANIFEST, CHANNELS],
      (tx, done, then) =>
        then(
          tx.objectStore(MANIFEST).get(scope),
          (saved: Manifest | undefined) => {
            if (saved?.epoch !== epoch || saved.relayAuthor !== relayAuthor)
              return;
            if (!usable(saved, now)) return;
            then(
              tx.objectStore(CHANNELS).index(OBSERVED).getAll(range(scope)),
              (rows: Channel[]) =>
                done(rows.filter((row) => fresh(row.observedAt, now))),
            );
          },
        ),
    );
  }
  return {
    author: () =>
      enqueue(async () => {
        const { manifest } = await prepare();
        return usable(manifest, Date.now()) ? manifest.relayAuthor : undefined;
      }),
    read: (relayAuthor: string, now: number) =>
      enqueue(async () => {
        // The author preflight may have run before an older build cleared or
        // replaced the legacy row. Check its marker again before using events.
        state = undefined;
        previous = undefined;
        const { epoch, manifest } = await prepare();
        if (
          !epoch ||
          !usable(manifest, now) ||
          manifest.relayAuthor !== relayAuthor
        )
          return;
        const rows = await readChannels(epoch, relayAuthor, now);
        if (!rows) return;
        previous = new Map(
          rows.map(({ channelId, events, observedAt }) => [
            channelId,
            { signature: signatures(events), observedAt },
          ]),
        );
        return rows.flatMap(({ events }) => events);
      }),
    forgetBaseline() {
      previous = undefined;
    },
    write: (
      source: Source,
      snapshot: ReadonlyMap<string, ConfirmedRoster>,
      removals: ReadonlyMap<string, RosterRemoval> = new Map(),
      complete?: CompleteRoster,
    ) =>
      enqueue(async () => {
        try {
          const { epoch, manifest } = await prepare(true);
          if (!epoch) throw new Error("Missing roster epoch");
          const next = new Map<string, Baseline>();
          const changes = new Map<string, ConfirmedRoster>();
          for (const [id, entry] of snapshot) {
            const signature = signatures(entry.events);
            const old = previous?.get(id);
            if (
              old?.signature === signature &&
              entry.observedAt - old.observedAt < (old.blocked ? 1 : REFRESH)
            ) {
              next.set(id, old);
              continue;
            }
            next.set(id, { signature, observedAt: entry.observedAt });
            changes.set(id, entry);
          }
          if (!changes.size && !removals.size && !complete && manifest) return;
          const saved = await commit(
            epoch,
            source,
            changes,
            removals,
            manifest,
            complete,
          );
          for (const id of saved.skipped) next.delete(id);
          for (const id of saved.blocked) {
            const entry = next.get(id);
            if (entry) entry.blocked = true;
          }
          previous = next;
          state = { epoch, manifest: saved.manifest };
        } catch (error) {
          state = undefined;
          previous = undefined;
          throw error;
        }
      }),
    clear: (clearLegacy: () => Promise<void>) =>
      enqueue(() =>
        reconcile(async () => {
          state = undefined;
          previous = undefined;
          try {
            await clearLegacy();
          } finally {
            await erase();
          }
        }),
      ),
    usage: async () => (await readManifest())?.bytes ?? 0,
    close: database.close,
  };
}
