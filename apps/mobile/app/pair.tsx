import { applicationId, nativeApplicationVersion } from "expo-application";
import { CameraView, useCameraPermissions } from "expo-camera";
import Constants from "expo-constants";
import * as Device from "expo-device";
import { useLinkingURL } from "expo-linking";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { HostsFullError, hostsFull } from "../src/core/hosts";
import { useMobileModel } from "../src/core/model";
import { manualPairing, parsePairingUrl, type PairingAddress } from "../src/core/pairing";
import { mobileSync } from "../src/core/sync";
import { MobileConnectionError, MobileRpcError, pairPhone } from "../src/core/wsClient";
import { haptic } from "../src/design/haptics";
import { Icon } from "../src/design/icons";
import { Button, Card, Field, Screen, Text } from "../src/design/primitives";
import { useTheme } from "../src/design/theme";
import { radius, space } from "../src/design/tokens";
import { pushAvailable, registerPushToken } from "../src/notifications";

export { RouteErrorBoundary as ErrorBoundary } from "../src/features/shared/ErrorBoundary";

function pairingProblem(error: unknown) {
  if (error instanceof MobileConnectionError && error.state === "rate-limited")
    return "Too many attempts. Wait and try again.";
  if (error instanceof MobileRpcError && error.code === "http-401")
    return "This pairing code expired or was used. Generate a new code on the host.";
  if (error instanceof MobileConnectionError && error.state === "identity-changed")
    return "The address belongs to a different F5 server. Use a new code from your host.";
  if (error instanceof MobileConnectionError && error.state === "update-required")
    return "Update F5 to a compatible version before pairing.";
  return "Could not pair. Check Tailscale and the address shown in Phone access.";
}

export default function Pair() {
  const router = useRouter();
  const palette = useTheme();
  const link = useLinkingURL();
  const seenLink = useRef<string | null>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [manual, setManual] = useState(false);
  const [origin, setOrigin] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState(
    Device.deviceName ?? (Platform.OS === "ios" ? "iPhone" : "Android phone"),
  );
  const [candidate, setCandidate] = useState<PairingAddress | null>(null);
  const candidateRef = useRef<PairingAddress | null>(null);
  const [problem, setProblem] = useState("");
  const [pairing, setPairing] = useState(false);
  const [retryAt, setRetryAt] = useState(0);

  function review(parse: () => PairingAddress) {
    // The camera keeps reporting the same code; ignore it while a pairing is being confirmed.
    if (candidateRef.current) return;
    try {
      const parsed = parse();
      candidateRef.current = parsed;
      setCandidate(parsed);
      setProblem("");
      haptic.success();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Check the pairing code.");
    } finally {
      setScanning(false);
    }
  }

  function cancelCandidate() {
    candidateRef.current = null;
    setCandidate(null);
    setProblem("");
  }

  useEffect(() => {
    if (link && link.startsWith("f5://pair?") && seenLink.current !== link) {
      seenLink.current = link;
      review(() => parsePairingUrl(link));
    }
  }, [link]);

  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(() => setRetryAt(0), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [retryAt]);

  async function startScanning() {
    const result = permission?.granted ? permission : await requestPermission();
    if (result.granted) {
      setProblem("");
      setScanning(true);
    } else {
      setProblem("Allow camera access in iOS Settings, or enter the address and code manually.");
      setManual(true);
    }
  }

  async function pair() {
    if (!candidate || pairing || retryAt) return;
    const servers = useMobileModel.getState().servers;
    // A manual code doesn't name its host, so a full phone only knows once the host answers.
    if (candidate.serverId && hostsFull(servers, candidate.serverId)) {
      setProblem(new HostsFullError().message);
      return;
    }
    setPairing(true);
    setProblem("");
    try {
      const paired = await pairPhone(
        candidate,
        {
          deviceName: name.trim() || "Phone",
          platform: Platform.OS === "android" ? "android" : "ios",
          appVersion: nativeApplicationVersion ?? Constants.expoConfig?.version ?? "0.1.0",
          bundleId: applicationId ?? "io.github.lopesfelipe.f5.mobile",
        },
        (serverId) => {
          if (hostsFull(useMobileModel.getState().servers, serverId)) throw new HostsFullError();
        },
      );
      await mobileSync.setServer(paired);
      if (pushAvailable) void registerPushToken(true).catch(() => {});
      haptic.success();
      candidateRef.current = null;
      setCandidate(null);
      router.dismissAll();
      router.replace("/inbox");
    } catch (error) {
      if (error instanceof MobileConnectionError && error.state === "rate-limited")
        setRetryAt(error.retryAt);
      setProblem(error instanceof HostsFullError ? error.message : pairingProblem(error));
      haptic.error();
    } finally {
      setPairing(false);
    }
  }

  return (
    <Screen>
      <KeyboardAwareScrollView
        bottomOffset={space.xl}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.xl, gap: space.lg }}
      >
        <Text tone="muted">
          On your host, open Settings → Phone access and choose Pair a phone. Then scan the code it
          shows.
        </Text>
        {scanning ? (
          <View
            style={{
              height: 340,
              borderRadius: radius.sheet,
              borderCurve: "continuous",
              overflow: "hidden",
              backgroundColor: palette.chrome,
            }}
          >
            <CameraView
              style={StyleSheet.absoluteFill}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data }) => review(() => parsePairingUrl(data))}
            />
            <View
              pointerEvents="none"
              style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center" }]}
            >
              <View
                style={{
                  width: 210,
                  height: 210,
                  borderRadius: radius.sheet + 8,
                  borderWidth: 3,
                  borderColor: palette.primaryForeground,
                  opacity: 0.9,
                }}
              />
            </View>
            <View style={{ position: "absolute", right: space.md, top: space.md }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close scanner"
                onPress={() => setScanning(false)}
                hitSlop={8}
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 16,
                  backgroundColor: palette.glass,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon name="xmark" size={14} color={palette.foreground} />
              </Pressable>
            </View>
          </View>
        ) : (
          <Button
            label="Scan QR code"
            icon="qrcode.viewfinder"
            variant="primary"
            onPress={() => void startScanning()}
          />
        )}
        {!candidate && problem ? (
          <Text accessibilityLiveRegion="polite" tone="destructive">
            {problem}
          </Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: manual }}
          onPress={() => setManual((value) => !value)}
          style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}
        >
          <Icon
            name={manual ? "chevron.down" : "chevron.right"}
            size={13}
            color={palette.mutedForeground}
          />
          <Text variant="subhead" tone="muted">
            Enter code manually
          </Text>
        </Pressable>
        {manual && (
          <Card>
            <Text variant="footnote" tone="muted">
              Server address
            </Text>
            <Field
              testID="phone-pair-origin"
              accessibilityLabel="Server origin"
              value={origin}
              onChangeText={setOrigin}
              placeholder="http://my-host.tailnet.ts.net:37730"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
            />
            <Text variant="footnote" tone="muted">
              Pairing code
            </Text>
            <Field
              testID="phone-pair-code"
              accessibilityLabel="Pairing code"
              value={code}
              onChangeText={setCode}
              maxLength={10}
              autoCapitalize="characters"
              autoCorrect={false}
              mono
            />
            <Button
              label="Review pairing"
              onPress={() => review(() => manualPairing(origin, code))}
            />
          </Card>
        )}
        <Card>
          <Text variant="footnote" tone="muted">
            This phone's name on the host
          </Text>
          <Field
            accessibilityLabel="Device name"
            value={name}
            onChangeText={setName}
            maxLength={128}
          />
        </Card>
      </KeyboardAwareScrollView>
      <Modal
        visible={candidate !== null}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => {
          if (!pairing) cancelCandidate();
        }}
      >
        <Screen>
          <ScrollView contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
            <Text variant="title1" accessibilityRole="header">
              Confirm pairing
            </Text>
            <Card>
              <Text variant="headline">{candidate?.profileName ?? "F5 server"}</Text>
              {candidate?.origins.map((address) => (
                <Text key={address} selectable variant="callout" tone="muted" mono>
                  {address}
                </Text>
              ))}
              {candidate?.serverId && (
                <Text variant="footnote" tone="muted">
                  Server ID{" "}
                  <Text variant="footnote" mono>
                    {candidate.serverId.slice(0, 8)}
                  </Text>
                </Text>
              )}
            </Card>
            <Text variant="callout" tone="muted">
              Check that this address and server ID match Settings → Phone access on your host.
            </Text>
            {problem ? (
              <Text accessibilityLiveRegion="polite" tone="destructive">
                {problem}
              </Text>
            ) : null}
            <Button
              label={pairing ? "Pairing…" : "Confirm and pair"}
              variant="primary"
              loading={pairing}
              disabled={retryAt > 0}
              onPress={() => void pair()}
            />
            <Button label="Cancel" variant="ghost" disabled={pairing} onPress={cancelCandidate} />
          </ScrollView>
        </Screen>
      </Modal>
    </Screen>
  );
}
