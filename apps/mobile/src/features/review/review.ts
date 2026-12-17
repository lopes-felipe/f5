import type { ParsedDiffFile } from "../../diffParser";

export type ChangeKind = "added" | "deleted" | "renamed" | "modified";

export interface FileSummary {
  readonly path: string;
  readonly previousPath: string | null;
  readonly kind: ChangeKind;
  readonly additions: number;
  readonly deletions: number;
}

/** Files with more diff lines than this ask before rendering. */
export const LARGE_FILE_LINES = 2000;

export function summarizeFile(file: ParsedDiffFile): FileSummary {
  let additions = 0;
  let deletions = 0;
  for (const line of file.lines) {
    if (line.type === "add") additions++;
    else if (line.type === "delete") deletions++;
  }
  const kind: ChangeKind =
    file.oldPath === null && file.newPath !== null
      ? "added"
      : file.newPath === null && file.oldPath !== null
        ? "deleted"
        : file.oldPath !== file.newPath
          ? "renamed"
          : "modified";
  return {
    path: file.newPath ?? file.oldPath ?? "File",
    previousPath: kind === "renamed" ? file.oldPath : null,
    kind,
    additions,
    deletions,
  };
}

/** Width of the line-number gutter, in digits. */
export function gutterDigits(file: ParsedDiffFile) {
  let largest = 0;
  for (const line of file.lines) largest = Math.max(largest, line.oldLine ?? 0, line.newLine ?? 0);
  return String(largest).length;
}

/** Indices of hunk headers, which stay pinned while their hunk scrolls. */
export function hunkIndices(file: ParsedDiffFile) {
  return file.lines.flatMap((line, index) => (line.type === "hunk" ? [index] : []));
}
