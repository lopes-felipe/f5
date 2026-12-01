import type { InlineExactFileChangeDiffProps } from "../InlineExactFileChangeDiff";
import type { InlineFileChangeDiffProps } from "../InlineFileChangeDiff";

type InlineExactFileChangeDiffComponent =
  (typeof import("../InlineExactFileChangeDiff"))["InlineExactFileChangeDiff"];
type InlineFileChangeDiffComponent =
  (typeof import("../InlineFileChangeDiff"))["InlineFileChangeDiff"];

let loadedInlineExactFileChangeDiff: InlineExactFileChangeDiffComponent | null = null;
let loadedInlineFileChangeDiff: InlineFileChangeDiffComponent | null = null;
let inlineExactFileChangeDiffPromise: Promise<void> | null = null;
let inlineFileChangeDiffPromise: Promise<void> | null = null;

function loadInlineExactFileChangeDiff(): Promise<void> {
  inlineExactFileChangeDiffPromise ??= import("../InlineExactFileChangeDiff").then((module) => {
    loadedInlineExactFileChangeDiff = module.InlineExactFileChangeDiff;
  });
  return inlineExactFileChangeDiffPromise;
}

function loadInlineFileChangeDiff(): Promise<void> {
  inlineFileChangeDiffPromise ??= import("../InlineFileChangeDiff").then((module) => {
    loadedInlineFileChangeDiff = module.InlineFileChangeDiff;
  });
  return inlineFileChangeDiffPromise;
}

export async function preloadInlineDiffComponents(): Promise<void> {
  await Promise.all([loadInlineExactFileChangeDiff(), loadInlineFileChangeDiff()]);
}

export function InlineExactFileChangeDiff(props: InlineExactFileChangeDiffProps) {
  // Reads a module-level preload cache that flips from null once the chunk loads.
  "use no memo";
  const Component = loadedInlineExactFileChangeDiff;
  if (!Component) throw loadInlineExactFileChangeDiff();
  return <Component {...props} />;
}

export function InlineFileChangeDiff(props: InlineFileChangeDiffProps) {
  // Reads a module-level preload cache that flips from null once the chunk loads.
  "use no memo";
  const Component = loadedInlineFileChangeDiff;
  if (!Component) throw loadInlineFileChangeDiff();
  return <Component {...props} />;
}

export function isInlineFileChangeDiffExpanded(
  workEntryId: string,
  expandedFileChangeDiffs: Record<string, boolean>,
): boolean {
  return expandedFileChangeDiffs[workEntryId] ?? true;
}

export function formatInlineDiffFileCountLabel(fileCount: number): string {
  return fileCount === 1 ? "1 file" : `${fileCount} files`;
}
