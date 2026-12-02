import type { BundledPlugin } from "../plugins/manager";
import manifest from "./scheduled-messages/manifest.json";
import * as scheduling from "./scheduled-messages/plugin.js";

/** These packages are browser catalog entries and remain installable on desktop. */
export const browserPlugins: readonly BundledPlugin[] = [
  {
    manifest: { ...manifest, apiVersion: 1 },
    module: scheduling,
    enabledByDefault: false,
  },
];
