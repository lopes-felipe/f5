import * as LocalAuthentication from "expo-local-authentication";
import { type ReactNode, useEffect, useRef } from "react";
import { AppState, type AppStateStatus, StyleSheet, View } from "react-native";
import { create } from "zustand";
import { useAppPreferences } from "../../core/appPreferences";
import { Icon } from "../../design/icons";
import { Button, Text } from "../../design/primitives";
import { useTheme } from "../../design/theme";
import { showToast } from "../../design/toast";
import { space } from "../../design/tokens";
import {
  AUTHENTICATION_UNAVAILABLE,
  type AuthenticationOutcome,
  authenticationOutcome,
  shouldLock,
} from "./lockPolicy";

/** Asks for Face ID, Touch ID or the passcode. */
export async function authenticate(reason: string): Promise<AuthenticationOutcome> {
  try {
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: reason,
      cancelLabel: "Cancel",
      disableDeviceFallback: false,
    });
    return authenticationOutcome(result);
  } catch {
    return "failed";
  }
}

/**
 * Resolves true when the person confirmed. A cancel stays quiet; a phone without a passcode, or a
 * failed check, says why.
 */
export async function confirmWithDevice(reason: string) {
  const outcome = await authenticate(reason);
  if (outcome === "unavailable") showToast(AUTHENTICATION_UNAVAILABLE, { tone: "warning" });
  if (outcome === "failed") showToast("Face ID didn't confirm it.", { tone: "warning" });
  return outcome === "passed";
}

interface LockState {
  locked: boolean;
  checking: boolean;
  problem: string;
  appState: AppStateStatus;
}

/** Whether F5 is locked, shared by every screen's cover. */
export const useLockState = create<LockState>(() => ({
  locked: false,
  checking: false,
  problem: "",
  appState: (AppState.currentState as AppStateStatus | null) ?? "active",
}));

async function unlock() {
  if (useLockState.getState().checking) return;
  useLockState.setState({ checking: true, problem: "" });
  const outcome = await authenticate("Unlock F5");
  useLockState.setState({
    checking: false,
    ...(outcome === "passed" && { locked: false }),
    problem:
      outcome === "unavailable"
        ? AUTHENTICATION_UNAVAILABLE
        : outcome === "failed"
          ? "Face ID didn't unlock F5."
          : "",
  });
}

function lock() {
  useLockState.setState({ locked: true });
  void unlock();
}

/**
 * Runs the Face ID lock: on a cold start and after the chosen time away. Mount once, at the root.
 */
export function useAppLock() {
  const loaded = useAppPreferences((state) => state.loaded);
  const enabled = useAppPreferences((state) => state.lockEnabled);
  const afterMinutes = useAppPreferences((state) => state.lockAfterMinutes);
  const backgroundedAt = useRef<number | null>(null);
  const coldStart = useRef(true);

  useEffect(() => {
    if (!loaded || !coldStart.current) return;
    coldStart.current = false;
    if (shouldLock({ enabled, afterMinutes, backgroundedAt: null, now: Date.now() })) lock();
  }, [afterMinutes, enabled, loaded]);

  useEffect(() => {
    if (!enabled) useLockState.setState({ locked: false, problem: "" });
    const subscription = AppState.addEventListener("change", (state) => {
      useLockState.setState({ appState: state });
      if (state === "background") backgroundedAt.current = Date.now();
      if (state !== "active" || backgroundedAt.current === null) return;
      if (
        shouldLock({
          enabled,
          afterMinutes,
          backgroundedAt: backgroundedAt.current,
          now: Date.now(),
        })
      )
        lock();
      backgroundedAt.current = null;
    });
    // The launch can turn F5 active before this listener exists, which would leave the cover up.
    const current = AppState.currentState as AppStateStatus | null;
    if (current) useLockState.setState({ appState: current });
    return () => subscription.remove();
  }, [afterMinutes, enabled]);
}

/** True while F5 must not show conversations: locked, or before the lock setting has loaded. */
export function useContentHidden() {
  const loaded = useAppPreferences((state) => state.loaded);
  const locked = useLockState((state) => state.locked);
  return !loaded || locked;
}

/**
 * Hides the screen while F5 is locked, before the lock setting loads, and while F5 is inactive (the
 * app switcher snapshot). Native sheets sit above the root view, so each presented screen renders
 * its own cover too.
 */
export function ScreenCover() {
  const palette = useTheme();
  const loaded = useAppPreferences((state) => state.loaded);
  const { locked, checking, problem, appState } = useLockState();
  if (locked)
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
          {problem || "Your agents keep running on the host."}
        </Text>
        <Button label="Unlock" variant="primary" loading={checking} onPress={() => void unlock()} />
      </View>
    );
  // "unknown" (possible at launch) isn't a reason to hide the app.
  if (!loaded || appState === "inactive" || appState === "background")
    return (
      <View
        accessibilityElementsHidden
        style={[StyleSheet.absoluteFill, { backgroundColor: palette.background }]}
      />
    );
  return null;
}

const PRESENTED = new Set([
  "modal",
  "formSheet",
  "fullScreenModal",
  "transparentModal",
  "pageSheet",
]);

/** Wraps root screens so sheets, which iOS presents above the root cover, get their own. */
export function CoveredScreen(props: { presentation?: string | undefined; children: ReactNode }) {
  return (
    <>
      {props.children}
      {PRESENTED.has(props.presentation ?? "") ? <ScreenCover /> : null}
    </>
  );
}
