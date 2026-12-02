// Local-only browser fixture. Every event is signed with ephemeral test keys; no network relay.
import { DraftsSentPage } from "../../src/features/drafts-sent/DraftsSentPage";
import { useKeyboardFocusVisibility } from "../../src/shared/design-system/useKeyboardFocusVisibility";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { ToastProvider } from "../../src/shared/design-system/ui/Toast";
import { Context } from "@deepseek-ai/cordis";
import { ChannelWorkspaceFixture } from "./channel-workspace";
import { provideNavigation } from "../../src/features/navigation/service";
import { PanelsService } from "../../src/features/panels/service";
import { PagesService } from "../../src/features/pages/service";
import { ConversationService } from "../../src/features/conversation/service";
import { PluginRuntime } from "../../src/plugins/runtime";
import { pluginUi } from "../../src/features/plugin-ui/service";
import scheduleManifest from "../../src/bundled/scheduled-messages/manifest.json";
import * as scheduledPlugin from "../../src/bundled/scheduled-messages/plugin.js";
import { createRelaySession } from "../../src/features/relay/session";
import {
  keypair,
  signed,
  bounds,
  metadata,
  roster,
  profile,
} from "../../src/features/relay/testing";
import { getPublicKey } from "nostr-tools";
import type { RelayEvent } from "../../src/features/relay/events";
import type { OutgoingEvent } from "../../src/features/relay/outbox";
import {
  browserOutboxStorage,
  PublishRejected,
} from "../../src/features/relay/outbox";
import "../../src/shared/styles/globals.css";
const params = new URLSearchParams(location.search);
function fixtureKey(role: string) {
  if (!params.has("scheduleRecovery")) return keypair();
  const key = `fixture-scheduling-${role}`;
  const raw = localStorage.getItem(key);
  if (raw) {
    const secret = Uint8Array.from(JSON.parse(raw));
    return { secret, pubkey: getPublicKey(secret) };
  }
  const fresh = keypair();
  localStorage.setItem(key, JSON.stringify(Array.from(fresh.secret)));
  return fresh;
}
const viewer = fixtureKey("viewer"),
  relay = fixtureKey("relay");
const alex = fixtureKey("alex");
const anotherAlex = fixtureKey("another-alex");
const richSchedule = params.has("scheduledRich");
const dmSchedule = params.get("scheduledDm");
const mentionRace = params.has("scheduleMentionRace");
let releaseProfile: () => void;
let profileRequested: () => void;
const heldProfile = new Promise<void>((resolve) => {
  releaseProfile = resolve;
});
const profileRead = new Promise<void>((resolve) => {
  profileRequested = resolve;
});
const confirmed: RelayEvent[] = params.has("scheduleRecovery")
  ? JSON.parse(localStorage.getItem("fixture-scheduled-thread") ?? "[]")
  : [];
const rejected = new Set<string>();
let saved: readonly OutgoingEvent[] = [];
const attachmentSources = new Map<string, string>();
const uploadProgress = new Map<string, (sent: number, total: number) => void>();
const attachmentOrigin = "https://attachments.invalid";
const general = params.has("scheduled")
  ? "11111111-1111-4111-8111-111111111111"
  : "general";
const root = new Context();
const runtime = new PluginRuntime(root, async () => scheduledPlugin);
root.provide("react", React);
root.provide("ui", pluginUi);
const extensions = new ConversationService(root);
const panels = new PanelsService(root);
const pages = new PagesService(root);
// This embedded workspace has no page outlet. It exposes the same API to
// plugins, but indexing a page here would claim a destination it cannot open.
if (!params.has("scheduledPage")) pages.register = () => {};
const scheduleInfo = {
  manifest: { ...scheduleManifest, apiVersion: 1 as const },
  enabled: true,
  source: "bundled" as const,
  revision: "bundled",
  previous: null,
  reloadable: false,
  error: null,
};
function setSchedulingPlugin(enabled: boolean) {
  sessionStorage.setItem("fixture.scheduling-disabled", enabled ? "0" : "1");
  runtime.reconcile(params.has("scheduled") && enabled ? [scheduleInfo] : []);
}
const owner = createRelaySession(
  {
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    scope: attachmentOrigin,
    ...(params.has("scheduled")
      ? {
          scheduledMessages: {
            sign: async (
              template: Parameters<typeof signed>[1],
              signal: AbortSignal,
            ) => {
              if (params.has("holdScheduleSign"))
                await fetch("/fixture/schedule-sign", { signal });
              return signed(viewer, template);
            },
            request: async (body: unknown, signal: AbortSignal) =>
              fetch("/fixture/scheduled", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
                signal,
              }),
          },
        }
      : {}),

    media: (url) => attachmentSources.get(url),
    ...(params.has("attachments")
      ? {
          async uploadAttachment(
            file: File,
            signal: AbortSignal,
            progress?: (sent: number, total: number) => void,
          ) {
            if (progress)
              uploadProgress.set(file.name, (sent, total) => {
                if (!signal.aborted) progress(sent, total);
              });
            if (params.has("uploadRequests")) {
              const response = await fetch("/api/relay/upload", {
                method: "POST",
                credentials: "same-origin",
                headers: {
                  "Content-Type": file.type || "application/octet-stream",
                },
                body: file,
                signal,
              });
              await response.body?.cancel();
              signal.throwIfAborted();
              if (!response.ok)
                throw new Error("Upload failed. Retry or remove this file.");
            }
            const digest = await crypto.subtle.digest(
              "SHA-256",
              await file.arrayBuffer(),
            );
            signal.throwIfAborted();
            const sha256 = Array.from(new Uint8Array(digest), (byte) =>
              byte.toString(16).padStart(2, "0"),
            ).join("");
            const url = `${attachmentOrigin}/media/${sha256}`;
            attachmentSources.set(
              url,
              /^(image|video)\//.test(file.type)
                ? URL.createObjectURL(file)
                : `/api/relay/media?url=${encodeURIComponent(url)}`,
            );
            return {
              name: file.name,
              url,
              size: file.size,
              type: file.type || "application/octet-stream",
              sha256,
            };
          },
        }
      : {}),
    async query(filters) {
      const filter = filters[0];
      if (!filter) throw new Error("Missing fixture query filter");
      const members = [
        viewer.pubkey,
        ...(mentionRace || richSchedule || dmSchedule ? [alex.pubkey] : []),
        ...(richSchedule ? [anotherAlex.pubkey] : []),
      ];
      if (
        filter.kinds?.length === 1 &&
        filter.kinds[0] === 39002 &&
        filter["#d"]?.[0] === general
      )
        return [roster(relay, general, members)];
      if (filter.kinds?.includes(39002) || filter.kinds?.includes(39000))
        return [
          roster(relay, general, members),
          metadata(
            relay,
            general,
            "General",
            undefined,
            dmSchedule ? [["t", "dm"]] : [],
          ),

          ...(params.has("random")
            ? [
                roster(relay, "random", [viewer.pubkey]),
                metadata(relay, "random", "Random"),
              ]
            : []),
        ];
      if (filter.kinds?.includes(0)) {
        if (mentionRace && filter.authors?.includes(alex.pubkey)) {
          profileRequested();
          await heldProfile;
          return [
            profile(viewer, { name: "You" }),
            profile(alex, { name: "Alex" }),
          ];
        }
        return [
          profile(viewer, { name: "You" }),
          ...(dmSchedule
            ? [
                profile(alex, {
                  name: "Alex",
                  ...(dmSchedule === "agent" ? { is_agent: true } : {}),
                }),
              ]
            : []),
          ...(richSchedule
            ? [
                profile(alex, { name: "Alex" }),
                profile(anotherAlex, { name: "Alex" }),
              ]
            : []),
        ];
      }
      if (filter.ids)
        return confirmed.filter((event) => filter.ids?.includes(event.id));
      const channel = filter["#h"]?.[0] ?? general;
      return [
        ...confirmed.filter((event) =>
          event.tags.some((tag) => tag[0] === "h" && tag[1] === channel),
        ),
        bounds(relay, channel, "head", {
          has_more: false,
          next_cursor: null,
        }),
      ];
    },
    writer: {
      kinds: [9, 40003],
      async sign(event) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return signed(viewer, event);
      },
      async publish(event) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        if (event.content.includes("reject") && !rejected.has(event.id)) {
          rejected.add(event.id);
          throw new PublishRejected("Fixture relay rejected this message once");
        }
        if (!confirmed.some((old) => old.id === event.id))
          confirmed.push(event);
      },
    },
  },
  {
    outboxStorage: params.has("durable")
      ? browserOutboxStorage(`fixture:${crypto.randomUUID()}`)
      : {
          load: () => saved,
          save: (next) => {
            saved = next;
          },
        },
  },
);
async function ensureFixtureRoster() {
  const { channels } = owner.session;
  channels.ensureList();
  const ready = () =>
    channels
      .list()
      .channels.some(
        (channel) =>
          channel.id === general && channel.members?.includes(viewer.pubkey),
      );
  if (ready()) return;
  await new Promise<void>((resolve, reject) => {
    const stop = channels.subscribeList(() => {
      if (ready()) {
        stop();
        resolve();
      } else if (channels.list().status === "error") {
        stop();
        reject(new Error("Could not load the fixture channel roster"));
      }
    });
  });
}

// Observable delivery barrier for keyboard workflows; the fixture never uses real keys.
Object.assign(window, {
  composerFixture: {
    draftDeliveryLock: () =>
      `buzz-scheduled-write:${attachmentOrigin}:${viewer.pubkey}:draft:${general}`,
    profileRead: () => profileRead,
    releaseProfile: () => releaseProfile(),
    async seedScheduled() {
      await ensureFixtureRoster();
      for (const [offset, content] of [
        [1, "Review tomorrow’s launch notes"],
        [2, "Share the weekly update"],
      ] as const)
        await owner.session.scheduledMessages?.create({
          destination: { channelId: general, name: "General" },
          content: mentionRace && offset === 1 ? `@Alex ${content}` : content,
          ...(mentionRace && offset === 1 ? { mentions: [alex.pubkey] } : {}),
          sendAt: Date.now() + offset * 86400000,
        });
    },
    async seedDmSchedule() {
      await ensureFixtureRoster();
      await owner.session.profiles.ensure([alex.pubkey]);
      await owner.session.scheduledMessages?.create({
        destination: { channelId: general, name: "Direct message" },
        sendAt: Date.now() + 86400000,
        content: "Follow up in this direct message",
      });
    },
    async seedRichSchedule() {
      await ensureFixtureRoster();
      const root = signed(viewer, {
        kind: 9,
        content: "Thread root for the launch",
        tags: [["h", general]],
      });
      const parent = signed(viewer, {
        kind: 9,
        content: "Reply with the checklist",
        tags: [
          ["h", general],
          ["e", root.id, "", "reply"],
        ],
      });
      confirmed.push(root, parent);
      if (params.has("scheduleRecovery"))
        localStorage.setItem(
          "fixture-scheduled-thread",
          JSON.stringify([root, parent]),
        );
      const hash = "1".repeat(64);
      await owner.session.scheduledMessages?.create({
        destination: {
          channelId: general,
          name: "General",
          threadRootId: root.id,
        },
        parentId: parent.id,
        sendAt: Date.now() + 86400000,
        content: `@Alex (${alex.pubkey}) @Alex (${anotherAlex.pubkey}) **Checklist**`,
        mentions: [alex.pubkey, anotherAlex.pubkey],
        attachments: [
          {
            name: "Checklist.pdf",
            url: `${attachmentOrigin}/media/${hash}.pdf`,
            type: "application/pdf",
            size: 135,
            sha256: hash,
          },
        ],
      });
    },
    publishedRows: () => confirmed,
    reportUploadProgress: (name: string, sent: number, total: number) =>
      uploadProgress.get(name)?.(sent, total),
    pending: () =>
      owner.session.outbox?.snapshot().map((item) => ({
        kind: item.event.kind,
        content: item.event.content,
        delivery: item.delivery,
      })),
    setSchedulingPlugin,
    published: () =>
      confirmed.map((event) => ({
        content: event.content,
        channel: event.tags.find((tag) => tag[0] === "h")?.[1],
      })),
  },
});
const navigationHost = provideNavigation(root);
const snapshot = Object.freeze({
  scope: `${attachmentOrigin}:${viewer.pubkey}`,
  origin: attachmentOrigin,
  status: "ready" as const,
  generation: 0,
  session: owner.session,
  viewer: viewer.pubkey,
});
const data = {
  snapshot: () => snapshot,
  subscribe: () => () => {},
  retry() {},
  disconnect() {},
  clearCache: owner.clearCache,
};
root.provide("relay", data);
setSchedulingPlugin(
  sessionStorage.getItem("fixture.scheduling-disabled") !== "1",
);
const container = document.getElementById("root");
if (!container) throw new Error("Missing fixture root");
function Fixture() {
  useKeyboardFocusVisibility();
  const configured = React.useSyncExternalStore(
    pages.subscribe,
    pages.snapshot,
  );
  const [drafts, setDrafts] = React.useState(
    () => sessionStorage.getItem("fixture.drafts-page") === "1",
  );
  const Scheduled = configured.find(
    (page) => page.pluginId === scheduleManifest.id,
  )?.component;
  return (
    <ToastProvider>
      <div style={{ height: "100vh" }}>
        {params.has("scheduledPage") ? (
          <>
            <button
              type="button"
              onClick={() => {
                sessionStorage.setItem(
                  "fixture.drafts-page",
                  drafts ? "0" : "1",
                );
                setDrafts(!drafts);
              }}
            >
              {drafts ? "Scheduled" : "Drafts & sent"}
            </button>
            {drafts ? (
              <DraftsSentPage
                relay={data}
                navigator={navigationHost.navigation}
                panels={panels}
                extensions={extensions}
              />
            ) : Scheduled ? (
              <Scheduled />
            ) : null}
          </>
        ) : (
          <ChannelWorkspaceFixture
            host={navigationHost}
            relay={data}
            panels={panels}
            pages={pages}
            extensions={extensions}
          />
        )}
      </div>
    </ToastProvider>
  );
}
createRoot(container).render(<Fixture />);
