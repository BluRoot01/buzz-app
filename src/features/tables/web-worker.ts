import type { TableReply } from "./engine";
import type { TableWorker } from "./run";

/** A module worker in the webview, which the CSP admits as 'self'. */
export function webTableWorker(): TableWorker {
  const worker = new Worker(new URL("./sql.worker.ts", import.meta.url), {
    type: "module",
  });
  return {
    run(job, reply) {
      worker.onmessage = (event: MessageEvent<TableReply>) => reply(event.data);
      worker.postMessage(job);
    },
    failed(listener) {
      worker.onerror = () =>
        listener(new Error("The table's SQL worker could not start."));
    },
    terminate: () => worker.terminate(),
  };
}
