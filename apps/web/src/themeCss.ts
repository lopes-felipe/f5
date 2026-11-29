import { themeCssValueFetches, themeCssWithoutDeclarations } from "@t3tools/shared/themeCss";

// Inspect browser-parsed declarations before adopting the sheet. Unknown rules
// are dropped so they cannot introduce resource loads.
type RuleParent = Pick<CSSStyleSheet, "cssRules" | "deleteRule">;

const positionTryRule = (globalThis as typeof globalThis & { CSSPositionTryRule?: typeof CSSRule })
  .CSSPositionTryRule;

function pendingLonghands(style: CSSStyleDeclaration): string[] {
  const pending: string[] = [];
  for (let index = 0; index < style.length; index++) {
    // Chromium's @position-try descriptors expose item(), but not indexed access.
    const property = style.item(index);
    if (!property.startsWith("--") && style.getPropertyValue(property) === "") {
      pending.push(property);
    }
  }
  return pending;
}

function* parsedStyles(rules: CSSRuleList): Generator<CSSStyleDeclaration> {
  for (const rule of rules) {
    if ("style" in rule && rule.style instanceof CSSStyleDeclaration) yield rule.style;
    if ("cssRules" in rule && rule.cssRules instanceof CSSRuleList) {
      yield* parsedStyles(rule.cssRules);
    }
  }
}

function withoutFetchingShorthands(css: string): string {
  const probe = new CSSStyleSheet();
  return themeCssWithoutDeclarations(css, (candidate) => {
    // Parse each candidate both as a block and as rules, with browser escape handling.
    for (const text of [`x{${candidate}}`, candidate]) {
      probe.replaceSync(text);
      for (const style of parsedStyles(probe.cssRules)) {
        // CSSOM exposes all as one property even when it holds a pending substitution.
        if (themeCssValueFetches(style.getPropertyValue("all"))) return true;
        const pending = pendingLonghands(style);
        if (pending.length === 0) continue;
        if (themeCssValueFetches(style.cssText)) return true;

        // A candidate can span multiple declarations. Check for longhands that
        // survive in CSSOM but are hidden from its serialized declaration block.
        const serialized = new CSSStyleSheet();
        serialized.replaceSync(`x{${style.cssText}}`);
        const visible = new Set(
          Array.from(parsedStyles(serialized.cssRules)).flatMap(pendingLonghands),
        );
        if (pending.some((property) => !visible.has(property))) return true;
      }
    }
    return false;
  });
}

function stripDeclarations(style: CSSStyleDeclaration): void {
  for (let index = style.length - 1; index >= 0; index--) {
    const property = style.item(index);
    if (themeCssValueFetches(style.getPropertyValue(property))) style.removeProperty(property);
  }
  const pending = pendingLonghands(style);
  if (pending.length > 0 && themeCssValueFetches(style.cssText)) {
    for (const property of pending) style.removeProperty(property);
  }
}

function stripFetches(parent: RuleParent): void {
  for (let index = parent.cssRules.length - 1; index >= 0; index--) {
    const rule = parent.cssRules[index]!;
    if ("style" in rule && rule.style instanceof CSSStyleDeclaration) {
      stripDeclarations(rule.style);
    }
    if (rule instanceof CSSStyleRule) {
      stripFetches(rule);
    } else if (rule instanceof CSSKeyframesRule) {
      for (const frame of rule.cssRules) stripDeclarations((frame as CSSKeyframeRule).style);
    } else if (rule instanceof CSSGroupingRule) {
      stripFetches(rule);
    } else if (
      !(rule instanceof CSSNamespaceRule) &&
      !(typeof CSSLayerStatementRule !== "undefined" && rule instanceof CSSLayerStatementRule) &&
      !(typeof CSSNestedDeclarations !== "undefined" && rule instanceof CSSNestedDeclarations) &&
      !(positionTryRule && rule instanceof positionTryRule)
    ) {
      parent.deleteRule(index);
    }
  }
}

let applied: { css: string; sheet: CSSStyleSheet } | undefined;

export function applyThemeCss(css: string | undefined): void {
  if (typeof document === "undefined" || typeof CSSStyleSheet === "undefined") return;
  if (applied?.css === css) return;
  if (applied) {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
      (sheet) => sheet !== applied?.sheet,
    );
    applied = undefined;
  }
  if (!css) return;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(withoutFetchingShorthands(css));
  stripFetches(sheet);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  applied = { css, sheet };
}
