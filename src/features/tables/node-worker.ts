import { parentPort, Worker } from "node:worker_threads";
import { settleTableJob, type TableJob, type TableReply } from "./engine";
import type { TableWorker } from "./run";

/** Workers that run `script`, which must call `serveTableJobs` when it is
 * started as a worker, as the single-file MCP server does with itself. */
export const nodeTableWorker = (script: URL) => (): TableWorker => {
  const worker = new Worker(script);
  return {
    run(job, reply) {
      worker.once("message", (message: TableReply) => reply(message));
      worker.postMessage(job);
    },
    failed(listener) {
      worker.once("error", (error) => listener(error));
    },
    terminate: () => void worker.terminate(),
  };
};

/** Answers the one job a table worker is started for. */
export function serveTableJobs() {
  parentPort?.once("message", async (job: TableJob) =>
    parentPort?.postMessage(await settleTableJob(job)),
  );
}
