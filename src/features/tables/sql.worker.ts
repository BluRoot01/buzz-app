import { settleTableJob, type TableJob } from "./engine";

self.onmessage = async (event: MessageEvent<TableJob>) => {
  self.postMessage(await settleTableJob(event.data));
};
