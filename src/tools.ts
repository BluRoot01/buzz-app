import type { AddedTool, BuzzClient } from "./host";
import {
  closeItem,
  describeScene,
  openItem,
  setDriver,
  updateItem,
  type CanvasScene,
} from "./scene";
import {
  readScene,
  saveScene,
  SceneConflict,
  type ScenePublish,
  type SceneRead,
} from "./store";
import type { CanvasInput, CanvasLooks } from "./looks";
import type { CanvasViews } from "./view";

const string = (args: Record<string, unknown>, key: string) => {
  const value = args[key];
  if (typeof value !== "string" || !value)
    throw new Error(`${key} is required.`);
  return value;
};

const MODIFIERS = ["shift", "control", "alt", "meta"] as const;

/** What `canvas_act` was asked to do, or a throw saying what is missing. */
function canvasInput(args: Record<string, unknown>): CanvasInput {
  switch (args.action) {
    case "click": {
      const { x, y } = args;
      if (
        typeof x !== "number" ||
        typeof y !== "number" ||
        !(x >= 0 && x <= 1 && y >= 0 && y <= 1)
      )
        throw new Error(
          "A click needs x and y, each from 0 to 1 as a fraction of the view.",
        );
      return { type: "click", x, y };
    }
    case "text":
      return { type: "text", text: string(args, "text") };
    case "key": {
      const held = Array.isArray(args.modifiers) ? args.modifiers : [];
      return {
        type: "key",
        key: string(args, "key"),
        modifiers: MODIFIERS.filter((modifier) => held.includes(modifier)),
      };
    }
    default:
      throw new Error("action is click, text or key.");
  }
}

/** The agent reads and saves the scene as itself, on its own connection, so
 * the relay applies the agent's access to the channel, not its owner's. */
export function canvasTools(
  views: CanvasViews,
  /** Shows a view's tab beside the conversation, or the canvas's own, when
   * the owner is viewing it. */
  show: (channelId: string, rootId?: string, view?: string) => boolean,
  looks: Pick<CanvasLooks, "take" | "act">,
): AddedTool[] {
  const read =
    (client: BuzzClient): SceneRead =>
    (filters) =>
      client.query(filters as Parameters<BuzzClient["query"]>[0]);
  const publish =
    (client: BuzzClient): ScenePublish =>
    (template) =>
      client.publish(template);
  const channel = (context: { channel?: string | undefined }) => {
    if (!context.channel)
      throw new Error("There is no conversation here to hold a canvas.");
    return context.channel;
  };
  const report = (scene: CanvasScene, note?: string) =>
    JSON.stringify({ ...describeScene(scene, views), ...(note && { note }) });
  /** Applies `update` to the relay's current scene, once more on a conflict. */
  async function change(
    client: BuzzClient,
    channelId: string,
    update: (scene: CanvasScene) => CanvasScene,
    steering = false,
  ) {
    for (let attempt = 0; ; attempt++) {
      const saved = await readScene(read(client), channelId, views);
      const { driver } = saved.scene;
      if (!steering && driver && driver !== client.pubkey)
        throw new Error(
          "Someone else is driving this canvas. Call canvas_drive to take the wheel first, and only when asked to.",
        );
      try {
        client.signal?.throwIfAborted();
        return (
          await saveScene(
            publish(client),
            channelId,
            saved,
            update(saved.scene),
          )
        ).scene;
      } catch (error) {
        if (!(error instanceof SceneConflict) || attempt) throw error;
      }
    }
  }
  const tool = (
    name: string,
    description: string,
    properties: Record<string, object>,
    required: string[],
    call: AddedTool["call"],
  ): AddedTool => ({
    name,
    description,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
    call,
  });
  const str = { type: "string" };
  return [
    tool(
      "canvas_read",
      "Read this conversation's canvas: the views on it, what each shows, which is in front, who is driving and the view types you can open. This is a description, not a picture.",
      {},
      [],
      async (client, context) =>
        report((await readScene(read(client), channel(context), views)).scene),
    ),
    tool(
      "canvas_look",
      "See one view on this conversation's canvas as a picture of what your owner sees now, their signed-in pages included. The canvas tells them you looked. Works only while your owner has the view showing in the desktop app.",
      { id: { ...str, description: "Omit for the view in front." } },
      [],
      async (client, context, args) => {
        const id = channel(context);
        // Read as the agent first: the relay decides whether it may see this canvas.
        const { scene } = await readScene(read(client), id, views);
        const item = scene.items.find(
          (item) =>
            item.id === (typeof args.id === "string" ? args.id : scene.active),
        );
        if (!item) throw new Error("There is no such view on this canvas.");
        client.signal?.throwIfAborted();
        const picture = await looks.take(id, item.id, client.pubkey);
        if (!picture)
          throw new Error(
            "There is no picture of that view: only a browser view your owner has showing in the desktop app can be seen. canvas_read describes it instead.",
          );
        const shows = views.get(item.type)?.describe(item.state);
        return { ...picture, ...(shows && { text: shows }) };
      },
    ),
    tool(
      "canvas_act",
      "Click, type or press a key in one view on this conversation's canvas, as your owner would, their signed-in pages included. The canvas tells them you acted. Works only while your owner has a browser view showing in the desktop app. Call canvas_look first to see where things are, and again to see the result.",
      {
        action: {
          ...str,
          enum: ["click", "text", "key"],
          description:
            "click: at x and y. text: types text where the cursor is, so click a field first. key: presses one key.",
        },
        x: {
          type: "number",
          description:
            "For click: how far across the view, from 0 at its left edge to 1 at its right.",
        },
        y: {
          type: "number",
          description:
            "For click: how far down the view, from 0 at its top edge to 1 at its bottom.",
        },
        text: { ...str, description: "For text: what to type." },
        key: {
          ...str,
          description:
            "For key: one character, or Enter, Tab, Escape, Backspace, Delete, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End, PageUp or PageDown.",
        },
        modifiers: {
          type: "array",
          items: { ...str, enum: ["shift", "control", "alt", "meta"] },
          description: "For key: keys held with it.",
        },
        id: { ...str, description: "Omit for the view in front." },
      },
      ["action"],
      async (client, context, args) => {
        const id = channel(context);
        const { scene } = await readScene(read(client), id, views);
        if (scene.driver && scene.driver !== client.pubkey)
          throw new Error(
            "Someone else is driving this canvas. Call canvas_drive to take the wheel first, and only when asked to.",
          );
        const item = scene.items.find(
          (item) =>
            item.id === (typeof args.id === "string" ? args.id : scene.active),
        );
        if (!item) throw new Error("There is no such view on this canvas.");
        const input = canvasInput(args);
        client.signal?.throwIfAborted();
        const done = looks.act(id, item.id, client.pubkey, input);
        if (!done)
          throw new Error(
            "That view cannot be acted in: only a browser view your owner has showing in the desktop app can.",
          );
        await done;
        return "Done. Call canvas_look to see what the view shows now.";
      },
    ),
    tool(
      "canvas_open",
      "Open a view on this conversation's canvas and bring it to the front, for everyone following. Reusing an id replaces that view. Shows the canvas beside the conversation when your owner is viewing it.",
      {
        type: {
          ...str,
          description: "A view type from canvas_read's viewTypes.",
        },
        state: {
          type: "object",
          description:
            "What the view shows; its shape belongs to the view type. Copy it from a view of that type in canvas_read.",
        },
        title: { ...str, description: "The view's tab name." },
        id: { ...str, description: "Omit for a new view." },
      },
      ["type", "state"],
      async (client, context, args) => {
        const id = channel(context);
        const scene = await change(client, id, (current) =>
          openItem(current, views, {
            type: string(args, "type"),
            state: args.state,
            ...(typeof args.title === "string" && { title: args.title }),
            ...(typeof args.id === "string" && { id: args.id }),
          }),
        );
        return report(
          scene,
          show(
            id,
            context.root,
            scene.active === scene.items[0]?.id ? undefined : scene.active,
          )
            ? "Shown beside the conversation."
            : "Saved. Your owner is not viewing this conversation in the desktop app now.",
        );
      },
    ),
    tool(
      "canvas_update",
      "Change what one view on the canvas shows, such as its address or position, for everyone following.",
      { id: str, state: { type: "object" } },
      ["id", "state"],
      async (client, context, args) =>
        report(
          await change(client, channel(context), (current) =>
            updateItem(current, views, string(args, "id"), args.state),
          ),
        ),
    ),
    tool(
      "canvas_close",
      "Close one view on the canvas.",
      { id: str },
      ["id"],
      async (client, context, args) =>
        report(
          await change(client, channel(context), (current) =>
            closeItem(current, string(args, "id")),
          ),
        ),
    ),
    tool(
      "canvas_drive",
      "Take the wheel of the canvas, so people following see what you open, or hand it back. Taking it from a person interrupts them: do it only when asked.",
      { drive: { type: "boolean" } },
      ["drive"],
      async (client, context, args) =>
        report(
          await change(
            client,
            channel(context),
            (current) =>
              args.drive === true
                ? setDriver(current, client.pubkey)
                : current.driver === client.pubkey
                  ? setDriver(current)
                  : current,
            true,
          ),
        ),
    ),
  ];
}
