import { useEffect } from "react";
import { View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { Icon } from "../../design/icons";
import { useTheme } from "../../design/theme";
import { threadStateDisplay, type ThreadState } from "./status";

/** A thread's state as a glyph and colour; never colour alone. */
export function StatusGlyph({ state, size = 16 }: { state: ThreadState; size?: number }) {
  const palette = useTheme();
  const display = threadStateDisplay[state];
  const color = display.status ? palette.status[display.status].fill : palette.faintForeground;
  const rotation = useSharedValue(0);
  useEffect(() => {
    if (state !== "working") {
      cancelAnimation(rotation);
      rotation.value = 0;
      return;
    }
    rotation.value = withRepeat(
      withTiming(360, { duration: 1600, easing: Easing.linear, reduceMotion: ReduceMotion.System }),
      -1,
    );
    return () => cancelAnimation(rotation);
  }, [rotation, state]);
  const spin = useAnimatedStyle(() => ({ transform: [{ rotate: rotation.value + "deg" }] }));
  return (
    <View accessible accessibilityLabel={display.label} style={{ width: size, height: size }}>
      <Animated.View style={state === "working" ? spin : undefined}>
        <Icon name={display.sf} size={size} color={color} weight="semibold" />
      </Animated.View>
    </View>
  );
}
