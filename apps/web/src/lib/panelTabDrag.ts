/** Right-panel tab drags carry the surface id under this type. */
export const PANEL_TAB_DRAG_MIME = "application/x-f5-panel-tab";

// Drag payloads are unreadable until drop, so drop targets that must decide
// during dragover (the main transcript's "Make main" zone) read the tab here.
let activePanelTabDrag: string | null = null;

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
