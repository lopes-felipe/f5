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
    $accent: { light: "#1f5ed9", dark: "#2c6be7" },
    $widgetBackground: { light: "#fcfdfe", dark: "#131417" },
    f5Foreground: { light: "#16181c", dark: "#edeef0" },
    f5Muted: { light: "#5f636a", dark: "#989ca2" },
    f5Info: { light: "#1f86de", dark: "#49a9ff" },
    f5Success: { light: "#0ea053", dark: "#42c070" },
    f5Warning: { light: "#de9300", dark: "#f2a618" },
    f5Attention: { light: "#8a5fc9", dark: "#b58bf9" },
    f5Destructive: { light: "#cb4f46", dark: "#ea6b60" },
  },
  entitlements: {
    "com.apple.security.application-groups":
      config.ios.entitlements["com.apple.security.application-groups"],
  },
});
