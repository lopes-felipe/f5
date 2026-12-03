import { SymbolView, type SymbolViewProps, type SymbolWeight } from "expo-symbols";
import { View } from "react-native";
import { useTheme } from "./theme";

export type SFSymbol = Extract<SymbolViewProps["name"], string>;

/** An SF Symbol. Icons are decorative: label the control that holds one. */
export function Icon({
  name,
  size = 17,
  color,
  weight = "medium",
}: {
  name: SFSymbol;
  size?: number;
  color?: string;
  weight?: SymbolWeight;
}) {
  const palette = useTheme();
  return (
    <SymbolView
      name={name}
      size={size}
      weight={weight}
      tintColor={color ?? palette.foreground}
      resizeMode="scaleAspectFit"
      style={{ width: size, height: size }}
      fallback={<View style={{ width: size, height: size }} />}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    />
  );
}
