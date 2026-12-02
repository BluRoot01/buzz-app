import type { RelayEvent } from "../../src/features/relay/events";

export function threadWindowAux(
  events: readonly RelayEvent[],
  rootId: string,
  page: readonly RelayEvent[],
) {
  const targets = new Set([rootId, ...page.map((row) => row.id)]);
  const aux: RelayEvent[] = [];
  for (let hop = 0; hop < 2; hop++) {
    const matches = events.filter(
      (event) =>
        [5, 7, 9005, 39005, 40003].includes(event.kind) &&
        !targets.has(event.id) &&
        event.tags.some(([key, id]) => key === "e" && targets.has(id ?? "")),
    );
    for (const event of matches) {
      if (targets.has(event.id)) continue;
      targets.add(event.id);
      aux.push(event);
    }
    if (!matches.length) break;
  }
  return aux;
}
