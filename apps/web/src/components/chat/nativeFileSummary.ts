import type { NativeFileRewindPreview } from "@t3tools/contracts";
export function nativeFileSummary(preview: NativeFileRewindPreview) {
  return [
    preview.filesChanged?.join(", ") || "No tracked changes",
    `+${preview.insertions ?? 0} −${preview.deletions ?? 0}`,
    preview.skippedLinks && `${preview.skippedLinks} unsafe links skipped`,
    preview.skippedForFailedBackup &&
      `${preview.skippedForFailedBackup} files skipped because backup failed`,
  ]
    .filter(Boolean)
    .join(" · ");
}
