import type { ThreadId, TurnId } from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { useMediaQuery } from "./useMediaQuery";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import type { TurnDiffSummary } from "../types";

/** Windows at least this wide dock a useful panel instead of leaving the space empty. */
export const AUTO_DOCK_MIN_WINDOW_WIDTH = 2400;
/** An untouched auto-docked panel closes again below this width (160px of hysteresis). */
export const AUTO_DOCK_CLOSE_BELOW_WINDOW_WIDTH = 2240;

export const AUTO_DOCK_OPEN_MEDIA_QUERY = `(min-width: ${AUTO_DOCK_MIN_WINDOW_WIDTH}px)`;
export const AUTO_DOCK_KEEP_MEDIA_QUERY = `(min-width: ${AUTO_DOCK_CLOSE_BELOW_WINDOW_WIDTH}px)`;

export type AutoDockAction = "open-plan" | "open-diff" | "close" | "none";

export interface AutoDockInput {
  readonly enabled: boolean;
  /** The window is at least AUTO_DOCK_MIN_WINDOW_WIDTH wide. */
  readonly wide: boolean;
  /** The window is at least AUTO_DOCK_CLOSE_BELOW_WINDOW_WIDTH wide. */
  readonly keepWide: boolean;
  /** The panel sits beside the conversation (not the narrow-window sheet). */
  readonly inlineLayout: boolean;
  readonly panelOpen: boolean;
  /** The user has opened, closed or changed a panel in this thread. */
  readonly userTouchedPanels: boolean;
  /** The panel is open because of an auto-dock the user has not touched since. */
  readonly autoDocked: boolean;
  /** The URL already asks for a panel (a Diff or file deep link). */
  readonly routeRequestsPanel: boolean;
  readonly planAvailable: boolean;
  readonly diffAvailable: boolean;
}

/**
 * Wide windows dock Plan (or the latest turn's Diff) when nothing is open, as
 * long as the user has never made a panel choice in the thread. Any manual
 * choice wins for good; an untouched dock closes again when the window
 * shrinks, including straight into the sheet layout.
 */
export function autoDockAction(input: AutoDockInput): AutoDockAction {
  if (input.autoDocked) {
    return input.panelOpen && (!input.keepWide || !input.inlineLayout) ? "close" : "none";
  }
  if (
    !input.enabled ||
    !input.wide ||
    !input.inlineLayout ||
    input.panelOpen ||
    input.userTouchedPanels ||
    input.routeRequestsPanel
  )
    return "none";
  if (input.planAvailable) return "open-plan";
  if (input.diffAvailable) return "open-diff";
  return "none";
}

/**
 * The latest turn whose changes are worth docking, with the proactive Diff's
 * guards: a settled, completed turn in a git repository whose checkpoint is
 * ready and has files.
 */
export function resolveAutoDockDiffTurnId(input: {
  completedTurnId: TurnId | null;
  checkpoints: ReadonlyArray<Pick<TurnDiffSummary, "turnId" | "status" | "files">>;
  isRepo: boolean | undefined;
}): TurnId | null {
  if (input.completedTurnId === null || input.isRepo !== true) return null;
  const checkpoint = input.checkpoints.find((entry) => entry.turnId === input.completedTurnId);
  if (!checkpoint || checkpoint.status === "missing" || checkpoint.status === "error") return null;
  return checkpoint.files.length > 0 ? input.completedTurnId : null;
}

export function useAutoDockPanel(input: {
  /** Null while the thread can't show a panel (loading, offline, embedded). */
  threadId: ThreadId | null;
  enabled: boolean;
  inlineLayout: boolean;
  routeRequestsPanel: boolean;
  planAvailable: boolean;
  diffTurnId: TurnId | null;
  /** Navigates to the turn's Diff without a history entry, like a proactive Diff. */
  openTurnDiff: (turnId: TurnId) => void;
  /** Drops the Diff search params after an undock. */
  clearDiffSearch: () => void;
}) {
  const wide = useMediaQuery(AUTO_DOCK_OPEN_MEDIA_QUERY);
  const keepWide = useMediaQuery(AUTO_DOCK_KEEP_MEDIA_QUERY);
  const callbacksRef = useRef({
    openTurnDiff: input.openTurnDiff,
    clearDiffSearch: input.clearDiffSearch,
  });
  callbacksRef.current = {
    openTurnDiff: input.openTurnDiff,
    clearDiffSearch: input.clearDiffSearch,
  };
  const { threadId, enabled, inlineLayout, routeRequestsPanel, planAvailable, diffTurnId } = input;
  // Panel state is read through a store subscription, not a selector: the
  // host is ChatView, which must not re-render when a panel opens or closes.
  useEffect(() => {
    if (!threadId) return;
    let evaluating = false;
    const evaluate = () => {
      // Docking notifies subscribers synchronously; one pass at a time.
      if (evaluating) return;
      evaluating = true;
      try {
        const store = useRightPanelStore.getState();
        const userRevision = store.userActionRevisionByThreadId[threadId] ?? 0;
        const dock = store.autoDockByThreadId[threadId];
        const action = autoDockAction({
          enabled,
          wide,
          keepWide,
          inlineLayout,
          panelOpen: selectThreadRightPanelState(store.byThreadId, threadId).isOpen,
          userTouchedPanels: userRevision > 0,
          autoDocked: dock !== undefined && dock.revision === userRevision,
          routeRequestsPanel,
          planAvailable,
          diffAvailable: diffTurnId !== null,
        });
        if (action === "open-plan") store.autoDock(threadId, "plan");
        else if (action === "open-diff" && diffTurnId !== null) {
          // The URL must ask for this Diff, or route reconciliation closes it.
          if (store.autoDock(threadId, "diff")) callbacksRef.current.openTurnDiff(diffTurnId);
        } else if (action === "close") {
          if (store.autoUndock(threadId) === "diff") callbacksRef.current.clearDiffSearch();
        }
      } finally {
        evaluating = false;
      }
    };
    evaluate();
    return useRightPanelStore.subscribe(evaluate);
  }, [
    diffTurnId,
    enabled,
    inlineLayout,
    keepWide,
    planAvailable,
    routeRequestsPanel,
    threadId,
    wide,
  ]);
}
