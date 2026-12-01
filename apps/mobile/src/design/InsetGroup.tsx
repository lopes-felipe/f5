import type { ReactNode } from "react";
import { View } from "react-native";
import { Text } from "./primitives";
import { useTheme } from "./theme";
import { radius, space } from "./tokens";

/** Wraps one row of an inset grouped list: rounded at the group's ends, hairlines between. */
export function InsetItem({
  index,
  count,
  children,
}: {
  index: number;
  count: number;
  children: ReactNode;
}) {
  const palette = useTheme();
  const first = index === 0;
  const last = index === count - 1;
  return (
    <View
      style={{
        marginHorizontal: space.lg,
        backgroundColor: palette.card,
        overflow: "hidden",
        borderCurve: "continuous",
        borderTopLeftRadius: first ? radius.row : 0,
        borderTopRightRadius: first ? radius.row : 0,
        borderBottomLeftRadius: last ? radius.row : 0,
        borderBottomRightRadius: last ? radius.row : 0,
      }}
    >
      {!first && (
        <View style={{ height: 1, marginLeft: space.lg + 28, backgroundColor: palette.border }} />
      )}
      {children}
    </View>
  );
}

export function InsetHeader({ title, detail }: { title: string; detail?: string }) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "baseline",
        justifyContent: "space-between",
        paddingHorizontal: space.lg + space.lg,
        paddingTop: space.xl,
        paddingBottom: space.sm,
      }}
    >
      <Text
        accessibilityRole="header"
        variant="footnote"
        tone="muted"
        style={{ textTransform: "uppercase" }}
      >
        {title}
      </Text>
      {detail ? (
        <Text variant="footnote" tone="faint">
          {detail}
        </Text>
      ) : null}
    </View>
  );
}
