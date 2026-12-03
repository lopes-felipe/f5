import SwiftUI

/// Thread states as the app's Inbox shows them: glyph, colour and label.
struct ThreadStyle {
  let symbol: String
  let color: Color
  let label: String

  init(state: String) {
    switch state {
    case "approval":
      self.init(symbol: "hand.raised.fill", color: Color("f5Warning"), label: "Approval")
    case "input":
      self.init(symbol: "questionmark.bubble.fill", color: Color("f5Attention"), label: "Answer")
    case "plan":
      self.init(symbol: "doc.text.fill", color: Color("f5Warning"), label: "Plan ready")
    case "failed":
      self.init(symbol: "xmark.octagon.fill", color: Color("f5Destructive"), label: "Failed")
    case "working":
      self.init(symbol: "circle.dotted", color: Color("f5Info"), label: "Working")
    case "completed":
      self.init(symbol: "checkmark.circle.fill", color: Color("f5Success"), label: "Completed")
    default:
      self.init(symbol: "circle", color: Color("f5Muted"), label: "Idle")
    }
  }

  private init(symbol: String, color: Color, label: String) {
    self.symbol = symbol
    self.color = color
    self.label = label
  }
}

enum Links {
  static let inbox = URL(string: "\(F5Shared.urlScheme)://inbox")!

  static func thread(serverId: String, threadId: String) -> URL {
    var components = URLComponents()
    components.scheme = F5Shared.urlScheme
    components.host = "thread"
    components.path = "/" + serverId + "/" + threadId
    return components.url ?? inbox
  }
}
