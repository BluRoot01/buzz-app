import { afterEach, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import { createThreadView } from "./threads";
import { ReadError } from "./errors";
import type { ReadFilter, RelayEvent } from "./events";
import type { LiveCallbacks } from "./live";
import {
  bounds,
  flush,
  keypair,
  message,
  roster,
  scriptedTransport,
  signed,
  threadWindowBounds,
} from "./testing";

const scope = "https://relay.example";
const channel = "11111111-1111-4111-8111-111111111111";
const relay = keypair(),
  viewer = keypair(),
  alice = keypair();
const by = { relay, scope, viewer: viewer.pubkey };
const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});
const root = message(alice, channel, "Old root", 1);
const reply = message(alice, channel, "Selected reply", 10000, [
  ["e", root.id, "", "reply"],
]);
const aux = (kind: number, target: RelayEvent, content = "", time = 10001) =>
  signed(alice, { kind, content, created_at: time, tags: [["e", target.id]] });
function setup(id = reply.id, subthread = false) {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey, { scope });
  let traffic!: LiveCallbacks;
  const owner = createRelaySession({
    ...wire.transport,
    subscribe(callbacks) {
      traffic = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  owners.push(owner);
  return {
    ...wire,
    ...owner,
    traffic,
    view: owner.session.thread(channel, id, { exact: true, subthread }),
  };
}
type Wire = Pick<ReturnType<typeof setup>, "pending" | "next">;
/** The next read, once the view sends it. The reader checks a thread window's
 * signed bounds asynchronously, so the read after one starts later than a
 * turn of the event loop. */
async function sent(h: Wire) {
  await vi.waitFor(() => expect(h.pending).not.toHaveLength(0), {
    interval: 1,
  });
  return h.next();
}
/** The relay's answer to a thread window read: `rows` and its signed bounds.
 * `more` is the last row the relay scanned when older replies remain. */
async function windowPage(
  read: ReturnType<Wire["next"]>,
  rows: readonly RelayEvent[] = [],
  more?: RelayEvent,
) {
  const [filter] = read.filters;
  if (!filter?.thread_window) throw new Error("Expected a thread window read");
  return [
    ...rows,
    await threadWindowBounds(
      by,
      filter,
      more ? { created_at: more.created_at, id: more.id } : null,
    ),
  ];
}
/** Answer a thread read: the root, then its window. An exact view sends both
 * at once, and any other the window once the root is admitted. */
async function respondThread(
  h: Wire,
  rows: readonly RelayEvent[] = [],
  more?: RelayEvent,
) {
  (await sent(h)).respond([root]);
  const read = await sent(h);
  read.respond(await windowPage(read, rows, more));
  return read.filters[0];
}
async function targetRead(
  h: ReturnType<typeof setup>,
  target = reply,
  overlays: RelayEvent[] = [],
  selection?: Parameters<typeof h.view.refresh>[0],
) {
  const loading = h.view.refresh(selection);
  // After a failed read the reader starts the next one only once it has
  // yielded to the host.
  (await sent(h)).respond([target]);
  await flush();
  h.next().respond(overlays);
  await flush();
  if (overlays.length) {
    h.next().respond([]);
    await flush();
  }
  return { loading };
}

it("retains the selected reply beyond traversal limits without using it as a cursor or channel history", async () => {
  const h = setup();
  h.traffic.receive([roster(relay, channel, [viewer.pubkey])]);
  h.session.channels.ensure(channel);
  const head = message(alice, channel, "Head", 20000);
  h.next().respond([
    head,
    bounds(relay, channel, "head", { has_more: false, next_cursor: null }),
  ]);
  await flush();
  for (const pending of h.pending.splice(0)) pending.respond([]);
  const { loading } = await targetRead(h, reply, [
    aux(40003, reply, "Edited target"),
  ]);
  // Fifty pages of newer replies never reach the selected one.
  const newer = (page: number) =>
    message(alice, channel, `Reply ${page}`, 20001 - page, [
      ["e", root.id, "", "reply"],
    ]);
  let last = newer(1);
  await respondThread(h, [last], last);
  await loading;
  expect(h.view.snapshot().target).toMatchObject({
    id: reply.id,
    content: "Edited target",
  });
  expect(h.view.snapshot().replies.map((row) => row.content)).toEqual([
    "Edited target",
    "Reply 1",
  ]); // Unrelated top-level seed events must not become replies before root resolution.
  for (let page = 2; page <= 50; page++) {
    const more = h.view.loadMore();
    const row = newer(page);
    expect(await respondThread(h, [row], row)).toMatchObject({
      until: last.created_at,
      before_id: last.id,
    });
    last = row;
    await more;
  }
  expect(h.view.snapshot()).toMatchObject({
    limited: true,
    canLoadMore: false,
    targetStatus: "ready",
    target: { id: reply.id },
  });
  expect(h.session.channels.window(channel).rows.map((row) => row.id)).toEqual([
    head.id,
  ]);
});

it("admits passive label lookups in the background, so an opened thread's read starts at once", async () => {
  const h = setup();
  const linked = [1, 2, 3].map((n) =>
    message(alice, channel, `Linked ${n}`, n + 1),
  );
  const labels = linked.map((target) =>
    h.session.thread(channel, target.id, {
      exact: true,
      priority: "background",
    }),
  );
  const held = labels.map((label) => label.refresh());
  await flush();
  const ids = () => h.pending.map((wire) => wire.filters[0]?.ids);
  // Background reads run one at a time; the other two wait their turn.
  expect(ids()).toEqual([[linked[0]?.id]]);
  expect(labels.map((label) => label.snapshot().status)).toEqual([
    "loading",
    "loading",
    "loading",
  ]);
  // The opened thread's reads are never queued behind the held label reads.
  const take = (match: (filter: ReadFilter) => boolean) => {
    const at = h.pending.findIndex(({ filters: [filter] }) =>
      filter === undefined ? false : match(filter),
    );
    const [wire] = at < 0 ? [] : h.pending.splice(at, 1);
    if (!wire) throw new Error("No matching pending query");
    return wire;
  };
  const opened = h.view.refresh();
  await flush();
  // The overlay read starts with the target read.
  expect(ids()).toEqual([[linked[0]?.id], [reply.id], undefined]);
  take((filter) => filter.ids?.[0] === reply.id).respond([reply]);
  await flush();
  take((filter) => filter["#e"]?.[0] === reply.id).respond([]);
  await flush();
  take((filter) => filter.ids?.[0] === root.id).respond([root]);
  const window = take((filter) => filter.thread_window === true);
  window.respond(await windowPage(window));
  await opened;
  expect(h.view.snapshot()).toMatchObject({
    targetStatus: "ready",
    target: { id: reply.id },
  });
  expect(ids()).toEqual([[linked[0]?.id]]);
  for (const label of labels) label.dispose();
  await Promise.all(held);
});

it("folds reference-only edits and deletes of overlays before exposing the target", async () => {
  const h = setup();
  const loading = h.view.refresh();
  h.next().respond([reply]);
  await flush();
  const edit = aux(40003, reply, "Edited"),
    reaction = aux(7, reply, "+");
  const overlays = h.next();
  expect(overlays.filters[0]?.["#h"]).toBeUndefined();
  overlays.respond([edit, reaction]);
  await flush();
  expect(h.view.snapshot().target).toBeUndefined();
  h.next().respond([aux(5, reaction)]);
  await flush();
  await respondThread(h);
  await loading;
  expect(h.view.snapshot().target).toMatchObject({
    content: "Edited",
    reactions: [],
  });
  h.traffic.receive([aux(5, edit)]);
  expect(h.view.snapshot().target?.content).toBe(reply.content);
  h.traffic.receive([aux(5, reply)]);
  expect(h.view.snapshot()).toMatchObject({
    targetStatus: "unavailable",
    target: undefined,
  });
});

it("keeps an accessible reply when the original is unavailable, without a composer root", async () => {
  const h = setup();
  const { loading } = await targetRead(h);
  h.next().respond([]);
  const window = h.next();
  await loading;
  // No window is read for a root the relay does not serve.
  expect(window.signal?.aborted).toBe(true);
  expect(h.view.snapshot()).toMatchObject({
    root: undefined,
    targetStatus: "ready",
    target: { id: reply.id },
  });
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([reply.id]);
  // A sibling reply arriving later stays hidden: only the target shows.
  h.traffic.receive([
    message(alice, channel, "Sibling reply", 10002, [
      ["e", root.id, "", "reply"],
    ]),
  ]);
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([reply.id]);
});

it("keeps a fetched root in the existing thread surface", async () => {
  const h = setup(root.id);
  const { loading } = await targetRead(h, root);
  await respondThread(h);
  await loading;
  expect(h.view.snapshot()).toMatchObject({
    root: { id: root.id },
    target: { id: root.id },
    targetStatus: "ready",
  });
});

it("distinguishes absent targets and failed lookup, then permits explicit retry", async () => {
  const h = setup();
  const missing = h.view.refresh();
  const absent = h.next();
  const absentOverlay = h.next();
  absent.respond([]);
  await missing;
  expect(h.view.snapshot().targetStatus).toBe("unavailable");
  expect(absentOverlay.signal?.aborted).toBe(true);
  const failed = h.view.refresh();
  const offline = h.next();
  const offlineOverlay = h.next();
  offline.fail(new Error("offline"));
  await failed;
  expect(h.view.snapshot().targetStatus).toBe("error");
  expect(offlineOverlay.signal?.aborted).toBe(true);
  await flush();
  const { loading } = await targetRead(h);
  await respondThread(h);
  await loading;
  expect(h.view.snapshot().target?.id).toBe(reply.id);
});

it("rejects a capped raw overlay response before visibility filtering hides its size", async () => {
  const h = setup();
  const reading = h.view.refresh();
  h.next().respond([reply]);
  await flush();
  const other = message(alice, "private", "Hidden", 2);
  h.next().respond(
    Array.from({ length: 500 }, (_, i) => aux(7, other, `${i}`)),
  );
  await reading;
  expect(h.view.snapshot()).toMatchObject({
    targetStatus: "error",
    target: undefined,
  });
});

it("retains target tombstones across sparse refresh and shared-cache eviction", async () => {
  const h = setup();
  const edit = aux(40003, reply, "Edited");
  const { loading } = await targetRead(h, reply, [edit]);
  await respondThread(h);
  await loading;
  h.traffic.receive(
    Array.from({ length: 140 }, (_, i) =>
      message(alice, "b", `${i}${"x".repeat(65536)}`, i + 20),
    ),
  );
  h.traffic.receive([aux(5, edit)]);
  expect(h.view.snapshot().target?.content).toBe(reply.content);
  h.traffic.receive([aux(5, reply)]);
  const again = h.view.refresh();
  h.next().respond([reply]);
  await flush();
  h.next().respond([]);
  await flush();
  h.next().respond([]);
  await again;
  expect(h.view.snapshot()).toMatchObject({
    targetStatus: "unavailable",
    target: undefined,
  });
});

it("seeds already observed tombstones rather than resurrecting a selected row", async () => {
  const h = setup();
  h.view.dispose();
  h.traffic.receive([reply, aux(5, reply)]);
  const view = h.session.thread(channel, reply.id, { exact: true });
  const reading = view.refresh();
  h.next().respond([reply]);
  await flush();
  h.next().respond([]);
  await flush();
  h.next().respond([]);
  await reading;
  expect(view.snapshot()).toMatchObject({
    targetStatus: "unavailable",
    target: undefined,
  });
});

it("revokes the channel after a denied reference-only read and fences late access-lost results", async () => {
  const h = setup();
  h.traffic.receive([roster(relay, channel, [viewer.pubkey], 10)]);
  const reading = h.view.refresh();
  h.next().respond([reply]);
  await flush();
  h.next().fail(new ReadError("denied", "denied"));
  await reading;
  expect(h.session.channels.list().channels).toEqual([]);
  expect(h.view.snapshot().target).toBeUndefined();
  h.traffic.receive([roster(relay, channel, [viewer.pubkey], 11)]);
  expect(
    h.session.channels.list().channels.map((channel) => channel.id),
  ).toEqual([channel]);
  const retry = h.view.refresh();
  // The shared scheduler yields to the host after a failed transport read.
  await flush();
  h.next().respond([reply]);
  await flush();
  const held = h.next();
  h.traffic.receive([roster(relay, channel, [], 12)]);
  expect(held.signal?.aborted).toBe(true);
  held.respond([]);
  await retry;
  expect(h.view.snapshot().target).toBeUndefined();
});

it("disposes held exact reads and purges loaded targets on cache clear", async () => {
  const h = setup();
  const reading = h.view.refresh();
  const held = h.next();
  h.view.dispose();
  expect(held.signal?.aborted).toBe(true);
  held.respond([reply]);
  await reading;
  expect(h.view.snapshot().target).toBeUndefined();
  const next = setup();
  const { loading } = await targetRead(next);
  await respondThread(next);
  await loading;
  await next.clearCache();
  expect(next.view.snapshot().target).toBeUndefined();
});

it("seeds a retained deletion after its selected target was evicted from the shared cache", async () => {
  const h = setup();
  h.view.dispose();
  h.traffic.receive([reply]);
  const noise = Array.from({ length: 140 }, (_, i) =>
    message(alice, "b", `${i}${"x".repeat(65536)}`, i + 20),
  );
  h.traffic.receive(noise.slice(0, 100));
  // Still-resolvable deletion is newer in the LRU than its original content.
  h.traffic.receive([aux(5, reply)]);
  h.traffic.receive(noise.slice(100)); // >8 MiB evicts the target, not this tombstone.
  const view = h.session.thread(channel, reply.id, { exact: true });
  const reading = view.refresh();
  h.next().respond([reply]);
  await flush();
  h.next().respond([]); // Sparse relay read omits the already-observed deletion.
  await flush();
  const tombstones = h.next();
  expect(tombstones.filters[0]?.kinds).toEqual([5, 9005]);
  tombstones.respond([]);
  await reading;
  expect(view.snapshot()).toMatchObject({
    targetStatus: "unavailable",
    target: undefined,
  });
});

it("retains verified rows throughout repair and keeps valid context when the selected reply is deleted", async () => {
  const h = setup();
  const sibling = message(alice, channel, "Sibling", 2, [
    ["e", root.id, "", "reply"],
  ]);
  const { loading } = await targetRead(h);
  await respondThread(h, [sibling]);
  await loading;
  const repairing = h.view.refresh();
  expect(h.view.snapshot()).toMatchObject({
    status: "loading",
    root: { id: root.id },
    target: { id: reply.id },
    targetStatus: "ready",
  });
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([
    sibling.id,
    reply.id,
  ]);
  h.next().respond([reply]);
  await flush();
  h.next().respond([]);
  await flush();
  await respondThread(h, [sibling]);
  await repairing;
  h.traffic.receive([aux(5, reply)]);
  expect(h.view.snapshot()).toMatchObject({
    root: { id: root.id },
    target: undefined,
    targetStatus: "unavailable",
  });
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([sibling.id]);
});

for (const outcome of ["deleted", "failed", "live withdrawal"] as const) {
  it(`keeps the last safe selected fold through held repair overlays: ${outcome}`, async () => {
    const h = setup();
    const { loading } = await targetRead(h);
    await respondThread(h);
    await loading;
    const repair = h.view.refresh();
    h.next().respond([reply]);
    await flush();
    const edit = aux(40003, reply, "Unsafe intermediate edit");
    h.next().respond([edit]);
    await flush();
    const held = h.next();
    expect(held.filters[0]?.kinds).toEqual([5, 9005]);
    expect(h.view.snapshot().target?.content).toBe(reply.content);
    expect(h.view.snapshot().replies[0]?.content).toBe(reply.content);
    if (outcome === "failed") held.fail(new Error("offline"));
    else {
      if (outcome === "live withdrawal") {
        h.traffic.receive([aux(5, edit)]); // Resolve against staged evidence without exposing it.
        h.traffic.receive([aux(5, reply)]);
        expect(h.view.snapshot().target).toBeUndefined();
      }
      held.respond([aux(5, edit)]);
      await flush();
      if (outcome !== "live withdrawal") await respondThread(h);
    }
    await repair;
    if (outcome === "live withdrawal") {
      expect(h.view.snapshot().targetStatus).toBe("unavailable");
    } else {
      expect(h.view.snapshot().target?.content).toBe(reply.content);
      expect(h.view.snapshot().replies[0]?.content).toBe(reply.content);
    }
  });
}

it("never retains a selected reply rejected by the shared dual-channel access gate", async () => {
  const denied = message(alice, channel, "Forbidden dual-tag reply", 3, [
    ["h", "b"],
    ["e", root.id, "", "reply"],
  ]);
  const h = setup(denied.id);
  h.traffic.receive([
    roster(relay, channel, [viewer.pubkey]),
    roster(relay, "b", []),
  ]);
  const reading = h.view.refresh();
  const target = h.next();
  const overlay = h.next();
  target.respond([denied]);
  await reading;
  expect(h.view.snapshot()).toMatchObject({
    targetStatus: "unavailable",
    target: undefined,
    replies: [],
  });
  expect(h.pending).toHaveLength(0); // No traversal can authorize rejected content.
  // The overlapped overlay read is stopped.
  expect(overlay.signal?.aborted).toBe(true);
  h.traffic.receive([root]);
  expect(h.view.snapshot().target).toBeUndefined();
  expect(h.view.snapshot().replies).toEqual([]);
});

it.each([1, 5])(
  "reveals an exact descendant with %s intervening parents",
  async (depth) => {
    const parents: RelayEvent[] = [];
    for (let index = 0; index < depth; index++)
      parents.push(
        message(alice, channel, `Ancestor ${index}`, 10001 + index, [
          ["e", root.id, "", "root"],
          ["e", parents.at(-1)?.id ?? reply.id, "", "reply"],
        ]),
      );
    const parent = parents.at(-1);
    if (!parent) throw new Error("Expected a parent");
    const selected = message(alice, channel, "Exact descendant", 10006, [
      ["e", root.id, "", "root"],
      ["e", parent.id, "", "reply"],
    ]);
    const sibling = message(alice, channel, "Outside the branch", 10007, [
      ["e", root.id, "", "reply"],
    ]);
    const h = setup(reply.id, true);
    const { loading } = await targetRead(h, reply, [], {
      messageId: selected.id,
      sourceThreadId: root.id,
    });
    const loaded = depth === 5 ? parents : [];
    const source = h.next();
    const window = h.next();
    expect(source.filters[0]?.ids).toEqual([root.id]);
    h.traffic.receive([sibling]);
    expect(h.view.snapshot()).toMatchObject({
      root: undefined,
      targetStatus: "loading",
    });
    source.respond([root]);
    window.respond(await windowPage(window, [sibling, ...loaded]));
    (await sent(h)).respond([selected]);
    h.next().respond([]);
    if (!loaded.length) (await sent(h)).respond([parent]);
    await loading;
    expect(h.pending).toHaveLength(0);

    const replies = [...loaded, selected].map(({ id }) => ({ id }));
    expect(h.view.snapshot()).toMatchObject({
      root: { id: reply.id },
      replies,
      target: { id: selected.id },
      targetStatus: "ready",
    });
    const selecting = h.view.retarget(sibling.id, new AbortController().signal);
    h.next().respond([sibling]);
    expect(await selecting).toBe("different");
    expect(h.view.snapshot().target?.id).toBe(selected.id);
    expect(h.view.snapshot().replies.map(({ id }) => ({ id }))).toEqual(
      replies,
    );
  },
);

it("keeps the verified branch available when its initial selection is a sibling", async () => {
  const child = message(alice, channel, "Task reply", 10001, [
    ["e", root.id, "", "root"],
    ["e", reply.id, "", "reply"],
  ]);
  const sibling = message(alice, channel, "Source reply", 10002, [
    ["e", root.id, "", "reply"],
  ]);
  const h = setup(reply.id, true);
  const { loading } = await targetRead(h, reply, [], {
    messageId: sibling.id,
    sourceThreadId: root.id,
  });
  expect(h.view.snapshot().root).toBeUndefined();
  await respondThread(h, [sibling, child]);
  (await sent(h)).respond([sibling]);
  h.next().respond([]);
  await loading;
  expect(h.view.snapshot()).toMatchObject({
    root: { id: reply.id },
    replies: [{ id: child.id }],
    targetStatus: "unavailable",
  });
});

it("does not open a branch anchor signed for another physical thread", async () => {
  const h = setup(reply.id, true);
  const loading = h.view.refresh({
    messageId: reply.id,
    sourceThreadId: "a".repeat(64),
  });
  h.next().respond([reply]);
  const overlays = h.next();
  await loading;
  expect(h.view.snapshot()).toMatchObject({
    root: undefined,
    replies: [],
    targetStatus: "unavailable",
  });
  expect(overlays.signal?.aborted).toBe(true);
  expect(h.pending).toHaveLength(0);
});

it("retargets a root-opened reader without reloading its history or replacing its rows", async () => {
  const h = setup(root.id);
  h.view.dispose();
  h.traffic.receive([root]);
  const view = h.session.thread(channel, root.id);
  const initial = view.refresh();
  await respondThread(h);
  await initial;
  const before = view.snapshot();
  const selecting = view.retarget(reply.id, new AbortController().signal);
  expect(view.snapshot()).toBe(before);
  const request = h.next();
  expect(request.filters).toEqual([
    { ids: [reply.id], "#h": [channel], limit: 1 },
  ]);
  request.respond([reply]);
  await flush();
  h.next().respond([aux(40003, reply, "Retargeted reply")]);
  await flush();
  h.next().respond([]);
  expect(await selecting).toBe("selected");
  expect(view.snapshot()).toMatchObject({
    status: "ready",
    root: { id: root.id },
    targetStatus: "ready",
    target: { id: reply.id, content: "Retargeted reply" },
  });
  expect(view.snapshot().root).toBe(before.root);
  expect(h.pending).toHaveLength(0);
});

it.each(["different", "unavailable", "error", "cancelled"] as const)(
  "keeps the existing thread unchanged when retarget is %s",
  async (outcome) => {
    const h = setup();
    const { loading } = await targetRead(h);
    await respondThread(h);
    await loading;
    const before = h.view.snapshot();
    const signal = new AbortController();
    const unrelated = message(alice, channel, "Another root", 90);
    const selecting = h.view.retarget(
      outcome === "different" ? unrelated.id : "c".repeat(64),
      signal.signal,
    );
    const pending = h.next();
    const overlay = h.next();
    if (outcome === "different") {
      pending.respond([unrelated]);
    } else if (outcome === "error") pending.fail(new Error("offline"));
    else if (outcome === "cancelled") {
      signal.abort();
      pending.respond([reply]);
    } else pending.respond([]);
    expect(await selecting).toBe(outcome);
    expect(h.view.snapshot()).toBe(before);
    expect(h.pending).toHaveLength(0);
    // The overlapped overlay read is stopped.
    expect(overlay.signal?.aborted).toBe(true);
  },
);

it("the newest retarget wins and access loss fences an in-flight target", async () => {
  const h = setup();
  h.traffic.receive([roster(relay, channel, [viewer.pubkey], 10)]);
  const { loading } = await targetRead(h);
  await respondThread(h);
  await loading;
  const one = message(alice, channel, "One", 3, [["e", root.id, "", "reply"]]);
  const two = message(alice, channel, "Two", 4, [["e", root.id, "", "reply"]]);
  const first = h.view.retarget(one.id, new AbortController().signal);
  const stale = h.next();
  const staleOverlay = h.next();
  const second = h.view.retarget(two.id, new AbortController().signal);
  expect(stale.signal?.aborted).toBe(true);
  expect(staleOverlay.signal?.aborted).toBe(true);
  stale.respond([one]);
  staleOverlay.respond([]);
  await flush();
  h.next().respond([two]);
  await flush();
  h.next().respond([]);
  expect(await first).toBe("cancelled");
  expect(await second).toBe("selected");
  expect(h.view.snapshot().target?.id).toBe(two.id);
  const revoked = h.view.retarget(one.id, new AbortController().signal);
  const held = h.next();
  const heldOverlay = h.next();
  h.traffic.receive([roster(relay, channel, [], 11)]);
  expect(held.signal?.aborted).toBe(true);
  expect(heldOverlay.signal?.aborted).toBe(true);
  held.respond([one]);
  expect(await revoked).toBe("cancelled");
  expect(h.view.snapshot().root).toBeUndefined();
  expect(h.view.snapshot().target).toBeUndefined();
});

it("retarget during a pending history page does not strand loading or lose the page", async () => {
  const h = setup();
  const { loading } = await targetRead(h);
  const sibling = message(alice, channel, "Sibling", 3, [
    ["e", root.id, "", "reply"],
  ]);
  await respondThread(h, [sibling], sibling);
  await loading;
  const more = h.view.loadMore();
  // The root is read again; the retarget lands while the page is still out.
  h.next().respond([root]);
  const page = h.next();
  await flush();
  const selection = h.view.retarget(root.id, new AbortController().signal);
  expect(page.signal?.aborted).toBe(false);
  h.next().respond([root]);
  await flush();
  h.next().respond([]);
  expect(await selection).toBe("selected");
  page.respond(
    await windowPage(page, [
      message(alice, channel, "Earlier", 2, [["e", root.id, "", "reply"]]),
    ]),
  );
  await more;
  expect(
    h.view.snapshot().replies.some((row) => row.content === "Earlier"),
  ).toBe(true);
  expect(h.view.snapshot().target?.id).toBe(root.id);
  expect(h.view.snapshot().status).toBe("ready");
});

it("a deleted new target does not replace the prior selection used by refresh", async () => {
  const h = setup();
  const { loading } = await targetRead(h);
  await respondThread(h);
  await loading;
  const deleted = message(alice, channel, "Deleted", 3, [
    ["e", root.id, "", "reply"],
  ]);
  const selecting = h.view.retarget(deleted.id, new AbortController().signal);
  h.next().respond([deleted]);
  await flush();
  h.next().respond([aux(5, deleted)]);
  await flush();
  h.next().respond([]);
  expect(await selecting).toBe("unavailable");
  expect(h.view.snapshot().target?.id).toBe(reply.id);
  const refresh = h.view.refresh();
  const target = h.next();
  expect(target.filters[0]?.ids).toEqual([reply.id]);
  target.respond([reply]);
  await flush();
  h.next().respond([]);
  await flush();
  await respondThread(h);
  await refresh;
  expect(h.view.snapshot().target?.id).toBe(reply.id);
});

it("a held initial traversal finishes after retarget without overwriting the selection", async () => {
  const h = setup();
  const { loading } = await targetRead(h);
  // The root is read; the retarget lands while the first window is still out.
  h.next().respond([root]);
  const page = h.next();
  await flush();
  const selected = h.view.retarget(root.id, new AbortController().signal);
  h.next().respond([root]);
  await flush();
  h.next().respond([]);
  expect(await selected).toBe("selected");
  expect(h.view.snapshot().status).toBe("loading");
  page.respond(await windowPage(page));
  await loading;
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    target: { id: root.id },
  });
});

it("finishing an older refresh after a failed retarget keeps the previous target usable", async () => {
  const h = setup();
  const { loading } = await targetRead(h);
  await respondThread(h);
  await loading;
  const refresh = h.view.refresh();
  const oldTarget = h.next();
  const oldOverlay = h.next();
  const next = h.view.retarget("c".repeat(64), new AbortController().signal);
  h.next().respond([]);
  expect(await next).toBe("unavailable");
  expect(h.next().signal?.aborted).toBe(true); // The failed target's overlay.
  oldTarget.respond([reply]);
  await flush();
  oldOverlay.respond([]);
  await flush();
  await respondThread(h);
  await refresh;
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    targetStatus: "ready",
    target: { id: reply.id },
  });
});

it("a failed retarget cannot strand a pending missing-target repair in loading", async () => {
  const h = setup();
  const { loading } = await targetRead(h);
  await respondThread(h);
  await loading;
  const missing = h.view.refresh();
  const absent = h.next();
  const absentOverlay = h.next();
  absent.respond([]);
  await missing;
  expect(absentOverlay.signal?.aborted).toBe(true);
  expect(h.view.snapshot()).toMatchObject({
    root: { id: root.id },
    targetStatus: "unavailable",
  });
  const repair = h.view.refresh();
  const repairingTarget = h.next();
  const repairingOverlay = h.next();
  expect(h.view.snapshot().targetStatus).toBe("loading");
  const invalid = h.view.retarget("c".repeat(64), new AbortController().signal);
  h.next().respond([]);
  expect(await invalid).toBe("unavailable");
  expect(h.next().signal?.aborted).toBe(true); // The failed target's overlay.
  repairingTarget.respond([reply]);
  await flush();
  repairingOverlay.respond([]);
  await flush();
  await respondThread(h);
  await repair;
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    targetStatus: "ready",
    target: { id: reply.id },
  });
});

// Exercise the session's real synchronous reconciliation, not a stubbed admission
// callback: a bare candidate must not leak to this or another owned reader.
it.each(["selected", "error", "cancelled"] as const)(
  "retarget holds a new candidate out of published replies through held overlays: %s",
  async (outcome) => {
    const h = setup();
    const { loading } = await targetRead(h);
    await respondThread(h);
    await loading;
    const other = h.session.thread(channel, root.id);
    const refresh = other.refresh();
    await respondThread(h);
    await refresh;
    const candidate = message(alice, channel, "Bare candidate", 90, [
      ["e", root.id, "", "reply"],
    ]);
    const observed: string[] = [];
    const stop = h.view.subscribe(() => {
      const row = h.view
        .snapshot()
        .replies.find((row) => row.id === candidate.id);
      if (row) observed.push(row.content);
    });
    const cancel = new AbortController();
    const selecting = h.view.retarget(candidate.id, cancel.signal);
    h.next().respond([candidate]);
    await flush();
    const held = h.next();
    try {
      expect(h.view.snapshot().target?.id).toBe(reply.id);
      expect(
        h.view.snapshot().replies.some((row) => row.id === candidate.id),
      ).toBe(false);
      expect(
        other.snapshot().replies.some((row) => row.id === candidate.id),
      ).toBe(false);
      expect(observed).toEqual([]);
      if (outcome === "error") held.fail(new Error("overlay unavailable"));
      else if (outcome === "cancelled") {
        cancel.abort();
        held.respond([]);
      } else {
        held.respond([aux(40003, candidate, "Complete candidate")]);
        await flush();
        h.next().respond([]);
      }
      expect(await selecting).toBe(outcome);
      if (outcome === "selected") {
        expect(h.view.snapshot().target).toMatchObject({
          id: candidate.id,
          content: "Complete candidate",
        });
        expect(
          other.snapshot().replies.find((row) => row.id === candidate.id)
            ?.content,
        ).toBe("Complete candidate");
        expect(observed).not.toContain("Bare candidate");
      } else {
        expect(h.view.snapshot().target?.id).toBe(reply.id);
        expect(
          h.view.snapshot().replies.some((row) => row.id === candidate.id),
        ).toBe(false);
        expect(
          other.snapshot().replies.some((row) => row.id === candidate.id),
        ).toBe(false);
        expect(observed).toEqual([]);
      }
    } finally {
      cancel.abort();
      held.respond([]);
      await selecting;
      stop();
      other.dispose();
    }
  },
);

it.each(["finite", "live"] as const)(
  "retarget retains %s tombstones for selection-staged edits and reactions",
  async (delivery) => {
    const h = setup();
    const { loading } = await targetRead(h);
    await respondThread(h);
    await loading;
    const other = h.session.thread(channel, root.id);
    const refresh = other.refresh();
    await respondThread(h);
    await refresh;
    const candidate = message(alice, channel, "Original candidate", 90, [
      ["e", root.id, "", "reply"],
    ]);
    const edit = aux(40003, candidate, "Withdrawn edit"),
      reaction = aux(7, candidate, "+");
    const withdrawn = [aux(5, edit), aux(5, reaction)];
    const cancel = new AbortController();
    const selecting = h.view.retarget(candidate.id, cancel.signal);
    h.next().respond([candidate]);
    await flush();
    h.next().respond([edit, reaction]);
    await flush();
    const tombstones = h.next();
    try {
      expect(tombstones.filters[0]?.["#e"]).toEqual(
        expect.arrayContaining([edit.id, reaction.id]),
      );
      if (delivery === "live") h.traffic.receive(withdrawn);
      tombstones.respond(delivery === "finite" ? withdrawn : []);
      expect(await selecting).toBe("selected");
      expect(h.view.snapshot().target).toMatchObject({
        id: candidate.id,
        content: candidate.content,
        reactions: [],
      });
      // Shared admission must carry the deletion to a reader that never saw it.
      expect(
        other.snapshot().replies.find((row) => row.id === candidate.id),
      ).toMatchObject({ content: candidate.content, reactions: [] });
    } finally {
      cancel.abort();
      tombstones.respond([]);
      await selecting;
      other.dispose();
    }
  },
);

it("a candidate rejected by final admission never establishes a thread identity", async () => {
  const thread = createThreadView({
    channelId: channel,
    messageId: reply.id,
    relayAuthor: relay.pubkey,
    reader: { read: async (filters) => (filters[0]?.ids ? [reply] : []) },
    seed: undefined,
    local: undefined,
    canAccess: () => true,
    // Pure read visibility can permit local-only evidence; final remote
    // admission is still authoritative and may reject this candidate.
    visible: (events) => events,
    admit: () => [],
    notify: (listener) => listener(),
    exact: true,
  });
  try {
    await thread.view.refresh();
    expect(thread.view.snapshot()).toMatchObject({
      targetStatus: "unavailable",
      root: undefined,
      replies: [],
    });
    thread.receive([
      root,
      message(alice, channel, "Later live reply", 10002, [
        ["e", root.id, "", "reply"],
      ]),
    ]);
    expect(thread.view.snapshot()).toMatchObject({
      root: undefined,
      target: undefined,
      replies: [],
    });
  } finally {
    thread.view.dispose();
  }
});

it("projects a task branch while retaining source reads and live isolation", async () => {
  const h = setup(reply.id, true);
  const child = message(alice, channel, "Task reply", 10001, [
    ["e", root.id, "", "root"],
    ["e", reply.id, "", "reply"],
  ]);
  const nested = message(alice, channel, "Nested task reply", 10002, [
    ["e", root.id, "", "root"],
    ["e", child.id, "", "reply"],
  ]);
  const unrelated = message(alice, channel, "Source chatter", 10003, [
    ["e", root.id, "", "reply"],
  ]);
  const { loading } = await targetRead(h);
  await respondThread(h, [unrelated, nested, child]);
  await loading;
  expect(h.view.snapshot().root?.id).toBe(reply.id);
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([
    child.id,
    nested.id,
  ]);
  h.traffic.receive([
    message(alice, channel, "More chatter", 10004, [
      ["e", root.id, "", "reply"],
    ]),
  ]);
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([
    child.id,
    nested.id,
  ]);
  h.view.dispose();
  expect(h.view.snapshot().replies).toEqual([]);
});
