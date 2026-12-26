import { expect, it } from "vitest";
import { lex, makeStreamingLexer, safeLinkUrl, stableBoundary } from "./parse";

const shape = (tokens: readonly { type: string; raw: string }[]) =>
  tokens.map(({ type, raw }) => [type, raw]);

it("follows only web and mail links", () => {
  expect(safeLinkUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
  expect(safeLinkUrl("mailto:dev@example.com")).toBe("mailto:dev@example.com");
  expect(safeLinkUrl("javascript:alert(1)")).toBeNull();
  expect(safeLinkUrl("file:///etc/passwd")).toBeNull();
  expect(safeLinkUrl("tel:5551234")).toBeNull();
  expect(safeLinkUrl("./relative.md")).toBeNull();
  expect(safeLinkUrl(undefined)).toBeNull();
});

it("splits only where finished blocks cannot change", () => {
  expect(stableBoundary("one\n\ntwo")).toBe(5);
  expect(stableBoundary("```\ncode\n\nmore")).toBe(0);
  expect(stableBoundary("- a\n\n- b")).toBe(0);
  expect(stableBoundary("- a\n\nafter")).toBe(0);
  expect(stableBoundary("intro\n\n| a | b |")).toBe(0);
});

const samples = [
  "First paragraph with **bold**.\n\nSecond paragraph and `code`.\n\nThird",
  "# Title\n\nIntro text.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter the fence.",
  "Steps:\n\n- one\n- two\n\n- three\n\nDone [link](https://example.com).",
  "| a | b |\n| - | - |\n| 1 | 2 |\n\nTable above.\n\n> quote\n\nend",
];

it("gives the same tokens while streaming as a full lex at completion", () => {
  for (const sample of samples) {
    const stream = makeStreamingLexer();
    let tokens = stream("");
    for (let end = 1; end <= sample.length; end += 7) tokens = stream(sample.slice(0, end));
    tokens = stream(sample);
    expect(shape(tokens)).toEqual(shape(lex(sample)));
  }
});
