import type { ThreadId, TurnId } from "@t3tools/contracts";
import { useEffect } from "react";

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
  const panelOpen = useRightPanelStore((store) =>
    input.threadId ? selectThreadRightPanelState(store.byThreadId, input.threadId).isOpen : false,
  );
  const userRevision = useRightPanelStore((store) =>
    input.threadId ? store.userActionRevisionByThreadId[input.threadId] : undefined,
  );
  const autoDock = useRightPanelStore((store) =>
    input.threadId ? store.autoDockByThreadId[input.threadId] : undefined,
  );
  const { openTurnDiff, clearDiffSearch } = input;
  useEffect(() => {
    const { threadId, diffTurnId } = input;
    if (!threadId) return;
    const action = autoDockAction({
      enabled: input.enabled,
      wide,
      keepWide,
      inlineLayout: input.inlineLayout,
      panelOpen,
      userTouchedPanels: (userRevision ?? 0) > 0,
      autoDocked: autoDock !== undefined && autoDock.revision === (userRevision ?? 0),
      routeRequestsPanel: input.routeRequestsPanel,
      planAvailable: input.planAvailable,
      diffAvailable: diffTurnId !== null,
    });
    const store = useRightPanelStore.getState();
    if (action === "open-plan") store.autoDock(threadId, "plan");
    else if (action === "open-diff" && diffTurnId !== null) {
      // The URL must ask for this Diff, or route reconciliation closes it.
      if (store.autoDock(threadId, "diff")) openTurnDiff(diffTurnId);
    } else if (action === "close") {
      if (store.autoUndock(threadId) === "diff") clearDiffSearch();
    }
  }, [
    autoDock,
    clearDiffSearch,
    input.diffTurnId,
    input.enabled,
    input.inlineLayout,
    input.planAvailable,
    input.routeRequestsPanel,
    input.threadId,
    keepWide,
    openTurnDiff,
    panelOpen,
    userRevision,
    wide,
  ]);
}
