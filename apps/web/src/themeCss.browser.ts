import { expect, it } from "vitest";
import { applyThemeCss } from "./themeCss";

function appliedRules(): string {
  return [...document.adoptedStyleSheets.at(-1)!.cssRules].map((rule) => rule.cssText).join(" ");
}

it("removes external loads from declarations in grouping rules and preserves safe styles", () => {
  applyThemeCss(`
    @page { background-image: url("https://example.test/wallpaper.png"); }
    @media all { .example { color: red; background: url("https://example.test/image.png"); } }
    @layer low, high;
    @font-face { font-family: Remote; src: url("https://example.test/font.woff2"); }
    @counter-style remote { system: cyclic; symbols: url("https://example.test/counter.png"); }
    @property --counter-image { syntax: "<image>"; inherits: false; initial-value: url("https://example.test/counter.png"); }
    @layer high { .nested { & span { color: blue; } color: green; background: url("https://example.test/nested.png"); } }
  `);
  try {
    const rules = appliedRules();
    expect(rules).toContain("color: red");
    expect(rules).toContain("@layer low, high;");
    expect(rules).toContain("color: green");
    expect(rules).not.toContain("example.test");
  } finally {
    applyThemeCss(undefined);
  }
});

it("removes fetching shorthands even when later longhands hide them from CSSOM", () => {
  const probe = document.body.appendChild(document.createElement("div"));
  probe.className = "theme-probe";
  try {
    applyThemeCss(String.raw`
      .theme-probe {
        background: var(--absent, url("https://example.test/background.png"));
        mask: v\61r(--absent, u\72l(https://example.test/mask.png));
        mask-size: auto;
      }
      body {
        .theme-probe {
          list-style: env(theme-missing, url("https://example.test/list.png"));
          list-style-type: disc;
          border-image: var(--absent, image-set("https://example.test/border.png" 1x));
          border-image-slice: 1;
        }
      }
      @keyframes theme-probe {
        to {
          background: var(--absent, url("https://example.test/frame.png"));
          background-color: red;
        }
      }
      .theme-probe { animation: theme-probe 1s -1s paused forwards; }
    `);

    expect(appliedRules()).not.toContain("example.test");
    const style = getComputedStyle(probe);
    expect(style.backgroundImage).toBe("none");
    expect(style.maskImage).toBe("none");
    expect(style.listStyleImage).toBe("none");
    expect(style.borderImageSource).toBe("none");
    expect(style.backgroundColor).toBe("rgb(255, 0, 0)");
    expect(style.listStyleType).toBe("disc");
  } finally {
    applyThemeCss(undefined);
    probe.remove();
  }
});

it("preserves safe variable shorthands and position-try rules", () => {
  const probe = document.body.appendChild(document.createElement("div"));
  probe.className = "theme-probe";
  try {
    applyThemeCss(`
      @position-try --theme-top { position-area: top; justify-self: start; }
      .theme-probe {
        --theme-background-image: linear-gradient(red, blue);
        --edge: 4px solid red;
        background: var(--theme-background-image) center / cover no-repeat;
        border: var(--edge);
        border-left-width: 0;
        cursor: url("https://example.test/cursor.png"), auto;
      }
    `);
    const style = getComputedStyle(probe);
    expect(style.backgroundImage).toContain("linear-gradient");
    expect(style.borderTopWidth).toBe("4px");
    expect(style.borderLeftWidth).toBe("0px");
    expect(appliedRules()).toContain("@position-try --theme-top");
    expect(appliedRules()).not.toContain("example.test");
  } finally {
    applyThemeCss(undefined);
    probe.remove();
  }
});

it.each([
  {
    name: "all with a variable fallback",
    declarations: 'all: var(--absent, url("/theme-test.png")); font-size: 12px;',
    expected: { fontSize: "12px", backgroundImage: "none" },
  },
  {
    name: "a conditional value containing a semicolon",
    declarations:
      'list-style: if(style(--absent: 1): none; else: url("/theme-test.png")); list-style-type: disc;',
    expected: { listStyleType: "disc", listStyleImage: "none" },
  },
  {
    name: "a cross-fade in a variable fallback",
    declarations:
      'mask: var(--absent, -webkit-cross-fade(url("/theme-test.png"), url("/theme-other.png"), 50%)); mask-size: auto;',
    expected: { maskSize: "auto", maskImage: "none" },
  },
])("removes fetching declarations from $name", ({ declarations, expected }) => {
  const probe = document.body.appendChild(document.createElement("div"));
  probe.className = "theme-probe";
  try {
    applyThemeCss(`.theme-probe { ${declarations} }`);
    expect(getComputedStyle(probe)).toMatchObject(expected);
    expect(appliedRules()).not.toContain("/theme-test.png");
  } finally {
    applyThemeCss(undefined);
    probe.remove();
  }
});
