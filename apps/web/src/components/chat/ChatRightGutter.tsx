import type { ReactNode } from "react";

/**
 * At most 300px, keeping 80px clear of the conversation column. The timeline
 * writes the measured gutter to `--chat-right-gutter` on the chat pane.
 */
const RIGHT_GUTTER_WIDTH_STYLE = {
  width: "max(0px, min(300px, calc(var(--chat-right-gutter, 0px) - 80px)))",
} as const;

/**
 * The status column in the right gutter of a wide pane: live browser and
 * computer cards and task progress at the top, Jump to latest at the bottom,
 * so none of them cover the transcript. `right-12` clears the user turn rail
 * and the scroll minimap.
 */
export function ChatRightGutter(props: { top: ReactNode; bottom: ReactNode }) {
  return (
    <aside
      aria-label="Thread status"
      className="pointer-events-none absolute top-3 right-12 bottom-[calc(var(--composer-dock-height,0px)+0.75rem)] z-30 flex flex-col justify-between gap-3 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150"
      style={RIGHT_GUTTER_WIDTH_STYLE}
      data-testid="chat-right-gutter"
    >
      <div className="pointer-events-auto flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-y-contain [scrollbar-width:thin] empty:hidden">
        {props.top}
      </div>
      <div className="pointer-events-auto empty:hidden">{props.bottom}</div>
    </aside>
  );
}
