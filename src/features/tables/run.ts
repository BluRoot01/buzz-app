import type { TableJob, TableReply, TableResult } from "./engine";

/** The longest one table call's SQL may run before its worker is stopped. */
export const TABLE_SQL_DEADLINE_MS = 5_000;

/** A fresh worker that runs one job and replies once. Terminating it stops
 * its SQL wherever it is. */
export type TableWorker = Readonly<{
  run(job: TableJob, reply: (reply: TableReply) => void): void;
  failed(listener: (error: Error) => void): void;
  terminate(): void;
}>;

/** Runs `job` in a worker of its own, so a long query never blocks its caller
 * and is stopped at the deadline. A stopped job returns nothing, so nothing it
 * computed can be saved. */
export function runTableSql<J extends TableJob>(
  spawn: () => TableWorker,
  job: J,
  deadline = TABLE_SQL_DEADLINE_MS,
): Promise<TableResult<J>> {
  return new Promise((resolve, reject) => {
    const worker = spawn();
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      worker.terminate();
      settle();
    };
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            new Error(
              `It ran longer than ${deadline / 1000} seconds and was stopped, so nothing was changed.`,
            ),
          ),
        ),
      deadline,
    );
    worker.failed((error) => finish(() => reject(error)));
    try {
      worker.run(job, (reply) =>
        finish(() =>
          reply.ok
            ? resolve(reply.result as TableResult<J>)
            : reject(new Error(reply.error)),
        ),
      );
    } catch (error) {
      finish(() => reject(error));
    }
  });
}
