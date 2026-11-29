import type { TimelineEntry } from "../../session-logic";
import { collectUserMessageBlobPreviewUrls } from "../ChatView.logic";

const MAX_REMEMBERED_TIMELINES = 16;

export function createThreadTimelineMemory() {
  const timelines = new Map<string, readonly TimelineEntry[]>();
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
      timelines.delete(key);
      if (entries.length === 0) return;
      timelines.set(key, entries);
      if (timelines.size > MAX_REMEMBERED_TIMELINES) {
        const oldest = timelines.keys().next();
        if (!oldest.done) timelines.delete(oldest.value);
      }
    },
    resolve(key: string, loading: boolean, entries: readonly TimelineEntry[]) {
      return loading && entries.length === 0 ? (timelines.get(key) ?? entries) : entries;
    },
  };
}

// The chat route remounts on thread changes. Keep only committed timelines
// here, so a reopening thread can paint while its details are rehydrated.
export const threadTimelineMemory = createThreadTimelineMemory();
