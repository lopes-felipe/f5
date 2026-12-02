import { LoaderIcon } from "lucide-react";
import { memo, useCallback, useEffect, useRef } from "react";

import type { TimestampFormat } from "../../appSettings";
import { cn } from "../../lib/utils";
import { formatShortTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import type { TimelineTurnRailItem } from "./MessagesTimeline.logic";

/**
 * At most 260px, keeping 40px clear of the conversation column. The timeline
 * writes the measured gutter to `--chat-left-gutter` on the chat pane.
 */
const OUTLINE_WIDTH_STYLE = {
  width: "max(0px, min(260px, calc(var(--chat-left-gutter, 0px) - 40px)))",
} as const;

/**
 * A labelled list of turns in the left gutter, shown in place of the left tick
 * rail when a wide pane leaves room for it. Rows reuse the turn rail's items.
 */
export const TimelineTurnOutline = memo(function TimelineTurnOutline(props: {
  items: ReadonlyArray<TimelineTurnRailItem>;
  activeIndex: number;
  timestampFormat: TimestampFormat;
  isWorking: boolean;
  hasOlderHistory: boolean;
  isLoadingOlderHistory: boolean;
  hasHistoryLoadError: boolean;
  onSelect: (item: TimelineTurnRailItem) => void;
  onLoadOlderHistory?: (() => void) | undefined;
  /** Native, non-passive wheel listener so the outline can scroll the timeline when it has no overflow. */
  onWheel?: (event: WheelEvent) => void;
}) {
  const { onWheel } = props;
  const listRef = useRef<HTMLOListElement>(null);
  const wheelTargetRef = useCallback(
    (node: HTMLElement | null) => {
      if (!node || !onWheel) return;
      // Scroll the outline itself while it can move; otherwise the timeline.
      const listener = (event: WheelEvent) => {
        const list = listRef.current;
        const canScrollList =
          list !== null &&
          list.scrollHeight > list.clientHeight &&
          (event.deltaY < 0
            ? list.scrollTop > 0
            : list.scrollTop + list.clientHeight < list.scrollHeight);
        if (!canScrollList) onWheel(event);
      };
      node.addEventListener("wheel", listener, { passive: false });
      return () => node.removeEventListener("wheel", listener);
    },
    [onWheel],
  );

  // Keep the turn in view visible as the timeline scrolls. Adjusts only the
  // list: scrollIntoView could also move the timeline or the app shell.
  useEffect(() => {
    const list = listRef.current;
    const index = props.activeIndex >= 0 ? props.activeIndex : props.items.length - 1;
    const row = list?.children[index];
    if (!list || !(row instanceof HTMLElement)) return;
    const top = row.offsetTop - list.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight;
    }
  }, [props.activeIndex, props.items.length]);

  const lastIndex = props.items.length - 1;

  return (
    <nav
      ref={wheelTargetRef}
      aria-label="Turns"
      className="pointer-events-auto absolute top-3 bottom-[calc(var(--composer-dock-height,0px)+0.75rem)] left-4 z-20 flex flex-col gap-1 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150"
      style={OUTLINE_WIDTH_STYLE}
      data-testid="timeline-turn-outline"
      data-timeline-navigation
      data-thread-find-ignore
    >
      <div className="flex items-center justify-between gap-2 px-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
        <span>Turns</span>
        <span className="tabular-nums">{props.items.length}</span>
      </div>
      {props.hasOlderHistory ? (
        <div className="flex items-center justify-between gap-2 px-2 text-xs text-muted-foreground">
          <span role="status" className="truncate">
            {props.isLoadingOlderHistory
              ? "Loading earlier turns…"
              : props.hasHistoryLoadError
                ? "Could not load earlier turns."
                : "Earlier turns not loaded."}
          </span>
          {props.isLoadingOlderHistory ? (
            <LoaderIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
          ) : props.onLoadOlderHistory ? (
            <Button type="button" size="xs" variant="ghost" onClick={props.onLoadOlderHistory}>
              {props.hasHistoryLoadError ? "Retry" : "Load"}
            </Button>
          ) : null}
        </div>
      ) : null}
      <ol
        ref={listRef}
        className="flex min-h-0 flex-col gap-px overflow-y-auto overscroll-y-contain [scrollbar-width:thin]"
      >
        {props.items.map((item, index) => {
          const active = index === props.activeIndex;
          const running = props.isWorking && index === lastIndex;
          return (
            <li key={item.id}>
              <button
                type="button"
                aria-current={active ? "true" : undefined}
                className={cn(
                  "group/outline-row flex w-full items-center gap-2 rounded-md px-2 py-1 text-start text-xs outline-none transition-colors duration-(--duration-fast) hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
                  active ? "bg-accent/70 text-foreground" : "text-muted-foreground",
                )}
                data-turn-outline-row=""
                data-turn-outline-active={active ? "true" : "false"}
                onClick={() => props.onSelect(item)}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    running
                      ? "animate-pulse bg-primary"
                      : active
                        ? "bg-foreground"
                        : "bg-muted-foreground/40 group-hover/outline-row:bg-muted-foreground/70",
                  )}
                />
                <span className="min-w-0 flex-1 truncate">
                  {item.userText ?? item.assistantText ?? "Message"}
                </span>
                {item.createdAt ? (
                  <time
                    dateTime={item.createdAt}
                    className="shrink-0 text-2xs text-muted-foreground/80 tabular-nums"
                  >
                    {formatShortTimestamp(item.createdAt, props.timestampFormat)}
                  </time>
                ) : null}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
});
