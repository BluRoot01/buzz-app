import { describe, expect, it } from "vitest";
import { MAX_MARKDOWN_LENGTH } from "../relay/message-content";
import { prepareMarkdown } from "./markdown-preparation";

describe("prepareMarkdown", () => {
  it("keeps ordinary content and returns immutable literal ranges", () => {
    const prepared = prepareMarkdown("before `code` after");
    expect(prepared).toMatchObject({
      kind: "markdown",
      content: "before `code` after",
    });
    if (prepared.kind !== "markdown") throw new Error("expected Markdown");
    expect(prepared.literalRanges).toEqual([{ start: 7, end: 13 }]);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(Object.isFrozen(prepared.literalRanges)).toBe(true);
    expect(Object.isFrozen(prepared.literalRanges[0])).toBe(true);
  });

  it("normalizes wrapped links outside literals and rescans normalized offsets", () => {
    const prepared = prepareMarkdown(
      "[Repository]\\([https://example.test](https://example.test)) and `[Literal]\\([https://example.test](https://example.test))`",
    );
    expect(prepared).toMatchObject({
      kind: "markdown",
      content:
        "[Repository](https://example.test) and `[Literal]\\([https://example.test](https://example.test))`",
    });
    if (prepared.kind !== "markdown") throw new Error("expected Markdown");
    expect(prepared.literalRanges).toEqual([
      { start: 0, end: 34 },
      { start: 39, end: prepared.content.length },
    ]);
  });

  it("preserves the signed body when normalization crosses the depth guard", () => {
    const content = `${"> ".repeat(98)}[label]\\(https://example.test\\)`;
    expect(prepareMarkdown(content)).toEqual({ kind: "plain", content });
  });

  it("falls back at attacker-controlled length, depth, and quadratic parse boundaries", () => {
    expect(prepareMarkdown("a".repeat(MAX_MARKDOWN_LENGTH + 1)).kind).toBe(
      "plain",
    );
    expect(prepareMarkdown(`${"> ".repeat(20_000)}deep`).kind).toBe("plain");
    expect(
      prepareMarkdown(`${"~x ~~x ".repeat(500)}core${" x~~ x~".repeat(500)}`)
        .kind,
    ).toBe("plain");
    expect(
      prepareMarkdown(`${">".repeat(102)}a${"\rx".repeat(12_000)}`).kind,
    ).toBe("plain");
    expect(prepareMarkdown(`> a${"\nx".repeat(2_000)}`).kind).toBe("plain");
    expect(prepareMarkdown(`- a\n\n  b${"\nx".repeat(2_000)}`).kind).toBe(
      "plain",
    );
    // Ordinary large documents stay within budget.
    expect(prepareMarkdown("> quoted line\n".repeat(3_000)).kind).toBe(
      "markdown",
    );
    expect(prepareMarkdown("- [x] ~~done~~\n".repeat(2_000)).kind).toBe(
      "markdown",
    );
    expect(
      prepareMarkdown(`- item\n${"  continued\n".repeat(3_000)}`).kind,
    ).toBe("markdown");
  });
});
