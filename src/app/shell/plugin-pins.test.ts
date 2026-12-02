// @vitest-environment jsdom
import { afterEach, expect, test } from "vitest";
import { writeView } from "../../shared/view-state";
import {
  pinPluginsTurnedOn,
  savedPluginPins,
  savePluginPins,
} from "./plugin-pins";

afterEach(() => localStorage.clear());

test("no saved choice reads as undefined, an empty choice as empty", () => {
  expect(savedPluginPins()).toBeUndefined();
  savePluginPins([]);
  expect(savedPluginPins()).toEqual([]);
});

test("saved pins keep their order without duplicates", () => {
  savePluginPins(["buzz.reminders", "fixture.notes", "buzz.reminders"]);
  expect(savedPluginPins()).toEqual(["buzz.reminders", "fixture.notes"]);
  expect(savedPluginPins()).toBe(savedPluginPins());
});

test("malformed records read as no choice or drop bad entries", () => {
  writeView("shell", "plugin-pins", { not: "a list" });
  expect(savedPluginPins()).toBeUndefined();
  writeView("shell", "plugin-pins", ["buzz.inbox", 7, ""]);
  expect(savedPluginPins()).toEqual(["buzz.inbox"]);
});

test("turning a plugin on pins it after the pins shown, once", () => {
  const shown = ["buzz.inbox"];
  pinPluginsTurnedOn(["buzz.inbox", "fixture.notes"], shown);
  expect(savedPluginPins()).toBeUndefined();

  pinPluginsTurnedOn(["buzz.inbox", "fixture.clock", "fixture.notes"], shown);
  expect(savedPluginPins()).toEqual(["buzz.inbox", "fixture.clock"]);

  // Unpinning sticks while it stays on; turning it off and on pins it again.
  savePluginPins(["buzz.inbox"]);
  pinPluginsTurnedOn(["buzz.inbox", "fixture.clock"], ["buzz.inbox"]);
  expect(savedPluginPins()).toEqual(["buzz.inbox"]);
  pinPluginsTurnedOn(["buzz.inbox"], ["buzz.inbox"]);
  pinPluginsTurnedOn(["buzz.inbox", "fixture.clock"], ["buzz.inbox"]);
  expect(savedPluginPins()).toEqual(["buzz.inbox", "fixture.clock"]);
});

test("a plugin turned on waits to be pinned until it has started", () => {
  const shown = ["buzz.inbox"];
  pinPluginsTurnedOn(["buzz.inbox"], shown);

  const on = ["buzz.inbox", "fixture.clock"];
  pinPluginsTurnedOn(on, shown, undefined, () => false);
  expect(savedPluginPins()).toBeUndefined();
  pinPluginsTurnedOn(on, shown, undefined, () => true);
  expect(savedPluginPins()).toEqual(["buzz.inbox", "fixture.clock"]);
});
