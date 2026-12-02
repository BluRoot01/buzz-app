import { ColumnsIcon } from "../../../shared/design-system/icons";
import { IconButton } from "../../../shared/design-system/ui/IconButton";
import { setSplitAgents, useSplitAgents } from "./split-agents";

/** Prototype: show agent messages beside the conversation. */
export function SplitAgentsToggle() {
  const on = useSplitAgents();
  return (
    <IconButton
      size="toolbar"
      variant={on ? "tint" : "ghost"}
      icon={<ColumnsIcon />}
      aria-label={on ? "Show agents inline" : "Show agents beside"}
      aria-pressed={on}
      title={on ? "Show agents inline" : "Show agents beside"}
      onClick={() => setSplitAgents(!on)}
    />
  );
}
