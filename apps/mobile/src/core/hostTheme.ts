import type { MobileAppearance } from "@t3tools/contracts/mobile/v1";
import { create } from "zustand";
import { graphite, type HexTokens, type ThemeScheme, type TokenName } from "../design/tokens";

/** The paired host's active theme as hex tokens, when the host shares it and Settings uses it. */
export interface HostThemeState {
  readonly serverId: string | null;
  readonly revision: string | null;
  readonly tokens: Readonly<Record<ThemeScheme, HexTokens>> | null;
}

export const useHostTheme = create<HostThemeState>(() => ({
  serverId: null,
  revision: null,
  tokens: null,
}));

/**
 * The phone's tokens from a host appearance. Tokens the host leaves out keep Graphite's value, and
 * a theme missing the core surface tokens is ignored so a partial theme can't make text unreadable.
 */
export function hostTokensFrom(
  appearance: typeof MobileAppearance.Type,
): Readonly<Record<ThemeScheme, HexTokens>> | null {
  const required: TokenName[] = [
    "background",
    "foreground",
    "card",
    "primary",
    "primary-foreground",
  ];
  const scheme = (name: ThemeScheme) => {
    const source = appearance[name];
    if (required.some((token) => typeof source[token] !== "string")) return null;
    const base = graphite[name];
    return Object.fromEntries(
      (Object.keys(base) as TokenName[]).map((token) => [token, source[token] ?? base[token]]),
    ) as HexTokens;
  };
  const light = scheme("light");
  const dark = scheme("dark");
  return light && dark ? { light, dark } : null;
}
