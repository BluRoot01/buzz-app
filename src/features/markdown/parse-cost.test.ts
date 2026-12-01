import { describe, expect, it } from "vitest";
import { MAX_MARKDOWN_DEPTH } from "./parse-cache";
import {
  blockStrikethroughWork,
  lineNestsTooDeep,
  MAX_STRIKETHROUGH_WORK,
  strikethroughTooCostly,
} from "./parse-cost";

const nests = (content: string) =>
  lineNestsTooDeep(content, MAX_MARKDOWN_DEPTH);

describe("lineNestsTooDeep", () => {
  it("counts the levels that the markers of one line open", () => {
    // A list item or a footnote label counts two levels, and a `>` one.
    expect(nests(`${"- ".repeat(50)}x`)).toBe(false);
    expect(nests(`${"- ".repeat(51)}x`)).toBe(true);
    expect(nests(`${"1. ".repeat(51)}x`)).toBe(true);
    expect(nests(`${"[^a]: ".repeat(50)}x`)).toBe(false);
    expect(nests(`${"[^a]: ".repeat(51)}x`)).toBe(true);
    expect(nests(`${"> ".repeat(100)}x`)).toBe(false);
    expect(nests(`${">".repeat(101)}x`)).toBe(true);
    // Each line counts on its own, and a thematic break opens nothing.
    expect(nests(`${"- ".repeat(50)}x\n`.repeat(100))).toBe(false);
    expect(nests("- ".repeat(200))).toBe(false);
    // The parse skips one byte order mark at the start, and reads a second
    // one as text.
    expect(nests(`\uFEFF${"- ".repeat(51)}x`)).toBe(true);
    expect(nests(`\uFEFF\uFEFF${"- ".repeat(51)}x`)).toBe(false);
  });

  it("counts each column of indentation before a marker as a level", () => {
    // Each list item that a line continues needs 2 more columns.
    const nested = (lines: number) =>
      Array.from(
        { length: lines },
        (_, line) => `${"  ".repeat(line)}- x`,
      ).join("\n");
    expect(nests(nested(50))).toBe(false);
    expect(nests(nested(51))).toBe(true);
    // Lists nested 48 items deeper on each line: 2.5 s to parse at 100 KB.
    const deeper = Array.from(
      { length: 45 },
      (_, line) => `${" ".repeat(96 * line)}${"- ".repeat(48)}x`,
    ).join("\n");
    expect(nests(deeper)).toBe(true);
    // A tab counts as 4 columns.
    expect(nests(`${"\t".repeat(24)}- x`)).toBe(false);
    expect(nests(`${"\t".repeat(25)}- x`)).toBe(true);
    // The first space after a marker belongs to it, and the next ones count.
    expect(nests(`${">  ".repeat(50)}x`)).toBe(false);
    expect(nests(`${">  ".repeat(51)}x`)).toBe(true);
    // Indentation alone opens nothing, so code can be indented far. A list
    // marker in code after 100 columns is rejected.
    expect(nests(`${" ".repeat(1_000)}x`)).toBe(false);
    expect(nests(`${" ".repeat(1_000)}- - -`)).toBe(false);
    expect(nests(`${" ".repeat(99)}- x`)).toBe(true);
  });
});

describe("blockStrikethroughWork", () => {
  it("reads the positions of the parse after one byte order mark", () => {
    expect(blockStrikethroughWork("\uFEFF~a~")).toBe(3);
    // The parse reads a second one as text.
    expect(blockStrikethroughWork("\uFEFF\uFEFF~a~")).toBe(4);
    const runs = `${"~a ".repeat(6)}${"\\! ".repeat(27_767)}${" a~".repeat(6)}`;
    expect(blockStrikethroughWork(runs)).toBeGreaterThan(
      MAX_STRIKETHROUGH_WORK,
    );
    expect(strikethroughTooCostly(`\uFEFF${runs}`)).toBe(true);
  });
});
