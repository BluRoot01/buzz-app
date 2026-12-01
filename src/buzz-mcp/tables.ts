import {
  newTableKey,
  openTable,
  sealTable,
  TABLE_FILE,
  TABLE_KEY,
} from "../features/tables/file";
import {
  type ChannelState,
  channelProblem,
  channelState,
  digestId,
  findTablesChannel,
  inspectTablesChannels,
  ownTablesChannel,
  type ReadEvents,
  type TablesChannels,
  tablesChannels,
} from "../features/tables/channel";
import {
  MAX_ROWS,
  settleTableJob,
  type TableJob,
  type TableResult,
} from "../features/tables/engine";
import { runTableSql } from "../features/tables/run";
import type { BuzzClient, BuzzEvent, RelayInfo } from "./client";

type Args = Record<string, unknown>;

const PAGE = 100;
const MAX_TABLES = 10_000;
/** The desktop signer refuses event content larger than this. */
const MAX_CONTENT = 64 * 1024;

export const TABLE_TOOLS = [
  {
    name: "table_create",
    description:
      "Create a private table from SQL statements (CREATE TABLE and optional INSERTs). Only you can find, read or save it. request is an id you choose for this creation: reuse it only to retry the same creation, which then finishes or returns the original table.",
    properties: {
      name: { type: "string" },
      sql: { type: "string" },
      request: { type: "string" },
    },
    required: ["name", "sql", "request"],
  },
  {
    name: "table_list",
    description: "Your tables: each one's id and name.",
    properties: {},
    required: [],
  },
  {
    name: "table_fields",
    description:
      "A table's columns, read from its SQLite schema. table is an id from table_list or table_create.",
    properties: { table: { type: "string" } },
    required: ["table"],
  },
  {
    name: "table_query",
    description: `Run one read-only SQL SELECT on a table and get at most ${MAX_ROWS} rows as JSON, with the table's version.`,
    properties: { table: { type: "string" }, sql: { type: "string" } },
    required: ["table", "sql"],
  },
  {
    name: "table_save",
    description:
      "Run SQL that changes a table (INSERT, UPDATE, DELETE, ALTER) and save it as the next version. version is the one table_query returned: when the table has changed since, nothing is saved and it returns conflict, so read the table again and retry. request is an id you choose for this change: reuse it only to retry the same change, which then returns already saved instead of applying it twice.",
    properties: {
      table: { type: "string" },
      sql: { type: "string" },
      version: { type: "string" },
      request: { type: "string" },
    },
    required: ["table", "sql"],
  },
] as const;

export const TABLE_HANDLERS: Readonly<
  Record<
    (typeof TABLE_TOOLS)[number]["name"],
    (client: BuzzClient, args: Args) => Promise<string>
  >
> = {
  async table_create(client, args) {
    const name = text(args.name);
    const sql = text(args.sql);
    const request = text(args.request);
    if (!name || !sql || !request)
      throw new Error("name, sql and request are required.");
    const keys = client.tableKeys;
    if (!keys) throw new Error("Tables are not available on this host.");
    const me = client.pubkey;
    const channels = await channelsOf(client, keys);
    // The same request always names the same table, so a retry resumes an
    // interrupted creation, and the relay accepts only one creation of it
    // however many attempts overlap.
    const d = await digestId(`buzz.table:file:${me}:${request}`);
    const [head] = await client.query([{ artifact: "head", "#d": [d] }]);
    if (head) return alreadyCreated(client, head, channels);

    const bytes = (await tableSql(client, { op: "build", sql }, "")).bytes;
    const relay = await client.relayInfo?.();
    const prepare = async (h: string) => {
      // A fresh key gets its own grant, even beside grants that would not
      // open, so the file is never published with a key no grant holds.
      const recovered = await recoverKey(
        keys,
        await grantsFor(client, h, d, me),
      );
      const key = recovered ?? newTableKey();
      const grant = recovered ? undefined : await keyGrant(keys, h, d, me, key);
      const file = artifact(
        [
          ["d", d],
          ["h", h],
          ["type", TABLE_FILE],
          ["title", name],
          ["op", "create"],
        ],
        sealTable(key, bytes),
      );
      for (const event of grant ? [file, grant] : [file])
        fits(event, relay, "Nothing was created.");
      return { h, file, grant };
    };
    // Everything is checked against the channel it should land in before
    // any channel is made.
    const planned = await prepare(await plannedChannel(client, channels));
    const h = await claimTablesChannel(client, channels);
    const { file, grant } = h === planned.h ? planned : await prepare(h);
    // The key first: a file is only published once this agent can open it,
    // so an interruption never leaves a table nobody can read.
    if (grant) await client.publish(grant);
    try {
      await client.publish(file);
    } catch (error) {
      if (!errorText(error).includes("conflict: artifact identity is taken"))
        throw error;
      const [taken] = await client.query([{ artifact: "head", "#d": [d] }]);
      if (!taken)
        throw new Error(
          `This request's table id ${d} is already used elsewhere. Use a different request.`,
        );
      return alreadyCreated(client, taken, channels);
    }
    return `created private table ${d}`;
  },

  async table_list(client) {
    const me = client.pubkey;
    const keys = client.tableKeys;
    if (!keys) throw new Error("Tables are not available on this host.");
    const h = await findTablesChannel(
      reader(client),
      me,
      await channelsOf(client, keys),
    );
    if (!h) return "[]";
    const tables: BuzzEvent[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const beyond = offset >= MAX_TABLES;
      const page = await client.query([
        {
          artifact: "current",
          "#h": [h],
          "#type": [TABLE_FILE],
          limit: beyond ? 1 : PAGE,
          offset,
        },
      ]);
      if (beyond) {
        if (page.length)
          throw new Error(
            `You have more than ${MAX_TABLES} tables; table_list cannot list them all.`,
          );
        break;
      }
      tables.push(...page.filter((table) => table.pubkey === me));
      if (page.length < PAGE) break;
    }
    return JSON.stringify(
      tables.map((table) => ({
        table: tag(table, "d"),
        name: tag(table, "title"),
      })),
    );
  },

  async table_fields(client, args) {
    const { bytes } = await openTableFor(client, required(args.table, "table"));
    const { fields } = await tableSql(client, { op: "fields", bytes }, "");
    return JSON.stringify(fields);
  },

  async table_query(client, args) {
    const sql = required(args.sql, "sql");
    const { file, bytes } = await openTableFor(
      client,
      required(args.table, "table"),
    );
    const found = await tableSql(client, { op: "query", bytes, sql }, "");
    return JSON.stringify({ ...found, version: file.id });
  },

  async table_save(client, args) {
    const d = text(args.table);
    const sql = text(args.sql);
    const expected = text(args.version);
    const request = text(args.request);
    if (!d || !sql) throw new Error("table and sql are required.");
    const { file, h, key, bytes } = await openTableFor(client, d);
    if (request) {
      const done = await savedFor(client, h, d, request);
      if (done) return `already saved table ${d} as version ${done.id}`;
    }
    if (expected && expected !== file.id)
      return `conflict: table ${d} is at version ${file.id}, not ${expected}. Nothing was saved; read it again and retry.`;
    const { bytes: next } = await tableSql(
      client,
      { op: "change", bytes, sql },
      ", so nothing was saved",
    );
    const version = artifact(
      [
        ["d", d],
        ["h", h],
        ["type", TABLE_FILE],
        ["title", tag(file, "title") ?? "Table"],
        ["op", "update"],
        ["prev", file.id],
        ...(request ? [["request", request]] : []),
      ],
      sealTable(key, next),
    );
    fits(version, await client.relayInfo?.(), "Nothing was saved.");
    try {
      const saved = await client.publish(version);
      return `saved table ${d} as version ${saved.id}`;
    } catch (error) {
      const reason = refusal(errorText(error));
      if (!reason) throw error;
      return `${REFUSALS[reason.prefix]}: the relay said "${reason.text}"`;
    }
  },
};

/** The relay's NIP-01 reason prefixes for a refused table version. */
const REFUSALS = { "conflict:": "conflict", "restricted:": "denied" } as const;

/** The newest version of table `d`, when it is this agent's own table:
 * in its private tables channel, written by it, and opened with the key it
 * sealed to itself. The file is decrypted in memory and never written back
 * here. */
export async function openTableFor(client: BuzzClient, d: string) {
  const keys = client.tableKeys;
  if (!keys) throw new Error("Tables are not available on this host.");
  const me = client.pubkey;
  const [file] = await client.query([{ artifact: "head", "#d": [d] }]);
  const h =
    file &&
    (await findTablesChannel(
      reader(client),
      me,
      await channelsOf(client, keys),
    ));
  if (
    !file ||
    !h ||
    file.pubkey !== me ||
    tag(file, "type") !== TABLE_FILE ||
    tag(file, "h") !== h
  )
    throw new Error(`You have no table ${d}.`);
  for (const grant of await grantsFor(client, h, d, me)) {
    try {
      const key = await keys.open(grant.content);
      return { file, h, key, bytes: openTable(key, file.content) };
    } catch {
      // A grant that does not open this file is skipped; another may.
    }
  }
  throw new Error(`You cannot open table ${d}.`);
}

type TableKeys = NonNullable<BuzzClient["tableKeys"]>;

const keyGrant = async (
  keys: TableKeys,
  h: string,
  d: string,
  me: string,
  key: Uint8Array,
) =>
  artifact(
    [
      ["d", crypto.randomUUID()],
      ["h", h],
      ["type", TABLE_KEY],
      ["title", "Table key"],
      ["op", "create"],
      ["for", me],
      ["table", d],
    ],
    await keys.seal(key),
  );

function refusal(message: string) {
  const body = message.replace(/^\d{3} /, "");
  let reason = body;
  try {
    reason = (JSON.parse(body) as { error?: string }).error ?? body;
  } catch {
    // Not JSON: the relay's message is the reason.
  }
  // The desktop host prefixes the relay's reason with its own words.
  const match = /(?:^|: )((conflict|restricted): [\s\S]*)$/.exec(reason);
  return (
    match && {
      prefix: `${match[2]}:` as keyof typeof REFUSALS,
      text: match[1] as string,
    }
  );
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const tag = (event: BuzzEvent | undefined, name: string) =>
  event?.tags.find((t) => t[0] === name)?.[1];

const artifact = (tags: string[][], content: string) => ({
  kind: 45010,
  content,
  tags: [["ar", "1"], ...tags],
});

/** Runs one table call's SQL, in a worker the deadline can stop where the
 * host has one. A failure names what the call did not do. */
async function tableSql<J extends TableJob>(
  client: BuzzClient,
  job: J,
  outcome: string,
): Promise<TableResult<J>> {
  if (client.tableWorker)
    return runTableSql(client.tableWorker, job).catch((error: unknown) => {
      throw new Error(`The table's SQL failed${outcome}: ${errorText(error)}`);
    });
  const reply = await settleTableJob(job);
  if (!reply.ok)
    throw new Error(`The table's SQL failed${outcome}: ${reply.error}`);
  return reply.result as TableResult<J>;
}

function required(value: unknown, name: string) {
  const found = text(value);
  if (!found) throw new Error(`${name} is required.`);
  return found;
}

/** An existing creation's result, when `head` is this agent's own table:
 * in its tables channel, which only it belongs to. */
async function alreadyCreated(
  client: BuzzClient,
  head: BuzzEvent,
  channels: TablesChannels,
) {
  const d = tag(head, "d") ?? "";
  const h = await findTablesChannel(reader(client), client.pubkey, channels);
  if (tag(head, "type") !== TABLE_FILE || !h || tag(head, "h") !== h)
    throw new Error(
      `Table ${d} exists but is not your private table. Use a different request.`,
    );
  return `already created private table ${d}`;
}

const reader =
  (client: BuzzClient): ReadEvents =>
  (filters) =>
    client.query(filters);

const channelsOf = (client: BuzzClient, keys: TableKeys) =>
  tablesChannels(client.pubkey, () => keys.channelSeed());

/** The channel a new table should land in, read without making any: the
 * agent's own channel, else its fallback when its usual one is shown to be
 * someone else's, else its usual one. */
async function plannedChannel(client: BuzzClient, channels: TablesChannels) {
  const inspection = await inspectTablesChannels(reader(client), channels);
  const { usual, fallback } = inspection;
  return (
    ownTablesChannel(inspection, client.pubkey) ??
    (usual.state.exists && usual.state.rosterKnown ? fallback.h : usual.h)
  );
}

/** This agent's tables channel, made if it has none. It moves to its
 * fallback only on positive evidence that its usual channel is someone
 * else's: a roster without it as sole owner, or the relay refusing that id
 * as taken. Anything less certain fails, so a retry decides again. */
async function claimTablesChannel(
  client: BuzzClient,
  channels: TablesChannels,
) {
  const me = client.pubkey;
  const inspection = await inspectTablesChannels(reader(client), channels);
  const own = ownTablesChannel(inspection, me);
  if (own) return own;
  const { usual, fallback } = inspection;
  // A readable roster without the agent shows the usual channel is someone
  // else's. Otherwise, as it may be another session's channel whose roster
  // is not out yet, trying to make it decides.
  const usualTaken =
    (usual.state.exists && usual.state.rosterKnown) ||
    (await createTablesChannel(client, usual.h, me)) === "taken";
  if (!usualTaken) return usual.h;
  if ((await createTablesChannel(client, fallback.h, me)) === "ours")
    return fallback.h;
  throw new Error(
    "Both of your tables channels belong to someone else. No table data was published.",
  );
}

/** Creates channel `h` for this agent and waits until it reads as private
 * with the agent as its only owner. "taken" only when that is shown to be
 * impossible; an unconfirmed result throws instead. */
async function createTablesChannel(
  client: BuzzClient,
  h: string,
  me: string,
): Promise<"ours" | "taken"> {
  let refusal = "";
  // Another session may be creating it too; the reads below decide.
  await client
    .publish({
      kind: 9007,
      content: "",
      tags: [
        ["h", h],
        ["name", "Tables"],
        ["visibility", "private"],
        ["channel_type", "stream"],
      ],
    })
    .catch((error: unknown) => {
      refusal = errorText(error);
    });
  // The relay publishes the channel's metadata and roster after creating it.
  let state: ChannelState | undefined;
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 300));
    state = await channelState(reader(client), h);
    if (!channelProblem(state, me)) return "ours";
    if (state.rosterKnown && state.members.length) return "taken";
  }
  // The relay refuses a create for an id that is in use or was ever used.
  // When the agent cannot see the channel at all, it is someone else's
  // private channel or a deleted one; one it sees without its members may
  // be another session's new channel, which settles nothing yet.
  if (refusal.includes("duplicate:") && !state?.exists) return "taken";
  throw new Error(
    `Your tables channel ${h} could not be confirmed (${refusal || "no members yet"}). No table data was published; try again.`,
  );
}

/** Refuses an event the relay would reject as too large, before anything
 * is published, measuring it as it will be signed and sent. */
function fits(
  event: ReturnType<typeof artifact>,
  relay: RelayInfo | undefined,
  outcome: string,
) {
  const content = new TextEncoder().encode(event.content).length;
  if (content > MAX_CONTENT)
    throw new Error(
      `This table is too large to sign: it is ${content} bytes, and the signer accepts at most ${MAX_CONTENT}. ${outcome}`,
    );
  const limit = relay?.maxMessageLength;
  if (!limit) return;
  const signed = {
    id: "0".repeat(64),
    pubkey: "0".repeat(64),
    created_at: 9_999_999_999,
    kind: event.kind,
    tags: [
      ...event.tags,
      ["ms", "999"],
      ["auth", "0".repeat(64), "", "0".repeat(128)],
    ],
    content: event.content,
    sig: "0".repeat(128),
  };
  const size = new TextEncoder().encode(
    JSON.stringify(["EVENT", signed]),
  ).length;
  if (size > limit)
    throw new Error(
      `This table is too large for this community: it is ${size} bytes to send, and the relay accepts at most ${limit}. ${outcome}`,
    );
}

/** The table key from this agent's own grant, so a resumed creation keeps
 * the key its earlier grant carries. */
async function recoverKey(keys: TableKeys, grants: readonly BuzzEvent[]) {
  for (const grant of grants) {
    try {
      return await keys.open(grant.content);
    } catch {
      // Not a key this agent sealed; another grant may be.
    }
  }
  return undefined;
}

/** The key grants this agent wrote for its table `d` in channel `h`, newest
 * first. The relay filters by table, so no page of other tables' grants
 * can hide them. */
async function grantsFor(client: BuzzClient, h: string, d: string, me: string) {
  return (
    await client.query([
      {
        kinds: [45010],
        artifact: "current",
        "#h": [h],
        "#type": [TABLE_KEY],
        "#for": [me],
        "#table": [d],
        limit: 100,
      },
    ])
  )
    .filter((grant) => grant.pubkey === me && tag(grant, "table") === d)
    .sort((a, b) => b.created_at - a.created_at);
}

/** This agent's own earlier revision of table `d` made for `request`. */
async function savedFor(
  client: BuzzClient,
  h: string,
  d: string,
  request: string,
) {
  const revisions = await client.query([
    {
      kinds: [45010],
      artifact: "history",
      "#d": [d],
      "#h": [h],
      "#request": [request],
    },
  ]);
  return revisions.find(
    (event) =>
      event.pubkey === client.pubkey && tag(event, "request") === request,
  );
}

const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
