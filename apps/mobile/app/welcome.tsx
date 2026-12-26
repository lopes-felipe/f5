import { Redirect, useRouter } from "expo-router";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useMobileModel } from "../src/core/model";
import { mobileSync } from "../src/core/sync";
import { Icon, type SFSymbol } from "../src/design/icons";
import { Button, Card, entering, Screen, Text } from "../src/design/primitives";
import { useTheme } from "../src/design/theme";
import { radius, space } from "../src/design/tokens";
import Animated from "react-native-reanimated";

export { RouteErrorBoundary as ErrorBoundary } from "../src/features/shared/ErrorBoundary";

const steps: { icon: SFSymbol; title: string; detail: string }[] = [
  {
    icon: "network",
    title: "Join the same tailnet",
    detail: "Connect this iPhone and your F5 host to the same Tailscale network.",
  },
  {
    icon: "desktopcomputer",
    title: "Allow paired phones",
    detail: "On the host, open Settings → Phone access and turn on Allow paired phones.",
  },
  {
    icon: "qrcode.viewfinder",
    title: "Scan the pairing code",
    detail: "Choose Pair a phone on the host, then scan its QR code here.",
  },
];

export default function Welcome() {
  const router = useRouter();
  const palette = useTheme();
  const insets = useSafeAreaInsets();
  const loaded = useMobileModel((state) => state.loaded);
  const paired = useMobileModel((state) => state.server !== null);
  const revoked = useMobileModel((state) => state.status === "revoked");
  // Shown only while no host is connected, so every saved host here is another one.
  const servers = useMobileModel((state) => state.servers);
  if (loaded && paired) return <Redirect href="/inbox" />;
  return (
    <Screen>
      <ScrollView
        contentContainerStyle={{
          flexGrow: 1,
          paddingTop: insets.top + space.xxl,
          paddingBottom: insets.bottom + space.xl,
          paddingHorizontal: space.xl,
          gap: space.xl,
        }}
      >
        <View style={{ gap: space.md }}>
          <View
            style={{
              width: 64,
              height: 64,
              borderRadius: radius.sheet,
              borderCurve: "continuous",
              backgroundColor: palette.primary,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text variant="title1" style={{ color: palette.primaryForeground }}>
              F5
            </Text>
          </View>
          <Text variant="title1" accessibilityRole="header">
            Your agents, in your pocket
          </Text>
          <Text tone="muted">
            Follow conversations, answer approvals and questions, and reply from anywhere. Agents
            and files stay on your F5 host.
          </Text>
        </View>
        {revoked && (
          <Card tone="destructive">
            <Text tone="destructive">Access was revoked on the host. Pair again to connect.</Text>
          </Card>
        )}
        {servers.length ? (
          <View style={{ gap: space.sm }}>
            <Text variant="footnote" tone="muted">
              Other paired hosts
            </Text>
            {servers.map((host) => (
              <Button
                key={host.serverId}
                label={"Connect to " + host.profileName}
                icon="desktopcomputer"
                onPress={() => void mobileSync.switchServer(host.serverId)}
              />
            ))}
          </View>
        ) : null}
        <View style={{ gap: space.md }}>
          {steps.map((step, index) => (
            <Animated.View key={step.title} entering={entering(index)}>
              <View style={{ flexDirection: "row", gap: space.md, alignItems: "flex-start" }}>
                <View
                  style={{
                    width: 36,
                    height: 36,
                    borderRadius: radius.control,
                    backgroundColor: palette.secondary,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Icon name={step.icon} size={18} color={palette.primary} />
                </View>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text variant="headline">{step.title}</Text>
                  <Text variant="callout" tone="muted">
                    {step.detail}
                  </Text>
                </View>
              </View>
            </Animated.View>
          ))}
        </View>
        <View style={{ flex: 1 }} />
        <Button
          label={revoked ? "Pair again" : "Pair a phone"}
          variant="primary"
          icon="qrcode.viewfinder"
          onPress={() => router.push("/pair")}
        />
      </ScrollView>
    </Screen>
  );
}
