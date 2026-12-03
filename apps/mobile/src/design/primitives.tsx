import { Children, Fragment, isValidElement, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  Switch,
  Text as NativeText,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type TextProps,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import Animated, { FadeInDown, FadeOutDown, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { haptic } from "./haptics";
import { Icon, type SFSymbol } from "./icons";
import { makeStyles, useTheme } from "./theme";
import { dismissToast, useToast } from "./toast";
import {
  codeText,
  monoFamily,
  motion,
  radius,
  space,
  TOUCH_TARGET,
  typeScale,
  type Palette,
  type Status,
  type TypeVariant,
} from "./tokens";

export type Tone = "default" | "muted" | "faint" | "primary" | Status;

export function toneColor(palette: Palette, tone: Tone) {
  switch (tone) {
    case "default":
      return palette.foreground;
    case "muted":
      return palette.mutedForeground;
    case "faint":
      return palette.faintForeground;
    case "primary":
      return palette.primary;
    default:
      return palette.status[tone].text;
  }
}

export function Text({
  variant = "body",
  tone = "default",
  mono = false,
  style,
  ...props
}: TextProps & { variant?: TypeVariant; tone?: Tone; mono?: boolean }) {
  const palette = useTheme();
  return (
    <NativeText
      maxFontSizeMultiplier={variant === "title1" ? 1.6 : undefined}
      {...props}
      style={[typeScale[variant], { color: toneColor(palette, tone) }, mono && codeText, style]}
    />
  );
}

export function Heading({
  children,
  style,
}: {
  children: ReactNode;
  style?: StyleProp<TextStyle>;
}) {
  return (
    <Text accessibilityRole="header" variant="headline" style={style}>
      {children}
    </Text>
  );
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive";

const useButtonStyles = makeStyles((palette) => ({
  base: {
    minHeight: TOUCH_TARGET,
    borderRadius: radius.control,
    borderCurve: "continuous",
    paddingHorizontal: space.lg,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
  },
  small: { minHeight: 34, paddingHorizontal: space.md, borderRadius: radius.control - 2 },
  primary: { backgroundColor: palette.primary },
  primaryPressed: { backgroundColor: palette.primaryPressed },
  secondary: { backgroundColor: palette.secondary },
  secondaryPressed: { backgroundColor: palette.controlActive },
  ghost: { backgroundColor: "transparent" },
  ghostPressed: { backgroundColor: palette.controlHover },
  disabled: { opacity: 0.45 },
  stretch: { alignSelf: "stretch" },
}));

export function Button({
  label,
  onPress,
  onLongPress,
  variant = "secondary",
  size = "md",
  icon,
  disabled,
  loading,
  stretch,
  accessibilityLabel,
  accessibilityHint,
  testID,
  style,
}: {
  label: string;
  onPress?: (() => void) | undefined;
  onLongPress?: (() => void) | undefined;
  variant?: ButtonVariant | undefined;
  size?: "md" | "sm" | undefined;
  icon?: SFSymbol | undefined;
  disabled?: boolean | undefined;
  loading?: boolean | undefined;
  stretch?: boolean | undefined;
  accessibilityLabel?: string | undefined;
  accessibilityHint?: string | undefined;
  testID?: string | undefined;
  style?: StyleProp<ViewStyle>;
}) {
  const palette = useTheme();
  const styles = useButtonStyles();
  const color =
    variant === "primary"
      ? palette.primaryForeground
      : variant === "destructive"
        ? palette.status.destructive.text
        : variant === "ghost"
          ? palette.primary
          : palette.foreground;
  const inactive = disabled || loading;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: Boolean(inactive), busy: Boolean(loading) }}
      disabled={inactive}
      onPress={onPress}
      onLongPress={onLongPress}
      hitSlop={size === "sm" ? 5 : undefined}
      style={({ pressed }) => [
        styles.base,
        size === "sm" && styles.small,
        variant === "primary"
          ? pressed
            ? styles.primaryPressed
            : styles.primary
          : variant === "ghost"
            ? pressed
              ? styles.ghostPressed
              : styles.ghost
            : pressed
              ? styles.secondaryPressed
              : styles.secondary,
        disabled && styles.disabled,
        stretch && styles.stretch,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={color} />
      ) : icon ? (
        <Icon name={icon} size={size === "sm" ? 14 : 16} color={color} />
      ) : null}
      <Text variant={size === "sm" ? "subhead" : "headline"} style={{ color }} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

export function IconButton({
  icon,
  label,
  onPress,
  onLongPress,
  variant = "secondary",
  size = 36,
  disabled,
  testID,
}: {
  icon: SFSymbol;
  label: string;
  onPress?: (() => void) | undefined;
  onLongPress?: (() => void) | undefined;
  variant?: "primary" | "secondary" | "ghost" | "destructive" | undefined;
  size?: number | undefined;
  disabled?: boolean | undefined;
  testID?: string | undefined;
}) {
  const palette = useTheme();
  const fill =
    variant === "primary"
      ? [palette.primary, palette.primaryPressed]
      : variant === "ghost"
        ? ["transparent", palette.controlHover]
        : variant === "destructive"
          ? [palette.status.destructive.fill, palette.status.destructive.fill]
          : [palette.secondary, palette.controlActive];
  const color =
    variant === "primary" || variant === "destructive"
      ? palette.primaryForeground
      : variant === "ghost"
        ? palette.primary
        : palette.foreground;
  const slop = Math.max(0, (TOUCH_TARGET - size) / 2);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      onLongPress={onLongPress}
      hitSlop={slop}
      style={({ pressed }) => ({
        width: size,
        height: size,
        borderRadius: size / 2,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? fill[1] : fill[0],
        opacity: disabled ? 0.45 : 1,
      })}
    >
      <Icon name={icon} size={Math.round(size * 0.44)} color={color} weight="semibold" />
    </Pressable>
  );
}

export function Chip({
  label,
  icon,
  selected,
  tone,
  onPress,
  accessibilityLabel,
}: {
  label: string;
  icon?: SFSymbol | undefined;
  selected?: boolean | undefined;
  tone?: Status | undefined;
  onPress?: (() => void) | undefined;
  accessibilityLabel?: string | undefined;
}) {
  const palette = useTheme();
  const color = tone
    ? palette.status[tone].text
    : selected
      ? palette.foreground
      : palette.mutedForeground;
  const content = (pressed: boolean) => (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        minHeight: 30,
        paddingHorizontal: space.md,
        borderRadius: radius.pill,
        backgroundColor: tone
          ? palette.status[tone].tint
          : selected || pressed
            ? palette.controlActive
            : palette.secondary,
      }}
    >
      {icon && <Icon name={icon} size={12} color={color} />}
      <Text variant="subhead" style={{ color }} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
  if (!onPress)
    return (
      <View accessible accessibilityLabel={accessibilityLabel ?? label}>
        {content(false)}
      </View>
    );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected: Boolean(selected) }}
      hitSlop={7}
      onPress={() => {
        haptic.selection();
        onPress();
      }}
    >
      {({ pressed }) => content(pressed)}
    </Pressable>
  );
}

/** A segmented control in the quiet track style. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const palette = useTheme();
  return (
    <View
      accessibilityRole="tablist"
      style={{
        flexDirection: "row",
        padding: 2,
        borderRadius: radius.control,
        backgroundColor: palette.muted,
        borderWidth: 1,
        borderColor: palette.border,
        opacity: disabled ? 0.45 : 1,
      }}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected, disabled: Boolean(disabled) }}
            disabled={disabled}
            onPress={() => {
              if (selected) return;
              haptic.selection();
              onChange(option.value);
            }}
            style={{
              flex: 1,
              minHeight: 32,
              borderRadius: radius.control - 2,
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: space.md,
              backgroundColor: selected ? palette.card : "transparent",
            }}
          >
            <Text variant="subhead" tone={selected ? "default" : "muted"}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const useSurfaceStyles = makeStyles((palette) => ({
  card: {
    backgroundColor: palette.card,
    borderRadius: radius.row,
    borderCurve: "continuous",
    borderWidth: 1,
    borderColor: palette.border,
    padding: space.lg,
    gap: space.sm,
    shadowColor: "#000000",
    shadowOpacity: palette.scheme === "dark" ? 0 : 0.04,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 1 },
  },
  section: {
    backgroundColor: palette.card,
    borderRadius: radius.row,
    borderCurve: "continuous",
    overflow: "hidden",
  },
  separator: { height: 1, backgroundColor: palette.border, marginLeft: space.lg },
  field: {
    color: palette.foreground,
    backgroundColor: palette.secondary,
    borderRadius: radius.control,
    borderCurve: "continuous",
    borderWidth: 1,
    borderColor: "transparent",
    paddingHorizontal: space.md,
    paddingVertical: 11,
    minHeight: TOUCH_TARGET,
    ...typeScale.body,
  },
  fieldFocused: { borderColor: palette.ring, backgroundColor: palette.background },
}));

export function Card({
  children,
  style,
  tone,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  /** Tints the card for a status, as used by attention callouts. */
  tone?: Status;
}) {
  const palette = useTheme();
  const styles = useSurfaceStyles();
  return (
    <View
      style={[
        styles.card,
        tone && { backgroundColor: palette.status[tone].tint, borderColor: "transparent" },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/** A grouped list section, iOS Settings style. Rows are separated by hairlines. */
export function Section({
  title,
  footer,
  children,
}: {
  title?: string | undefined;
  footer?: string | undefined;
  children: ReactNode;
}) {
  const styles = useSurfaceStyles();
  const rows = Children.toArray(children).filter(isValidElement);
  return (
    <View style={{ gap: space.sm }}>
      {title && (
        <Text
          accessibilityRole="header"
          variant="footnote"
          tone="muted"
          style={{ paddingHorizontal: space.lg, textTransform: "uppercase" }}
        >
          {title}
        </Text>
      )}
      <View style={styles.section}>
        {rows.map((row, index) => (
          <Fragment key={row.key ?? index}>
            {index > 0 && <View style={styles.separator} />}
            {row}
          </Fragment>
        ))}
      </View>
      {footer && (
        <Text variant="footnote" tone="muted" style={{ paddingHorizontal: space.lg }}>
          {footer}
        </Text>
      )}
    </View>
  );
}

export function ListRow({
  title,
  subtitle,
  detail,
  icon,
  iconColor,
  onPress,
  chevron,
  destructive,
  switchValue,
  onSwitch,
  disabled,
  accessory,
  testID,
}: {
  title: string;
  subtitle?: string | undefined;
  detail?: string | undefined;
  icon?: SFSymbol | undefined;
  iconColor?: string | undefined;
  onPress?: (() => void) | undefined;
  chevron?: boolean | undefined;
  destructive?: boolean | undefined;
  switchValue?: boolean | undefined;
  onSwitch?: ((value: boolean) => void) | undefined;
  disabled?: boolean | undefined;
  accessory?: ReactNode;
  testID?: string | undefined;
}) {
  const palette = useTheme();
  const body = (
    <>
      {icon && <Icon name={icon} size={18} color={iconColor ?? palette.mutedForeground} />}
      <View style={{ flex: 1, gap: 2 }}>
        <Text tone={destructive ? "destructive" : "default"}>{title}</Text>
        {subtitle && (
          <Text variant="footnote" tone="muted">
            {subtitle}
          </Text>
        )}
      </View>
      {detail && (
        <Text variant="callout" tone="muted" numberOfLines={1} style={{ maxWidth: "45%" }}>
          {detail}
        </Text>
      )}
      {accessory}
      {onSwitch && (
        <Switch
          accessibilityLabel={title}
          value={switchValue}
          disabled={disabled}
          onValueChange={onSwitch}
          trackColor={{ true: palette.primary }}
        />
      )}
      {chevron && <Icon name="chevron.right" size={13} color={palette.faintForeground} />}
    </>
  );
  const rowStyle = {
    minHeight: TOUCH_TARGET + 4,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm + 2,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: space.md,
  };
  if (!onPress)
    return (
      <View testID={testID} style={[rowStyle, disabled && { opacity: 0.45 }]}>
        {body}
      </View>
    );
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        rowStyle,
        pressed && { backgroundColor: palette.controlHover },
        disabled && { opacity: 0.45 },
      ]}
    >
      {body}
    </Pressable>
  );
}

export function Field({
  style,
  onFocus,
  onBlur,
  mono,
  ...props
}: TextInputProps & { mono?: boolean }) {
  const palette = useTheme();
  const styles = useSurfaceStyles();
  const [focused, setFocused] = useState(false);
  return (
    <TextInput
      placeholderTextColor={palette.faintForeground}
      selectionColor={palette.primary}
      keyboardAppearance={palette.scheme}
      {...props}
      onFocus={(event) => {
        setFocused(true);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        setFocused(false);
        onBlur?.(event);
      }}
      style={[
        styles.field,
        focused && styles.fieldFocused,
        mono && { fontFamily: monoFamily.regular },
        style,
      ]}
    />
  );
}

export function StatusDot({ status, size = 8 }: { status: Status; size?: number }) {
  const palette = useTheme();
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: palette.status[status].fill,
      }}
    />
  );
}

export function Spinner({ label, size = "small" }: { label?: string; size?: "small" | "large" }) {
  const palette = useTheme();
  return (
    <ActivityIndicator accessibilityLabel={label} size={size} color={palette.mutedForeground} />
  );
}

export function EmptyState({
  icon,
  title,
  message,
  action,
}: {
  icon: SFSymbol;
  title: string;
  message?: string | undefined;
  action?: ReactNode;
}) {
  const palette = useTheme();
  return (
    <View
      style={{
        alignItems: "center",
        justifyContent: "center",
        paddingVertical: space.xxl * 2,
        paddingHorizontal: space.xl,
        gap: space.sm,
      }}
    >
      <Icon name={icon} size={34} color={palette.faintForeground} weight="regular" />
      <Text variant="title3" style={{ textAlign: "center" }}>
        {title}
      </Text>
      {message && (
        <Text tone="muted" style={{ textAlign: "center" }}>
          {message}
        </Text>
      )}
      {action}
    </View>
  );
}

export function Screen({
  children,
  grouped,
  style,
}: {
  children?: ReactNode;
  /** Settings-style screens sit on `chrome` with `card` cells. */
  grouped?: boolean | undefined;
  style?: StyleProp<ViewStyle>;
}) {
  const palette = useTheme();
  return (
    <View
      style={[{ flex: 1, backgroundColor: grouped ? palette.chrome : palette.background }, style]}
    >
      {children}
    </View>
  );
}

/** Entry animation for list items: a short rise, staggered and skipped under Reduce Motion. */
export function entering(index: number) {
  return FadeInDown.duration(motion.base)
    .delay(Math.min(index, motion.staggerMax) * motion.stagger)
    .reduceMotion(ReduceMotion.System);
}

/** The app-wide toast, drawn above the tab bar and composer. */
export function ToastHost() {
  const toast = useToast((state) => state.toast);
  const palette = useTheme();
  const insets = useSafeAreaInsets();
  if (!toast) return null;
  const color = toast.tone === "neutral" ? palette.foreground : palette.status[toast.tone].text;
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        top: insets.top + space.sm,
        alignItems: "center",
      }}
    >
      <Animated.View
        key={toast.id}
        entering={FadeInDown.duration(motion.base).reduceMotion(ReduceMotion.System)}
        exiting={FadeOutDown.duration(motion.fast).reduceMotion(ReduceMotion.System)}
      >
        <Pressable
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          accessibilityHint="Dismisses the message"
          onPress={() => dismissToast(toast.id)}
          style={{
            maxWidth: 360,
            marginHorizontal: space.lg,
            paddingHorizontal: space.lg,
            paddingVertical: space.md,
            borderRadius: radius.pill,
            backgroundColor: palette.popover,
            borderWidth: 1,
            borderColor: palette.border,
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            shadowColor: "#000000",
            shadowOpacity: 0.12,
            shadowRadius: 12,
            shadowOffset: { width: 0, height: 4 },
          }}
        >
          {toast.sticky && <Spinner />}
          <Text variant="callout" style={{ color, flexShrink: 1 }}>
            {toast.message}
          </Text>
        </Pressable>
      </Animated.View>
    </View>
  );
}
