const cssWhitespace = /[ \t\n\r\f]/;
const identifier = /[-\w\u0080-\uffff]+/y;
const whitespace = String.raw`[ \t\n\r\f]`;
const nameEscape = String.raw`\\(?:[0-9a-fA-F]{1,6}(?:\r\n|${whitespace})?|[^\n\r\f0-9a-fA-F])`;
const nameToken = String.raw`(?:${nameEscape}|[-\w\u0080-\uffff])+`;
const blockTokens = new RegExp(
  String.raw`\/\*[\s\S]*?(?:\*\/|$)|["']|(${nameToken})(\()?|[()[\]{};]`,
  "g",
);
// An unquoted URL consumes its contents, including in a bad-url token.
const unquotedUrl = new RegExp(String.raw`(?!${whitespace}*["'])(?:${nameEscape}|[^)])*\)?`, "y");
const nameEscapes = new RegExp(
  String.raw`\\(?:([0-9a-fA-F]{1,6})(?:\r\n|${whitespace})?|([^]))`,
  "g",
);
const closers: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

function isUrlFunction(name: string): boolean {
  return (
    name
      .replace(nameEscapes, (_, hex?: string, char?: string) =>
        hex ? String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff)) : (char ?? ""),
      )
      .toLowerCase() === "url"
  );
}

function quotedEnd(css: string, start: number): number {
  const quote = css[start];
  for (let cursor = start + 1; cursor < css.length; cursor++) {
    if (css[cursor] === quote) return cursor;
    if (css[cursor] === "\\") {
      cursor++;
      if (css[cursor] === "\r" && css[cursor + 1] === "\n") cursor++;
    } else if (/[\n\r\f]/.test(css[cursor]!)) return cursor;
  }
  return css.length;
}

export function themeCssValueFetches(css: string, checkImports = false): boolean {
  for (let cursor = 0; cursor < css.length; ) {
    const char = css[cursor];
    if (char === "\\") return true;
    if (char === '"' || char === "'") {
      const end = quotedEnd(css, cursor);
      if (css[end] !== char) return true;
      cursor = end + 1;
      continue;
    }
    if (char === "/" && css[cursor + 1] === "*") {
      const end = css.indexOf("*/", cursor + 2);
      if (end < 0) return false;
      cursor = end + 2;
      continue;
    }
    identifier.lastIndex = char === "@" ? cursor + 1 : cursor;
    const token = identifier.exec(css);
    if (!token) {
      cursor++;
      continue;
    }
    const name = token[0].toLowerCase();
    if (checkImports && char === "@" && name === "import") return true;
    cursor = identifier.lastIndex;
    while (cursor < css.length && cssWhitespace.test(css[cursor]!)) cursor++;
    if (css[cursor] !== "(") continue;
    if (name.endsWith("image-set") || name === "src" || name === "image" || name === "attr")
      return true;
    if (name !== "url") continue;
    cursor++;
    while (cursor < css.length && cssWhitespace.test(css[cursor]!)) cursor++;
    let address: string;
    if (css[cursor] === '"' || css[cursor] === "'") {
      const quote = css[cursor];
      const end = quotedEnd(css, cursor);
      if (css[end] !== quote) return true;
      address = css.slice(cursor + 1, end);
      cursor = end + 1;
      while (cursor < css.length && cssWhitespace.test(css[cursor]!)) cursor++;
      if (css[cursor] !== ")") return true;
    } else {
      const end = css.indexOf(")", cursor);
      if (end < 0) return true;
      address = css.slice(cursor, end);
      cursor = end;
    }
    if (address.includes("\\") || !/^(?:data:|#)/i.test(address)) return true;
    cursor++;
  }
  return false;
}

export function themeCssLoadsRemoteFiles(css: string): boolean {
  return themeCssValueFetches(css, true);
}

/**
 * Inspect potentially fetching declarations in the source. A later longhand can
 * hide a shorthand's original value from CSSOM after both have been parsed.
 */
export function themeCssWithoutDeclarations(
  css: string,
  drop: (candidate: string) => boolean,
): string {
  const tokens = new RegExp(blockTokens);
  const open: string[] = [];
  let start = 0;
  let kept = "";
  const cut = (end: number) => {
    const candidate = css.slice(start, end);
    if (!(candidate.includes("\\") || themeCssValueFetches(candidate)) || !drop(candidate)) {
      kept += candidate;
    }
    kept += css.slice(end, end + 1);
    start = end + 1;
  };

  for (let match = tokens.exec(css); match; match = tokens.exec(css)) {
    const [token, name, paren] = match;
    if (token === '"' || token === "'") {
      const end = quotedEnd(css, match.index);
      tokens.lastIndex = css[end] === token ? end + 1 : end;
    } else if (name !== undefined && paren) {
      unquotedUrl.lastIndex = tokens.lastIndex;
      if (isUrlFunction(name) && unquotedUrl.test(css)) tokens.lastIndex = unquotedUrl.lastIndex;
      else open.push(")");
    } else if (token === open.at(-1)) {
      open.pop();
    } else if (token in closers && (token !== "{" || open.length > 0)) {
      open.push(closers[token]!);
    } else if (open.length === 0 && (token === ";" || token === "{" || token === "}")) {
      cut(match.index);
    }
  }
  cut(css.length);
  return kept;
}
