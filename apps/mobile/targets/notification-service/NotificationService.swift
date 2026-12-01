import UserNotifications
import WidgetKit

/// Keeps widgets current from F5 pushes while the app is closed. The alert itself is unchanged.
final class NotificationService: UNNotificationServiceExtension {
  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    if let f5 = request.content.userInfo["f5"] as? [String: Any],
      let counts = f5["counts"] as? [String: Any],
      let needsYou = counts["needsYou"] as? Int,
      let running = counts["running"] as? Int
    {
      F5Shared.updateCounts(needsYou: max(0, needsYou), running: max(0, running))
      WidgetCenter.shared.reloadAllTimelines()
    }
    contentHandler(request.content)
  }

  override func serviceExtensionTimeWillExpire() {}
}
