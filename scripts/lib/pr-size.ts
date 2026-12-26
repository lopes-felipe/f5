// Effective size of a pull request: the changed lines a reviewer has to read. Shared by the
// size labeler, the review gate and the throughput report (scripts/pr-throughput.ts).

export interface SizedFile {
  path: string;
  additions: number;
  deletions: number;
}

export const SIZE_LABELS = [
  { name: "size:XS", min: 0, color: "0e8a16" },
  { name: "size:S", min: 10, color: "5ebd3e" },
  { name: "size:M", min: 30, color: "fbca04" },
  { name: "size:L", min: 100, color: "fe7d37" },
  { name: "size:XL", min: 500, color: "d93f0b" },
  { name: "size:XXL", min: 1000, color: "b60205" },
] as const;

export type SizeLabel = (typeof SIZE_LABELS)[number]["name"];

/** At or above this many effective lines a PR needs a human review. */
export const HUMAN_REVIEW_LINES = 500;

/** Files nobody reviews line by line: lockfiles, generated output and release bookkeeping. */
export function isUnreviewedFile(path: string): boolean {
  return (
    /(^|\/)(bun\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|Package\.resolved)$/.test(
      path,
    ) ||
    /^(changes|upstream)\//.test(path) ||
    path === "CHANGELOG.md" ||
    /\.gen\.[cm]?[jt]sx?$/.test(path) ||
    path.startsWith("packages/contracts/protocol-snapshots/") ||
    path === "apps/web/public/mockServiceWorker.js" ||
    /(^|\/)__snapshots__\//.test(path)
  );
}

export function isTestFile(path: string): boolean {
  return (
    /\.(test|spec|browser)\.[cm]?[jt]sx?$/.test(path) ||
    /\.testkit\.[cm]?[jt]sx?$/.test(path) ||
    /(^|\/)(testUtils|fixtures|integration)\//.test(path)
  );
}

/**
 * Changed lines excluding unreviewed files, and excluding tests when the PR also changes
 * non-test code (a test-only PR is sized by its tests).
 */
export function effectiveLines(files: readonly SizedFile[]): number {
  const reviewed = files.filter((file) => !isUnreviewedFile(file.path));
  const code = reviewed.filter((file) => !isTestFile(file.path));
  const counted = code.length > 0 ? code : reviewed;
  return counted.reduce((total, file) => total + file.additions + file.deletions, 0);
}

export function sizeLabel(lines: number): SizeLabel {
  let label: SizeLabel = SIZE_LABELS[0].name;
  for (const size of SIZE_LABELS) if (lines >= size.min) label = size.name;
  return label;
}
