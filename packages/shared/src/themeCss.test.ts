import { expect, it } from "vitest";
import { themeCssLoadsRemoteFiles, themeCssWithoutDeclarations } from "./themeCss";

it.each(['url("data:image/png;base64,AA" )', "url('#gradient' \t)"])(
  "allows safe quoted URLs with trailing whitespace in %s",
  (value) => expect(themeCssLoadsRemoteFiles("a { background: " + value + "; }")).toBe(false),
);

it("allows a quoted data image that refers to its own SVG gradient", () => {
  expect(
    themeCssLoadsRemoteFiles(
      '.sample { background: url("data:image/svg+xml,%3Crect fill=%22url(%23gradient)%22/%3E"); }',
    ),
  ).toBe(false);
});

it("allows escapes and literal at-rule names in quoted content", () => {
  expect(themeCssLoadsRemoteFiles('a::after { content: "Say \\"@import\\"."; }')).toBe(false);
});

it("scans long stylesheets with an unfinished string", () => {
  expect(themeCssLoadsRemoteFiles("a{color:red;}\n".repeat(6500) + 'a{content:"unfinished')).toBe(
    true,
  );
});

it.each([
  'a{content:"/*"} b{background:url(https://example.test/image)} c{content:"*/"}',
  '@import "https://example.test/theme.css";',
  '.sample { background: url("/relative.png"); }',
  '.sample { background: url(" data:image/png;base64,AA"); }',
  '.sample { background: image-set("https://example.test/file.png"); }',
  '.sample { content: "url(data:" url("https://example.test/file.png") ")"; }',
])("refuses file loads in %s", (css) => {
  expect(themeCssLoadsRemoteFiles(css)).toBe(true);
});

it("keeps comments, strings and nested tokens together while finding declaration boundaries", () => {
  const safe = ' content: ";}" /* { ; */; background: var(--image, url(data:image/png;base64,AA));';
  const dropped = String.raw` mask: v\61r(--missing, [;] u\72l(https://example.test/a;\)b}));`;
  const candidates: string[] = [];
  expect(
    themeCssWithoutDeclarations(`a {${safe}${dropped} mask-size: auto }`, (candidate) => {
      candidates.push(candidate);
      return true;
    }),
  ).toBe(`a {${safe}; mask-size: auto }`);
  expect(candidates).toEqual([dropped.slice(0, -1)]);
});

it.each([
  {
    name: "a mismatched closer inside a function",
    css: "a { background: var(--image, ( ] ; url(/image.png))); color: red }",
    candidates: [" background: var(--image, ( ] ; url(/image.png)))"],
  },
  {
    name: "an escaped property name",
    css: String.raw`a { c\6flor: red; border: var(--edge); border-left-width: 0 }`,
    candidates: [String.raw` c\6flor: red`],
  },
  {
    name: "an escaped closer and a semicolon inside an unquoted URL",
    css: String.raw`a { background: url(a\)b;c); mask: var(--image, url(/mask.png)) }`,
    candidates: [String.raw` background: url(a\)b;c)`, " mask: var(--image, url(/mask.png)) "],
  },
  {
    name: "an unclosed string that ends at a newline",
    css: 'a { content: "unfinished;\n; mask: var(--image, url(/mask.png)); color: red }',
    candidates: [' content: "unfinished;\n', " mask: var(--image, url(/mask.png))"],
  },
])("finds candidates around $name and keeps accepted declarations", ({ css, candidates }) => {
  const inspected: string[] = [];
  const result = themeCssWithoutDeclarations(css, (candidate) => {
    inspected.push(candidate);
    return false;
  });
  expect(inspected).toEqual(candidates);
  expect(result).toBe(css);
});
