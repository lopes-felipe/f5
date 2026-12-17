/** Right-panel tab drags carry the surface id under this type. */
export const PANEL_TAB_DRAG_MIME = "application/x-f5-panel-tab";

// Drag payloads are unreadable until drop, so drop targets that must decide
// during dragover (the main transcript's "Make main" zone) read the tab here.
// Cleared by the tab's own dragend, by any dragend that reaches the window,
// and by a drop target that consumes the drag (a Make main drop unmounts the
// tab, so its dragend may never arrive).
let activePanelTabDrag: string | null = null;
if (typeof window !== "undefined") {
  window.addEventListener(
    "dragend",
    () => {
      activePanelTabDrag = null;
    },
    true,
  );
}

export function startPanelTabDrag(
  transfer: Pick<DataTransfer, "setData" | "effectAllowed">,
  surfaceId: string,
): void {
  activePanelTabDrag = surfaceId;
  transfer.effectAllowed = "move";
  transfer.setData(PANEL_TAB_DRAG_MIME, surfaceId);
}

export function endPanelTabDrag(): void {
  activePanelTabDrag = null;
}

export function readActivePanelTabDrag(): string | null {
  return activePanelTabDrag;
}

/** The dragged tab's surface id from the real payload; only readable on drop. */
export function readPanelTabDrop(transfer: Pick<DataTransfer, "getData">): string | null {
  const surfaceId = transfer.getData(PANEL_TAB_DRAG_MIME);
  return surfaceId.length > 0 ? surfaceId : null;
}
