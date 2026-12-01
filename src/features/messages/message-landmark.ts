/** A row's rendered message content, without its byline or day divider. */
export const contentSelector =
  "[data-message-action-anchor], [data-message-attachments] > *";

type Place = { id: string; top: number; owner?: true };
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

export function messageElement(pane: HTMLElement, id: string) {
  return [...pane.querySelectorAll<HTMLElement>("[data-message-id]")].find(
    (row) => row.dataset.messageId === id && !row.closest("[hidden]"),
  );
}

export function findLandmark(pane: HTMLElement, anchor: Landmark) {
  if (anchor.line)
    return pane.querySelector<HTMLElement>("[data-new-messages-boundary]");
  return messageElement(pane, anchor.id);
}

export function intersectsViewport(pane: HTMLElement, row: HTMLElement) {
  const port = pane.getBoundingClientRect(),
    box = row.getBoundingClientRect();
  return box.bottom > port.top && box.top < port.bottom;
}

function firstReadingRow(pane: HTMLElement) {
  const viewport = pane.getBoundingClientRect();
  let firstVisible: HTMLElement | undefined;

  for (const row of pane.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const box = row.getBoundingClientRect();
    if (box.bottom <= viewport.top || row.closest("[hidden]")) continue;
    if (box.top >= viewport.bottom) continue;
    firstVisible ??= row;
    // A partially scrolled root can share the viewport with an orphan. The
    // reply is what moves when an older page supplies its missing parent.
    if (!pane.scrollTop || row.closest("[data-owner]")) return row;
  }
  return (
    firstVisible ??
    [...pane.querySelectorAll<HTMLElement>("[data-owner]")].find((node) => {
      const rect = node.getBoundingClientRect();
      return (
        rect.bottom > viewport.top &&
        rect.top < viewport.bottom &&
        !node.closest("[hidden]")
      );
    })
  );
}

export function captureLandmark(
  pane: HTMLElement,
  preferred?: HTMLElement,
  line = false,
): Landmark | undefined {
  const row = preferred ?? firstReadingRow(pane);
  if (!row || row.closest("[hidden]")) return;
  const owner = row.closest<HTMLElement>("[data-owner]");
  const id = line
    ? owner?.dataset.owner
    : (row.dataset.messageId ?? row.dataset.owner);
  if (!id) return;
  const anchor: Landmark = { id, top: landmarkOffset(pane, row, line), line };
  if (!line && row === owner)
    return {
      id,
      top: landmarkOffset(pane, row, true),
      line: false,
      owner: true,
    };
  if (line) {
    // A visit restores message content. The opening's divider can disappear
    // before Back/Forward returns to it, and its top differs from the byline.
    const message =
      owner &&
      [...owner.querySelectorAll<HTMLElement>("[data-message-id]")].find(
        (node) => !node.closest("[hidden]"),
      );
    if (message?.dataset.messageId)
      anchor.messagePlace = {
        id: message.dataset.messageId,
        top: landmarkOffset(pane, message, false),
      };
  }
  return anchor;
}
