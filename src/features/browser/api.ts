import type { ComponentType, Ref } from "react";

/** One signed-in Builderlab lifetime; never passed to website JavaScript.
 * `federated` is the public NIP-FI session revision; native holds its token. */
export type BuilderlabViewerSession = Readonly<
  ({ federated: string } | { broker: { origin: string; revision: string } }) & {
    storage: string;
    signal: AbortSignal;
  }
>;

/** A picture of a page: base64 `data` of media type `type`. */
export type BrowserCapture = Readonly<{ data: string; type: string }>;

/** Something done in a page as its viewer would do it. A click's `x` and `y`
 * are fractions of the view from its top left, so they hold for a picture of
 * any size. `text` goes in at the insertion point. `key` is one character or
 * a name such as Enter, Tab, Escape, Backspace, ArrowDown or PageDown. */
export type BrowserInput =
  | Readonly<{ type: "click"; x: number; y: number }>
  | Readonly<{ type: "text"; text: string }>
  | Readonly<{
      type: "key";
      key: string;
      modifiers?: readonly ("shift" | "control" | "alt" | "meta")[];
    }>;

/** What whoever shows a browser view can ask of it, through `ref`. */
export type BrowserViewHandle = Readonly<{
  /** A picture of the page as the viewer sees it now, sign-ins included, so
   * tell the viewer when it is taken. Refused while the view isn't showing
   * the page. */
  capture(): Promise<BrowserCapture>;
  /** Acts in the page with the viewer's sign-ins, so tell the viewer when it
   * does. Refused while the view isn't showing the page. */
  input(input: BrowserInput): Promise<void>;
}>;

export type BrowserViewProps = Readonly<{
  url: string;
  /** Bootstrap only the configured Builderlab tenant's app using its native viewer exchange. */
  builderlab?: BuilderlabViewerSession;
  /** Which polled destinations may reopen after guest eviction. Native auth still validates the destination. */
  canResumeUrl?: ((url: string) => boolean) | undefined;
  /** Keeps the website's cookies and storage under this name between opens
   * and restarts (1-64 of a-z, 0-9, `-`, `_`, `.`), where the platform can hold
   * them apart from Buzz's own. Without it each open is a private session. */
  storage?: string;
  /** Names the view's tab until the website has a title, and while a hidden
   * tab has not opened it yet. */
  label?: string | undefined;
  /** Opens where `builderlab`'s sign-in is renewed, for an app that refused
   * it. Without it, that page offers only Try again. */
  openSignIn?: (() => void) | undefined;
  ref?: Ref<BrowserViewHandle> | undefined;
}>;

export interface Browser {
  readonly available: boolean;
  readonly View: ComponentType<BrowserViewProps>;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    browser: Browser;
  }
}
