import type { TimelineEntry } from "../../session-logic";
import { collectUserMessageBlobPreviewUrls } from "../ChatView.logic";

const MAX_REMEMBERED_TIMELINES = 16;
const MAX_REMEMBERED_BYTES = 4 * 1024 * 1024;
const estimatedEntryBytes = new WeakMap<TimelineEntry, number>();

function estimateTimelineBytes(entries: readonly TimelineEntry[]): number {
  let bytes = 0;
  for (const entry of entries) {
    let size = estimatedEntryBytes.get(entry);
    if (size === undefined) {
      size = JSON.stringify(entry).length * 2;
      estimatedEntryBytes.set(entry, size);
    }
    bytes += size;
  }
  return bytes;
}

export function createThreadTimelineMemory(maxBytes = MAX_REMEMBERED_BYTES) {
  const timelines = new Map<string, { entries: readonly TimelineEntry[]; bytes: number }>();
  let totalBytes = 0;
  const remove = (key: string) => {
    totalBytes -= timelines.get(key)?.bytes ?? 0;
    timelines.delete(key);
  };
  return {
    remember(key: string, entries: readonly TimelineEntry[]) {
      if (
        entries.some(
          (entry) =>
            entry.kind === "message" && collectUserMessageBlobPreviewUrls(entry.message).length > 0,
        )
      ) {
        return;
      }
      remove(key);
      if (entries.length === 0) return;
      const bytes = estimateTimelineBytes(entries);
      if (bytes > maxBytes) return;
      timelines.set(key, { entries, bytes });
      totalBytes += bytes;
      while (timelines.size > MAX_REMEMBERED_TIMELINES || totalBytes > maxBytes) {
        const oldest = timelines.keys().next();
        if (oldest.done) break;
        remove(oldest.value);
      }
    },
    resolve(key: string, loading: boolean, entries: readonly TimelineEntry[]) {
      return loading && entries.length === 0 ? (timelines.get(key)?.entries ?? entries) : entries;
    },
    prune(isCurrent: (key: string) => boolean) {
      for (const key of timelines.keys()) {
        if (!isCurrent(key)) remove(key);
      }
    },
    clear() {
      timelines.clear();
      totalBytes = 0;
    },
  };
}

// The chat route remounts on thread changes. Keep only committed timelines
// here, so a reopening thread can paint while its details are rehydrated.
export const threadTimelineMemory = createThreadTimelineMemory();
