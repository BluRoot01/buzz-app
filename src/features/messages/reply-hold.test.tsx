// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RelaySession } from "../relay/session";
import { followUpQueue } from "./follow-up-queue";
import { ReplyHold } from "./reply-hold";

afterEach(cleanup);

it("a held workspace keeps its chat's queued messages while its reader swaps composers", async () => {
  const session = {
    channels: { list: () => ({ channels: [{ id: "chat" }] }) },
    agentActivity: {
      activate: () => () => {},
      snapshot: () => ({
        local: [],
        turns: [],
        typing: [],
        status: "listening",
      }),
      subscribe: () => () => {},
    },
  } as unknown as RelaySession;
  const publish = vi.fn(() => "next");
  const view = (held: boolean, reader: string) => (
    <ReplyHold
      id="task"
      held={held}
      target="chat"
      session={session}
      channelId="chat"
    >
      <p>{reader}</p>
    </ReplyHold>
  );
  const mounted = render(view(true, "Channel composer"));
  followUpQueue(session).submit({
    text: "next",
    channelId: "chat",
    recipients: ["agent"],
    publish,
    beforeRelease: async () => {},
  });
  mounted.rerender(view(true, "Thread composer"));
  await act(async () => {});
  expect(publish).not.toHaveBeenCalled();
  mounted.rerender(view(false, "Thread composer"));
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());
});
