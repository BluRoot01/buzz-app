import {
  retireAttachmentView,
  viewRevision,
  writeView,
} from "../../shared/view-state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keypair, signed } from "./testing";
import {
  createScheduledMessages,
  type ScheduledInput,
} from "./scheduled-messages";

const channel = "11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";
function fixture(
  mentioned = true,
  options: Pick<
    Parameters<typeof createScheduledMessages>[1],
    "scope" | "retireDraft"
  > = {},
) {
  const key = keypair(),
    lifetime = new AbortController();
  const input: ScheduledInput = {
    destination: { channelId: channel, name: "Launch" },
    content: "Ready tomorrow",
    sendAt: Date.now() + 86400000,
  };
  const event = signed(key, {
    kind: 9,
    content: input.content,
    created_at: Math.floor(input.sendAt / 1000),
    tags: [
      ["h", channel],
      ...(mentioned ? [["p", "a".repeat(64)]] : []),
      ["e", "b".repeat(64), "", "reply"],
      ["imeta", "url https://example.invalid/file.png"],
    ],
  });
  const request = vi.fn(async (_body: unknown, _signal: AbortSignal) =>
    Response.json({ accepted: true }),
  );
  const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
    signed(key, template),
  );
  const service = createScheduledMessages(
    { request, sign },
    {
      ...options,
      viewer: key.pubkey,
      signal: lifetime.signal,
      prepare: (draft) => ({
        kind: 9,
        content: draft.content,
        tags:
          draft.mentions === undefined
            ? event.tags
            : [
                ...event.tags.filter(([name]) => name !== "p"),
                ...draft.mentions.map((recipient) => ["p", recipient]),
              ],
      }),
      name: () => "Launch",
    },
  );
  const list = () => {
    request.mockResolvedValueOnce(
      Response.json({
        messages: [
          {
            id,
            revision: 1,
            event,
            send_at: event.created_at,
            status: "scheduled",
          },
        ],
      }),
    );
    return service.list(new AbortController().signal);
  };
  return { key, lifetime, input, event, request, sign, service, list };
}

describe("relay-backed scheduled messages", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("preserves the exact create after a restart during draft retirement", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() {
        return storage.size;
      },
      key: (index: number) => [...storage.keys()][index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal("navigator", {
      locks: {
        request: (
          _name: string,
          _options: unknown,
          run: () => Promise<unknown>,
        ) => run(),
      },
    });
    const scope = "fixture";
    const draftKey = `draft:${channel}`;
    const filesKey = `${draftKey}:files`;
    writeView(scope, draftKey, { text: "Ready tomorrow" });
    writeView(scope, filesKey, [{ name: "Archive.zip" }]);
    const caption = viewRevision(scope, draftKey) ?? null;
    const files = viewRevision(scope, filesKey) ?? null;
    const retireDraft = () => {
      writeView(scope, draftKey, { text: "" });
    };
    const h = fixture(false, { scope, retireDraft });
    const source = { key: draftKey, revision: caption, files };
    await h.service.create({ ...h.input, draft: source });
    expect(retireAttachmentView(scope, filesKey, files)).toBe("saved");
    expect(viewRevision(scope, filesKey)).toBeNull();
    const composerDraft = { ...source, files: null };
    await expect(
      h.service.withImmediateDraft(
        composerDraft,
        () => true,
        () => {},
      ),
    ).rejects.toThrow("Retry scheduling");
    await expect(
      h.service.create({
        ...h.input,
        sendAt: h.input.sendAt + 60000,
        draft: composerDraft,
      }),
    ).rejects.toThrow("pending send time");
    expect(h.request).toHaveBeenCalledTimes(1);
    writeView(scope, draftKey, { text: "A newer draft" });
    const newer = {
      ...composerDraft,
      revision: viewRevision(scope, draftKey) ?? null,
    };
    await expect(
      h.service.withImmediateDraft(
        newer,
        () => true,
        () => "sent",
      ),
    ).resolves.toBe("sent");
    writeView(scope, draftKey, { text: "Ready tomorrow" });
    const packet = h.service.pendingDraftWrite(composerDraft);
    expect(packet).toBeDefined();
    if (!packet) throw new Error("Missing the reserved schedule");
    await h.service.retryWrite(packet);
    expect(JSON.stringify(h.request.mock.calls[0]?.[0])).toBe(
      JSON.stringify(h.request.mock.calls[1]?.[0]),
    );
    expect(h.sign).toHaveBeenCalledTimes(1);
    expect(h.service.pendingDraftWrite(composerDraft)).toBeUndefined();
  });

  it("keeps the newest verified revision when an earlier list completes late", async () => {
    const h = fixture();
    let finish!: (response: Response) => void;
    h.request.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const signal = new AbortController().signal;
    const slow = h.service.list(signal);
    const response = (revision: number) =>
      Response.json({
        messages: [
          {
            id,
            revision,
            event: h.event,
            send_at: h.event.created_at,
            status: "scheduled",
          },
        ],
      });
    h.request.mockResolvedValueOnce(response(2));
    expect((await h.service.list(signal))[0]?.revision).toBe("2");
    finish(response(1));
    expect((await slow)[0]?.revision).toBe("2");
    expect(h.service.event(id, "2").id).toBe(h.event.id);
  });

  it("notifies a live recovery reader when a failed retry releases its record", async () => {
    const h = fixture();
    h.request.mockRejectedValueOnce(new Error("Response lost"));
    await expect(h.service.create(h.input)).rejects.toThrow("Response lost");
    const write = h.service.pendingWrites()[0];
    expect(write).toBeDefined();
    if (!write) throw new Error("Missing the prepared schedule");
    let visible: string[] = [];
    const stop = h.service.subscribe(() => {
      visible = h.service.pendingWrites().map(({ id }) => id);
    });
    h.request.mockRejectedValueOnce(new Error("Still offline"));
    await expect(h.service.retryWrite(write)).rejects.toThrow("Still offline");
    expect(visible).toEqual([write.id]);
    stop();
  });
  it.each([
    [400, "Check the message and send time"],
    [403, "permission to schedule messages"],
    [404, "does not support scheduled delivery"],
    [503, "Refresh to check whether the change was saved"],
  ])("explains a scheduling refusal with HTTP %s", async (status, message) => {
    const h = fixture();
    h.request.mockResolvedValueOnce(new Response(null, { status }));
    await expect(h.service.create(h.input)).rejects.toThrow(message);
  });

  it("retries an uncertain create with the same operation and signed event", async () => {
    const h = fixture();
    h.request.mockRejectedValueOnce(new Error("Response lost"));
    await expect(h.service.create(h.input)).rejects.toThrow("Response lost");
    await h.service.create(h.input);
    expect(h.sign).toHaveBeenCalledTimes(1);
    expect(h.request.mock.calls[0]?.[0]).toEqual(h.request.mock.calls[1]?.[0]);
  });
  it("keeps the same prepared create after a transient composer retry refusal", async () => {
    const h = fixture();
    h.request.mockRejectedValueOnce(new Error("Response lost"));
    h.request.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(h.service.create(h.input)).rejects.toThrow("Response lost");
    await expect(h.service.create(h.input)).rejects.toThrow("limiting");
    expect(h.service.pendingWrites()).toHaveLength(1);
    await h.service.create(h.input);
    expect(h.sign).toHaveBeenCalledTimes(1);
    expect(h.request.mock.calls[0]?.[0]).toEqual(h.request.mock.calls[2]?.[0]);
  });
  it("refuses oversized inputs before signing and a definitive 413 frees the source", async () => {
    const h = fixture();
    await expect(
      h.service.create({ ...h.input, content: "🐝".repeat(10000) }),
    ).rejects.toThrow("too large");
    expect(h.sign).not.toHaveBeenCalled();
    expect(h.service.pendingWrites()).toHaveLength(0);
    h.request.mockResolvedValueOnce(new Response(null, { status: 413 }));
    await expect(h.service.create(h.input)).rejects.toThrow("too large");
    expect(h.service.pendingWrites()).toHaveLength(0);
  });
  it("a stale dismissal cannot remove a replacement prepared change", async () => {
    const h = fixture();
    await h.list();
    h.request.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(
      h.service.update(id, "1", { ...h.input, content: "Older edit" }),
    ).rejects.toThrow();
    const [older] = h.service.pendingWrites();
    if (!older) throw new Error("Expected an earlier refused edit");
    h.request.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(
      h.service.update(id, "1", { ...h.input, content: "Replacement edit" }),
    ).rejects.toThrow();
    await h.service.dismissWrite(older);
    expect(h.service.pendingWrites()[0]?.event.content).toBe(
      "Replacement edit",
    );
  });
  it("keeps prepared create and update packets after a later gateway refusal", async () => {
    const h = fixture();
    await h.list();
    const edit = { ...h.input, content: "Changed" };
    h.request.mockRejectedValueOnce(new Error("Response lost"));
    await expect(h.service.update(id, "1", edit)).rejects.toThrow(
      "Response lost",
    );
    h.request.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(h.service.update(id, "1", edit)).rejects.toThrow("limiting");
    expect(h.service.pendingWrites()[0]?.event.content).toBe(edit.content);
    h.request.mockRejectedValueOnce(new Error("Response lost"));
    await expect(h.service.create(h.input)).rejects.toThrow("Response lost");
    h.request.mockResolvedValueOnce(new Response(null, { status: 413 }));
    await expect(h.service.create(h.input)).rejects.toThrow("too large");
    expect(h.service.pendingWrites()).toHaveLength(2);
  });
  it("checks the exact approved timestamp and signature before queueing", async () => {
    const h = fixture();
    h.sign.mockImplementationOnce(async (template) =>
      signed(h.key, {
        ...template,
        created_at: (template.created_at ?? 0) + 60,
      }),
    );
    await expect(h.service.create(h.input)).rejects.toThrow("approved draft");
    expect(h.request).not.toHaveBeenCalled();
    h.sign.mockImplementationOnce(async (template) => ({
      ...signed(h.key, template),
      sig: "0".repeat(128),
    }));
    await expect(h.service.create(h.input)).rejects.toThrow();
    expect(h.request).not.toHaveBeenCalled();
  });
  it("refuses invalid times before signing or contacting the relay", async () => {
    const h = fixture();
    for (const time of [NaN, Date.now() - 1, Date.now() + 121 * 86400000])
      await expect(
        h.service.create({ ...h.input, sendAt: time }),
      ).rejects.toThrow();
    expect(h.sign).not.toHaveBeenCalled();
    expect(h.request).not.toHaveBeenCalled();
  });
  it("verifies queued signatures and preserves thread and attachment bindings on edit", async () => {
    const h = fixture(false);
    const rows = await h.list();
    expect(rows[0]?.destination.threadRootId).toBe("b".repeat(64));
    await h.service.update(id, "1", { ...h.input, content: "Updated" });
    expect(h.sign.mock.calls[0]?.[0]).toMatchObject({
      content: "Updated",
      tags: h.event.tags,
    });
    await expect(h.service.cancel(id, "2")).rejects.toThrow("Refresh");
  });
  it("rebuilds mention recipients when editing and preserves them when rescheduling", async () => {
    const h = fixture();
    await h.list();
    await h.service.update(id, "1", {
      ...h.input,
      content: "No mention now",
      mentions: [],
    });
    expect(h.sign.mock.calls[0]?.[0]).toMatchObject({
      content: "No mention now",
      tags: h.event.tags.filter(([name]) => name !== "p"),
      created_at: h.event.created_at,
    });
    await h.service.update(id, "1", {
      ...h.input,
      sendAt: h.input.sendAt + 60000,
    });
    expect(h.sign.mock.calls[1]?.[0]).toMatchObject({
      content: h.event.content,
      tags: h.event.tags,
      created_at: h.event.created_at + 60,
    });
  });
  it("reuses an uncertain send-now operation after the client clock changes", async () => {
    vi.useFakeTimers();
    try {
      const h = fixture();
      await h.list();
      h.request.mockRejectedValueOnce(new Error("Response lost"));
      await expect(h.service.sendNow(id, "1")).rejects.toThrow("Response lost");
      vi.advanceTimersByTime(301000);
      await h.service.sendNow(id, "1");
      expect(h.sign).toHaveBeenCalledTimes(1);
      expect(h.request.mock.calls[1]?.[0]).toEqual(
        h.request.mock.calls[2]?.[0],
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it("renews an uncommitted expired send-now only after a definite relay rejection", async () => {
    vi.useFakeTimers();
    try {
      const h = fixture();
      await h.list();
      h.request.mockRejectedValueOnce(new Error("Offline before commit"));
      await expect(h.service.sendNow(id, "1")).rejects.toThrow(
        "Offline before commit",
      );
      vi.advanceTimersByTime(301000);
      h.request.mockResolvedValueOnce(new Response(null, { status: 400 }));
      await expect(h.service.sendNow(id, "1")).rejects.toThrow("fresh request");
      expect(h.request.mock.calls[1]?.[0]).toEqual(
        h.request.mock.calls[2]?.[0],
      );
      expect(h.sign).toHaveBeenCalledTimes(1);
      await h.service.sendNow(id, "1");
      expect(h.sign).toHaveBeenCalledTimes(2);
      expect(h.sign.mock.calls[1]?.[0].created_at).toBe(
        Math.floor(Date.now() / 1000),
      );
      expect(h.request.mock.calls[3]?.[0]).not.toEqual(
        h.request.mock.calls[2]?.[0],
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it("rejects tampered queued content before allowing any mutation", async () => {
    const h = fixture();
    h.request.mockResolvedValueOnce(
      Response.json({
        messages: [
          {
            id,
            revision: 1,
            event: { ...h.event, content: "tampered" },
            send_at: h.event.created_at,
            status: "scheduled",
          },
        ],
      }),
    );
    await expect(
      h.service.list(new AbortController().signal),
    ).rejects.toThrow();
    await expect(h.service.sendNow(id, "1")).rejects.toThrow("Refresh");
  });
  it("signs send-now with a current timestamp and the exact reviewed message", async () => {
    const h = fixture();
    await h.list();
    await h.service.sendNow(id, "1");
    expect(h.sign.mock.calls[0]?.[0]).toMatchObject({
      kind: 9,
      content: h.event.content,
      tags: h.event.tags,
    });
    expect(h.sign.mock.calls[0]?.[0].created_at).toBeLessThanOrEqual(
      Math.floor(Date.now() / 1000),
    );
    expect(h.request.mock.calls[1]?.[0]).toMatchObject({
      action: "send_now",
      id,
      revision: 1,
    });
  });
  it("revokes signing and relay operations when the account/session closes", async () => {
    const h = fixture();
    h.lifetime.abort();
    await expect(h.service.create(h.input)).rejects.toThrow();
    await expect(
      h.service.list(new AbortController().signal),
    ).rejects.toThrow();
    expect(h.sign).not.toHaveBeenCalled();
    expect(h.request).not.toHaveBeenCalled();
  });
});
