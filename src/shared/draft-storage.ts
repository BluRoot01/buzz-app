import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export type RetirementHistory = [number, ...string[]];
export type DraftRecord = {
  scope: string;
  key: string;
  revision: string | null;
  history?: RetirementHistory;
  importedDigest?: string;
};

export const revisionDigest = (revision: string) =>
  bytesToHex(sha256(utf8ToBytes(revision)));

const viewPrefix = "buzz-view.v1:";
const retirementPrefix = "buzz-ret.v1:";
const purgePrefix = "buzz-view-purge.v1:";
export const viewScopePurgeKey = (scope: string) =>
  `${purgePrefix}${JSON.stringify(scope)}`;

function legacyPurgeScope(key: string | null) {
  if (!key?.startsWith(purgePrefix)) return;
  try {
    const scope: unknown = JSON.parse(key.slice(purgePrefix.length));
    if (typeof scope === "string") return scope;
  } catch {
    // Ignore malformed storage keys.
  }
}

// The empty key holds the scope's purge token.
const purgeKey = "";
const draftChangeKey = "buzz-draft-change.v1";
const newMessageDraftKey =
  /^direct-message:draft:([0-9a-f]{64}(?:\.[0-9a-f]{64}){0,7})$/;

export const NEW_MESSAGE_DRAFT = "direct-message:new-draft";
export const NEW_MESSAGE_RECIPIENTS = "direct-message:recipients";
export const NEW_MESSAGE_DRAFT_FOR = "direct-message:draft-for";
export const NEW_MESSAGE_ADDRESSED_AT = "direct-message:addressed-at";
export const isDraftAddress = (key: string) =>
  key === NEW_MESSAGE_RECIPIENTS ||
  key === NEW_MESSAGE_DRAFT_FOR ||
  key === NEW_MESSAGE_ADDRESSED_AT;

export function newMessageDraftRecipients(key: string) {
  return newMessageDraftKey.exec(key)?.[1]?.split(".");
}

export function isStoredDraft(key: string) {
  if (isDraftAddress(key)) return true;
  if (key.endsWith(":files")) key = key.slice(0, -":files".length);
  return (
    /^draft:[^:]+(?::thread:[^:]+(?::subthread:[^:]+)?)?$/.test(key) ||
    key === NEW_MESSAGE_DRAFT ||
    newMessageDraftKey.test(key) ||
    /^solo(?::.*)?:new-draft$/.test(key)
  );
}

function legacyDrafts() {
  const records = new Map<string, DraftRecord>();
  const imported = new Map<string, string>();
  const get = (scope: string, key: string) => {
    const id = JSON.stringify([scope, key]);
    let record = records.get(id);
    if (!record) {
      record = { scope, key, revision: null };
      records.set(id, record);
    }
    return record;
  };
  for (let index = 0; index < localStorage.length; index++) {
    const entry = localStorage.key(index);
    const prefix = [viewPrefix, retirementPrefix, purgePrefix].find((prefix) =>
      entry?.startsWith(prefix),
    );
    if (!entry || !prefix) continue;
    const raw = localStorage.getItem(entry);
    if (raw === null) continue;
    let coordinate: unknown;
    try {
      coordinate = JSON.parse(entry.slice(prefix.length));
    } catch {
      continue;
    }
    if (prefix === purgePrefix && typeof coordinate === "string") {
      // Older windows still use this marker to fence their drafts.
      get(coordinate, purgeKey).revision = raw;
      continue;
    } else if (
      Array.isArray(coordinate) &&
      coordinate.length === 2 &&
      typeof coordinate[0] === "string" &&
      typeof coordinate[1] === "string" &&
      isStoredDraft(coordinate[1])
    ) {
      const record = get(coordinate[0], coordinate[1]);
      if (prefix === viewPrefix) {
        record.revision = raw;
        if (!isDraftAddress(record.key) && !record.key.endsWith(":files"))
          record.importedDigest = revisionDigest(raw);
      } else {
        try {
          const history: unknown = JSON.parse(raw);
          if (
            Array.isArray(history) &&
            Number.isSafeInteger(history[0]) &&
            history.slice(1).every((digest) => typeof digest === "string")
          )
            record.history = history as RetirementHistory;
        } catch {
          // A damaged history does not prevent migration of the draft.
        }
      }
    } else continue;
    imported.set(entry, raw);
  }
  return { records, imported };
}

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("buzz-drafts-v1", 1);
    let imported: Map<string, string> | undefined;
    request.onupgradeneeded = () => {
      const drafts = request.result.createObjectStore("drafts", {
        keyPath: ["scope", "key"],
      });
      drafts.createIndex("scope", "scope");
      try {
        const legacy = legacyDrafts();
        for (const record of legacy.records.values()) drafts.put(record);
        imported = legacy.imported;
      } catch (error) {
        request.transaction?.abort();
        reject(error);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      // Only drop the copy after the upgrade transaction commits. A later
      // legacy write has a different revision and is left alone.
      try {
        for (const [key, value] of imported ?? [])
          if (localStorage.getItem(key) === value) localStorage.removeItem(key);
      } catch {
        // Database existence records migration even if cleanup is unavailable.
      }
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
}

export function createDraftStorage(
  notify: (scope: string, key?: string) => void,
) {
  let database: Promise<IDBDatabase> | undefined;
  let ready: Promise<void> | undefined;
  const scopes = new Map<string, Map<string, DraftRecord>>();
  const channel =
    typeof BroadcastChannel === "undefined"
      ? undefined
      : new BroadcastChannel("buzz-drafts-v1");

  function apply(record: DraftRecord) {
    let scope = scopes.get(record.scope);
    if (!scope) {
      scope = new Map();
      scopes.set(record.scope, scope);
    }
    scope.set(record.key, record);
  }

  function discardConnection(connection: Promise<IDBDatabase>) {
    if (database === connection) database = undefined;
  }

  function transaction<T>(
    mode: IDBTransactionMode,
    run: (drafts: IDBObjectStore, done: (value: T) => void) => void,
  ) {
    if (!database) {
      const opening = openDatabase().then(
        (db) => {
          db.onclose = () => discardConnection(opening);
          db.onversionchange = () => {
            db.close();
            discardConnection(opening);
          };
          return db;
        },
        (error: unknown) => {
          discardConnection(opening);
          throw error;
        },
      );
      database = opening;
    }
    const connection = database;
    return connection.then(
      (db) =>
        new Promise<T>((resolve, reject) => {
          let tx: IDBTransaction;
          try {
            tx = db.transaction("drafts", mode, { durability: "strict" });
          } catch (error) {
            if (
              error instanceof DOMException &&
              error.name === "InvalidStateError"
            )
              discardConnection(connection);
            reject(error);
            return;
          }
          let result: T;
          tx.oncomplete = () => resolve(result);
          tx.onabort = () =>
            reject(tx.error ?? new Error("Draft transaction aborted"));
          run(tx.objectStore("drafts"), (value) => {
            result = value;
          });
        }),
    );
  }

  async function refresh(scope: string, key?: string) {
    if (key !== undefined) {
      const record = await transaction<DraftRecord | undefined>(
        "readonly",
        (drafts, done) => {
          const request = drafts.get([scope, key]);
          request.onsuccess = () => done(request.result);
        },
      );
      const previous = scopes.get(scope)?.get(key);
      if (record) apply(record);
      else scopes.get(scope)?.delete(key);
      if (
        (previous?.revision ?? null) === (record?.revision ?? null) &&
        previous?.history?.[0] === record?.history?.[0]
      )
        return;
    } else {
      const records = await transaction<DraftRecord[]>(
        "readonly",
        (drafts, done) => {
          const request = drafts.index("scope").getAll(scope);
          request.onsuccess = () => done(request.result);
        },
      );
      scopes.delete(scope);
      for (const record of records) apply(record);
    }
    notify(scope, key);
  }

  function observeChange(data: unknown) {
    if (
      Array.isArray(data) &&
      typeof data[0] === "string" &&
      (data[1] === undefined || data[1] === null || typeof data[1] === "string")
    )
      void refresh(data[0], data[1] ?? undefined).catch(() => {});
  }

  const readAll = () =>
    transaction<DraftRecord[]>("readonly", (drafts, done) => {
      const request = drafts.getAll();
      request.onsuccess = () => done(request.result);
    });

  if (channel) channel.onmessage = ({ data }) => observeChange(data);
  else {
    window.addEventListener("storage", (event) => {
      if (event.key !== draftChangeKey || event.newValue === null) return;
      try {
        if (event.storageArea === localStorage)
          observeChange(JSON.parse(event.newValue));
      } catch {
        // Storage can become unavailable while a window closes.
      }
    });
    // The fallback signal can fail at quota. A foreground window can still
    // catch up directly with IndexedDB, including drafts it has never seen.
    window.addEventListener("focus", () => {
      if (!ready) return;
      void readAll()
        .then((records) => {
          const affected = new Set(scopes.keys());
          scopes.clear();
          for (const record of records) {
            apply(record);
            affected.add(record.scope);
          }
          for (const scope of affected) notify(scope);
        })
        .catch(() => {});
    });
  }

  function signalChange(scope: string, key?: string) {
    if (channel) {
      channel.postMessage([scope, key]);
      return;
    }
    try {
      // Only the coordinate travels. Each receiver reads the committed IDB row.
      localStorage.setItem(
        draftChangeKey,
        JSON.stringify([scope, key, Math.random()]),
      );
      localStorage.removeItem(draftChangeKey);
    } catch {
      // IndexedDB already committed even when this notification cannot fit.
    }
  }

  function publish(records: readonly DraftRecord[]) {
    for (const record of records) apply(record);
    for (const { scope, key } of records) {
      notify(scope, key);
      signalChange(scope, key);
    }
  }

  async function purge(scope: string, token: string, fromLegacy = false) {
    const marker = { scope, key: purgeKey, revision: token };
    const erased = await transaction<boolean>("readwrite", (drafts, done) => {
      const current = drafts.get([scope, purgeKey]);
      current.onsuccess = () => {
        if (
          current.result?.revision === token ||
          (fromLegacy &&
            localStorage.getItem(viewScopePurgeKey(scope)) !== token)
        ) {
          done(false);
          return;
        }
        const request = drafts.index("scope").getAllKeys(scope);
        request.onsuccess = () => {
          for (const key of request.result) drafts.delete(key);
          drafts.put(marker);
          done(true);
        };
      };
    });
    if (!erased) {
      if (scopes.get(scope)?.get(purgeKey)?.revision !== token)
        await refresh(scope);
      return;
    }
    scopes.delete(scope);
    apply(marker);
    notify(scope);
    signalChange(scope);
  }

  window.addEventListener("storage", (event) => {
    const scope = legacyPurgeScope(event.key);
    if (scope === undefined || event.newValue === null || !ready) return;
    if (event.storageArea === localStorage)
      void purge(scope, event.newValue, true).catch(() => {});
  });

  async function restore(records: DraftRecord[]) {
    scopes.clear();
    for (const record of records) apply(record);
    const fences = new Map<string, string>();
    try {
      for (const key of Object.keys(localStorage)) {
        const scope = legacyPurgeScope(key);
        if (scope === undefined) continue;
        const token = localStorage.getItem(key);
        if (
          token !== null &&
          token !== scopes.get(scope)?.get(purgeKey)?.revision
        )
          fences.set(scope, token);
      }
    } catch {
      // IndexedDB is still readable when localStorage is unavailable.
    }
    // Reconcile purges that happened while this window was closed before
    // view-state replays any window-local recovery copies.
    await Promise.all(
      [...fences].map(([scope, token]) => purge(scope, token, true)),
    );
  }

  return {
    get ready() {
      ready ??= readAll()
        .then(restore)
        .catch((error: unknown) => {
          ready = undefined;
          throw error;
        });
      return ready;
    },
    record: (scope: string, key: string) => scopes.get(scope)?.get(key),
    entries: (scope: string) => scopes.get(scope)?.values() ?? [],
    purgeToken: (scope: string) =>
      scopes.get(scope)?.get(purgeKey)?.revision ?? null,
    refresh,
    async writeAddresses(
      scope: string,
      purge: string | null | undefined,
      records: readonly DraftRecord[],
      signal?: AbortSignal,
    ) {
      const saved = await transaction<boolean>("readwrite", (drafts, done) => {
        const token = drafts.get([scope, purgeKey]);
        token.onsuccess = () => {
          if (signal?.aborted || purge !== (token.result?.revision ?? null))
            return done(false);
          for (const record of records) drafts.put(record);
          done(true);
        };
      });
      if (saved) publish(records);
      return saved;
    },
    async move(
      scope: string,
      from: string,
      to: string,
      purge: string | null | undefined,
      empty: string,
      retire: (record: DraftRecord) => DraftRecord,
      addresses: readonly DraftRecord[],
      signal?: AbortSignal,
    ) {
      const keys = [from, `${from}:files`, to, `${to}:files`];
      const expected = keys.map(
        (key) => scopes.get(scope)?.get(key)?.revision ?? null,
      );
      const moved = await transaction<DraftRecord[] | undefined>(
        "readwrite",
        (drafts, done) => {
          const reads = keys.map((key) => drafts.get([scope, key]));
          const token = drafts.get([scope, purgeKey]);
          token.onsuccess = () => {
            const records: DraftRecord[] = reads.map(
              (read, index) =>
                read.result ?? { scope, key: keys[index], revision: null },
            );
            if (
              signal?.aborted ||
              purge !== (token.result?.revision ?? null) ||
              records.some(
                (record, index) => record.revision !== expected[index],
              )
            )
              return done(undefined);
            const [source, sourceFiles, target, targetFiles] = records;
            if (!source || !sourceFiles || !target || !targetFiles)
              return done(undefined);
            const updates = [
              retire(source),
              retire(sourceFiles),
              { ...target, revision: source.revision ?? empty },
              { ...targetFiles, revision: sourceFiles.revision },
              ...addresses,
            ];
            for (const record of updates) drafts.put(record);
            done(updates);
          };
        },
      );
      if (!moved) return false;
      publish(moved);
      return true;
    },
    async update<T>(
      scope: string,
      key: string,
      change: (
        record: DraftRecord,
        purgeToken: string | null,
      ) => {
        result: T;
        record?: DraftRecord | undefined;
      },
    ) {
      const next = await transaction<{
        record: DraftRecord;
        purge: DraftRecord | undefined;
        written: boolean;
        result: T;
      }>("readwrite", (drafts, done) => {
        const request = drafts.get([scope, key]);
        const token = drafts.get([scope, purgeKey]);
        token.onsuccess = () => {
          const current = (request.result as DraftRecord | undefined) ?? {
            scope,
            key,
            revision: null,
          };
          const purge: DraftRecord | undefined = token.result;
          const next = change(current, purge?.revision ?? null);
          if (next.record) drafts.put(next.record);
          done({
            record: next.record ?? current,
            purge,
            written: !!next.record,
            result: next.result,
          });
        };
      });
      const previous = scopes.get(scope)?.get(key);
      const previousPurge = scopes.get(scope)?.get(purgeKey)?.revision ?? null;
      apply(next.record);
      if (next.purge) apply(next.purge);
      if (previousPurge !== (next.purge?.revision ?? null)) notify(scope);
      else if (
        next.written ||
        (previous?.revision ?? null) !== next.record.revision ||
        previous?.history?.[0] !== next.record.history?.[0]
      ) {
        notify(scope, key);
      }
      if (next.written) signalChange(scope, key);
      return next.result;
    },
    async erase(
      scope: string,
      keys: readonly string[],
      remove: (record: DraftRecord) => DraftRecord,
    ) {
      const erased = await transaction<DraftRecord[]>(
        "readwrite",
        (drafts, done) => {
          const records: DraftRecord[] = [];
          for (const key of keys) {
            const request = drafts.get([scope, key]);
            request.onsuccess = () => {
              const record: DraftRecord | undefined = request.result;
              if (!record || record.revision === null) {
                const empty = record ?? { scope, key, revision: null };
                if (!record && isDraftAddress(key)) drafts.put(empty);
                records.push(empty);
                return;
              }
              const retired = remove(record);
              drafts.put(retired);
              records.push(retired);
            };
          }
          done(records);
        },
      );
      for (const record of erased) apply(record);
      for (const key of keys) {
        notify(scope, key);
        signalChange(scope, key);
      }
    },
    purge,
  };
}
