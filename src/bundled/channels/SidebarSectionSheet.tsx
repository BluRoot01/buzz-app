import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, usePresence } from "motion/react";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { NavigationSectionHeading } from "../../shared/design-system/ui/NavigationSection";
import { useScrollEdges } from "../../shared/design-system/ui/useScrollEdges";
import { XIcon } from "../../shared/design-system/icons";
import styles from "./Channels.module.css";

type HeadingButtons = (menu: {
  open: boolean;
  setOpen(open: boolean): void;
  trigger: RefObject<HTMLButtonElement | null>;
}) => ReactNode;

type Opened = { card: string; opener: HTMLElement | null };

type SidebarSheet = {
  /** The card whose conversations the sheet shows, if one is open. */
  card: string | undefined;
  show(card: string, opener: HTMLElement | null): void;
  /** `focus`: send focus back to "See all"; opening a conversation doesn't. */
  close(focus?: boolean): void;
  host: HTMLElement | null;
  setHost(host: HTMLElement | null): void;
};

const SidebarSheetContext = createContext<SidebarSheet | undefined>(undefined);

/** The sheet over the sidebar's list, when this sidebar has one. */
export function useSidebarSheet() {
  return useContext(SidebarSheetContext);
}

/**
 * One card's conversations at a time, in a sheet over the sidebar's list. The
 * list behind keeps its place and goes inert until the sheet closes. Wraps
 * every card, including those a plugin renders outside the list, so each can
 * open the sheet; SidebarSheetHost marks where it shows.
 */
export function SidebarSheetScope({
  list,
  children,
}: {
  list: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState<Opened>();
  const [host, setHost] = useState<HTMLElement | null>(null);
  const card = opened?.card;
  // Where focus goes back to once the list behind is no longer inert.
  const restore = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const nav = list.current;
    if (!nav) return;
    nav.inert = !!card;
    const opener = restore.current;
    restore.current = null;
    // The leaving sheet still holds focus while it sinks away.
    const active = document.activeElement;
    if (
      !card &&
      opener?.isConnected &&
      (!active ||
        active === document.body ||
        active.closest("[data-sidebar-sheet]"))
    )
      opener.focus({ preventScroll: true });
    return () => {
      nav.inert = false;
    };
  }, [card, list]);
  const value = useMemo<SidebarSheet>(
    () => ({
      card,
      host,
      setHost,
      show: (card, opener) => setOpened({ card, opener }),
      close: (focus = true) => {
        restore.current = focus ? (opened?.opener ?? null) : null;
        setOpened(undefined);
      },
    }),
    [card, opened?.opener, host],
  );
  return <SidebarSheetContext value={value}>{children}</SidebarSheetContext>;
}

/** Where the open sheet shows: over the sidebar's list, beside it. */
export function SidebarSheetHost() {
  const sheet = useSidebarSheet();
  return sheet ? (
    <div ref={sheet.setHost} className={styles.sheetHost} />
  ) : null;
}

/** Opening a conversation from the sheet closes it. */
const conversation =
  "button[data-channel-id], button[data-solo-channel-id], a[href]";

/**
 * Every conversation of one card, in the card's own rows, over the sidebar:
 * the card itself, expanded, under the same heading with a close button.
 * It rises from the sidebar's foot and sinks back on close. The close button
 * takes focus. Escape, the close button or the heading closes it and sends
 * focus back to "See all"; opening a conversation closes it too.
 */
export function SidebarSectionSheet({
  card,
  title,
  heading,
  buttons,
  children,
}: {
  card: string;
  title: string;
  /** The card's own heading label, so the sheet reads as the same card. */
  heading: ReactNode;
  /** The card's own heading buttons, given this sheet's menu. */
  buttons: HeadingButtons;
  children: ReactNode;
}) {
  const sheet = useSidebarSheet();
  if (!sheet?.host) return null;
  return createPortal(
    <AnimatePresence>
      {sheet.card === card && (
        <OpenSheet
          key={card}
          title={title}
          heading={heading}
          buttons={buttons}
          close={sheet.close}
        >
          {children}
        </OpenSheet>
      )}
    </AnimatePresence>,
    sheet.host,
  );
}

function OpenSheet({
  title,
  heading,
  buttons,
  close,
  children,
}: {
  title: string;
  heading: ReactNode;
  buttons: HeadingButtons;
  close(focus?: boolean): void;
  children: ReactNode;
}) {
  const scrim = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const rows = useId();
  const edges = useScrollEdges("block");
  const [present, remove] = usePresence();
  useLayoutEffect(() => {
    dismiss.current?.focus({ preventScroll: true });
  }, []);
  useSheetMotion(panel, scrim, present, remove);
  return (
    <div className={styles.sheetLayer} inert={!present}>
      {/* Blurs the list behind, so the sheet reads as the one thing open.
          Clicking it closes the sheet, as clicking outside a popover does. */}
      <div
        ref={scrim}
        className={styles.sheetScrim}
        aria-hidden="true"
        onClick={() => close()}
      />
      <div
        ref={panel}
        className={styles.sectionSheet}
        role="dialog"
        aria-label={title}
        data-sidebar-sheet=""
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          close();
        }}
        onClick={(event) => {
          const target = event.target as Element;
          if (target.closest(conversation)) close(false);
        }}
      >
        {/* The card's own surface and heading, expanded. */}
        <div className={styles.sectionSheetCard} data-sidebar-card="">
          <NavigationSectionHeading
            disclosure
            actions={
              <>
                {/* The card's buttons show on hover, as on the card; the close
                  button always shows. */}
                <span
                  className={styles.sheetHeadingButtons}
                  data-navigation-reveal=""
                >
                  {buttons({ open: menuOpen, setOpen: setMenuOpen, trigger })}
                </span>
                <IconButton
                  ref={dismiss}
                  size="compact"
                  aria-label={`Close ${title}`}
                  icon={<XIcon size={15} aria-hidden="true" />}
                  onClick={() => close()}
                />
              </>
            }
          >
            <button
              type="button"
              aria-label={title}
              aria-expanded="true"
              aria-controls={rows}
              onClick={() => close()}
            >
              {heading}
            </button>
          </NavigationSectionHeading>
          <div
            ref={edges}
            id={rows}
            className={styles.sectionSheetRows}
            data-scroll-fade="scrolled"
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Motion tokens, read where the sheet paints so scaled themes agree. */
function token(element: Element, name: string, fallback: string) {
  return getComputedStyle(element).getPropertyValue(name).trim() || fallback;
}
const milliseconds = (value: string) =>
  value.endsWith("ms")
    ? Number.parseFloat(value)
    : Number.parseFloat(value) * 1000;
/** Reduced motion and keyboard navigation skip the motion, as the composer's
 * sheet does. */
const immediate = () =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ||
  document.documentElement.hasAttribute("data-keyboard-navigation");

/**
 * Rises from the sidebar's foot as the scrim fades in, and sinks back as it
 * fades out before presence removes the sheet. Each move starts from what is
 * painted, so a close during the rise, or a reopen during the sink, turns
 * around in place. Scripted rather than CSS transitions, so the sink plays
 * whatever the style timing, and the rise starts on the first painted frame.
 */
function useSheetMotion(
  panel: RefObject<HTMLElement | null>,
  scrim: RefObject<HTMLElement | null>,
  present: boolean,
  remove: (() => void) | null | undefined,
) {
  const running = useRef<Animation[]>([]);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    const sheet = panel.current;
    const blur = scrim.current;
    const entering = !mounted.current;
    mounted.current = true;
    if (!sheet || !blur) {
      if (!present) remove?.();
      return;
    }
    // Where the sheet is painted now, before the previous move is cancelled.
    const from = entering
      ? { transform: "translateY(100%)", opacity: "0" }
      : {
          transform: getComputedStyle(sheet).transform,
          opacity: getComputedStyle(blur).opacity,
        };
    for (const animation of running.current) animation.cancel();
    running.current = [];
    if (immediate() || typeof sheet.animate !== "function") {
      if (!present) remove?.();
      return;
    }
    const options: KeyframeAnimationOptions = present
      ? {
          duration: milliseconds(token(sheet, "--duration-glide", "400ms")),
          easing: token(
            sheet,
            "--easing-enter",
            "cubic-bezier(0.23, 1, 0.32, 1)",
          ),
        }
      : {
          duration: milliseconds(token(sheet, "--duration-settle", "220ms")),
          easing: token(
            sheet,
            "--easing-settle",
            "cubic-bezier(0.645, 0.045, 0.355, 1)",
          ),
          fill: "forwards",
        };
    const to = present
      ? { transform: "none", opacity: "1" }
      : { transform: "translateY(100%)", opacity: "0" };
    running.current = [
      sheet.animate(
        [{ transform: from.transform }, { transform: to.transform }],
        options,
      ),
      blur.animate([{ opacity: from.opacity }, { opacity: to.opacity }], {
        ...options,
        // The scrim settles with the sheet but never overshoots its fade.
        easing: "linear",
      }),
    ];
    if (present) return;
    const finishing = running.current;
    void Promise.all(finishing.map((animation) => animation.finished)).then(
      () => remove?.(),
      // A reopen cancelled the sink; the sheet stays.
      () => {},
    );
  }, [panel, scrim, present, remove]);
}
