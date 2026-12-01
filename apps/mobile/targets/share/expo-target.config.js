/** @type {import('@bacons/apple-targets/app.plugin').ConfigFunction} */
module.exports = (config) => ({
  type: "share",
  name: "F5Share",
  displayName: "F5",
  bundleIdentifier: ".share",
  deploymentTarget: "17.0",
  frameworks: ["SwiftUI", "UniformTypeIdentifiers"],
  colors: {
    $accent: { color: "#1f5ed9", darkColor: "#2c6be7" },
  },
  entitlements: {
    "com.apple.security.application-groups":
      config.ios.entitlements["com.apple.security.application-groups"],
  },
});
