/** @type {import('@bacons/apple-targets/app.plugin').ConfigFunction} */
module.exports = (config) => ({
  type: "share",
  name: "F5Share",
  displayName: "F5",
  bundleIdentifier: ".share",
  deploymentTarget: "17.0",
  frameworks: ["SwiftUI", "UniformTypeIdentifiers", "ImageIO"],
  colors: {
    $accent: { light: "#1f5ed9", dark: "#2c6be7" },
  },
  entitlements: {
    "com.apple.security.application-groups":
      config.ios.entitlements["com.apple.security.application-groups"],
  },
});
