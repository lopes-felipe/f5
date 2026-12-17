export const RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY = "(max-width: 1180px)";
export const RIGHT_PANEL_INLINE_SIDEBAR_MIN_WIDTH = 26 * 16;
/** Bounds of the share a thread opened beside takes of the chat area. */
export const SPLIT_RATIO_MIN = 0.25;
export const SPLIT_RATIO_MAX = 0.75;
/** The main conversation keeps at least this much beside a split, whatever the ratio. */
export const SPLIT_MAIN_MIN_WIDTH = 480;

/** The split panel's width for a ratio, within the 25–75% bounds and the main chat's minimum. */
export function resolveSplitPanelWidth(available: number, ratio: number): number {
  const clamped = Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, ratio));
  const maxWidth = Math.max(RIGHT_PANEL_INLINE_SIDEBAR_MIN_WIDTH, available - SPLIT_MAIN_MIN_WIDTH);
  return Math.max(
    RIGHT_PANEL_INLINE_SIDEBAR_MIN_WIDTH,
    Math.min(maxWidth, Math.round(available * clamped)),
  );
}
export const RIGHT_PANEL_TITLEBAR_HEIGHT_CSS_VAR = "--titlebar-height";
export const RIGHT_PANEL_SHEET_CLASS_NAME =
  "mt-[var(--titlebar-height)] h-[calc(100%_-_var(--titlebar-height))] max-h-[calc(100%_-_var(--titlebar-height))] w-[min(88vw,820px)] max-w-[820px] overflow-hidden p-0";
