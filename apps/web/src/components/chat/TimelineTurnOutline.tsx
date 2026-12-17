import { CornerDownRightIcon, LoaderIcon } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";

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

/** Rows moved by PageUp/PageDown. */
const OUTLINE_PAGE_ROWS = 5;

type OutlineColumn = "prompt" | "answer";
interface OutlineCell {
  readonly row: number;
  readonly column: OutlineColumn;
}

function cellKey(cell: OutlineCell): string {
  return `${cell.row}:${cell.column}`;
}

function parseCell(key: string | null | undefined): OutlineCell | null {
  const [row, column] = key?.split(":") ?? [];
  const index = Number(row);
  if (!Number.isInteger(index) || (column !== "prompt" && column !== "answer")) return null;
  return { row: index, column };
}

/** Scroll only the list, never the timeline or the app shell around it. */
function scrollRowIntoList(list: HTMLElement, row: Element | null | undefined): void {
  if (!(row instanceof HTMLElement)) return;
  const top = row.offsetTop - list.offsetTop;
  const bottom = top + row.offsetHeight;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (bottom > list.scrollTop + list.clientHeight) {
    list.scrollTop = bottom - list.clientHeight;
  }
}

/**
 * A labelled list of turns in the left gutter, shown in place of both tick
 * rails when a wide pane leaves room for it. A row jumps to its prompt; its
 * trailing arrow jumps to the turn's answer, as the left rail did.
 *
 * The list is one Tab stop (a roving grid): arrows, PageUp/PageDown and
 * Home/End move between rows, Left/Right between prompt and answer.
 */
export const TimelineTurnOutline = memo(function TimelineTurnOutline(props: {
  items: ReadonlyArray<TimelineTurnRailItem>;
  /** Each item's answer, by index; null while that turn has none. */
  answers: ReadonlyArray<TimelineTurnRailItem | null>;
  activeIndex: number;
  timestampFormat: TimestampFormat;
  isWorking: boolean;
  hasOlderHistory: boolean;
  isLoadingOlderHistory: boolean;
  hasHistoryLoadError: boolean;
  onSelect: (item: TimelineTurnRailItem) => void;
  onLoadOlderHistory?: (() => void) | undefined;
  onRetryOlderHistory?: (() => void) | undefined;
  /** Native, non-passive wheel listener so the outline can scroll the timeline when it has no overflow. */
  onWheel?: (event: WheelEvent) => void;
}) {
  const { onWheel } = props;
  const listRef = useRef<HTMLOListElement>(null);
  const wheelTargetRef = useCallback(
    (node: HTMLElement | null) => {
      if (!node || !onWheel) return;
      // Scroll the list while the pointer is over it and it can move;
      // everywhere else (header, Load row) the wheel scrolls the timeline.
      const listener = (event: WheelEvent) => {
        const list = listRef.current;
        const overList =
          list !== null && event.target instanceof Node && list.contains(event.target);
        const canScrollList =
          overList &&
          list.scrollHeight - list.clientHeight > 1 &&
          (event.deltaY < 0
            ? list.scrollTop > 0
            : list.scrollTop + list.clientHeight < list.scrollHeight - 1);
        if (!canScrollList) onWheel(event);
      };
      node.addEventListener("wheel", listener, { passive: false });
      return () => node.removeEventListener("wheel", listener);
    },
    [onWheel],
  );

  const lastIndex = props.items.length - 1;
  const defaultRow = props.activeIndex >= 0 ? props.activeIndex : lastIndex;
  const [focusCell, setFocusCell] = useState<OutlineCell | null>(null);
  const hasAnswer = (row: number) => props.answers[row] != null;
  // The one cell in the Tab order: the last focused one while it still
  // exists, otherwise the turn in view.
  const tabCell: OutlineCell =
    focusCell &&
    focusCell.row <= lastIndex &&
    (focusCell.column === "prompt" || hasAnswer(focusCell.row))
      ? focusCell
      : { row: Math.max(0, defaultRow), column: "prompt" };

  // Keep the turn in view visible as the timeline scrolls.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    scrollRowIntoList(list, list.children[defaultRow]);
  }, [defaultRow, props.items.length]);

  const focusCellNow = (cell: OutlineCell) => {
    const list = listRef.current;
    if (!list) return;
    setFocusCell(cell);
    scrollRowIntoList(list, list.children[cell.row]);
    list
      .querySelector<HTMLElement>(`[data-turn-outline-cell="${cellKey(cell)}"]`)
      ?.focus({ preventScroll: true });
  };

  const onListKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    if (lastIndex < 0) return;
    // From the focused cell itself: a second key can arrive before React has
    // re-rendered the first move.
    const current =
      parseCell(
        event.target instanceof Element
          ? event.target.closest("[data-turn-outline-cell]")?.getAttribute("data-turn-outline-cell")
          : null,
      ) ?? tabCell;
    let row = current.row;
    let column = current.column;
    switch (event.key) {
      case "ArrowDown":
        row += 1;
        break;
      case "ArrowUp":
        row -= 1;
        break;
      case "PageDown":
        row += OUTLINE_PAGE_ROWS;
        break;
      case "PageUp":
        row -= OUTLINE_PAGE_ROWS;
        break;
      case "Home":
        row = 0;
        break;
      case "End":
        row = lastIndex;
        break;
      case "ArrowRight":
        column = "answer";
        break;
      case "ArrowLeft":
        column = "prompt";
        break;
      default:
        return;
    }
    event.preventDefault();
    row = Math.max(0, Math.min(lastIndex, row));
    if (column === "answer" && !hasAnswer(row)) column = "prompt";
    focusCellNow({ row, column });
  };

  const retry = props.onRetryOlderHistory ?? props.onLoadOlderHistory;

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
          ) : props.hasHistoryLoadError && retry ? (
            <Button type="button" size="xs" variant="ghost" onClick={retry}>
              Retry
            </Button>
          ) : props.onLoadOlderHistory ? (
            <Button type="button" size="xs" variant="ghost" onClick={props.onLoadOlderHistory}>
              Load
            </Button>
          ) : null}
        </div>
      ) : null}
      <ol
        ref={listRef}
        className="flex min-h-0 flex-col gap-px overflow-y-auto overscroll-y-contain [scrollbar-width:thin]"
        onKeyDown={onListKeyDown}
      >
        {props.items.map((item, index) => {
          const active = index === props.activeIndex;
          const running = props.isWorking && index === lastIndex;
          const answer = props.answers[index] ?? null;
          const promptCell: OutlineCell = { row: index, column: "prompt" };
          const answerCell: OutlineCell = { row: index, column: "answer" };
          const promptTabbable = tabCell.row === index && tabCell.column === "prompt";
          const answerTabbable = tabCell.row === index && tabCell.column === "answer";
          const label = item.userText ?? item.assistantText ?? "Message";
          return (
            <li
              key={item.id}
              className={cn(
                "group/outline-row flex items-center rounded-md transition-colors duration-(--duration-fast) hover:bg-accent",
                active ? "bg-accent/70 text-foreground" : "text-muted-foreground",
              )}
            >
              <button
                type="button"
                tabIndex={promptTabbable ? 0 : -1}
                aria-current={active ? "true" : undefined}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-start text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-turn-outline-row=""
                data-turn-outline-cell={cellKey(promptCell)}
                data-turn-outline-active={active ? "true" : "false"}
                onFocus={() => setFocusCell(promptCell)}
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
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {item.createdAt ? (
                  <time
                    dateTime={item.createdAt}
                    className="shrink-0 text-2xs text-faint-foreground tabular-nums"
                  >
                    {formatShortTimestamp(item.createdAt, props.timestampFormat)}
                  </time>
                ) : null}
              </button>
              {answer ? (
                <button
                  type="button"
                  tabIndex={answerTabbable ? 0 : -1}
                  aria-label={`Jump to answer: ${answer.assistantText ?? label}`}
                  title="Jump to answer"
                  className="me-1 flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 outline-none transition-opacity duration-(--duration-fast) hover:bg-background/60 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/outline-row:opacity-100"
                  data-turn-outline-answer=""
                  data-turn-outline-cell={cellKey(answerCell)}
                  onFocus={() => setFocusCell(answerCell)}
                  onClick={() => props.onSelect(answer)}
                >
                  <CornerDownRightIcon aria-hidden="true" className="size-3" />
                </button>
              ) : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
});
