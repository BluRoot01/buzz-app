import { createContext, useContext } from "react";

/** True while a page holds every reply in its conversation workspace, until
 * it confirms where those replies go. */
export const ReplyHoldContext = createContext(false);

export function useReplyHold() {
  return useContext(ReplyHoldContext);
}
