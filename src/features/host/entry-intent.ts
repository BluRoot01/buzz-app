/** How long after a click or key press it can still open a credential form,
 * about as long as a browser's transient activation. */
export const ACTION_LIFETIME_MS = 5_000;

type ActionTarget = Pick<Window, "addEventListener" | "removeEventListener">;

/** The window's latest deliberate user action, which at most one credential
 * form can take. Plugins share this window, so it keeps honest plugins from
 * prompting on their own; it isn't a boundary against one that isn't. */
export type Actions = Readonly<{
  /** Uses up the pending action; whether there was a current one. */
  take(): boolean;
  /** Drops the pending action without using it. */
  forget(): void;
  dispose(): void;
}>;

/** Watches `target` for trusted clicks and Enter or Space presses. */
export function watchActions(target: ActionTarget): Actions {
  let expires: number | undefined;
  let inTask = false;
  const admit = (event: Event) => {
    if (!event.isTrusted || inTask || !deliberate(event)) return;
    // Enter's keydown and the click it fires are one action.
    inTask = true;
    setTimeout(() => {
      inTask = false;
    });
    expires = performance.now() + ACTION_LIFETIME_MS;
  };
  // Capture on the window runs before any plugin can stop the event.
  const options = { capture: true } as const;
  target.addEventListener("click", admit, options);
  target.addEventListener("keydown", admit, options);
  const forget = () => {
    expires = undefined;
  };
  return {
    take() {
      const current = expires !== undefined && performance.now() < expires;
      forget();
      return current;
    },
    forget,
    dispose() {
      target.removeEventListener("click", admit, options);
      target.removeEventListener("keydown", admit, options);
      forget();
    },
  };
}

function deliberate(event: Event) {
  if (event.type === "click") return true;
  const { key, repeat } = event as KeyboardEvent;
  return !repeat && (key === "Enter" || key === " ");
}
