import ActivityKit
import Foundation
import WidgetKit

/// Must match `F5ActivityAttributes` in targets/_shared: ActivityKit pairs them by name.
struct F5ActivityAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    var state: String
    var startedAt: Double
    var toolCount: Int
    var summary: String?
  }

  var serverId: String
  var threadId: String
  var title: String
}

/// App Group storage shared with the widgets, notification service and share extensions.
enum F5AppGroup {
  static var identifier: String { "group." + (Bundle.main.bundleIdentifier ?? "") }
  static var container: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier)
  }

  static func writeSnapshot(_ json: String) {
    guard let url = container?.appendingPathComponent("widget-snapshot.json") else { return }
    try? Data(json.utf8).write(
      to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    WidgetCenter.shared.reloadAllTimelines()
  }

  /// Outbox items with image paths made absolute, as a JSON array. Items older than a day go.
  static func readShareOutbox(now: Date = Date()) -> String {
    guard let root = container?.appendingPathComponent("ShareOutbox", isDirectory: true),
      let folders = try? FileManager.default.contentsOfDirectory(
        at: root, includingPropertiesForKeys: [.creationDateKey])
    else { return "[]" }
    var items: [[String: Any]] = []
    for folder in folders {
      let file = folder.appendingPathComponent("item.json")
      guard let data = try? Data(contentsOf: file),
        var item = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      else {
        try? FileManager.default.removeItem(at: folder)
        continue
      }
      let created = (try? folder.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? now
      if now.timeIntervalSince(created) > 24 * 60 * 60 {
        try? FileManager.default.removeItem(at: folder)
        continue
      }
      let paths = (item["imagePaths"] as? [String]) ?? []
      item["imagePaths"] = paths.compactMap { path -> String? in
        let url = root.appendingPathComponent(path)
        // Only files inside this item's own folder.
        guard url.standardizedFileURL.path.hasPrefix(folder.standardizedFileURL.path + "/") else {
          return nil
        }
        return url.absoluteString
      }
      items.append(item)
    }
    guard let json = try? JSONSerialization.data(withJSONObject: items) else { return "[]" }
    return String(decoding: json, as: UTF8.self)
  }

  static func reloadWidgets() {
    WidgetCenter.shared.reloadAllTimelines()
  }

  static func removeShareItem(_ id: String) {
    guard !id.contains("/"), !id.contains(".."),
      let folder = container?.appendingPathComponent("ShareOutbox/" + id, isDirectory: true)
    else { return }
    try? FileManager.default.removeItem(at: folder)
  }
}

/// Whether this phone allows Live Activities for F5; readable from any thread.
enum ActivityAuthorizationInfoReader {
  static var enabled: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }
}

/// Starts, updates and ends Live Activities, and reports the push tokens the host updates them with.
@MainActor
final class F5ActivityController {
  var onPushToStartToken: (String) -> Void = { _ in }
  var onActivityToken: (_ activityId: String, _ threadId: String, _ token: String) -> Void = {
    _, _, _ in
  }
  var onActivityEnded: (_ activityId: String, _ threadId: String) -> Void = { _, _ in }
  private var observers: [Task<Void, Never>] = []
  private var observed = Set<String>()

  var enabled: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

  func startObserving() {
    guard observers.isEmpty else { return }
    if #available(iOS 17.2, *) {
      observers.append(
        Task { [weak self] in
          for await token in Activity<F5ActivityAttributes>.pushToStartTokenUpdates {
            self?.onPushToStartToken(Self.hex(token))
          }
        })
    }
    observers.append(
      Task { [weak self] in
        for await activity in Activity<F5ActivityAttributes>.activityUpdates {
          self?.observe(activity)
        }
      })
    for activity in Activity<F5ActivityAttributes>.activities { observe(activity) }
  }

  func stopObserving() {
    for task in observers { task.cancel() }
    observers.removeAll()
    observed.removeAll()
  }

  private func observe(_ activity: Activity<F5ActivityAttributes>) {
    guard observed.insert(activity.id).inserted else { return }
    let threadId = activity.attributes.threadId
    observers.append(
      Task { [weak self] in
        for await token in activity.pushTokenUpdates {
          self?.onActivityToken(activity.id, threadId, Self.hex(token))
        }
      })
    observers.append(
      Task { [weak self] in
        for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
          self?.onActivityEnded(activity.id, threadId)
          break
        }
      })
  }

  func start(serverId: String, threadId: String, title: String, state: F5ActivityAttributes.ContentState)
    throws -> String
  {
    if let existing = Activity<F5ActivityAttributes>.activities.first(where: {
      $0.attributes.threadId == threadId && $0.activityState == .active
    }) {
      return existing.id
    }
    let activity = try Activity.request(
      attributes: F5ActivityAttributes(serverId: serverId, threadId: threadId, title: title),
      content: ActivityContent(state: state, staleDate: Date().addingTimeInterval(30 * 60)),
      pushType: .token
    )
    observe(activity)
    return activity.id
  }

  func update(activityId: String, state: F5ActivityAttributes.ContentState) async {
    guard let activity = Self.find(activityId) else { return }
    await activity.update(ActivityContent(state: state, staleDate: Date().addingTimeInterval(30 * 60)))
  }

  func end(activityId: String, state: F5ActivityAttributes.ContentState?, dismissAfter seconds: Double)
    async
  {
    guard let activity = Self.find(activityId) else { return }
    let content = state.map { ActivityContent(state: $0, staleDate: nil) }
    await activity.end(content, dismissalPolicy: .after(Date().addingTimeInterval(seconds)))
  }

  func active() -> [[String: String]] {
    Activity<F5ActivityAttributes>.activities
      .filter { $0.activityState == .active }
      .map { ["activityId": $0.id, "threadId": $0.attributes.threadId] }
  }

  private static func find(_ id: String) -> Activity<F5ActivityAttributes>? {
    Activity<F5ActivityAttributes>.activities.first { $0.id == id }
  }

  private static func hex(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
  }
}
