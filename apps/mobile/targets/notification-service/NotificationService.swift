import UserNotifications
import WidgetKit

/// Keeps widgets current from F5 pushes while the app is closed. The alert itself is unchanged.
final class NotificationService: UNNotificationServiceExtension {
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var content: UNNotificationContent?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    self.contentHandler = contentHandler
    content = request.content
    if let f5 = request.content.userInfo["f5"] as? [String: Any],
      let serverId = f5["serverId"] as? String,
      let counts = f5["counts"] as? [String: Any],
      let needsYou = counts["needsYou"] as? Int,
      let running = counts["running"] as? Int,
      F5Shared.updateCounts(serverId: serverId, needsYou: max(0, needsYou), running: max(0, running))
    {
      WidgetCenter.shared.reloadAllTimelines()
    }
    deliver()
  }

  override func serviceExtensionTimeWillExpire() {
    deliver()
  }

  /// Hands the alert to iOS once, whichever finishes first.
  private func deliver() {
    guard let handler = contentHandler, let content else { return }
    contentHandler = nil
    handler(content)
  }
}
