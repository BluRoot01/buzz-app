import type { Database } from "sql.js";
import { sqlite } from "./sqlite";

export const MAX_ROWS = 200;

/** One piece of table SQL, run start to finish in a worker of its own. */
export type TableJob =
  | Readonly<{ op: "build"; sql: string }>
  | Readonly<{ op: "change"; bytes: Uint8Array; sql: string }>
  | Readonly<{ op: "query"; bytes: Uint8Array; sql: string }>
  | Readonly<{ op: "fields"; bytes: Uint8Array }>;

export type Field = Readonly<{
  table: string;
  columns: readonly Readonly<{
    name: unknown;
    type: unknown;
    required: boolean;
    primaryKey: boolean;
  }>[];
}>;

export type TableResult<J extends TableJob = TableJob> = J extends {
  op: "build" | "change";
}
  ? Readonly<{ bytes: Uint8Array }>
  : J extends { op: "query" }
    ? Readonly<{ rows: readonly Record<string, unknown>[]; more: boolean }>
    : Readonly<{ fields: readonly Field[] }>;

/** What a worker sends back for a job. */
export type TableReply =
  | Readonly<{ ok: true; result: TableResult }>
  | Readonly<{ ok: false; error: string }>;

export async function settleTableJob(job: TableJob): Promise<TableReply> {
  try {
    return { ok: true, result: await runTableJob(job) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function runTableJob(job: TableJob): Promise<TableResult> {
  const SQL = await sqlite();
  const db = new SQL.Database(job.op === "build" ? undefined : job.bytes);
  try {
    switch (job.op) {
      case "build":
        db.run("PRAGMA page_size=512");
        return { bytes: change(db, job.sql) };
      case "change":
        return { bytes: change(db, job.sql) };
      case "query":
        return query(db, job.sql);
      case "fields":
        return { fields: fields(db) };
    }
  } finally {
    db.close();
  }
}

/** Applies `sql` with foreign keys enforced and returns the compacted file.
 * The check after it also catches SQL that turned enforcement off. */
function change(db: Database, sql: string) {
  db.run("PRAGMA foreign_keys = ON");
  runEach(db, sql);
  if (db.exec("PRAGMA foreign_key_check").length)
    throw new Error("A row refers to a row that does not exist.");
  db.run("VACUUM");
  return db.export();
}

function query(db: Database, sql: string) {
  db.run("PRAGMA query_only = ON");
  const statement = db.prepare(sql);
  try {
    refuseAttach(statement.getSQL());
    if (!statement.getColumnNames().length)
      throw new Error("table_query runs one SELECT; nothing was changed.");
    const found: Record<string, unknown>[] = [];
    while (found.length <= MAX_ROWS && statement.step())
      found.push(statement.getAsObject());
    return { rows: found.slice(0, MAX_ROWS), more: found.length > MAX_ROWS };
  } finally {
    statement.free();
  }
}

function fields(db: Database): Field[] {
  const tables = db.exec(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return (tables[0]?.values ?? []).map(([name]) => ({
    table: String(name),
    columns: rows(db, `PRAGMA table_info(${quote(String(name))})`).map(
      (column) => ({
        name: column.name,
        type: column.type,
        required: column.notnull === 1,
        primaryKey: column.pk !== 0,
      }),
    ),
  }));
}

function rows(db: Database, sql: string) {
  const [result] = db.exec(sql);
  if (!result) return [];
  return result.values.map((values) =>
    Object.fromEntries(result.columns.map((c, i) => [c, values[i]])),
  );
}

/** Runs `sql` one statement at a time, as SQLite itself splits it. */
function runEach(db: Database, sql: string) {
  for (const statement of db.iterateStatements(sql)) {
    try {
      refuseAttach(statement.getSQL());
      while (statement.step());
    } finally {
      statement.free();
    }
  }
}

/** Each job's worker starts with an empty SQLite filesystem, and ATTACH is
 * refused as well, so SQL reaches only the table it was given. */
function refuseAttach(statement: string) {
  if (/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*attach\b/i.test(statement))
    throw new Error("Tables cannot attach other databases.");
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
