import { writeFileSync } from "node:fs";
import { setTimeout as hold } from "node:timers/promises";
import { generateSecretKey } from "nostr-tools";
import { test, expect } from "./runner.mjs";

const AGENTS = 8;
const TURN_STEPS = 24;
const others = Array.from({ length: 6 }, (_, i) => `c${i}`);
const SETTLE_MS = 5_000;
const STREAM_MS = 20_000;
const STREAM_INTERVAL_MS = 25;
const SOAK_MS = Number(process.env.PERF_SOAK_MS ?? 360_000);
const SOAK_TICK_MS = 250;
const MINUTE_MS = 60_000;
const durations = {
  scriptMs: "ScriptDuration",
  layoutMs: "LayoutDuration",
  styleMs: "RecalcStyleDuration",
  taskMs: "TaskDuration",
};
const gauges = {
  heapBytes: "JSHeapUsedSize",
  nodes: "Nodes",
  listeners: "JSEventListeners",
};

// Each agent cycles 24-step turns triggered by a message in the viewed
// channel: start, streamed chunks and tool calls, then completion. Seq and
// turn ids only grow, so retained turns pile up toward the cap as in a long
// desktop session.
function agentStreams(app, triggers, channelOf) {
  const keys = Array.from({ length: AGENTS }, () => generateSecretKey());
  keys.forEach((key, i) =>
    app.serveProfile(key, { name: `Perf agent ${i + 1}`, is_agent: true }),
  );
  const state = keys.map(() => ({ seq: 0, step: 0, turn: 0 }));
  let frames = 0;
  const frame = (i) => {
    const s = state[i];
    const channelId = channelOf(i, s.turn);
    const turnId = `a${i}-t${s.turn}`;
    const base = {
      seq: ++s.seq,
      timestamp: new Date().toISOString(),
      channelId,
      sessionId: `session-${i}`,
      turnId,
    };
    let raw;
    if (s.step === 0)
      raw = {
        ...base,
        kind: "turn_started",
        payload: {
          triggeringEventIds: [triggers[(i + s.turn * AGENTS) % triggers.length]],
        },
      };
    else if (s.step === TURN_STEPS - 1)
      raw = { ...base, kind: "turn_completed", payload: {} };
    else if (s.step % 4 === 0)
      raw = {
        ...base,
        kind: "acp_read",
        payload: {
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "tool_call",
              toolCallId: `${turnId}-tool-${s.step}`,
              title: "buzz-dev-mcp__read_file",
              status: "completed",
              rawInput: { path: `/project/src/file-${s.step}.ts` },
              content: [
                {
                  type: "content",
                  content: { type: "text", text: "export const x = 1;\n" },
                },
              ],
            },
          },
        },
      };
    else
      raw = {
        ...base,
        kind: "acp_read",
        payload: {
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `Step ${s.step}: checking the build output and the failing test. `,
              },
            },
          },
        },
      };
    app.observer(raw, keys[i]);
    frames++;
    if (++s.step === TURN_STEPS) {
      s.step = 0;
      s.turn++;
    }
  };
  return {
    next: () => frame(frames % AGENTS),
    get frames() {
      return frames;
    },
    // True when no agent is inside a turn.
    get idle() {
      return state.every((s) => s.step === 0);
    },
  };
}

function counters(cdp) {
  const read = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    const value = (name) => {
      const found = metrics.find((m) => m.name === name)?.value;
      if (!Number.isFinite(found))
        throw new Error(`Missing browser counter ${name}`);
      return found;
    };
    return {
      ...Object.fromEntries(
        Object.entries(durations).map(([k, n]) => [k, value(n) * 1000]),
      ),
      ...Object.fromEntries(
        Object.entries(gauges).map(([k, n]) => [k, value(n)]),
      ),
    };
  };
  return {
    read,
    async collected() {
      await cdp.send("HeapProfiler.collectGarbage");
      return read();
    },
    spent: (from, to) =>
      Object.fromEntries(
        Object.keys(durations).map((k) => [k, to[k] - from[k]]),
      ),
    throttle: (rate) => cdp.send("Emulation.setCPUThrottlingRate", { rate }),
  };
}

const fixture = {
  productionBroker: true,
  channelIds: ["alpha", "beta", ...others],
  historyCounts: { alpha: 40, beta: 1 },
};
const triggersOf = (app) =>
  app.histories
    .get("primary/alpha")
    .slice(-16)
    .map((event) => event.id);
const ready = async (app, perf) => {
  await perf.setup("alpha");
  await expect
    .poll(() => app.relay.hasRoute("primary", "observer"))
    .toBe(true);
  await hold(SETTLE_MS);
};

// All agents work on recent messages in the channel being read: every frame
// updates rows on screen, the #4211/#4087 path.
test.describe("agent-stream", () => {
  test.use(fixture);
  for (let i = 1; i <= Number(process.env.PERF_REPEAT ?? 1); i++)
    test(`agent-stream sample ${i}`, async ({ app, page, perf }) => {
      test.setTimeout(180_000);
      const c = counters(perf.cdp);
      await ready(app, perf);
      const streams = agentStreams(app, triggersOf(app), () => "alpha");
      const startHeap = await c.collected();
      let spent, wallMs;
      try {
        await c.throttle(Number(process.env.PERF_CPU));
        const profile = process.env.PERF_CPU_PROFILE;
        if (profile) {
          await perf.cdp.send("Profiler.enable");
          await perf.cdp.send("Profiler.start");
        }
        const start = await c.read();
        const began = Date.now();
        while (Date.now() - began < STREAM_MS) {
          streams.next();
          await hold(STREAM_INTERVAL_MS);
        }
        wallMs = Date.now() - began;
        await hold(2_000);
        spent = c.spent(start, await c.read());
        if (profile) {
          const { profile: data } = await perf.cdp.send("Profiler.stop");
          writeFileSync(`${profile}-${i}.cpuprofile`, JSON.stringify(data));
        }
      } finally {
        await c.throttle(1);
      }
      const endHeap = await c.collected();
      while (streams.idle) streams.next();
      await expect(
        page
          .getByRole("region", { name: "Agent activity on this message" })
          .first(),
        "agent activity reached the viewed channel",
      ).toBeVisible();
      const per = (k) => spent[k] / streams.frames;
      const sample = {
        state: app.report.state,
        work: { frames: streams.frames, agents: AGENTS, wallMs },
        metrics: {
          taskMsPerFrame: per("taskMs"),
          scriptMsPerFrame: per("scriptMs"),
          styleMsPerFrame: per("styleMs"),
          layoutMsPerFrame: per("layoutMs"),
          taskMsPerSec: (spent.taskMs / (wallMs + 2_000)) * 1000,
          heapGrowthKBPerFrame:
            (endHeap.heapBytes - startHeap.heapBytes) / 1024 / streams.frames,
          nodesDelta: endHeap.nodes - startHeap.nodes,
          listenersDelta: endHeap.listeners - startHeap.listeners,
        },
      };
      app.report.measurements.push(sample);
      await perf.save(sample);
      expect(streams.frames).toBeGreaterThan(200);
    });
});

// A long session: agents work across the viewed and other channels while
// peers post elsewhere. Reports per-minute cost and post-GC heap so growth
// over the run is visible.
test.describe("agent-soak", () => {
  test.use(fixture);
  for (let i = 1; i <= Number(process.env.PERF_REPEAT ?? 1); i++)
    test(`agent-soak sample ${i}`, async ({ app, perf }) => {
      test.setTimeout(SOAK_MS + 180_000);
      const c = counters(perf.cdp);
      await ready(app, perf);
      const channels = ["alpha", ...others];
      const streams = agentStreams(
        app,
        triggersOf(app),
        (agent, turn) => channels[(agent + turn) % channels.length],
      );
      const minutes = [];
      let messages = 0;
      const startHeap = await c.collected();
      try {
        await c.throttle(Number(process.env.PERF_CPU));
        const began = Date.now();
        let minuteStart = await c.read();
        let ticks = 0;
        while (Date.now() - began < SOAK_MS) {
          for (let f = 0; f < 3; f++) streams.next();
          app.append(
            "primary",
            others[messages++ % others.length],
            `Agent update ${messages}: build passed, 3 files changed`,
            true,
            false,
          );
          ticks++;
          await hold(SOAK_TICK_MS);
          if (Date.now() - began >= (minutes.length + 1) * MINUTE_MS) {
            const end = await c.read();
            const spent = c.spent(minuteStart, end);
            await c.throttle(1);
            const heap = await c.collected();
            await c.throttle(Number(process.env.PERF_CPU));
            minutes.push({
              taskMsPerTick: spent.taskMs / ticks,
              scriptMsPerTick: spent.scriptMs / ticks,
              heapMB: heap.heapBytes / 2 ** 20,
              nodes: heap.nodes,
              listeners: heap.listeners,
            });
            ticks = 0;
            minuteStart = await c.read();
          }
        }
      } finally {
        await c.throttle(1);
      }
      const endHeap = await c.collected();
      expect(minutes.length).toBeGreaterThanOrEqual(2);
      const first = minutes[0];
      const last = minutes.at(-1);
      const sample = {
        state: app.report.state,
        work: { frames: streams.frames, messages, soakMs: SOAK_MS, minutes },
        metrics: {
          taskMsPerTickFirstMin: first.taskMsPerTick,
          taskMsPerTickLastMin: last.taskMsPerTick,
          taskMsPerTickGrowth: last.taskMsPerTick - first.taskMsPerTick,
          heapMBStart: startHeap.heapBytes / 2 ** 20,
          heapMBEnd: endHeap.heapBytes / 2 ** 20,
          heapGrowthMBPerMin:
            (last.heapMB - first.heapMB) / Math.max(1, minutes.length - 1),
          nodesDelta: endHeap.nodes - startHeap.nodes,
          listenersDelta: endHeap.listeners - startHeap.listeners,
        },
      };
      app.report.measurements.push(sample);
      await perf.save(sample);
    });
});
