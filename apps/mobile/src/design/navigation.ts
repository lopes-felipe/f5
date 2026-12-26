import type { Stack } from "expo-router";
import { useMemo, type ComponentProps } from "react";
import { typeScale } from "./tokens";
import { useTheme } from "./theme";

export type NativeStackNavigationOptions = Exclude<
  NonNullable<ComponentProps<typeof Stack.Screen>["options"]>,
  (...args: never[]) => unknown
>;

/** Native stack chrome in F5 colours. Tab roots add large titles on top of this. */
export function useStackOptions(): NativeStackNavigationOptions {
  const palette = useTheme();
  return useMemo(
    () => ({
      headerTintColor: palette.primary,
      headerTitleStyle: { color: palette.foreground, fontWeight: typeScale.headline.fontWeight },
      headerLargeTitleStyle: { color: palette.foreground },
      headerShadowVisible: false,
      headerStyle: { backgroundColor: palette.background },
      headerBackButtonDisplayMode: "minimal",
      contentStyle: { backgroundColor: palette.background },
    }),
    [palette],
  );
}

/** Large-title tab roots: the header blurs over content that scrolls beneath it. */
export function useLargeTitleOptions(grouped = false): NativeStackNavigationOptions {
  const palette = useTheme();
  const base = useStackOptions();
  return useMemo(
    () => ({
      ...base,
      headerLargeTitle: true,
      headerTransparent: true,
      headerBlurEffect:
        palette.scheme === "dark" ? "systemChromeMaterialDark" : "systemChromeMaterialLight",
      headerStyle: { backgroundColor: "transparent" },
      headerLargeStyle: { backgroundColor: grouped ? palette.chrome : palette.background },
      contentStyle: { backgroundColor: grouped ? palette.chrome : palette.background },
    }),
    [base, grouped, palette],
  );
}
