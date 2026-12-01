// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { composerDOMFixture } from "../../features/messages/composer-testing";
import { ReadError } from "../../features/relay/errors";
import { eventDto } from "../../features/relay/events";
import type { RelaySession } from "../../features/relay/session";
import type { LiveRoute } from "../../features/relay/live";
import { DOC_KIND } from "./model";
import { advance, gate, render, workspaceFixture } from "./ui-testing";
import { WorkingDocsCommunity } from "./WorkingDocsPage";

composerDOMFixture();

it.each([false, true])(
  "keeps New doc available while loading the collection (slow: %s)",
  async (slow) => {
    const f = await workspaceFixture();
    if (!slow) f.seed("Research plan", "Body");
    const read = gate();
    const list = f.workspace.list;
    const request = vi.spyOn(f.workspace, "list");
    request.mockImplementationOnce(async (...args) => {
      await read.promise;
      return list(...args);
    });
    vi.useFakeTimers();
    render(<WorkingDocsCommunity workspace={f.workspace} />);
    const create = screen.getByRole("button", { name: "New doc" });
    const region = create.closest('[aria-busy="true"]');
    const docs = within(screen.getByRole("list", { name: "Docs" }));
    const gridItems = () => docs.getAllByRole("listitem", { hidden: true });
    try {
      expect(request).toHaveBeenCalledOnce();
      expect(region).not.toBeNull();
      expect(create).toBeEnabled();
      await act(() => create.focus());
      await advance(999);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(gridItems()).toEqual([create.closest("li")]);
      if (slow) {
        await advance(1);
        expect(screen.getByRole("status")).toHaveTextContent("Loading docs…");
        expect(gridItems()).toHaveLength(4);
      }
    } finally {
      await act(async () => {
        read.release();
        await request.mock.results[0]?.value;
      });
    }
    expect(region).toHaveAttribute("aria-busy", "false");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(create).toHaveFocus();
    if (slow) {
      expect(gridItems()).toEqual([create.closest("li")]);
      fireEvent.click(create);
      await advance(32);
      expect(screen.getByRole("textbox", { name: "Title" })).toHaveFocus();
    } else {
      expect(screen.getByRole("link", { name: "Research plan" })).toBeVisible();
      expect(gridItems()).toHaveLength(2);
    }
  },
);

it("keeps the empty Trash visible while another page loads", async () => {
  const f = await workspaceFixture();
  const read = gate();
  const list = f.workspace.list;
  const request = vi
    .spyOn(f.workspace, "list")
    .mockImplementationOnce(async (...args) => ({
      ...(await list(...args)),
      more: true,
    }))
    .mockImplementationOnce(async (...args) => {
      await read.promise;
      return list(...args);
    });
  render(<WorkingDocsCommunity workspace={f.workspace} />);
  const more = await screen.findByRole("button", { name: "Load more docs" });
  fireEvent.click(screen.getByRole("button", { name: "Filter docs" }));
  fireEvent.click(
    await screen.findByRole("menuitemcheckbox", { name: "Show Trash" }),
  );
  const empty = await screen.findByText("Trash is empty");
  vi.useFakeTimers();
  try {
    fireEvent.click(more);
    expect(empty).toBeVisible();
    await advance(1000);
    expect(empty).toBeVisible();
  } finally {
    await act(async () => {
      read.release();
      await request.mock.results.at(-1)?.value;
    });
  }
  expect(empty).toBeVisible();
});

it("recovers from a cancelled read and offers an inline retry after a failure", async () => {
  const f = await workspaceFixture();
  f.seed("Research plan", "Body");
  const request = vi
    .spyOn(f.workspace, "list")
    .mockRejectedValueOnce(
      new DOMException("Relay read cancelled", "AbortError"),
    )
    .mockRejectedValueOnce(new Error("Relay unavailable"));
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.useFakeTimers();
  render(<WorkingDocsCommunity workspace={f.workspace} />);

  await advance(499);
  expect(request).toHaveBeenCalledOnce();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await advance(1);
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("alert")).toHaveTextContent("Relay unavailable");
  expect(screen.getByRole("button", { name: "New doc" })).toBeEnabled();

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await act(async () => {
    await request.mock.results.at(-1)?.value;
  });
  expect(request).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Research plan" })).toBeVisible();
});

it("quietly offers refresh when a live doc update cannot be read", async () => {
  const f = await workspaceFixture({ live: true });
  const doc = f.seed("Research plan", "Original body");
  render(<WorkingDocsCommunity workspace={f.workspace} />);
  await screen.findByRole("link", { name: "Research plan" });
  const refresh = () => screen.queryByRole("button", { name: "Refresh docs" });
  expect(refresh()).toBeNull();
  const update = await f.edit(f.carl, doc, {
    title: "Revised plan",
    markdown: "Updated body",
  });
  vi.spyOn(f.workspace, "reconcile").mockRejectedValueOnce(
    new ReadError("unavailable", "Relay read failed (503)", 503),
  );
  await act(async () => f.deliver(eventDto(update)));
  expect(screen.getByRole("link", { name: "Research plan" })).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  const load = vi
    .spyOn(f.workspace, "list")
    .mockRejectedValueOnce(
      new ReadError("unavailable", "Relay read failed (503)", 503),
    );
  fireEvent.click(await screen.findByRole("button", { name: "Refresh docs" }));
  await act(async () => {
    await Promise.allSettled([load.mock.results.at(-1)?.value]);
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("link", { name: "Research plan" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Refresh docs" }));
  await screen.findByRole("link", { name: "Revised plan" });
  expect(refresh()).toBeNull();
});

it("opens the current revision after the index fails to reconcile a live edit", async () => {
  const f = await workspaceFixture({ live: true });
  const doc = f.seed("Research plan", "Original body");
  render(<WorkingDocsCommunity workspace={f.workspace} />);
  const row = await screen.findByRole("link", { name: doc.title });
  const updated = await f.edit(f.carl, doc, {
    title: "Revised plan",
    markdown: "Updated body",
  });
  vi.spyOn(f.workspace, "reconcile").mockRejectedValueOnce(
    new ReadError("unavailable", "Relay read failed (503)", 503),
  );
  await act(async () => f.deliver(eventDto(updated)));
  expect(screen.getByRole("button", { name: "Refresh docs" })).toBeVisible();
  fireEvent.click(row);
  expect(
    await screen.findByRole("article", { name: "Revised plan" }),
  ).toBeVisible();
});

it("opens the current revision while the index is reconciling a live edit", async () => {
  const f = await workspaceFixture({ live: true });
  const doc = f.seed("Research plan", "Original body");
  render(<WorkingDocsCommunity workspace={f.workspace} />);
  const row = await screen.findByRole("link", { name: doc.title });
  const updated = await f.edit(f.carl, doc, {
    title: "Revised plan",
    markdown: "Updated body",
  });
  const pending = gate();
  const reconcile = f.workspace.reconcile;
  vi.spyOn(f.workspace, "reconcile").mockImplementationOnce(async (...args) => {
    await pending.promise;
    return reconcile(...args);
  });
  try {
    await act(async () => f.deliver(eventDto(updated)));
    fireEvent.click(row);
    expect(
      await screen.findByRole("article", { name: "Revised plan" }),
    ).toBeVisible();
  } finally {
    await act(async () => pending.release());
  }
});

it.each([
  "connecting",
  "pending",
  "retrying",
  "mounted during an outage",
  "recovered",
  "replay limited",
  "lost during permissions",
] as const)(
  "reads the current revision when the index has uncertain live coverage (%s)",
  async (coverage) => {
    const authority = gate();
    let holdAuthority = coverage === "lost during permissions";
    const f = await workspaceFixture({ live: true }, (session) => ({
      ...session,
      snapshotRead: async (filters, options) => {
        if (
          holdAuthority &&
          filters.some((filter) => filter.kinds?.includes(39001))
        ) {
          holdAuthority = false;
          await authority.promise;
        }
        return session.snapshotRead?.(filters, options) ?? [];
      },
    }));
    const doc = f.seed("Indexed plan", "Original body");
    const route = (
      status: LiveRoute["status"],
      replay: LiveRoute["replay"] = "unknown",
    ): LiveRoute => ({
      id: `channel:${doc.channel}`,
      channelId: doc.channel,
      status,
      replay,
    });
    if (coverage === "connecting")
      f.setLiveSnapshot({ status: "connecting", routes: [] });
    if (coverage === "mounted during an outage")
      f.setLiveSnapshot({ status: "retrying", routes: [] });
    if (coverage === "pending")
      f.setLiveSnapshot({ status: "connected", routes: [route("pending")] });
    render(<WorkingDocsCommunity workspace={f.workspace} />);
    const row = await screen.findByRole("link", { name: doc.title });
    await f.edit(f.carl, doc, {
      title: "Current plan",
      markdown: "Updated body",
    });
    if (coverage === "lost during permissions") {
      fireEvent.click(row);
      expect(
        screen.getByRole("article", { name: "Loading doc" }),
      ).toBeVisible();
    }
    if (coverage === "recovered" || coverage === "lost during permissions")
      act(() => {
        f.setLiveSnapshot({ status: "retrying", routes: [] });
        f.setLiveSnapshot({ status: "connected", routes: [route("live")] });
      });
    if (coverage === "retrying")
      act(() => f.setLiveSnapshot({ status: "retrying", routes: [] }));
    if (coverage === "mounted during an outage")
      act(() => {
        f.setLiveSnapshot({ status: "connecting", routes: [] });
        f.setLiveSnapshot({ status: "connected", routes: [route("live")] });
      });
    if (coverage === "replay limited")
      act(() => {
        f.setLiveSnapshot({
          status: "connected",
          routes: [route("live", "limited")],
        });
        f.setLiveSnapshot({ status: "connected", routes: [route("live")] });
      });
    if (coverage === "lost during permissions")
      await act(async () => authority.release());
    else fireEvent.click(row);
    expect(
      await screen.findByRole("article", { name: "Current plan" }),
    ).toBeVisible();
  },
);

it.each(["connection", "channel route"] as const)(
  "reads the current revision after refreshing the index during a %s outage",
  async (outage) => {
    const f = await workspaceFixture({ live: true });
    const doc = f.seed("Original plan", "Original body");
    const route = (status: LiveRoute["status"]): LiveRoute => ({
      id: `channel:${doc.channel}`,
      channelId: doc.channel,
      status,
      replay: status === "limited" ? "limited" : "unknown",
    });
    render(<WorkingDocsCommunity workspace={f.workspace} />);
    await screen.findByRole("link", { name: doc.title });
    act(() => {
      if (outage === "connection")
        f.setLiveSnapshot({ status: "retrying", routes: [] });
      else
        f.setLiveSnapshot({
          status: "connected",
          routes: [route("limited")],
        });
    });
    await f.edit(f.carl, doc, {
      title: "Refreshed plan",
      markdown: "Refreshed body",
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh docs" }));
    const row = await screen.findByRole("link", { name: "Refreshed plan" });
    await f.edit(f.carl, doc, {
      title: "Current plan",
      markdown: "Current body",
    });
    act(() => {
      f.setLiveSnapshot({
        status: "connected",
        routes: [route("pending")],
      });
      f.setLiveSnapshot({ status: "connected", routes: [route("live")] });
    });
    fireEvent.click(row);
    expect(
      await screen.findByRole("article", { name: "Current plan" }),
    ).toBeVisible();
  },
);

it("keeps the current revision when a live edit arrives as the reader subscribes", async () => {
  let onFollow:
    | ((listener: Parameters<RelaySession["artifacts"]["follow"]>[1]) => void)
    | undefined;
  const f = await workspaceFixture({ live: true }, (session) => ({
    ...session,
    artifacts: {
      ...session.artifacts,
      follow: (channels, listener, revoked) => {
        const stop = session.artifacts.follow(channels, listener, revoked);
        const deliver = onFollow;
        onFollow = undefined;
        deliver?.(listener);
        return stop;
      },
    },
  }));
  const doc = f.seed("Indexed plan", "Original body");
  render(<WorkingDocsCommunity workspace={f.workspace} />);
  const row = await screen.findByRole("link", { name: doc.title });
  const updated = await f.edit(f.carl, doc, {
    title: "Live plan",
    markdown: "Updated body",
  });
  onFollow = (listener) => listener([eventDto(updated)]);
  fireEvent.click(row);
  expect(
    await screen.findByRole("article", { name: "Live plan" }),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Back to docs" }));
  fireEvent.click(await screen.findByRole("link", { name: "Live plan" }));
  expect(screen.getByRole("article", { name: "Live plan" })).toBeVisible();
});

it.each(["membership omitted", "membership returned", "made private"] as const)(
  "hides a cached Doc after losing read access (%s)",
  async (accessChange) => {
    let sharingAsOwner: NonNullable<RelaySession["snapshotRead"]> | undefined;
    const f = await workspaceFixture({ live: true }, (session) => ({
      ...session,
      snapshotRead: async (filters, options) => {
        if (
          sharingAsOwner &&
          filters.some((filter) => filter.kinds?.includes(39001))
        )
          return sharingAsOwner(filters, options);
        return session.snapshotRead?.(filters, options) ?? [];
      },
    }));
    const doc = f.seed("Private plan", "## Private content");
    const storage = f.channels.get(doc.channel);
    if (!storage) throw new Error("Missing fixture storage");
    storage.creator = f.sam.pubkey;
    storage.roles = { [f.sam.pubkey]: "owner" };
    if (accessChange === "made private") {
      storage.visibility = "public";
      storage.joinRole = "guest";
    } else storage.roles[f.viewer.pubkey] = "guest";
    render(<WorkingDocsCommunity workspace={f.workspace} />);
    const row = await screen.findByRole("link", { name: doc.title });
    if (accessChange === "made private") storage.visibility = "private";
    else delete storage.roles[f.viewer.pubkey];
    storage.updated++;
    if (accessChange !== "membership omitted")
      sharingAsOwner = async (filters) =>
        (await f.client(f.sam).query(filters)).map(eventDto);
    fireEvent.click(row);
    const article = within(await screen.findByRole("article", { name: "Doc" }));
    expect(await article.findByRole("alert")).toHaveTextContent(
      /no longer have access/i,
    );
    expect(
      article.queryByRole("heading", { name: "Private content" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to docs" }));
    expect(screen.queryByRole("link", { name: doc.title })).toBeNull();
  },
);

it("lists and searches readable docs across creators and opens them without re-reading the body", async () => {
  const authority = gate();
  const f = await workspaceFixture({ live: true }, (session) => ({
    ...session,
    snapshotRead: async (filters, options) => {
      if (filters.some((filter) => filter.kinds?.includes(39001)))
        await authority.promise;
      return session.snapshotRead?.(filters, options) ?? [];
    },
  }));
  const mine = f.seed("My plan", "Updated by my agent");
  await f.edit(f.carl, mine, { title: mine.title, markdown: mine.markdown });
  const agent = f.seed("Agent outline", "Updated by a human");
  const other = f.seed("Research plan", "## A shared document");
  const privateDoc = f.seed("Private plan", "Private content");
  const agentStorage = f.channels.get(agent.channel);
  const sharedStorage = f.channels.get(other.channel);
  const privateStorage = f.channels.get(privateDoc.channel);
  if (!agentStorage || !sharedStorage || !privateStorage)
    throw new Error("Missing fixture storage");
  agentStorage.creator = f.carl.pubkey;
  sharedStorage.creator = f.sam.pubkey;
  sharedStorage.roles = { [f.sam.pubkey]: "owner", [f.viewer.pubkey]: "guest" };
  privateStorage.creator = f.carl.pubkey;
  privateStorage.roles = { [f.carl.pubkey]: "owner" };

  render(<WorkingDocsCommunity workspace={f.workspace} />);
  const list = within(await screen.findByRole("list", { name: "Docs" }));
  expect(list.getAllByRole("listitem")[0]).toContainElement(
    list.getByRole("button", { name: "New doc" }),
  );
  await within(await list.findByRole("link", { name: mine.title })).findByTitle(
    "Last edited by Carl",
  );
  expect(list.getByRole("link", { name: agent.title })).toBeVisible();
  expect(list.getByRole("link", { name: other.title })).toBeVisible();
  expect(list.queryByRole("link", { name: privateDoc.title })).toBeNull();

  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "plan" },
  });
  expect(list.queryByRole("button", { name: "New doc" })).toBeNull();
  expect(list.getByRole("link", { name: mine.title })).toBeVisible();
  expect(list.getByRole("link", { name: other.title })).toBeVisible();
  expect(list.queryByRole("link", { name: agent.title })).toBeNull();

  const queryCount = f.queries.length;
  try {
    fireEvent.click(list.getByRole("link", { name: other.title }));
    const article = screen.getByRole("article", { name: "Loading doc" });
    expect(
      within(article).queryByRole("heading", { name: "A shared document" }),
    ).not.toBeInTheDocument();
    expect(
      within(article).getByRole("combobox", { name: "Doc mode" }),
    ).toBeDisabled();
  } finally {
    await act(async () => authority.release());
  }
  const article = within(screen.getByRole("article", { name: other.title }));
  expect(
    article.getByRole("heading", { name: "A shared document" }),
  ).toBeVisible();
  const mode = article.getByRole("combobox", { name: "Doc mode" });
  expect(mode).toBeDisabled();
  expect(mode).toHaveTextContent("Viewing");
  expect(article.getByRole("group", { name: "Doc mode" })).toHaveAttribute(
    "aria-description",
    "You have read-only access.",
  );
  expect(
    f.queries
      .slice(queryCount)
      .flat()
      .some((filter) => filter.kinds?.includes(DOC_KIND)),
  ).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Back to docs" }));
  expect(screen.getByRole("searchbox")).toHaveValue("plan");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  expect(list.getAllByRole("listitem")[0]).toContainElement(
    list.getByRole("button", { name: "New doc" }),
  );
});
