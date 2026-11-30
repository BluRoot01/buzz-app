import { useRef, useState, type ReactElement } from "react";
import type { SidebarSectionBodyProps } from "../../features/channel-navigation/sidebar-sections-service";
import type { Navigation } from "../../features/navigation/controller";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import {
  ChatsCircleIcon,
  RobotIcon,
  SendIcon,
  UsersIcon,
} from "../../shared/design-system/icons";
import { Tabs } from "../../shared/design-system/ui/Tabs";
import {
  ActivityFeed,
  type FeedDestination,
  type FeedSender,
} from "./ActivityFeed";
import { useActivityLayout } from "./activity-layout";
import { selectActivitySender, useActivitySender } from "./activity-sender";
import styles from "./InboxPreview.module.css";
import { inboxRouteTarget } from "./route";

const senders: readonly {
  value: FeedSender;
  label: string;
  icon: ReactElement;
}[] = [
  { value: "all", label: "All", icon: <ChatsCircleIcon size={16} /> },
  { value: "humans", label: "Humans", icon: <UsersIcon size={16} /> },
  { value: "agents", label: "Agents", icon: <RobotIcon size={16} /> },
  { value: "you", label: "You", icon: <SendIcon size={16} /> },
];

/** Activity in a sidebar card: one list, unread first, then newest first,
 * of everyone's conversations, people's, agents' or the ones you wrote in. */
export function ActivityCard({
  relay,
  navigator,
  target,
}: SidebarSectionBodyProps & { relay: RelayData; navigator: Navigation }) {
  const connection = useRelayConnection(relay);
  const layout = useActivityLayout();
  const sender = useActivitySender();
  // A filter with fewer rows would shrink the card, and the sidebar, scrolled
  // past it, would jump up to its new end. The card keeps the height it had
  // when you switched, so the filter stays under your pointer.
  const rows = useRef<HTMLDivElement>(null);
  const [floor, setFloor] = useState<number>();
  const choose = (next: FeedSender) => {
    const height = rows.current?.offsetHeight;
    if (height) setFloor((kept) => Math.max(kept ?? 0, height));
    selectActivitySender(next);
  };
  const { viewer, scope } = connection;
  if (
    connection.status !== "ready" ||
    !viewer ||
    !scope?.endsWith(`:${viewer}`)
  )
    return null;
  // The row of the conversation or thread open now shows selected, as its row
  // elsewhere in the sidebar does.
  const isOpen = (destination: FeedDestination) =>
    target.kind === "conversation" &&
    target.channelId === destination.channelId &&
    (target.threadRootId ?? target.inline) === destination.rootId;
  return (
    <>
      <div className={styles.senders}>
        <Tabs
          variant="segmented-adaptive"
          size="sm"
          label="Whose activity"
          value={sender}
          onValueChange={choose}
          items={senders}
        />
      </div>
      <div ref={rows} style={floor ? { minHeight: floor } : undefined}>
        <ActivityFeed
          key={`${scope}:${connection.generation}`}
          session={connection.session}
          scope={{
            viewer,
            communityOrigin: scope.slice(0, -(viewer.length + 1)),
          }}
          navigator={navigator}
          isOpen={isOpen}
          sender={sender}
          unreadFirst
          compact={layout !== "default"}
          previews={layout === "default2"}
          showTime={false}
          // Past the card's 50 rows, the rest are on the Activity page, which
          // stays open to links even when its sidebar entry is hidden.
          onSeeAll={() => void navigator.open(inboxRouteTarget({}))}
        />
      </div>
    </>
  );
}
