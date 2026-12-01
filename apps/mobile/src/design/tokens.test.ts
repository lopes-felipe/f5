import {
  BUILTIN_THEME_PALETTES,
  DEFAULT_THEME_ID,
  themeTokensToHex,
} from "@t3tools/shared/themePalette";
import { expect, it } from "vitest";
import { alpha, graphite, mix, paletteFromTokens } from "./tokens";

it("keeps the built-in Graphite palette equal to F5's theme generator", () => {
  const palette = BUILTIN_THEME_PALETTES.find((theme) => theme.id === DEFAULT_THEME_ID)!;
  expect(graphite.light).toEqual(themeTokensToHex(palette.light));
  expect(graphite.dark).toEqual(themeTokensToHex(palette.dark));
});

it("mixes colours in sRGB and adds alpha", () => {
  expect(mix("#000000", "#ffffff", 0.5)).toBe("#808080");
  expect(mix("#102030", "#102030", 0.3)).toBe("#102030");
  expect(mix("#000000", "#ffffff", 2)).toBe("#ffffff");
  expect(alpha("#ffffff", 0.5)).toBe("#ffffff80");
});

it("steps quiet controls from secondary toward the foreground", () => {
  const palette = paletteFromTokens(graphite.light, "light");
  expect(palette.controlHover).toBe(mix(graphite.light.secondary, graphite.light.foreground, 0.07));
  expect(palette.controlActive).toBe(
    mix(graphite.light.secondary, graphite.light.foreground, 0.13),
  );
  expect(palette.status.attention.text).toBe(graphite.light["attention-foreground"]);
});
