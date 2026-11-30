import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { Tabs } from "../../shared/design-system/ui/Tabs";
import { BrowserIcon, PlusIcon } from "../../shared/design-system/icons";
import {
  activateItem,
  closeItem,
  openItem,
  setDriver,
  updateItem,
  type CanvasItem,
  type CanvasScene,
} from "./scene";
import type { ChannelLooks, Look } from "./looks";
import type { CanvasChannel } from "./store";
import type { CanvasViews } from "./view";
import styles from "./CanvasPanel.module.css";

type Edit = (scene: CanvasScene) => CanvasScene;

/** How long the canvas says an agent looked at it or acted in it. */
const LOOKED = 8000;

/** Applies each edit that still makes sense: a view it changed may be gone. */
const replay = (scene: CanvasScene, edits: readonly Edit[]) =>
  edits.reduce((current, edit) => {
    try {
      return edit(current);
    } catch {
      return current;
    }
  }, scene);

/** A channel's canvas: the views on it, who is driving, and whether this
 * viewer follows them. Following is this viewer's own choice and is never
 * saved; everything else is the shared scene. */
export function CanvasPanel({
  channel,
  views,
  viewer,
  name,
  looks,
}: {
  channel: CanvasChannel;
  views: CanvasViews;
  viewer: string;
  name(pubkey: string): string;
  /** Lets agents asked to look see this viewer's views, and says so here. */
  looks?: ChannelLooks | undefined;
}) {
  const shared = useSyncExternalStore(channel.subscribe, channel.snapshot);
  const types = useSyncExternalStore(views.subscribe, views.list);
  // Set while this viewer looks around alone instead of following the driver:
  // the scene they left, and what they have done to it since.
  const [own, setOwn] = useState<{ base: CanvasScene; edits: Edit[] }>();
  // Who just looked at or acted in a view here, shown for a while.
  const [looked, setLooked] = useState<{ by: string; did: Look }>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = looks?.watch((_item, by, did) => {
      setLooked({ by, did });
      clearTimeout(timer);
      timer = setTimeout(() => setLooked(undefined), LOOKED);
    });
    return () => {
      stop?.();
      clearTimeout(timer);
    };
  }, [looks]);
  const driver = shared.scene.driver;
  const driving = driver === viewer;
  const led = !!driver && !driving;
  if (own && !led) setOwn(undefined);
  const roaming = led && !!own;
  const following = led && !own;
  const scene = roaming && own ? replay(own.base, own.edits) : shared.scene;
  const change = (update: Edit) => {
    if (following) return;
    if (roaming)
      setOwn(
        (current) =>
          current && { ...current, edits: [...current.edits, update] },
      );
    else
      void channel
        // Someone may have taken control while this change waited its turn.
        .change((latest) =>
          latest.driver && latest.driver !== viewer ? latest : update(latest),
        )
        // The channel shows why a save failed; nothing more to do with it here.
        .catch(() => {});
  };
  const takeControl = () => {
    // Followers are taken to the view this viewer was looking at alone.
    const looking = roaming ? scene.active : undefined;
    const edits = [
      ...(own?.edits ?? []),
      ...(looking
        ? [(latest: CanvasScene) => activateItem(latest, looking)]
        : []),
    ];
    setOwn(undefined);
    void channel
      // Onto the latest scene, so what others added meanwhile survives.
      .change((latest) => setDriver(replay(latest, edits), viewer))
      .catch(() => {});
  };
  const driverName = driver ? name(driver) : "";
  const status = looked
    ? `${name(looked.by)} ${looked.did === "acted" ? "acted in" : "looked at"} this view.`
    : driving
      ? "You are driving. Followers see what you see."
      : following
        ? `Following ${driverName}.`
        : roaming
          ? `Looking around on your own. ${driverName} is driving.`
          : "Nobody is driving. Changes are shared with everyone.";
  const addable = types.filter((view) => view.initial !== undefined);
  const shown = scene.items.find((item) => item.id === scene.active);
  const view = (item: CanvasItem) => {
    const type = views.get(item.type);
    if (!type)
      return (
        <div className={styles.empty}>
          <EmptyState
            frame="none"
            icon={<BrowserIcon size={24} />}
            title="This view needs a plugin"
            description={`Nothing on this device can show a "${item.type}" view.`}
          />
        </div>
      );
    const View = type.component;
    return (
      <div key={item.id} className={styles.view}>
        <View
          state={item.state}
          interactive={!following}
          update={(next) =>
            change((current) => updateItem(current, views, item.id, next))
          }
          offerPicture={
            looks && ((take, act) => looks.offer(item.id, take, act))
          }
        />
      </div>
    );
  };
  return (
    <section className={styles.canvas} aria-label="Canvas">
      <div className={styles.bar}>
        <p
          className={styles.status}
          role="status"
          data-driving={driving ? "" : undefined}
        >
          {shared.status === "loading" ? "Loading the canvas…" : status}
        </p>
        {following && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setOwn({ base: shared.scene, edits: [] })}
          >
            Stop following
          </Button>
        )}
        {roaming && (
          <Button variant="outline" size="sm" onClick={() => setOwn(undefined)}>
            Follow {driverName}
          </Button>
        )}
        {driving ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => change((current) => setDriver(current))}
          >
            Stop driving
          </Button>
        ) : (
          <Button
            variant="prominent"
            size="sm"
            disabled={shared.status === "loading"}
            onClick={takeControl}
          >
            Take control
          </Button>
        )}
      </div>
      {shared.error && (
        <p className={styles.error} role="alert">
          {shared.error}
        </p>
      )}
      <div className={styles.stage}>
        {scene.items.length ? (
          <>
            <Tabs
              label="Canvas views"
              variant="panel"
              value={scene.active ?? null}
              onValueChange={(id) =>
                change((current) => activateItem(current, id))
              }
              items={scene.items.map((item) => ({
                value: item.id,
                label:
                  item.title ?? views.get(item.type)?.title ?? "Unknown view",
                onClose: following
                  ? undefined
                  : () => change((current) => closeItem(current, item.id)),
              }))}
              trailingAction={
                !following && addable.length ? (
                  <MenuRoot>
                    <MenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label="Add a view"
                        >
                          <PlusIcon size={16} aria-hidden="true" />
                        </Button>
                      }
                    />
                    <MenuPopup align="end">
                      {addable.map((type) => (
                        <MenuItem
                          key={type.type}
                          onClick={() =>
                            change((current) =>
                              openItem(current, views, {
                                type: type.type,
                                state: type.initial,
                              }),
                            )
                          }
                        >
                          {type.title}
                        </MenuItem>
                      ))}
                    </MenuPopup>
                  </MenuRoot>
                ) : undefined
              }
            />
            {shown && view(shown)}
          </>
        ) : (
          <div className={styles.empty}>
            <EmptyState
              frame="none"
              icon={<BrowserIcon size={24} />}
              title="Nothing on the canvas yet"
              description={
                following
                  ? `${driverName} hasn't opened anything.`
                  : "Add a view, or ask an agent to open one. Everyone in this conversation sees it."
              }
              action={
                !following && addable.length ? (
                  <div className={styles.actions}>
                    {addable.map((type) => (
                      <Button
                        key={type.type}
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          change((current) =>
                            openItem(current, views, {
                              type: type.type,
                              state: type.initial,
                            }),
                          )
                        }
                      >
                        {type.title}
                      </Button>
                    ))}
                  </div>
                ) : undefined
              }
            />
          </div>
        )}
      </div>
    </section>
  );
}
