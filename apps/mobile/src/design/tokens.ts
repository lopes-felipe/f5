import type { TextStyle } from "react-native";

/**
 * F5's design tokens for iPhone (docs/design/direction.md): the Graphite + Cobalt default palette
 * as sRGB hex, the radius tiers, type scale and motion. The palette values come from
 * `@t3tools/shared/themePalette`; `tokens.test.ts` keeps them equal to the generator.
 */

export type ThemeScheme = "light" | "dark";
export type HexTokens = Readonly<Record<TokenName, string>>;
export type TokenName =
  | "background"
  | "foreground"
  | "card"
  | "card-foreground"
  | "popover"
  | "popover-foreground"
  | "primary"
  | "primary-foreground"
  | "secondary"
  | "secondary-foreground"
  | "muted"
  | "muted-foreground"
  | "accent"
  | "accent-foreground"
  | "destructive"
  | "destructive-foreground"
  | "border"
  | "input"
  | "ring"
  | "info"
  | "info-foreground"
  | "success"
  | "success-foreground"
  | "warning"
  | "warning-foreground"
  | "faint-foreground"
  | "attention"
  | "attention-foreground"
  | "chrome";

export const graphite: Readonly<Record<ThemeScheme, HexTokens>> = {
  light: {
    background: "#fcfdfe",
    foreground: "#16181c",
    card: "#ffffff",
    "card-foreground": "#16181c",
    popover: "#ffffff",
    "popover-foreground": "#16181c",
    primary: "#1f5ed9",
    "primary-foreground": "#fcfcfc",
    secondary: "#f1f2f5",
    "secondary-foreground": "#16181c",
    muted: "#f2f3f5",
    "muted-foreground": "#5f636a",
    accent: "#eceef1",
    "accent-foreground": "#16181c",
    destructive: "#cb4f46",
    "destructive-foreground": "#9b1f1d",
    border: "#dee0e3",
    input: "#d0d3d7",
    ring: "#2c6be7",
    info: "#1f86de",
    "info-foreground": "#004fa2",
    success: "#0ea053",
    "success-foreground": "#006013",
    warning: "#de9300",
    "warning-foreground": "#864100",
    "faint-foreground": "#86898f",
    attention: "#8a5fc9",
    "attention-foreground": "#5c2f95",
    chrome: "#ebeced",
  },
  dark: {
    background: "#131417",
    foreground: "#edeef0",
    card: "#191b1e",
    "card-foreground": "#edeef0",
    popover: "#1f2226",
    "popover-foreground": "#edeef0",
    primary: "#2c6be7",
    "primary-foreground": "#fcfcfc",
    secondary: "#212326",
    "secondary-foreground": "#edeef0",
    muted: "#1e1f22",
    "muted-foreground": "#989ca2",
    accent: "#25282c",
    "accent-foreground": "#edeef0",
    destructive: "#ea6b60",
    "destructive-foreground": "#f79b90",
    border: "#2a2d31",
    input: "#35383d",
    ring: "#5c94ff",
    info: "#49a9ff",
    "info-foreground": "#7ebdfc",
    success: "#42c070",
    "success-foreground": "#81cf97",
    warning: "#f2a618",
    "warning-foreground": "#ecbb75",
    "faint-foreground": "#6d7076",
    attention: "#b58bf9",
    "attention-foreground": "#c9adfb",
    chrome: "#0b0c0f",
  },
};

const HEX = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i;

function channels(hex: string): [number, number, number] {
  const match = HEX.exec(hex);
  if (!match) return [0, 0, 0];
  const value = Number.parseInt(match[1]!, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** Mixes `from` toward `to` in sRGB; `amount` 0 keeps `from`, 1 gives `to`. */
export function mix(from: string, to: string, amount: number): string {
  const a = channels(from);
  const b = channels(to);
  const t = Math.min(1, Math.max(0, amount));
  return (
    "#" +
    a
      .map((channel, index) =>
        Math.round(channel + (b[index]! - channel) * t)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

/** The colour with an alpha channel, as `#rrggbbaa`. */
export function alpha(hex: string, opacity: number): string {
  const match = HEX.exec(hex);
  if (!match) return hex;
  return (
    "#" +
    match[1] +
    Math.round(Math.min(1, Math.max(0, opacity)) * 255)
      .toString(16)
      .padStart(2, "0")
  );
}

export type Status = "info" | "success" | "warning" | "destructive" | "attention";

export interface Palette {
  readonly scheme: ThemeScheme;
  readonly chrome: string;
  readonly background: string;
  readonly card: string;
  readonly popover: string;
  readonly foreground: string;
  readonly mutedForeground: string;
  readonly faintForeground: string;
  readonly secondary: string;
  readonly muted: string;
  readonly accent: string;
  readonly border: string;
  readonly input: string;
  readonly primary: string;
  readonly primaryForeground: string;
  readonly ring: string;
  /** Quiet tonal control states: 7% and 13% of the way from `secondary` to the foreground. */
  readonly controlHover: string;
  readonly controlActive: string;
  /** Pressed state of the primary fill. */
  readonly primaryPressed: string;
  /** Solid status colour (dots, glyphs, fills) and readable status text on neutral surfaces. */
  readonly status: Readonly<Record<Status, { fill: string; text: string; tint: string }>>;
  /** Diff line backgrounds. */
  readonly diffAdd: string;
  readonly diffDelete: string;
  /** Translucent surfaces for pills that float over content. */
  readonly glass: string;
}

export function paletteFromTokens(tokens: HexTokens, scheme: ThemeScheme): Palette {
  const status = (fill: TokenName, text: TokenName) => ({
    fill: tokens[fill],
    text: tokens[text],
    tint: mix(tokens.card, tokens[fill], scheme === "dark" ? 0.16 : 0.1),
  });
  return {
    scheme,
    chrome: tokens.chrome,
    background: tokens.background,
    card: tokens.card,
    popover: tokens.popover,
    foreground: tokens.foreground,
    mutedForeground: tokens["muted-foreground"],
    faintForeground: tokens["faint-foreground"],
    secondary: tokens.secondary,
    muted: tokens.muted,
    accent: tokens.accent,
    border: tokens.border,
    input: tokens.input,
    primary: tokens.primary,
    primaryForeground: tokens["primary-foreground"],
    ring: tokens.ring,
    controlHover: mix(tokens.secondary, tokens.foreground, 0.07),
    controlActive: mix(tokens.secondary, tokens.foreground, 0.13),
    primaryPressed: mix(tokens.primary, tokens.foreground, scheme === "dark" ? 0.12 : 0.16),
    status: {
      info: status("info", "info-foreground"),
      success: status("success", "success-foreground"),
      warning: status("warning", "warning-foreground"),
      destructive: status("destructive", "destructive-foreground"),
      attention: status("attention", "attention-foreground"),
    },
    diffAdd: mix(tokens.background, tokens.success, scheme === "dark" ? 0.18 : 0.12),
    diffDelete: mix(tokens.background, tokens.destructive, scheme === "dark" ? 0.18 : 0.12),
    glass: alpha(tokens.popover, 0.82),
  };
}

/** Radius tiers on top of a 12px base, drawn with continuous corners. */
export const radius = { control: 10, row: 12, sheet: 16, pill: 999 } as const;

export const space = { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 28 } as const;

/** Minimum touch target. */
export const TOUCH_TARGET = 44;

/** SF Pro text styles. Weights stay at 400, 500 and 600. */
export const typeScale = {
  title1: { fontSize: 28, lineHeight: 34, fontWeight: "600", letterSpacing: 0.2 },
  title3: { fontSize: 20, lineHeight: 25, fontWeight: "600" },
  headline: { fontSize: 17, lineHeight: 22, fontWeight: "600" },
  body: { fontSize: 16, lineHeight: 22, fontWeight: "400" },
  callout: { fontSize: 15, lineHeight: 20, fontWeight: "400" },
  subhead: { fontSize: 14, lineHeight: 19, fontWeight: "500" },
  footnote: { fontSize: 13, lineHeight: 18, fontWeight: "400" },
  caption: { fontSize: 11, lineHeight: 13, fontWeight: "500", letterSpacing: 0.1 },
} as const satisfies Record<string, TextStyle>;
export type TypeVariant = keyof typeof typeScale;

/** JetBrains Mono, embedded by the expo-font config plugin; iOS looks fonts up by PostScript name. */
export const monoFamily = { regular: "JetBrainsMono-Regular", medium: "JetBrainsMono-Medium" };
export const codeText = { fontFamily: monoFamily.regular, fontSize: 13, lineHeight: 19 } as const;
export const diffText = { fontFamily: monoFamily.regular, fontSize: 12, lineHeight: 18 } as const;

export const motion = {
  fast: 120,
  base: 180,
  /** cubic-bezier(0.16, 1, 0.3, 1) */
  ease: [0.16, 1, 0.3, 1] as const,
  stagger: 28,
  staggerMax: 12,
} as const;
