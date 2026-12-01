import Foundation
#if canImport(ActivityKit)
import ActivityKit
#endif

/// Data the app shares with its extensions through the App Group container.
enum F5Shared {
  /// `group.<app bundle id>`. Extensions run as `<app bundle id>.<suffix>`.
  static var appGroup: String {
    let identifier = Bundle.main.bundleIdentifier ?? ""
    let isExtension = Bundle.main.bundleURL.pathExtension == "appex"
    let app = isExtension
      ? identifier.split(separator: ".").dropLast().joined(separator: ".")
      : identifier
    return "group." + app
  }

  static let snapshotFile = "widget-snapshot.json"
  static let outboxDirectory = "ShareOutbox"
  static let urlScheme = "f5"

  static var container: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)
  }

  static func readSnapshot() -> WidgetSnapshot? {
    guard let url = container?.appendingPathComponent(snapshotFile),
      let data = try? Data(contentsOf: url)
    else { return nil }
    return try? JSONDecoder().decode(WidgetSnapshot.self, from: data)
  }

  static func writeSnapshot(_ snapshot: WidgetSnapshot) {
    guard let url = container?.appendingPathComponent(snapshotFile),
      let data = try? JSONEncoder().encode(snapshot)
    else { return }
    try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  /// Counts from a push, so widgets stay current while the app is closed.
  static func updateCounts(needsYou: Int, running: Int, at date: Date = Date()) {
    guard var snapshot = readSnapshot() else { return }
    snapshot.needsYou = needsYou
    snapshot.running = running
    snapshot.updatedAt = ISO8601DateFormatter().string(from: date)
    writeSnapshot(snapshot)
  }
}

/// Mirrors `WidgetSnapshot` in `src/native/f5Native.ts`.
struct WidgetSnapshot: Codable {
  struct Thread: Codable, Identifiable, Hashable {
    let id: String
    let title: String?
    let state: String
    let projectName: String?
  }

  struct ShareTarget: Codable, Identifiable, Hashable {
    let kind: String
    let id: String
    let title: String?
  }

  var updatedAt: String
  let serverId: String
  var needsYou: Int
  var running: Int
  let threads: [Thread]
  let shareTargets: [ShareTarget]

  var updatedDate: Date? { parseISODate(updatedAt) }
}

/// JavaScript writes fractional seconds; Swift writes whole seconds.
func parseISODate(_ string: String) -> Date? {
  let fractional = ISO8601DateFormatter()
  fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return fractional.date(from: string) ?? ISO8601DateFormatter().date(from: string)
}

/// One shared item waiting in the outbox for the app to turn into a draft.
struct ShareItem: Codable {
  struct Target: Codable {
    let kind: String
    let id: String
  }

  let id: String
  let createdAt: String
  let target: Target?
  let text: String
  let imagePaths: [String]
}

#if canImport(ActivityKit)
/// Must match `F5ActivityAttributes` in the F5Native module: ActivityKit pairs them by name.
struct F5ActivityAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    /// working, approval, input, completed or failed.
    var state: String
    /// Unix seconds.
    var startedAt: Double
    var toolCount: Int
    var summary: String?
  }

  var serverId: String
  var threadId: String
  var title: String
}
#endif
