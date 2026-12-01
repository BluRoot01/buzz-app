// FOUNDATION: One dispatcher; plugin readiness/lifetime remain owned by Cordis.
import { TERMINAL_KEY_EVENT } from "./terminal-key-event";
import { Service, type Context } from "@deepseek-ai/cordis";
import {
  modalState,
  type ModalState,
} from "../../shared/design-system/overlayLayer";
import {
  createContributions,
  type Contribution,
} from "../../plugins/contributions";
import {
  inEditable,
  isBindingList,
  matches,
  normalizeShortcut,
  type KeyBinding,
  type NormalizedShortcut,
  type Shortcut,
} from "./bindings";
export type { KeyBinding, NormalizedShortcut, Shortcut } from "./bindings";
type HostShortcutDefinition = Shortcut & {
  /** Keyboard-only eligibility; programmatic host actions still use when(). */
  whenKeyboard?: ((event: KeyboardEvent) => boolean) | undefined;
};
export type RegisteredShortcut = Contribution<NormalizedShortcut>;
/** Host-only: a field matches it itself, so it is listed in Settings but never reserved or run. */
export type HostShortcut = NormalizedShortcut &
  Pick<HostShortcutDefinition, "whenKeyboard"> &
  Readonly<{ local: boolean }>;
/** Keymap scope handler pushed onto `ctx.shortcuts.pushScope`. Return `true`
 * (or call `event.preventDefault()`) to consume the key before lower scopes,
 * target handlers, and normal shortcut dispatch run. */
// biome-ignore lint/suspicious/noConfusingVoidType: allows preventDefault-only handlers with void return type
export type KeymapScopeHandler = (event: KeyboardEvent) => boolean | void;
export type Shortcuts = {
  register(shortcut: Shortcut): void;
  /** Push a keymap scope onto the priority stack (topmost runs first, in
   * capture phase). Automatically removed when the returned disposer runs or
   * the plugin stops. */
  pushScope(handler: KeymapScopeHandler): () => void;
  snapshot(): readonly RegisteredShortcut[];
  subscribe(listener: () => void): () => void;
};
/** Device-local user rebinds, keyed by host id or namespaced contribution key. */
export type BindingOverrides = {
  /** A stored override is a nonempty alias list; anything else means the default. */
  resolve(key: string): readonly KeyBinding[] | undefined;
};
declare module "@deepseek-ai/cordis" {
  interface Context {
    shortcuts: Shortcuts;
  }
}

/** Events dispatched programmatically by the host itself (such as
 * `message.openActions`'s Shift+F10) bypass plugin keymap scopes so a scope
 * cannot swallow or recurse on them. */
const hostDispatchedEvents = new WeakSet<Event>();
export function markHostKeyEvent(event: Event) {
  hostDispatchedEvents.add(event);
}

const MODAL = 'dialog[open], [aria-modal="true"]';
function eligibleIn(
  shortcut: Shortcut,
  editable: boolean,
  modal: ModalState,
  keyboardEligible?: () => boolean,
) {
  try {
    return (
      (!editable || shortcut.allowInEditable) &&
      (!modal ||
        shortcut.allowInModal ||
        (modal === "visit" && shortcut.allowInVisit)) &&
      (!shortcut.when || shortcut.when()) &&
      (!keyboardEligible || keyboardEligible())
    );
  } catch (error) {
    console.error(`Shortcut predicate failed: ${shortcut.id}`, error);
    return false;
  }
}
function runShortcut(shortcut: Shortcut) {
  try {
    void Promise.resolve(shortcut.run()).catch((error) =>
      console.error(`Shortcut failed: ${shortcut.id}`, error),
    );
  } catch (error) {
    console.error(`Shortcut failed: ${shortcut.id}`, error);
  }
}
export class ShortcutsService extends Service implements Shortcuts {
  private readonly contributions;
  private readonly hostBindings = new Map<string, HostShortcut>();
  private readonly hostListeners = new Set<() => void>();
  private readonly scopes: Array<{
    handler: KeymapScopeHandler;
    owner?: Readonly<{ id: string; revision: string }> | undefined;
  }> = [];
  private hostReady: readonly HostShortcut[] = Object.freeze([]);
  constructor(
    ctx: Context,
    host: Window | undefined = typeof window === "undefined"
      ? undefined
      : window,
    overrides?: BindingOverrides,
  ) {
    super(ctx, "shortcuts");
    this.contributions = createContributions<NormalizedShortcut>(ctx);
    const apple = /Mac|iPhone|iPad/.test(host?.navigator.platform ?? "");
    // The effective chord is resolved at match time, so a rebind never requires
    // re-registration and survives plugin disable/enable. Anything that is not
    // a binding list (a malformed store entry, an inherited property under a
    // key such as "constructor") means the default, so dispatch cannot throw.
    const bindingsFor = (shortcut: NormalizedShortcut, key: string) => {
      const override = overrides?.resolve(key);
      return isBindingList(override) ? override : shortcut.binding;
    };
    const dispatchScopes = (event: KeyboardEvent) => {
      if (
        this.scopes.length === 0 ||
        hostDispatchedEvents.has(event) ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.getModifierState("AltGraph")
      )
        return;
      const status = ctx.reflect.get("pluginStatus");
      for (const entry of [...this.scopes].reverse()) {
        if (!this.scopes.includes(entry)) continue;
        if (
          entry.owner &&
          status &&
          !status.isActive(entry.owner.id, entry.owner.revision)
        )
          continue;
        try {
          const handled = entry.handler(event);
          if (handled === true || event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
        } catch (error) {
          console.error("Keymap scope handler failed", error);
        }
      }
    };
    const dispatch = (event: KeyboardEvent) => {
      if (
        hostDispatchedEvents.has(event) ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.getModifierState("AltGraph")
      )
        return;
      const editable = inEditable(event);
      const modal =
        modalState(host?.document) ||
        event
          .composedPath()
          .some((target) => (target as Element).matches?.(MODAL));
      const eligible = (shortcut: Shortcut) =>
        eligibleIn(shortcut, editable, modal);
      // Host chords are reserved even while unavailable (e.g. Settings behind a modal).
      // A chord the user assigned outranks a default that later claims it.
      const hostMatches = [...this.hostBindings.values()].filter(
        (shortcut) =>
          !shortcut.local &&
          matches(bindingsFor(shortcut, shortcut.id), event, apple),
      );
      const reserved =
        hostMatches.find((shortcut) =>
          isBindingList(overrides?.resolve(shortcut.id)),
        ) ?? hostMatches[0];
      const shortcut = reserved
        ? eligibleIn(
            reserved,
            editable,
            modal,
            () => !reserved.whenKeyboard || reserved.whenKeyboard(event),
          )
          ? reserved
          : undefined
        : [...this.contributions.snapshot()]
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
            .find(
              (shortcut) =>
                matches(bindingsFor(shortcut, shortcut.key), event, apple) &&
                eligible(shortcut),
            );
      if (!shortcut) return;
      event.preventDefault();
      if (event.repeat && !shortcut.repeat) return;
      runShortcut(shortcut);
    };
    // A non-keyboard request for a host shortcut, such as macOS mouse
    // back/forward: the chord's own eligibility, outside any editable.
    this.runHost = (id: string) => {
      const shortcut = this.hostBindings.get(id);
      if (
        !shortcut ||
        shortcut.local ||
        !eligibleIn(shortcut, false, modalState(host?.document))
      )
        return false;
      runShortcut(shortcut);
      return true;
    };
    // Only xterm needs an early handoff: ordinary editors still handle keys first.
    const terminalKey = (event: Event) =>
      dispatch((event as CustomEvent<KeyboardEvent>).detail);
    ctx.effect(() => {
      host?.addEventListener("keydown", dispatchScopes, true);
      host?.addEventListener(TERMINAL_KEY_EVENT, terminalKey);
      host?.addEventListener("keydown", dispatch);
      return () => {
        host?.removeEventListener("keydown", dispatchScopes, true);
        host?.removeEventListener("keydown", dispatch);
        host?.removeEventListener(TERMINAL_KEY_EVENT, terminalKey);
        this.scopes.length = 0;
        this.hostBindings.clear();
        this.publishHost();
      };
    });
  }
  /** Host composition only: runs a host shortcut if it is eligible now. */
  readonly runHost: (id: string) => boolean;
  snapshot = () => this.contributions.snapshot();
  subscribe = (listener: () => void) => this.contributions.subscribe(listener);
  register(shortcut: Shortcut) {
    this.contributions.register(this.ctx, normalizeShortcut(shortcut));
  }
  pushScope(handler: KeymapScopeHandler): () => void {
    const entry = { handler, owner: this.ctx.pluginOwner };
    this.scopes.push(entry);
    const remove = () => {
      const index = this.scopes.indexOf(entry);
      if (index !== -1) this.scopes.splice(index, 1);
    };
    const stopEffect = this.ctx.effect(() => remove);
    return () => {
      remove();
      stopEffect();
    };
  }
  /** Host composition only; not part of the injected plugin contract. */
  registerHost(shortcut: HostShortcutDefinition, { local = false } = {}) {
    const entry: HostShortcut = Object.freeze({
      ...normalizeShortcut(shortcut),
      local,
      whenKeyboard: shortcut.whenKeyboard,
    });
    if (this.hostBindings.has(entry.id))
      throw new Error(`Host shortcut already registered: ${entry.id}`);
    this.hostBindings.set(entry.id, entry);
    this.publishHost();
    return () => {
      if (this.hostBindings.get(entry.id) !== entry) return;
      this.hostBindings.delete(entry.id);
      this.publishHost();
    };
  }
  /** Host-only read path for Settings; plugins keep seeing only contributions. */
  hostSnapshot = () => this.hostReady;
  hostSubscribe = (listener: () => void) => {
    this.hostListeners.add(listener);
    return () => {
      this.hostListeners.delete(listener);
    };
  };
  private publishHost() {
    this.hostReady = Object.freeze([...this.hostBindings.values()]);
    for (const listener of this.hostListeners) listener();
  }
}
