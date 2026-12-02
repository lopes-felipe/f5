import type { ThreadId } from "@t3tools/contracts";
import { useEffect } from "react";

import { useMediaQuery } from "./useMediaQuery";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";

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
  readonly panelOpen: boolean;
  /** The user has opened, closed or changed a panel in this thread. */
  readonly userTouchedPanels: boolean;
  /** The panel is open because of an auto-dock the user has not touched since. */
  readonly autoDocked: boolean;
  readonly planAvailable: boolean;
  readonly diffAvailable: boolean;
}

/**
 * Wide windows dock Plan (or the latest turn's Diff) when nothing is open, as
 * long as the user has never made a panel choice in the thread. Any manual
 * choice wins for good; an untouched dock closes again when the window shrinks.
 */
export function autoDockAction(input: AutoDockInput): AutoDockAction {
  if (input.autoDocked) {
    return input.panelOpen && !input.keepWide ? "close" : "none";
  }
  if (!input.enabled || !input.wide || input.panelOpen || input.userTouchedPanels) return "none";
  if (input.planAvailable) return "open-plan";
  if (input.diffAvailable) return "open-diff";
  return "none";
}

export function useAutoDockPanel(input: {
  threadId: ThreadId | null;
  enabled: boolean;
  /** The sheet layout never docks: there is no room beside the conversation. */
  inlineLayout: boolean;
  planAvailable: boolean;
  diffAvailable: boolean;
}) {
  const wide = useMediaQuery(AUTO_DOCK_OPEN_MEDIA_QUERY);
  const keepWide = useMediaQuery(AUTO_DOCK_KEEP_MEDIA_QUERY);
  const panel = useRightPanelStore((store) =>
    input.threadId ? selectThreadRightPanelState(store.byThreadId, input.threadId) : null,
  );
  const userRevision = useRightPanelStore((store) =>
    input.threadId ? store.userActionRevisionByThreadId[input.threadId] : undefined,
  );
  const autoDock = useRightPanelStore((store) =>
    input.threadId ? store.autoDockByThreadId[input.threadId] : undefined,
  );
  const panelOpen = panel?.isOpen ?? false;
  useEffect(() => {
    const { threadId } = input;
    if (!threadId || !input.inlineLayout) return;
    const action = autoDockAction({
      enabled: input.enabled,
      wide,
      keepWide,
      panelOpen,
      userTouchedPanels: (userRevision ?? 0) > 0,
      autoDocked: autoDock !== undefined && autoDock.revision === (userRevision ?? 0),
      planAvailable: input.planAvailable,
      diffAvailable: input.diffAvailable,
    });
    const store = useRightPanelStore.getState();
    if (action === "open-plan") store.autoDock(threadId, "plan");
    else if (action === "open-diff") store.autoDock(threadId, "diff");
    else if (action === "close") store.autoUndock(threadId);
  }, [
    autoDock,
    input.diffAvailable,
    input.enabled,
    input.inlineLayout,
    input.planAvailable,
    input.threadId,
    keepWide,
    panelOpen,
    userRevision,
    wide,
  ]);
}
