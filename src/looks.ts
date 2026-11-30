/** A picture of a view: base64 `data` of media type `type`. */
export type CanvasPicture = Readonly<{ data: string; type: string }>;
export type TakePicture = () => Promise<CanvasPicture>;

/** What one conversation's canvas panel does with looks. */
export type ChannelLooks = {
  /** A showing view offers its picture. Returns how to withdraw it. */
  offer(itemId: string, take: TakePicture): () => void;
  /** Hears who looks at which view, so the viewer can be told. */
  watch(listener: (itemId: string, by: string) => void): () => void;
};

/** The pictures the views showing on this device can give an agent. A view
 * nobody is showing here has none: an agent sees only what its owner does. */
export function createCanvasLooks() {
  const offers = new Map<string, TakePicture>();
  const watchers = new Map<string, Set<(itemId: string, by: string) => void>>();
  const key = (channelId: string, itemId: string) => `${channelId}\n${itemId}`;
  return {
    in: (channelId: string): ChannelLooks => ({
      offer(itemId, take) {
        const at = key(channelId, itemId);
        offers.set(at, take);
        return () => {
          if (offers.get(at) === take) offers.delete(at);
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
      const take = offers.get(key(channelId, itemId));
      if (!take) return;
      for (const listener of watchers.get(channelId) ?? [])
        listener(itemId, by);
      return take();
    },
  };
}
export type CanvasLooks = ReturnType<typeof createCanvasLooks>;
