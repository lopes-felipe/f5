import type { ServerSettings } from "@t3tools/contracts";
import type { MobileAppearance } from "@t3tools/contracts/mobile/v1";
import {
  DEFAULT_THEME_ID,
  resolveThemePalette,
  themePaletteRevision,
  themeTokensToHex,
} from "@t3tools/shared/themePalette";
import { createHash } from "node:crypto";

/**
 * The host's environment theme as hex tokens for the phone, light and dark. Custom CSS is left
 * out: the phone can only apply token colours.
 */
export function mobileAppearance(
  settings: Pick<ServerSettings, "environmentThemes" | "environmentThemeSelection">,
): typeof MobileAppearance.Type {
  const selected = settings.environmentThemeSelection.theme?.value ?? DEFAULT_THEME_ID;
  const palette = resolveThemePalette(selected, [], settings.environmentThemes);
  const revision = createHash("sha256")
    .update(themePaletteRevision(palette, "light"))
    .update("\n")
    .update(themePaletteRevision(palette, "dark"))
    .digest("hex")
    .slice(0, 32);
  return {
    revision,
    themeId: palette.definition?.id ?? palette.id.replace(/^published:/, ""),
    light: lowercase(themeTokensToHex(palette.light)),
    dark: lowercase(themeTokensToHex(palette.dark)),
  };
}

function lowercase(tokens: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    Object.entries(tokens).map(([key, value]) => [key, value.toLowerCase()]),
  );
}
