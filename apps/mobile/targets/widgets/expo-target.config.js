/** @type {import('@bacons/apple-targets/app.plugin').ConfigFunction} */
module.exports = (config) => ({
  type: "widget",
  name: "F5Widgets",
  displayName: "F5",
  bundleIdentifier: ".widgets",
  deploymentTarget: "17.0",
  frameworks: ["SwiftUI", "WidgetKit", "ActivityKit"],
  // Graphite + Cobalt and the F5 status colours (light / dark), from src/design/tokens.ts.
  colors: {
    $accent: { color: "#1f5ed9", darkColor: "#2c6be7" },
    $widgetBackground: { color: "#fcfdfe", darkColor: "#131417" },
    f5Foreground: { color: "#16181c", darkColor: "#edeef0" },
    f5Muted: { color: "#5f636a", darkColor: "#989ca2" },
    f5Info: { color: "#1f86de", darkColor: "#49a9ff" },
    f5Success: { color: "#0ea053", darkColor: "#42c070" },
    f5Warning: { color: "#de9300", darkColor: "#f2a618" },
    f5Attention: { color: "#8a5fc9", darkColor: "#b58bf9" },
    f5Destructive: { color: "#cb4f46", darkColor: "#ea6b60" },
  },
  entitlements: {
    "com.apple.security.application-groups":
      config.ios.entitlements["com.apple.security.application-groups"],
  },
});
