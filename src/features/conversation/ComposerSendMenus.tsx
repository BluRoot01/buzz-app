import { useSyncExternalStore } from "react";
import { OwnedContribution } from "../../plugins/OwnedContribution";
import type { RelaySession } from "../relay/session";
import type { ScheduledSubmitResult } from "../messages/scheduling-contract";
import { contributionKey } from "./ContributionBoundary";
import type { ComposerSendMenuEntry, ContributionReader } from "./contracts";

export function ComposerSendMenus({
  registry,
  session,
  canSchedule,
  schedule,
}: {
  registry: ContributionReader<ComposerSendMenuEntry>;
  session: RelaySession;
  canSchedule: boolean;
  schedule(
    sendAt: number,
    active: () => boolean,
  ): Promise<ScheduledSubmitResult>;
}) {
  const entries = useSyncExternalStore(registry.subscribe, registry.snapshot);
  return [...entries]
    .sort(
      (a, b) => (a.order ?? 0) - (b.order ?? 0) || a.key.localeCompare(b.key),
    )
    .map((entry) => (
      <OwnedContribution
        key={contributionKey(entry)}
        entry={entry}
        registry={registry}
        resetIdentity={entry}
        fallback={null}
      >
        {({ component: Menu, queue }, owned) => {
          const capability = queue(session);
          return (
            <Menu
              canSchedule={canSchedule && !!capability}
              {...(capability
                ? {
                    queue: capability,
                    schedule: (sendAt) =>
                      schedule(
                        sendAt,
                        () => owned() && queue(session) === capability,
                      ),
                  }
                : {})}
            />
          );
        }}
      </OwnedContribution>
    ));
}
