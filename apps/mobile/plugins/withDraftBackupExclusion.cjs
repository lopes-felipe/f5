const { withAppDelegate } = require("expo/config-plugins");

// Reply drafts, the offline cache and crash reports stay on this phone: no backups, and files closed while the
// phone is locked can't be read until it's unlocked again.
const PROTECTED_DIRECTORIES = ["f5-replies", "f5-cache", "f5-app"];

module.exports = (config) =>
  withAppDelegate(config, (config) => {
    const anchor = "    let delegate = ReactNativeDelegate()";
    const marker = "    // Exclude F5 reply drafts and cache from device backups.";
    const delegate = config.modResults;
    if (delegate.contents.includes(marker)) return config;
    if (delegate.language !== "swift" || !delegate.contents.includes(anchor))
      throw new Error("Could not install F5's draft backup exclusion in AppDelegate.");
    delegate.contents = delegate.contents.replace(
      anchor,
      [
        marker,
        "    let manager = FileManager.default",
        `    for name in [${PROTECTED_DIRECTORIES.map((name) => JSON.stringify(name)).join(", ")}] {`,
        "      do {",
        "        var directory = try manager.url(for: .documentDirectory, in: .userDomainMask,",
        "                                        appropriateFor: nil, create: true)",
        "          .appendingPathComponent(name, isDirectory: true)",
        // Unless-open rather than complete: a notification reply handled while the phone is
        // locked still has to save its draft and visit marks.
        "        let protection = [FileAttributeKey.protectionKey: FileProtectionType.completeUnlessOpen]",
        "        try manager.createDirectory(at: directory, withIntermediateDirectories: true,",
        "                                    attributes: protection)",
        "        try manager.setAttributes(protection, ofItemAtPath: directory.path)",
        "        var values = URLResourceValues()",
        "        values.isExcludedFromBackup = true",
        "        try directory.setResourceValues(values)",
        '        try Data().write(to: directory.appendingPathComponent(".backup-excluded"),',
        "                         options: [.atomic, .completeFileProtectionUnlessOpen])",
        "      } catch {",
        '        NSLog("F5 could not protect the %@ directory.", name)',
        "      }",
        "    }",
        "",
        anchor,
      ].join("\n"),
    );
    if (!delegate.contents.includes("import Foundation"))
      delegate.contents = "import Foundation\n" + delegate.contents;
    return config;
  });
