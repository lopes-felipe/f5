import type { LegendListRef } from "@legendapp/list/react";

import { FOLLOW_FAR_VIEWPORTS } from "./MessagesTimeline.logic";

/**
 * The first half of a smooth Jump to latest. A far end gets an exact, instant jump
 * to half a viewport short of it, so the reader sees the direction of travel without
 * crossing the whole history. The timeline's follow glide covers the rest once
 * following resumes. Resolves at once when the end is already within glide range.
 */
export async function jumpNearTimelineEnd(
  list: Pick<LegendListRef, "getScrollableNode" | "scrollToEnd">,
): Promise<void> {
  const node = list.getScrollableNode?.();
  if (!(node instanceof HTMLElement)) return;
  const distance = node.scrollHeight - node.clientHeight - node.scrollTop;
  if (distance <= node.clientHeight * FOLLOW_FAR_VIEWPORTS) return;
  // A positive view offset lands that far short of the end-aligned position.
  await list.scrollToEnd({ animated: false, viewOffset: node.clientHeight * 0.5 });
}
