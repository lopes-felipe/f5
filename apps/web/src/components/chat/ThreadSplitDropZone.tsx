import { ArrowLeftRightIcon, Columns2Icon } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";

import {
  endPanelTabDrag,
  PANEL_TAB_DRAG_MIME,
  readActivePanelTabDrag,
  readPanelTabDrop,
} from "../../lib/panelTabDrag";
import {
  hasThreadReferenceDrag,
  readActiveThreadReferenceDrag,
  readThreadReferenceDrag,
} from "../../lib/threadReferenceDrag";
import { cn } from "../../lib/utils";

/** Hide the overlay once dragover events stop (pointer left, entered the composer, drop, Escape). */
const DRAG_IDLE_HIDE_MS = 150;

type DropIntent =
  | { kind: "open-beside"; threadId: string; title: string; overRight: boolean }
  | { kind: "make-main"; surfaceId: string; overLeft: boolean };

export interface ThreadSplitDropTarget {
  /** Whether a single thread can be opened beside the main one right now. */
  canOpenBeside: (threadId: string) => boolean;
  onOpenBeside: (threadId: string, title: string) => void;
  /** Returns true when the dragged panel tab is a thread that can become the main one. */
  canMakeMain: (surfaceId: string) => boolean;
  onMakeMain: (surfaceId: string) => void;
}

/**
 * Drag a thread from the sidebar onto the transcript's right half to open it
 * beside the current one (VS Code / Arc style), or drag a thread tab out of
 * the right panel onto the transcript to make it the main thread. The
 * composer keeps claiming thread drags as references (it stops propagation in
 * the capture phase), so the overlay never shows over it.
 */
export function ThreadSplitDropZone(props: {
  targetRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  target: ThreadSplitDropTarget;
}) {
  const [intent, setIntent] = useState<DropIntent | null>(null);
  const targetRef = useRef(props.target);
  targetRef.current = props.target;

  useEffect(() => {
    const element = props.targetRef.current;
    if (!element || !props.enabled) {
      setIntent(null);
      return;
    }
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleHide = () => {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => setIntent(null), DRAG_IDLE_HIDE_MS);
    };
    const resolveIntent = (event: DragEvent): DropIntent | null => {
      const transfer = event.dataTransfer;
      if (!transfer) return null;
      const target = targetRef.current;
      const rect = element.getBoundingClientRect();
      if (Array.from(transfer.types).includes(PANEL_TAB_DRAG_MIME)) {
        const surfaceId = readActivePanelTabDrag();
        // Only the half away from the panel: a tab reorder that overshoots
        // into the transcript must not swap threads.
        return surfaceId && target.canMakeMain(surfaceId)
          ? {
              kind: "make-main",
              surfaceId,
              overLeft: event.clientX < rect.left + rect.width / 2,
            }
          : null;
      }
      if (!hasThreadReferenceDrag(transfer.types)) return null;
      // The payload is unreadable until drop; the drag source records it in memory.
      const items = readActiveThreadReferenceDrag();
      if (!items || items.length !== 1) return null;
      const [item] = items;
      if (!item || !target.canOpenBeside(item.threadId)) return null;
      return {
        kind: "open-beside",
        threadId: item.threadId,
        title: item.title,
        overRight: event.clientX >= rect.left + rect.width / 2,
      };
    };
    const onDragOver = (event: DragEvent) => {
      const next = resolveIntent(event);
      if (!next) return;
      const droppable = next.kind === "make-main" ? next.overLeft : next.overRight;
      if (droppable) {
        // Allowing the drop is what makes the browser deliver it here.
        event.preventDefault();
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = next.kind === "make-main" ? "move" : "copy";
        }
      }
      setIntent((current) =>
        current === null || current.kind !== next.kind
          ? next
          : current.kind === "make-main" && next.kind === "make-main"
            ? current.surfaceId === next.surfaceId && current.overLeft === next.overLeft
              ? current
              : next
            : current.kind === "open-beside" &&
                next.kind === "open-beside" &&
                current.threadId === next.threadId &&
                current.overRight === next.overRight
              ? current
              : next,
      );
      scheduleHide();
    };
    const onDrop = (event: DragEvent) => {
      const next = resolveIntent(event);
      clearTimeout(hideTimer);
      setIntent(null);
      if (!next) return;
      if (next.kind === "make-main") {
        // The drop consumes the drag: the tab unmounts on Make main, so its
        // own dragend may never clear the session.
        endPanelTabDrag();
        if (!next.overLeft || !event.dataTransfer) return;
        // Trust only the real payload, and only for the tab dragover saw.
        if (readPanelTabDrop(event.dataTransfer) !== next.surfaceId) return;
        event.preventDefault();
        targetRef.current.onMakeMain(next.surfaceId);
        return;
      }
      if (!next.overRight || !event.dataTransfer) return;
      // Trust only the real payload on drop, and only a single thread.
      const dropped = readThreadReferenceDrag(event.dataTransfer);
      const [item] = dropped ?? [];
      if (!item || dropped?.length !== 1 || item.threadId !== next.threadId) return;
      event.preventDefault();
      targetRef.current.onOpenBeside(item.threadId, item.title);
    };
    element.addEventListener("dragover", onDragOver);
    element.addEventListener("drop", onDrop);
    return () => {
      clearTimeout(hideTimer);
      element.removeEventListener("dragover", onDragOver);
      element.removeEventListener("drop", onDrop);
    };
  }, [props.enabled, props.targetRef]);

  if (!intent) return null;
  if (intent.kind === "make-main") {
    return (
      <div
        className="pointer-events-none absolute inset-2 z-40 flex motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150"
        data-testid="thread-split-drop-make-main"
        data-drop-side={intent.overLeft ? "left" : "right"}
      >
        <div
          className={cn(
            "flex flex-1 items-center justify-center rounded-xl border-2 border-dashed transition-colors duration-(--duration-fast)",
            intent.overLeft ? "border-primary/70 bg-primary/10" : "border-border/60 bg-transparent",
          )}
        >
          <span
            className={cn(
              "flex items-center gap-2 rounded-full bg-popover px-3 py-1.5 text-sm font-medium shadow-md",
              intent.overLeft ? "text-popover-foreground" : "text-muted-foreground",
            )}
          >
            <ArrowLeftRightIcon className="size-4" aria-hidden />
            Make main
          </span>
        </div>
        <div className="flex flex-1 items-end justify-center pb-[calc(var(--composer-dock-height,0px)+1rem)]">
          {intent.overLeft ? null : (
            <span className="rounded-full bg-popover/90 px-3 py-1 text-xs text-muted-foreground shadow-sm">
              Drop on the left to make it the main thread
            </span>
          )}
        </div>
      </div>
    );
  }
  return (
    <div
      className="pointer-events-none absolute inset-2 z-40 flex motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150"
      data-testid="thread-split-drop-zone"
      data-drop-side={intent.overRight ? "right" : "left"}
    >
      <div className="flex flex-1 items-end justify-center pb-[calc(var(--composer-dock-height,0px)+1rem)]">
        {intent.overRight ? null : (
          <span className="rounded-full bg-popover/90 px-3 py-1 text-xs text-muted-foreground shadow-sm">
            Drop on the right to split · on the composer to reference
          </span>
        )}
      </div>
      <div
        className={cn(
          "flex flex-1 items-center justify-center rounded-xl border-2 border-dashed transition-colors duration-(--duration-fast)",
          intent.overRight ? "border-primary/70 bg-primary/10" : "border-border/60 bg-transparent",
        )}
      >
        <span
          className={cn(
            "flex max-w-[80%] items-center gap-2 rounded-full bg-popover px-3 py-1.5 text-sm shadow-md",
            intent.overRight ? "text-popover-foreground" : "text-muted-foreground",
          )}
        >
          <Columns2Icon className="size-4 shrink-0" aria-hidden />
          <span className="truncate">Open beside · {intent.title}</span>
        </span>
      </div>
    </div>
  );
}
