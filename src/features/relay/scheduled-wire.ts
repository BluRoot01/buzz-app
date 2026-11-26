/** Bound both the sender's event and the scheduling response at the host boundary. */
export const SCHEDULE_EVENT_BYTES = 32 * 1024;
export const SCHEDULE_RESPONSE_BYTES = 16 * 1024 * 1024;

export async function scheduledResponseText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Scheduled delivery returned no response.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return text + decoder.decode();
      bytes += part.value.byteLength;
      if (bytes > SCHEDULE_RESPONSE_BYTES)
        throw new Error("Scheduled response is too large.");
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
