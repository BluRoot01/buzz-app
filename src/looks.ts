/** A picture of a view: base64 `data` of media type `type`. */
export type CanvasPicture = Readonly<{ data: string; type: string }>;
export type TakePicture = () => Promise<CanvasPicture>;

/** Something done in a view as its viewer would do it. A click's `x` and `y`
 * are fractions of the view from its top left. `key` is one character or a
 * name such as Enter. */
export type CanvasInput =
  | Readonly<{ type: "click"; x: number; y: number }>
  | Readonly<{ type: "text"; text: string }>
  | Readonly<{
      type: "key";
      key: string;
      modifiers?: readonly ("shift" | "control" | "alt" | "meta")[];
    }>;
export type ActInView = (input: CanvasInput) => Promise<void>;

/** What an agent did with a view its owner has showing. */
export type Look = "looked" | "acted";

/** What one conversation's canvas panel does with looks. */
export type ChannelLooks = {
  /** A showing view offers its picture and, when it can, a way to act in
   * it. Returns how to withdraw them. */
  offer(itemId: string, take: TakePicture, act?: ActInView): () => void;
  /** Hears who looks at or acts in which view, so the viewer can be told. */
  watch(listener: (itemId: string, by: string, did: Look) => void): () => void;
};

/** What the views showing on this device let an agent see and do. A view
 * nobody is showing here offers nothing: an agent reaches only what its
 * owner sees. */
export function createCanvasLooks() {
  type Offer = { take: TakePicture; act?: ActInView | undefined };
  const offers = new Map<string, Offer>();
  const watchers = new Map<
    string,
    Set<(itemId: string, by: string, did: Look) => void>
  >();
  const key = (channelId: string, itemId: string) => `${channelId}\n${itemId}`;
  const tell = (channelId: string, itemId: string, by: string, did: Look) => {
    for (const listener of watchers.get(channelId) ?? [])
      listener(itemId, by, did);
  };
  return {
    in: (channelId: string): ChannelLooks => ({
      offer(itemId, take, act) {
        const at = key(channelId, itemId);
        const offer = { take, act };
        offers.set(at, offer);
        return () => {
          if (offers.get(at) === offer) offers.delete(at);
        };
      },
      watch(listener) {
        const heard = watchers.get(channelId) ?? new Set();
        watchers.set(channelId, heard);
        heard.add(listener);
        return () => {
          heard.delete(listener);
        };
      },
    }),
    /** Undefined when no view showing here offers that picture. The viewer
     * is told before it is taken. */
    take(channelId: string, itemId: string, by: string) {
      const offer = offers.get(key(channelId, itemId));
      if (!offer) return;
      tell(channelId, itemId, by, "looked");
      return offer.take();
    },
    /** Undefined when no view showing here can be acted in. The viewer is
     * told before anything is done. */
    act(channelId: string, itemId: string, by: string, input: CanvasInput) {
      const act = offers.get(key(channelId, itemId))?.act;
      if (!act) return;
      tell(channelId, itemId, by, "acted");
      return act(input);
    },
  };
}
export type CanvasLooks = ReturnType<typeof createCanvasLooks>;
