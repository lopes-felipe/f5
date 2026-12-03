import { marked, type Token } from "marked";

/** Only web and mail links open from a message; anything else is shown but not followed. */
export function safeLinkUrl(href: string | undefined): string | null {
  if (!href) return null;
  try {
    const url = new URL(href.trim());
    if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:")
      return url.toString();
  } catch {
    // Relative links and bare words have nothing to open.
  }
  return null;
}

export function lex(text: string): readonly Token[] {
  try {
    return marked.lexer(text);
  } catch {
    return [{ type: "paragraph", raw: text, text, tokens: [{ type: "text", raw: text, text }] }];
  }
}

const BLOCK_START = /^(?:[-*+]\s|\d+[.)]\s|>|\||\s|#{1,6}\s|```|~~~)/;

/**
 * Where a streaming message can be split so its finished blocks stay put: the last blank line
 * outside a code fence that starts an ordinary paragraph. Lists, quotes, tables and indented
 * text might continue across a blank line, so the split never lands before one.
 */
export function stableBoundary(text: string) {
  let boundary = 0;
  let fenced = false;
  let index = 0;
  const lines = text.split("\n");
  for (let line = 0; line < lines.length; line++) {
    const current = lines[line]!;
    if (/^\s*(```|~~~)/.test(current)) fenced = !fenced;
    const next = lines[line + 1];
    if (
      !fenced &&
      current.trim() === "" &&
      line > 0 &&
      next !== undefined &&
      next.trim() !== "" &&
      !BLOCK_START.test(next) &&
      !/^\s*(?:[-*+]\s|\d+[.)]\s|>|\|)/.test(lines[line - 1] ?? "")
    )
      boundary = index + current.length + 1;
    index += current.length + 1;
  }
  return boundary;
}

/**
 * Tokens for a message that is still streaming. The finished prefix is lexed once and reused
 * while text arrives; only the trailing block is lexed again, so earlier blocks never reflow.
 */
export function makeStreamingLexer() {
  let prefix = "";
  let prefixTokens: readonly Token[] = [];
  return (text: string): readonly Token[] => {
    const boundary = stableBoundary(text);
    const stable = text.slice(0, boundary);
    if (stable !== prefix) {
      prefix = stable;
      prefixTokens = stable ? lex(stable) : [];
    }
    const rest = text.slice(boundary);
    return rest ? [...prefixTokens, ...lex(rest)] : prefixTokens;
  };
}
