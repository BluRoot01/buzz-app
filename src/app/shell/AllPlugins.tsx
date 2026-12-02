import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import type { DragMoveEvent } from "@dnd-kit/core";
import {
  ArrowsDownUpIcon,
  GripVerticalIcon,
  PinFilledIcon,
  PinIcon,
  CaretRightIcon,
  PuzzleIcon,
} from "../../shared/design-system/icons/index";
import { DropLine } from "../../shared/design-system/ui/DropLine";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  NavigationCard,
  NavigationItem,
} from "../../shared/design-system/ui/NavigationItem";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTitle,
  PopoverTrigger,
} from "../../shared/design-system/ui/Popover";
import { SearchField } from "../../shared/design-system/ui/SearchField";
import {
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import type { AllPluginsEntry, AllPluginsProps } from "./all-plugins";
import styles from "./AllPlugins.module.css";

export type { AllPluginsEntry, AllPluginsProps } from "./all-plugins";

/** Search earns its place once your own plugins no longer fit at a glance. */
export const ALL_PLUGINS_SEARCH_THRESHOLD = 20;

/** The long list spreads into columns as it grows: two from the point search
 * appears, then one more at each multiple of that, up to four for a very long
 * list. A filtered list is short, so it stays in one. Columns drop on their
 * own when the window can't fit them. */
const MAX_PLUGIN_COLUMNS = 4;
export function pluginColumns(count: number, searching: boolean) {
  if (searching) return 1;
  return Math.min(
    MAX_PLUGIN_COLUMNS,
    Math.floor(count / ALL_PLUGINS_SEARCH_THRESHOLD) + 1,
  );
}

const byLabel = (a: AllPluginsEntry, b: AllPluginsEntry) =>
  a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) ||
  a.key.localeCompare(b.key);

/** Pinned plugins lead, in the person's order; the rest follow A–Z. */
export function arrangePlugins(
  plugins: readonly AllPluginsEntry[],
  query = "",
) {
  const needle = query.trim().toLocaleLowerCase();
  const matches = needle
    ? plugins.filter((plugin) =>
        plugin.label.toLocaleLowerCase().includes(needle),
      )
    : plugins;
  return {
    pinned: matches.filter((plugin) => plugin.pinned),
    rest: matches.filter((plugin) => !plugin.pinned).sort(byLabel),
  };
}

function moveKey(keys: readonly string[], from: string, to: string) {
  if (!keys.includes(from) || !keys.includes(to)) return keys;
  const next = keys.filter((key) => key !== from);
  next.splice(keys.indexOf(to), 0, from);
  return next;
}

type Edge = "before" | "after";
/** What dropping a dragged plugin does, and where its line shows. */
export type PluginDrop =
  | { pins: readonly string[]; line: { key: string; edge: Edge } }
  | { unpin: string; line: { key: string; edge: Edge } };

/** Resolve a drag over one row. Landing among the pinned plugins pins it at
 * that spot; landing among the rest unpins it, and the line shows where it
 * will sit A–Z. Undefined when the drop would change nothing. */
export function resolvePluginDrop(
  plugins: readonly AllPluginsEntry[],
  active: string,
  over: string,
  edge: Edge,
): PluginDrop | undefined {
  const { pinned, rest } = arrangePlugins(plugins);
  const dragged = plugins.find((plugin) => plugin.key === active);
  if (!dragged || active === over) return undefined;
  const order = pinned.map(({ key }) => key);
  if (order.includes(over)) {
    const without = order.filter((key) => key !== active);
    const next = [...without];
    next.splice(without.indexOf(over) + (edge === "after" ? 1 : 0), 0, active);
    if (dragged.pinned && next.every((key, index) => key === order[index]))
      return undefined;
    return { pins: next, line: { key: over, edge } };
  }
  if (!dragged.pinned) return undefined;
  const after = rest.find((plugin) => byLabel(dragged, plugin) < 0);
  const last = rest.at(-1);
  const line = after
    ? { key: after.key, edge: "before" as const }
    : last && { key: last.key, edge: "after" as const };
  return line && { unpin: active, line };
}

/** Up and Down move between plugins, as in other navigation popovers. */
function moveFocus(event: KeyboardEvent<HTMLElement>) {
  if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>("[data-plugin-row]"),
  );
  if (!rows.length) return;
  const index = rows.findIndex((row) => row.contains(document.activeElement));
  event.preventDefault();
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? rows.length - 1
        : index < 0
          ? event.key === "ArrowDown"
            ? 0
            : rows.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) %
            rows.length;
  rows[next]?.focus();
}

/** The Plugins card's last row. Resting on it, or pressing it, opens every
 * plugin you have on, so one that isn't pinned is a step away. */
export function AllPlugins({
  plugins,
  onOpen,
  onPinnedChange,
  onPinnedOrderChange,
  sort,
  onSortChange,
}: AllPluginsProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [dragging, setDragging] = useState<string>();
  const [drop, setDrop] = useState<PluginDrop>();
  // A drag released over the row it started on still clicks that row.
  const dragged = useRef(false);
  const opened = useRef(false);
  const searchable = plugins.length >= ALL_PLUGINS_SEARCH_THRESHOLD;
  const searching = searchable && query.trim() !== "";
  const { pinned, rest } = useMemo(
    () => arrangePlugins(plugins, searchable ? query : ""),
    [plugins, query, searchable],
  );
  const pinnedOrder = useMemo(
    () => plugins.filter((plugin) => plugin.pinned).map(({ key }) => key),
    [plugins],
  );
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
  );
  const reorder = useCallback(
    (from: string, to: string) => {
      const next = moveKey(pinnedOrder, from, to);
      if (next !== pinnedOrder) onPinnedOrderChange(next);
    },
    [pinnedOrder, onPinnedOrderChange],
  );
  const track = ({ active, over, activatorEvent, delta }: DragMoveEvent) => {
    if (!over || !(activatorEvent instanceof PointerEvent)) {
      setDrop(undefined);
      return;
    }
    const y = activatorEvent.clientY + delta.y;
    const edge = y < over.rect.top + over.rect.height / 2 ? "before" : "after";
    setDrop(
      resolvePluginDrop(plugins, String(active.id), String(over.id), edge),
    );
  };
  const endDrag = () => {
    setDragging(undefined);
    setDrop(undefined);
    dragged.current = true;
    setTimeout(() => {
      dragged.current = false;
    });
  };
  const openPlugin = (key: string) => {
    if (dragged.current) return;
    opened.current = true;
    setOpen(false);
    onOpen(key);
  };
  const row = (plugin: AllPluginsEntry, index: number) => (
    <PluginRow
      key={plugin.key}
      plugin={plugin}
      draggable={!searching}
      dropEdge={drop?.line.key === plugin.key ? drop.line.edge : undefined}
      move={
        plugin.pinned && !searching && pinned.length > 1
          ? {
              previous: pinned[index - 1]?.key,
              next: pinned[index + 1]?.key,
              reorder,
            }
          : undefined
      }
      onOpen={openPlugin}
      onPinnedChange={onPinnedChange}
    />
  );
  const draggingPlugin = plugins.find((plugin) => plugin.key === dragging);
  return (
    <PopoverRoot
      open={open}
      onOpenChange={(next) => {
        // The drag preview follows the pointer outside the popup, which reads
        // as leaving a hover-opened popover; a reorder in progress keeps it.
        if (!next && dragging) return;
        if (next) {
          opened.current = false;
          setQuery("");
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        openOnHover="preview"
        render={
          <NavigationItem
            label="See more"
            variant="row"
            icon={
              <span className="shell-page-icon">
                <PuzzleIcon size={16} strokeWidth={2.5} />
              </span>
            }
            trailing={<CaretRightIcon size={16} aria-hidden="true" />}
          />
        }
      />
      <PopoverPopup
        size="fit"
        padding="none"
        side="right"
        align="start"
        // Opening a plugin hands focus to its page, not back to this row.
        finalFocus={() =>
          opened.current
            ? (document.getElementById("main-content") ?? false)
            : true
        }
      >
        <div
          className={styles.frame}
          style={
            {
              "--plugin-columns": pluginColumns(plugins.length, searching),
            } as CSSProperties
          }
        >
          <div className={styles.header}>
            <PopoverTitle>Your plugins</PopoverTitle>
          </div>
          {searchable && (
            <div className={styles.search}>
              <SearchField
                variant="compact"
                label="Search plugins"
                placeholder="Search plugins"
                value={query}
                onValueChange={setQuery}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown") return;
                  event.preventDefault();
                  event.currentTarget
                    .closest(`.${styles.frame}`)
                    ?.querySelector<HTMLElement>("[data-plugin-row]")
                    ?.focus();
                }}
              />
            </div>
          )}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the rows' own buttons */}
          <div className={styles.body} onKeyDown={moveFocus}>
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              accessibility={{ container: document.body }}
              onDragStart={({ active }) => setDragging(String(active.id))}
              onDragMove={track}
              onDragCancel={endDrag}
              onDragEnd={() => {
                const result = drop;
                endDrag();
                if (!result) return;
                if ("unpin" in result) onPinnedChange(result.unpin, false);
                else onPinnedOrderChange(result.pins);
              }}
            >
              {(pinned.length > 0 || rest.length > 0) && (
                // One list that fills down each column: the pins lead the
                // first column under a label, a divider sits under them in
                // that column only, and the rest flow on A–Z.
                <ul className={styles.list} aria-label="Your plugins">
                  {pinned.length > 0 && (
                    // Sort sits with the pins it orders, not over the list.
                    <li className={styles.pinnedLabel}>
                      <span aria-hidden="true">Pinned</span>
                      <MenuRoot>
                        <MenuTrigger
                          render={(props) => (
                            <IconButton
                              {...props}
                              size="xs"
                              aria-label={`Sort pinned plugins: ${sort === "custom" ? "Custom" : "A–Z"}`}
                              title="Sort pinned plugins"
                              icon={
                                <ArrowsDownUpIcon
                                  size={12}
                                  aria-hidden="true"
                                />
                              }
                            />
                          )}
                        />
                        <MenuPopup
                          align="end"
                          size="compact"
                          aria-label="Sort pinned plugins"
                        >
                          <MenuRadioGroup
                            value={sort}
                            onValueChange={(value) =>
                              onSortChange(
                                value === "custom" ? "custom" : "alphabetical",
                              )
                            }
                          >
                            <MenuRadioItem
                              value="alphabetical"
                              selection="highlight"
                              closeOnClick
                            >
                              A–Z
                            </MenuRadioItem>
                            <MenuRadioItem
                              value="custom"
                              selection="highlight"
                              closeOnClick
                            >
                              Custom
                            </MenuRadioItem>
                          </MenuRadioGroup>
                        </MenuPopup>
                      </MenuRoot>
                    </li>
                  )}
                  {pinned.map((plugin, index) => (
                    <li key={plugin.key}>{row(plugin, index)}</li>
                  ))}
                  {pinned.length > 0 && rest.length > 0 && (
                    <li className={styles.divider} aria-hidden="true" />
                  )}
                  {rest.map((plugin, index) => (
                    <li key={plugin.key}>{row(plugin, index)}</li>
                  ))}
                </ul>
              )}
              {createPortal(
                // The popover is transformed, which would anchor a fixed
                // preview to it, so the preview sits on the body.
                <DragOverlay
                  dropAnimation={null}
                  style={{ zIndex: "var(--layer-tooltip)" }}
                >
                  {draggingPlugin && (
                    <div className={styles.dragOverlay}>
                      <span className={styles.icon} aria-hidden="true">
                        {draggingPlugin.icon}
                      </span>
                      <span>{draggingPlugin.label}</span>
                    </div>
                  )}
                </DragOverlay>,
                document.body,
              )}
            </DndContext>
            {pinned.length === 0 && rest.length === 0 && (
              <p className={`${styles.empty} text-body-sm`} role="status">
                {searching
                  ? `No plugins match “${query.trim()}”.`
                  : "No plugins are on."}
              </p>
            )}
          </div>
        </div>
      </PopoverPopup>
    </PopoverRoot>
  );
}

function PluginRow({
  plugin,
  draggable,
  dropEdge,
  move,
  onOpen,
  onPinnedChange,
}: {
  plugin: AllPluginsEntry;
  /** Any row can be dragged by its body: into the pinned plugins to pin it,
   * or out of them to unpin it. */
  draggable: boolean;
  /** The edge a drag would land at, when it lands beside this row. */
  dropEdge: "before" | "after" | undefined;
  /** Present for a pinned row that can move with the arrow keys. */
  move:
    | {
        previous: string | undefined;
        next: string | undefined;
        reorder: (from: string, to: string) => void;
      }
    | undefined;
  onOpen: (key: string) => void;
  onPinnedChange: AllPluginsProps["onPinnedChange"];
}) {
  const drag = useDraggable({ id: plugin.key, disabled: !draggable });
  const drop = useDroppable({ id: plugin.key, disabled: !draggable });
  const { setNodeRef: setDragRef } = drag;
  const { setNodeRef: setDropRef } = drop;
  const node = useCallback(
    (element: HTMLElement | null) => {
      setDragRef(element);
      setDropRef(element);
    },
    [setDragRef, setDropRef],
  );
  return (
    <div
      ref={draggable ? node : undefined}
      // Pointer drag from anywhere on the row; the handle's arrow keys are the
      // keyboard path.
      {...(draggable ? drag.listeners : {})}
      className={styles.row}
      data-dragging={drag.isDragging || undefined}
    >
      {dropEdge && <DropLine edge={dropEdge} />}
      <NavigationCard>
        <span className={styles.grip}>
          {move ? (
            <IconButton
              ref={drag.setActivatorNodeRef}
              aria-label={`Reorder ${plugin.label}`}
              title="Drag, or use the arrow keys, to reorder"
              size="sm"
              variant="glyph"
              icon={<GripVerticalIcon size={16} aria-hidden="true" />}
              onKeyDown={(event) => {
                const to =
                  event.key === "ArrowUp"
                    ? move.previous
                    : event.key === "ArrowDown"
                      ? move.next
                      : undefined;
                if (!to) return;
                event.preventDefault();
                event.stopPropagation();
                move.reorder(plugin.key, to);
              }}
            />
          ) : null}
        </span>
        <NavigationItem
          data-plugin-row=""
          label={plugin.label}
          title={plugin.label}
          icon={
            <span className={styles.icon} aria-hidden="true">
              {plugin.icon}
            </span>
          }
          selected={plugin.active}
          onClick={() => onOpen(plugin.key)}
        />
        <span
          className={styles.actions}
          data-plugin-actions=""
          data-unpinned={!plugin.pinned || undefined}
        >
          <IconButton
            aria-label={`${plugin.pinned ? "Unpin" : "Pin"} ${plugin.label}`}
            aria-pressed={plugin.pinned}
            size="sm"
            variant="glyph"
            icon={
              plugin.pinned ? (
                <PinFilledIcon size={16} aria-hidden="true" />
              ) : (
                <PinIcon size={16} aria-hidden="true" />
              )
            }
            onClick={() => onPinnedChange(plugin.key, !plugin.pinned)}
          />
        </span>
      </NavigationCard>
    </div>
  );
}
