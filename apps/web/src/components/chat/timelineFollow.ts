import type { LegendListRef } from "@legendapp/list/react";

import { FOLLOW_FAR_VIEWPORTS } from "./MessagesTimeline.logic";

/** Frames a landing may take to hold still before following takes over anyway. */
const NEAR_END_SETTLE_MAX_FRAMES = 30;

/**
 * The first half of a smooth Jump to latest. A far end gets an exact, instant jump
 * to half a viewport short of it, so the reader sees the direction of travel without
 * crossing the whole history. The timeline's follow glide covers the rest once
 * following resumes. Resolves at once when the end is already within glide range.
 *
 * LegendList's scroll promise can stay pending while a live turn keeps changing data,
 * so it is not awaited: this resolves once the position holds still for two frames,
 * after a bounded number of frames, or when `cancelled` turns true.
 */
export function jumpNearTimelineEnd(
  list: Pick<LegendListRef, "getScrollableNode" | "scrollToEnd">,
  cancelled: () => boolean = () => false,
): Promise<void> {
  const node = list.getScrollableNode?.();
  if (!(node instanceof HTMLElement)) return Promise.resolve();
  const distance = node.scrollHeight - node.clientHeight - node.scrollTop;
  if (distance <= node.clientHeight * FOLLOW_FAR_VIEWPORTS) return Promise.resolve();
  // A positive view offset lands that far short of the end-aligned position.
  void Promise.resolve(
    list.scrollToEnd({ animated: false, viewOffset: node.clientHeight * 0.5 }),
  ).catch(() => {});
  return new Promise((resolve) => {
    let frames = 0;
    let stable = 0;
    let previous = node.scrollTop;
    const check = () => {
      if (cancelled() || !node.isConnected || frames++ >= NEAR_END_SETTLE_MAX_FRAMES) {
        return resolve();
      }
      const top = node.scrollTop;
      // Before the jump applies the position also holds still; only a landing
      // within glide range counts.
      const landed =
        node.scrollHeight - node.clientHeight - top <= node.clientHeight * FOLLOW_FAR_VIEWPORTS;
      stable = landed && Math.abs(top - previous) <= 1 ? stable + 1 : 0;
      previous = top;
      if (stable >= 2) return resolve();
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  });
}
