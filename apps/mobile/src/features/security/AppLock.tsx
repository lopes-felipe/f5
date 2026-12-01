import * as LocalAuthentication from "expo-local-authentication";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, StyleSheet, View } from "react-native";
import { useAppPreferences } from "../../core/appPreferences";
import { Icon } from "../../design/icons";
import { Button, Text } from "../../design/primitives";
import { useTheme } from "../../design/theme";
import { space } from "../../design/tokens";
import { authenticationPassed, shouldLock } from "./lockPolicy";

/** Asks for Face ID, Touch ID or the passcode. Resolves true when the person confirmed. */
export async function confirmWithDevice(reason: string) {
  try {
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: reason,
      cancelLabel: "Cancel",
      disableDeviceFallback: false,
    });
    return authenticationPassed(result);
  } catch {
    return false;
  }
}

/**
 * Covers F5 until the person unlocks it, when the Face ID lock is on. The cover also hides content
 * from the app switcher, like the privacy cover it replaces while locked.
 */
export function AppLock() {
  const palette = useTheme();
  const loaded = useAppPreferences((state) => state.loaded);
  const enabled = useAppPreferences((state) => state.lockEnabled);
  const afterMinutes = useAppPreferences((state) => state.lockAfterMinutes);
  const [locked, setLocked] = useState(false);
  const [checking, setChecking] = useState(false);
  const backgroundedAt = useRef<number | null>(null);
  const coldStart = useRef(true);

  const unlock = useCallback(async () => {
    setChecking(true);
    const passed = await confirmWithDevice("Unlock F5");
    setChecking(false);
    if (passed) setLocked(false);
  }, []);

  useEffect(() => {
    if (!loaded || !coldStart.current) return;
    coldStart.current = false;
    if (shouldLock({ enabled, afterMinutes, backgroundedAt: null, now: Date.now() })) {
      setLocked(true);
      void unlock();
    }
  }, [afterMinutes, enabled, loaded, unlock]);

  useEffect(() => {
    if (!enabled) setLocked(false);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") backgroundedAt.current = Date.now();
      if (state !== "active" || backgroundedAt.current === null) return;
      if (
        shouldLock({
          enabled,
          afterMinutes,
          backgroundedAt: backgroundedAt.current,
          now: Date.now(),
        })
      ) {
        setLocked(true);
        void unlock();
      }
      backgroundedAt.current = null;
    });
    return () => subscription.remove();
  }, [afterMinutes, enabled, unlock]);

  if (!locked) return null;
  return (
    <View
      accessibilityViewIsModal
      style={[
        StyleSheet.absoluteFill,
        {
          backgroundColor: palette.background,
          alignItems: "center",
          justifyContent: "center",
          gap: space.lg,
          padding: space.xxl,
        },
      ]}
    >
      <Icon name="lock.fill" size={34} color={palette.mutedForeground} />
      <Text variant="title3">F5 is locked</Text>
      <Text tone="muted" style={{ textAlign: "center" }}>
        Your agents keep running on the host.
      </Text>
      <Button label="Unlock" variant="primary" loading={checking} onPress={() => void unlock()} />
    </View>
  );
}
