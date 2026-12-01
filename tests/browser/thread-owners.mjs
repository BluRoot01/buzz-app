import { expect } from "./playwright-test.mjs";

// The list reports every loaded owner, including replies outside the pixel window.
export const expectThreadOwners = (history, count) =>
  expect(history.locator("ol[data-total-top-level]")).toHaveAttribute(
    "data-total-top-level",
    String(count),
  );
