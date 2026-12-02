import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Panel } from "../../shared/design-system/ui/Panel";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { NavigationSectionHeading } from "../../shared/design-system/ui/NavigationSection";
import { XIcon } from "../../shared/design-system/icons";
import styles from "./Channels.module.css";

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
    if (
      !card &&
      opener?.isConnected &&
      (!document.activeElement || document.activeElement === document.body)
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
 * Every conversation of one card, in the card's own rows, over the sidebar.
 * The close button takes focus. Escape or the close button closes it and
 * sends focus back to "See all"; opening a conversation closes it too.
 */
export function SidebarSectionSheet({
  card,
  title,
  children,
}: {
  card: string;
  title: string;
  children: ReactNode;
}) {
  const sheet = useSidebarSheet();
  if (!sheet?.host || sheet.card !== card) return null;
  return createPortal(
    <OpenSheet title={title} close={sheet.close}>
      {children}
    </OpenSheet>,
    sheet.host,
  );
}

function OpenSheet({
  title,
  close,
  children,
}: {
  title: string;
  close(focus?: boolean): void;
  children: ReactNode;
}) {
  const dismiss = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    dismiss.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div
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
      <Panel as="div">
        <div className={styles.sectionSheetBody}>
          <NavigationSectionHeading
            actions={
              <IconButton
                ref={dismiss}
                size="compact"
                aria-label={`Close ${title}`}
                icon={<XIcon size={15} aria-hidden="true" />}
                onClick={() => close()}
              />
            }
          >
            <h2 className="navigation-section-label">{title}</h2>
          </NavigationSectionHeading>
          <div className={styles.sectionSheetRows}>{children}</div>
        </div>
      </Panel>
    </div>
  );
}
