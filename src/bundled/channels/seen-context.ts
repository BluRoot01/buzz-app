import { createContext, useContext } from "react";
import type { SeenStore } from "../../shared/design-system/ui/EducationHint";
import type { Tours } from "../../features/tours/service";

/** The host's Seen service, when it has one, for the sidebar's one-time tips. */
export const SeenContext = createContext<SeenStore | undefined>(undefined);

export const useSeen = () => useContext(SeenContext);

/** The host's tours service, which decides when the sidebar tour may open. */
export const ToursContext = createContext<Tours | undefined>(undefined);

export const useTours = () => useContext(ToursContext);

/** The sidebar tour's key with the tours service, which Seen sets once it's
 * answered or closed. A later release uses a new key so it shows once more. */
export const sidebarTourKey = "buzz.channels/sidebar-tour-workspaces-1";
/** Set when someone who used the earlier sidebar answers the tour, so their
 * other communities keep showing everything, as that sidebar did. */
export const fromEarlierSidebarKey = "buzz.channels/sidebar-from-earlier";
