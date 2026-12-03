import {
  createContext,
  use,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  Appearance,
  StatusBar,
  StyleSheet,
  useColorScheme,
  type ImageStyle,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { useAppPreferences } from "../core/appPreferences";
import { useHostTheme } from "../core/hostTheme";
import { graphite, paletteFromTokens, type Palette, type ThemeScheme } from "./tokens";

const ThemeContext = createContext<Palette>(paletteFromTokens(graphite.light, "light"));

// iOS reports Increase Contrast as "darker system colors".
let highContrast = false;
const contrastListeners = new Set<() => void>();
function setContrast(enabled: boolean) {
  if (highContrast === enabled) return;
  highContrast = enabled;
  for (const listener of contrastListeners) listener();
}
void AccessibilityInfo.isDarkerSystemColorsEnabled?.()
  .then(setContrast)
  .catch(() => {});
AccessibilityInfo.addEventListener("darkerSystemColorsChanged", setContrast);
function subscribeContrast(listener: () => void) {
  contrastListeners.add(listener);
  return () => contrastListeners.delete(listener);
}

/**
 * Supplies the palette for the current appearance. The app follows iOS unless Settings picks Light
 * or Dark, in which case the override also applies to system alerts, sheets and keyboards.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const appearance = useAppPreferences((state) => state.appearance);
  const useHost = useAppPreferences((state) => state.useHostTheme);
  const hostTokens = useHostTheme((state) => state.tokens);
  useEffect(() => {
    Appearance.setColorScheme(appearance === "system" ? "unspecified" : appearance);
  }, [appearance]);
  const system = useColorScheme();
  const scheme: ThemeScheme = system === "dark" ? "dark" : "light";
  const contrast = useSyncExternalStore(subscribeContrast, () => highContrast);
  const palette = useMemo(() => {
    const base = paletteFromTokens((useHost && hostTokens?.[scheme]) || graphite[scheme], scheme);
    // Increase Contrast: hairlines step up to the field border colour.
    return contrast ? { ...base, border: base.input } : base;
  }, [contrast, hostTokens, scheme, useHost]);
  return (
    <ThemeContext value={palette}>
      <StatusBar barStyle={scheme === "dark" ? "light-content" : "dark-content"} />
      {children}
    </ThemeContext>
  );
}

export function useTheme(): Palette {
  return use(ThemeContext);
}

type NamedStyles<T> = { [P in keyof T]: ViewStyle | TextStyle | ImageStyle };

/** Builds a themed StyleSheet once per palette. */
export function makeStyles<T extends NamedStyles<T>>(factory: (palette: Palette) => T) {
  const cache = new WeakMap<Palette, T>();
  return function useStyles(): T {
    const palette = useTheme();
    let styles = cache.get(palette);
    if (!styles) {
      styles = StyleSheet.create(factory(palette));
      cache.set(palette, styles);
    }
    return styles;
  };
}
