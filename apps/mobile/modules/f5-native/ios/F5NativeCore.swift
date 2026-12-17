import ActivityKit
import Foundation
import WidgetKit

/// Must match `F5ActivityAttributes` in targets/_shared/F5Shared.swift field for field: ActivityKit
/// pairs the app's and the widget's copies by name, and the module can't share the extension's
/// source. `title` is always generic; the conversation title travels only in `summary`.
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

  /// Shared items older than this are dropped unread.
  static let outboxLifetime: TimeInterval = 24 * 60 * 60
  /// A staging folder the share extension never finished.
  static let stagingLifetime: TimeInterval = 60 * 60
  /// An item folder without a readable item.json, from before staging existed.
  static let damagedLifetime: TimeInterval = 10 * 60

  static func writeSnapshot(_ json: String) {
    guard let url = container?.appendingPathComponent("widget-snapshot.json") else { return }
    try? Data(json.utf8).write(
      to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    WidgetCenter.shared.reloadAllTimelines()
  }

  /// Outbox items with image paths made absolute, as a JSON array. The share extension writes
  /// into a hidden staging folder and renames it when complete, so only finished items are read.
  static func readShareOutbox(now: Date = Date()) -> String {
    let manager = FileManager.default
    guard let root = container?.appendingPathComponent("ShareOutbox", isDirectory: true),
      let folders = try? manager.contentsOfDirectory(
        at: root, includingPropertiesForKeys: [.creationDateKey])
    else { return "[]" }
    var items: [[String: Any]] = []
    for folder in folders {
      let created = (try? folder.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? now
      let age = now.timeIntervalSince(created)
      if folder.lastPathComponent.hasPrefix(".") {
        if age > stagingLifetime { try? manager.removeItem(at: folder) }
        continue
      }
      if age > outboxLifetime || UUID(uuidString: folder.lastPathComponent) == nil {
        try? manager.removeItem(at: folder)
        continue
      }
      guard let data = try? Data(contentsOf: folder.appendingPathComponent("item.json")),
        var item = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      else {
        if age > damagedLifetime { try? manager.removeItem(at: folder) }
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

  /// Removes one shared item. Item ids are UUIDs; anything else is ignored.
  static func removeShareItem(_ id: String) {
    guard UUID(uuidString: id) != nil,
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
  private var isObserving = false
  private var streams: [Task<Void, Never>] = []
  /// Token and state observers per activity, cancelled when it ends.
  private var perActivity: [String: [Task<Void, Never>]] = [:]

  var enabled: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

  func startObserving() {
    guard !isObserving else { return }
    isObserving = true
    if #available(iOS 17.2, *) {
      streams.append(
        Task { [weak self] in
          for await token in Activity<F5ActivityAttributes>.pushToStartTokenUpdates {
            self?.onPushToStartToken(Self.hex(token))
          }
        })
    }
    streams.append(
      Task { [weak self] in
        for await activity in Activity<F5ActivityAttributes>.activityUpdates {
          self?.observe(activity)
        }
      })
    for activity in Activity<F5ActivityAttributes>.activities { observe(activity) }
  }

  func stopObserving() {
    isObserving = false
    for task in streams { task.cancel() }
    streams.removeAll()
    for tasks in perActivity.values {
      for task in tasks { task.cancel() }
    }
    perActivity.removeAll()
  }

  private func observe(_ activity: Activity<F5ActivityAttributes>) {
    let id = activity.id
    guard perActivity[id] == nil else { return }
    let threadId = activity.attributes.threadId
    perActivity[id] = [
      Task { [weak self] in
        for await token in activity.pushTokenUpdates {
          self?.onActivityToken(id, threadId, Self.hex(token))
        }
      },
      Task { [weak self] in
        for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
          self?.onActivityEnded(id, threadId)
          self?.forget(id)
          break
        }
      },
    ]
  }

  private func forget(_ id: String) {
    guard let tasks = perActivity.removeValue(forKey: id) else { return }
    for task in tasks { task.cancel() }
  }

  func start(serverId: String, threadId: String, title: String, state: F5ActivityAttributes.ContentState)
    throws -> String
  {
    if let existing = Activity<F5ActivityAttributes>.activities.first(where: {
      $0.attributes.serverId == serverId && $0.attributes.threadId == threadId
        && $0.activityState == .active
    }) {
      observe(existing)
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
    let policy: ActivityUIDismissalPolicy =
      seconds <= 0 ? .immediate : .after(Date().addingTimeInterval(seconds))
    await activity.end(content, dismissalPolicy: policy)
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
