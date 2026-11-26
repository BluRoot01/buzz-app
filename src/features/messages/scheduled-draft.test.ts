// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import {
  draftMoveKey,
  readView,
  stageDraftMove,
} from "../../shared/view-state";
import type { RelaySession } from "../relay/session";
import { keypair, signed } from "../relay/testing";
import { discardStaleMove } from "./scheduled-draft";

it("a stale move dismissal preserves a different confirmed draft at the same destination", async () => {
  const viewer = keypair();
  const scope = `https://example.org:${viewer.pubkey}`;
  const channelId = crypto.randomUUID();
  const draftKey = `draft:${channelId}`;
  const destination = { channelId, name: "Planning" };
  const makeMove = (content: string) => {
    const id = crypto.randomUUID();
    return {
      id,
      revision: "1",
      draftKey,
      destination,
      event: signed(viewer, { kind: 9, content, tags: [["h", channelId]] }),
      draft: {
        text: content,
        recipients: [],
        scheduledTransfer: { id, files: [] },
      },
    };
  };
  const old = makeMove("Old draft");
  const replacement = {
    ...makeMove("New confirmed move"),
    confirmed: true as const,
  };
  expect(
    stageDraftMove(
      scope,
      draftKey,
      null,
      replacement,
      JSON.stringify(replacement.draft),
    ),
  ).toBe("saved");
  const session = { scope, viewer: viewer.pubkey } as RelaySession;
  const request = vi.fn(async (_name, _options, callback) => callback());
  vi.stubGlobal("navigator", { locks: { request } });
  await discardStaleMove(session, old, {
    id: old.id,
    revision: "2",
    destination,
    content: "New schedule",
    sendAt: Date.now() + 1000,
    status: "scheduled",
  });
  expect(readView(scope, draftKey, null)).toEqual(replacement.draft);
  expect(readView(scope, draftMoveKey(draftKey), null)).toMatchObject({
    id: replacement.id,
    confirmed: true,
  });
  vi.unstubAllGlobals();
  localStorage.clear();
});
