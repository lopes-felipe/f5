import { fromMarkdown } from "mdast-util-from-markdown";

export function topLevelMarkdownCodeBlocks(markdown: string, language: string) {
  return fromMarkdown(markdown).children.flatMap((node) =>
    node.type === "code" && node.lang === language && !node.meta && node.position
      ? [{ start: node.position.start.line - 1, end: node.position.end.line - 1 }]
      : [],
  );
}
