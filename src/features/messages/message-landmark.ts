/** A row's rendered message content, without its byline or day divider. */
export const contentSelector =
  "[data-message-action-anchor], [data-message-attachments] > *";

type Place = { id: string; top: number };
export type Landmark = Place & { line: boolean; messagePlace?: Place };

export function landmarkOffset(
  pane: HTMLElement,
  row: HTMLElement,
  line: boolean,
) {
  const content = line ? row : (row.querySelector(contentSelector) ?? row);
  return content.getBoundingClientRect().top - pane.getBoundingClientRect().top;
}

export function scrollCover(pane: HTMLElement, row: HTMLElement) {
  return (
    (parseFloat(getComputedStyle(pane).scrollPaddingTop) || 0) +
    (parseFloat(getComputedStyle(row).scrollMarginTop) || 0)
  );
}

export function findLandmark(pane: HTMLElement, anchor: Landmark) {
  if (anchor.line)
    return pane.querySelector<HTMLElement>("[data-new-messages-boundary]");
  return [...pane.querySelectorAll<HTMLElement>("[data-message-id]")].find(
    (row) => row.dataset.messageId === anchor.id && !row.closest("[hidden]"),
  );
}

function firstReadingRow(pane: HTMLElement) {
  const viewport = pane.getBoundingClientRect();
  let firstVisible: HTMLElement | undefined;
  let next: HTMLElement | undefined;
  for (const row of pane.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const box = row.getBoundingClientRect();
    if (box.bottom <= viewport.top || row.closest("[hidden]")) continue;
    next ??= row;
    if (box.top >= viewport.bottom) continue;
    firstVisible ??= row;
    // A partially scrolled root can share the viewport with an orphan. The
    // reply is what moves when an older page supplies its missing parent.
    if (!pane.scrollTop || row.closest("[data-owner]")) return row;
  }
  return firstVisible ?? next;
}

export function captureLandmark(
  pane: HTMLElement,
  preferred?: HTMLElement,
  line = false,
): Landmark | undefined {
  const row = preferred ?? firstReadingRow(pane);
  if (!row) return;
  const owner = row.closest<HTMLElement>("[data-owner]");
  const id = line ? owner?.dataset.owner : row.dataset.messageId;
  if (!id) return;
  const anchor: Landmark = { id, top: landmarkOffset(pane, row, line), line };
  if (line) {
    // A visit restores message content. The opening's divider can disappear
    // before Back/Forward returns to it, and its top differs from the byline.
    const message = owner?.querySelector<HTMLElement>("[data-message-id]");
    if (message?.dataset.messageId)
      anchor.messagePlace = {
        id: message.dataset.messageId,
        top: landmarkOffset(pane, message, false),
      };
  }
  return anchor;
}
