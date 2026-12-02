import type { PluginModule } from "../../plugins/api";

export const apply: PluginModule["apply"];
export const inject: NonNullable<PluginModule["inject"]>;
