import { useCallback, type ReactNode } from "react";

import { forwardWheelToTimeline } from "./timelineMinimapWheel";

/**
 * At most 300px, keeping 80px clear of the conversation column. The timeline
 * writes the measured gutter to `--chat-right-gutter` on the chat pane.
 */
export const RIGHT_GUTTER_WIDTH_STYLE = {
  width: "max(0px, min(300px, calc(var(--chat-right-gutter, 0px) - 80px)))",
} as const;

/** The timeline's scroll container: the nearest scrollable ancestor of its column. */
function findTimelineScroller(from: HTMLElement): HTMLElement | null {
  const column = from.parentElement?.querySelector<HTMLElement>('[data-timeline-root="true"]');
  for (let node = column?.parentElement ?? null; node; node = node.parentElement) {
    if (node === from.parentElement) return null;
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

/**
 * The status column in the right gutter of a wide pane: live browser and
 * computer cards and task progress, so none of them cover the transcript.
 * Jump to latest pins itself below this column (see `JumpToLatestButton`).
 *
 * `right-12` clears the scroll minimap and the user turn rail's ticks. The
 * timeline hides that rail while its turn outline is shown, which is always
 * the case when this column is (the left gutter is the wider one), so the
 * rail's hover preview never opens underneath a card.
 *
 * It is as tall as its cards (blank gutter stays click-through) and hidden
 * when empty (no live card, no tasks), so no blank landmark remains.
 */
export function ChatRightGutter(props: { children: ReactNode }) {
  const wheelTargetRef = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    // Scroll the column while it can move; otherwise the conversation.
    const listener = (event: WheelEvent) => {
      const canScroll =
        node.scrollHeight - node.clientHeight > 1 &&
        (event.deltaY < 0
          ? node.scrollTop > 0
          : node.scrollTop + node.clientHeight < node.scrollHeight - 1);
      if (canScroll) return;
      const scroller = findTimelineScroller(node);
      if (scroller) forwardWheelToTimeline(event, scroller);
    };
    node.addEventListener("wheel", listener, { passive: false });
    return () => node.removeEventListener("wheel", listener);
  }, []);

  return (
    <aside
      ref={wheelTargetRef}
      aria-label="Thread status"
      className="absolute top-3 right-12 max-h-[calc(100%-var(--composer-dock-height,0px)-3.5rem)] z-30 flex flex-col gap-2 overflow-y-auto [scrollbar-width:thin] empty:hidden motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150"
      style={RIGHT_GUTTER_WIDTH_STYLE}
      data-testid="chat-right-gutter"
      data-thread-find-ignore
    >
      {props.children}
    </aside>
  );
}
