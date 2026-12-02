import { useRef, useState, type PointerEvent } from "react";
import { WorkingThreadIcon } from "../../shared/design-system/icons/index";
import {
  MenuIcon,
  MenuItem,
  MenuNote,
  MenuPopup,
  MenuRoot,
} from "../../shared/design-system/ui/Menu";

const LONG_PRESS_MS = 450;

/** Prototype: Send's long press, or a right-click on it, opens a menu of ways
 * to send. `consumeClick` swallows the click that ends a long press. */
export function useSendMenu() {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pressed = useRef(false);
  const stop = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = undefined;
  };
  const show = () => {
    stop();
    pressed.current = true;
    setOpen(true);
  };
  return {
    open,
    setOpen,
    consumeClick() {
      if (!pressed.current) return false;
      pressed.current = false;
      return true;
    },
    handlers: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (event.button !== 0) return;
        pressed.current = false;
        stop();
        timer.current = setTimeout(show, LONG_PRESS_MS);
      },
      onPointerUp: stop,
      onPointerLeave: stop,
      onPointerCancel: stop,
      onContextMenu(event: { preventDefault(): void }) {
        event.preventDefault();
        show();
      },
    },
  };
}

export function SendMenu({
  anchor,
  open,
  onOpenChange,
  onWorkingThread,
}: {
  anchor: HTMLElement | null;
  open: boolean;
  onOpenChange(open: boolean): void;
  onWorkingThread(): void;
}) {
  return (
    <MenuRoot open={open} onOpenChange={onOpenChange}>
      <MenuPopup anchor={anchor} side="top" align="end" sideOffset={8}>
        <MenuItem onClick={onWorkingThread}>
          <MenuIcon>
            <WorkingThreadIcon size={16} />
          </MenuIcon>
          Start working thread
        </MenuItem>
        <MenuNote>
          A side thread beside the conversation, not in it.
        </MenuNote>
      </MenuPopup>
    </MenuRoot>
  );
}
