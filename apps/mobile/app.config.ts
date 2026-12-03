import type { ExpoConfig } from "expo/config";
import { APP_BUNDLE_ID } from "../../packages/shared/src/appIdentity.ts";
import { version } from "./package.json";

const development = process.env.F5_MOBILE_VARIANT === "development";
const push = process.env.F5_IOS_PERSONAL_TEAM !== "1";
const bundleIdentifier =
  process.env.F5_IOS_BUNDLE_ID ?? APP_BUNDLE_ID + ".mobile" + (development ? ".dev" : "");
// Widgets, Live Activities, the notification service and the share extension need an App Group,
// which personal teams can't sign, so they ship only with push.
const extensions = push;
const appGroup = "group." + bundleIdentifier;

const config: ExpoConfig = {
  name: development ? "F5 Dev" : "F5",
  slug: "f5-mobile",
  scheme: development ? ["f5-dev", "f5"] : "f5",
  version,
  orientation: "portrait",
  icon: "../../assets/icon.png",
  userInterfaceStyle: "automatic",
  ios: {
    bundleIdentifier,
    ...(process.env.F5_IOS_TEAM_ID ? { appleTeamId: process.env.F5_IOS_TEAM_ID } : {}),
    supportsTablet: false,
    buildNumber: process.env.F5_IOS_BUILD_NUMBER ?? "1",
    ...(push
      ? {
          entitlements: {
            "aps-environment": development ? "development" : "production",
            // Approvals and questions break through Focus; personal teams can't sign this.
            "com.apple.developer.usernotifications.time-sensitive": true,
            ...(extensions && { "com.apple.security.application-groups": [appGroup] }),
          },
        }
      : {}),
    infoPlist: {
      ITSAppUsesNonExemptEncryption: false,
      ...(extensions && { NSSupportsLiveActivities: true }),
      NSLocalNetworkUsageDescription: "Connect to your F5 host over Tailscale.",
      NSAppTransportSecurity: {
        NSAllowsLocalNetworking: true,
        NSExceptionDomains: {
          "ts.net": { NSIncludesSubdomains: true, NSExceptionAllowsInsecureHTTPLoads: true },
          "100.64.0.0/10": { NSExceptionAllowsInsecureHTTPLoads: true },
          "fd7a:115c:a1e0::/48": { NSExceptionAllowsInsecureHTTPLoads: true },
        },
      },
    },
  },
  plugins: [
    "expo-router",
    "expo-secure-store",
    [
      "expo-camera",
      {
        cameraPermission: "Scan an F5 pairing code or take a photo to attach to a reply.",
        recordAudioAndroid: false,
      },
    ],
    [
      "expo-image-picker",
      {
        cameraPermission: "Scan an F5 pairing code or take a photo to attach to a reply.",
        photosPermission: "Choose a photo to attach to an F5 reply.",
        microphonePermission: false,
      },
    ],
    ["expo-build-properties", { ios: { deploymentTarget: "17.0" } }],
    [
      "expo-font",
      {
        // Registered by PostScript name: JetBrainsMono-Regular, JetBrainsMono-Medium.
        fonts: [
          "node_modules/@expo-google-fonts/jetbrains-mono/400Regular/JetBrainsMono_400Regular.ttf",
          "node_modules/@expo-google-fonts/jetbrains-mono/500Medium/JetBrainsMono_500Medium.ttf",
        ],
      },
    ],
    [
      "expo-local-authentication",
      { faceIDPermission: "Unlock F5 and confirm approvals with Face ID." },
    ],
    ...(push ? ["expo-notifications"] : []),
    "./plugins/withPushEntitlement.cjs",
    "./plugins/withDraftBackupExclusion.cjs",
    // Sources in targets/: widgets + Live Activity, notification service, share extension.
    ...(extensions ? ["@bacons/apple-targets"] : []),
  ],
  extra: { push, pushEnvironment: development ? "sandbox" : "production" },
};

export default config;
