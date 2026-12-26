import {
  DERIVED_THEME_TOKEN_NAMES,
  THEME_TOKEN_NAMES,
  type ThemePalette,
  type ThemeVariant,
} from "@t3tools/shared/themePalette";
import { applyThemeCss } from "./themeCss";

export * from "@t3tools/shared/themePalette";

export function applyThemePalette(
  root: HTMLElement,
  palette: ThemePalette,
  variant: ThemeVariant,
): void {
  const tokens = palette[variant];
  for (const token of THEME_TOKEN_NAMES) {
    root.style.setProperty(`--${token}`, tokens[token]);
  }
  for (const token of DERIVED_THEME_TOKEN_NAMES) {
    root.style.setProperty(`--${token}`, tokens[token]);
  }
  root.dataset.themeId = palette.id;
  root.style.colorScheme = variant;
  applyThemeCss(palette.definition?.css);
}
