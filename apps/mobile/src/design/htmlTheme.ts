import type { HtmlRenderTheme } from "@t3tools/shared/htmlRender";
import { radius, type Palette } from "./tokens";

/** The CSS variables agent pages read, from the app's palette, so a page matches its thread. */
export function htmlThemeFromPalette(palette: Palette): HtmlRenderTheme {
  return {
    appearance: palette.scheme,
    variables: {
      "--background": palette.card,
      "--foreground": palette.foreground,
      "--card": palette.background,
      "--card-foreground": palette.foreground,
      "--popover": palette.popover,
      "--popover-foreground": palette.foreground,
      "--primary": palette.primary,
      "--primary-foreground": palette.primaryForeground,
      "--secondary": palette.secondary,
      "--secondary-foreground": palette.foreground,
      "--muted": palette.muted,
      "--muted-foreground": palette.mutedForeground,
      "--accent": palette.accent,
      "--accent-foreground": palette.foreground,
      "--destructive": palette.status.destructive.fill,
      "--destructive-foreground": palette.status.destructive.text,
      "--border": palette.border,
      "--input": palette.input,
      "--ring": palette.ring,
      "--info": palette.status.info.fill,
      "--info-foreground": palette.status.info.text,
      "--success": palette.status.success.fill,
      "--success-foreground": palette.status.success.text,
      "--warning": palette.status.warning.fill,
      "--warning-foreground": palette.status.warning.text,
      "--chart-1": palette.status.info.fill,
      "--chart-2": palette.status.success.fill,
      "--chart-3": palette.status.warning.fill,
      "--chart-4": palette.status.attention.fill,
      "--chart-5": palette.status.destructive.fill,
      "--chart-6": palette.primary,
      "--radius": radius.row - 2 + "px",
    },
  };
}
