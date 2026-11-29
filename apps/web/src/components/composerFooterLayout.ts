export const COMPOSER_FOOTER_COMPACT_BREAKPOINT_PX = 620;
export const COMPOSER_FOOTER_WIDE_ACTIONS_COMPACT_BREAKPOINT_PX = 720;

export function composerDockTimelineHeight(
  dockHeight: number,
  expandedNoticesHeight: number,
  scrollOverflow: number,
): number {
  // Overflow has already been clipped by the tray or dock's max height.
  return Math.ceil(dockHeight - Math.max(0, expandedNoticesHeight - scrollOverflow));
}

export function shouldUseCompactComposerFooter(
  width: number | null,
  options?: { hasWideActions?: boolean },
): boolean {
  const breakpoint = options?.hasWideActions
    ? COMPOSER_FOOTER_WIDE_ACTIONS_COMPACT_BREAKPOINT_PX
    : COMPOSER_FOOTER_COMPACT_BREAKPOINT_PX;
  return width !== null && width < breakpoint;
}
