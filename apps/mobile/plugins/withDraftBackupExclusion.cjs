const { withAppDelegate } = require("expo/config-plugins");

module.exports = (config) =>
  withAppDelegate(config, (config) => {
    const anchor = "    let delegate = ReactNativeDelegate()";
    const marker = "    // Exclude F5 reply drafts from device backups.";
    const delegate = config.modResults;
    if (delegate.contents.includes(marker)) return config;
    if (delegate.language !== "swift" || !delegate.contents.includes(anchor))
      throw new Error("Could not install F5's draft backup exclusion in AppDelegate.");
    delegate.contents = delegate.contents.replace(
      anchor,
      [
        marker,
        "    do {",
        "      let manager = FileManager.default",
        "      var drafts = try manager.url(for: .documentDirectory, in: .userDomainMask,",
        "                                   appropriateFor: nil, create: true)",
        '        .appendingPathComponent("f5-replies", isDirectory: true)',
        "      try manager.createDirectory(at: drafts, withIntermediateDirectories: true)",
        "      var values = URLResourceValues()",
        "      values.isExcludedFromBackup = true",
        "      try drafts.setResourceValues(values)",
        '      try Data().write(to: drafts.appendingPathComponent(".backup-excluded"), options: .atomic)',
        "    } catch {",
        '      NSLog("F5 could not mark the draft directory as excluded from backup.")',
        "    }",
        "",
        anchor,
      ].join("\n"),
    );
    if (!delegate.contents.includes("import Foundation"))
      delegate.contents = "import Foundation\n" + delegate.contents;
    return config;
  });
