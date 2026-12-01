// FOUNDATION: Read-only UI context predicates for keyboard and modal plugins.
import { Service, type Context } from "@deepseek-ai/cordis";
import {
  activeModal,
  hasOpenMenu,
  hasOpenSuggestion,
  observeOverlays,
} from "../../shared/design-system/overlayLayer";

export type ActivePane = "main" | "side" | "sidebar" | "other";

export type UiContextSnapshot = Readonly<{
  modalOpen: boolean;
  menuOpen: boolean;
  suggestionOpen: boolean;
  activePane: ActivePane;
}>;

export type UiContext = Readonly<{
  snapshot(): UiContextSnapshot;
  subscribe(listener: () => void): () => void;
}>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    uiContext: UiContext;
  }
}

const SIDE_PANE = "[data-panel-workspace]";
const MAIN_PANE = "[data-main-workspace], [data-solo-focus-pane]";
const SIDEBAR_PANE =
  '#shell-navigation, nav[aria-label="Subscribed channels"], .shell-sidebar-default';

function readActivePane(document: Document | undefined): ActivePane {
  const active = document?.activeElement;
  if (!active || active === document?.body) return "other";
  if (active.closest(SIDE_PANE)) return "side";
  if (active.closest(MAIN_PANE)) return "main";
  if (active.closest(SIDEBAR_PANE)) return "sidebar";
  return "other";
}

function readSnapshot(document: Document | undefined): UiContextSnapshot {
  return Object.freeze({
    modalOpen: !!document && !!activeModal(document),
    menuOpen: hasOpenMenu(document),
    suggestionOpen: hasOpenSuggestion(document),
    activePane: readActivePane(document),
  });
}

function sameSnapshot(a: UiContextSnapshot, b: UiContextSnapshot) {
  return (
    a.modalOpen === b.modalOpen &&
    a.menuOpen === b.menuOpen &&
    a.suggestionOpen === b.suggestionOpen &&
    a.activePane === b.activePane
  );
}

export class UiContextService extends Service implements UiContext {
  private readonly host: Window | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly state: {
    current: UiContextSnapshot;
    notified: UiContextSnapshot;
    stopObserving: (() => void) | undefined;
  };

  constructor(
    ctx: Context,
    host: Window | undefined = typeof window === "undefined"
      ? undefined
      : window,
  ) {
    super(ctx, "uiContext");
    this.host = host;
    const initial = readSnapshot(host?.document);
    this.state = {
      current: initial,
      notified: initial,
      stopObserving: undefined,
    };
    ctx.effect(() => () => {
      this.state.stopObserving?.();
      this.state.stopObserving = undefined;
      this.listeners.clear();
    });
  }

  private refresh = () => {
    const next = readSnapshot(this.host?.document);
    if (!sameSnapshot(this.state.current, next)) this.state.current = next;
    if (sameSnapshot(this.state.notified, next)) return;
    this.state.notified = this.state.current;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("UI context listener failed", error);
      }
    }
  };

  private attach() {
    if (this.state.stopObserving || !this.host) return;
    const host = this.host;
    const stopOverlays = observeOverlays(this.refresh, host.document.body);
    host.addEventListener("focusin", this.refresh, true);
    host.addEventListener("focusout", this.refresh, true);
    this.state.stopObserving = () => {
      stopOverlays();
      host.removeEventListener("focusin", this.refresh, true);
      host.removeEventListener("focusout", this.refresh, true);
    };
  }

  private detachIfUnused() {
    if (this.listeners.size > 0 || !this.state.stopObserving) return;
    this.state.stopObserving();
    this.state.stopObserving = undefined;
  }

  snapshot = (): UiContextSnapshot => {
    const next = readSnapshot(this.host?.document);
    if (!sameSnapshot(this.state.current, next)) this.state.current = next;
    return this.state.current;
  };

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      const snap = readSnapshot(this.host?.document);
      this.state.current = snap;
      this.state.notified = snap;
      this.attach();
    }
    let active = true;
    const dispose = () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
      this.detachIfUnused();
    };
    const stopEffect = this.ctx.effect(() => dispose);
    return () => {
      dispose();
      stopEffect();
    };
  }
}
