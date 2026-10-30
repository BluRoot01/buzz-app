import type { BrowserControlRequest } from "./platform";
import type { Context as ToolContext } from "../../buzz-mcp/client";
import type { ComponentType } from "react";

/** One signed-in Builderlab lifetime; never passed to website JavaScript.
 * `federated` is the public NIP-FI session revision; native holds its token. */
export type BuilderlabViewerSession = Readonly<
  ({ federated: string } | { broker: { origin: string; revision: string } }) & {
    storage: string;
    signal: AbortSignal;
  }
>;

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
  /** The conversation this website was opened beside. */
  conversation?:
    | Readonly<{ channel: string; root?: string | undefined }>
    | undefined;
}>;

export interface Browser {
  readonly available: boolean;
  readonly View: ComponentType<BrowserViewProps>;
  /** Optional browser control. Caller identity/context come from the host's tool call. */
  readonly control?:
    | Readonly<{
        available(): Promise<boolean>;
        /** Plugin-selected website view with explicit sharing controls. */
        readonly Page: ComponentType<BrowserViewProps>;
        readonly View: ComponentType<{
          target: string;
          conversation?: BrowserViewProps["conversation"];
        }>;
        open(
          agent: string,
          context: ToolContext,
          options: Pick<BrowserViewProps, "url" | "storage">,
        ): Promise<unknown>;
        execute(
          agent: string,
          context: ToolContext,
          request: BrowserControlRequest,
        ): Promise<unknown>;
      }>
    | undefined;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    browser: Browser;
  }
}
