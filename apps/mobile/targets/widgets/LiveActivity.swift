import ActivityKit
import SwiftUI
import WidgetKit

/// A followed conversation on the Lock Screen and in the Dynamic Island. The conversation title
/// shows only as the state's `summary`, which the app and host send while previews are on.
struct F5LiveActivityWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: F5ActivityAttributes.self) { context in
      LockScreenActivity(context: context)
        .activityBackgroundTint(Color("$widgetBackground"))
        .widgetURL(Links.thread(serverId: context.attributes.serverId, threadId: context.attributes.threadId))
    } dynamicIsland: { context in
      let style = ThreadStyle(state: context.state.state)
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          Label(style.label, systemImage: style.symbol)
            .font(.caption.weight(.semibold))
            .foregroundStyle(style.color)
        }
        DynamicIslandExpandedRegion(.trailing) {
          Elapsed(state: context.state)
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
        }
        DynamicIslandExpandedRegion(.bottom) {
          Text(context.state.summary ?? "Conversation")
            .font(.subheadline)
            .lineLimit(2)
        }
      } compactLeading: {
        Image(systemName: style.symbol).foregroundStyle(style.color)
      } compactTrailing: {
        Elapsed(state: context.state)
          .font(.caption2.monospacedDigit())
          .lineLimit(1)
          .minimumScaleFactor(0.7)
          .multilineTextAlignment(.trailing)
          .frame(maxWidth: 48, alignment: .trailing)
      } minimal: {
        Image(systemName: style.symbol).foregroundStyle(style.color)
      }
      .widgetURL(Links.thread(serverId: context.attributes.serverId, threadId: context.attributes.threadId))
    }
  }
}

private struct LockScreenActivity: View {
  let context: ActivityViewContext<F5ActivityAttributes>

  var body: some View {
    let style = ThreadStyle(state: context.state.state)
    HStack(alignment: .center, spacing: 12) {
      Image(systemName: style.symbol)
        .font(.title3)
        .foregroundStyle(style.color)
        .frame(width: 28)
      VStack(alignment: .leading, spacing: 2) {
        Text(context.state.summary ?? "Conversation")
          .font(.headline)
          .foregroundStyle(Color("f5Foreground"))
          .lineLimit(1)
        HStack(spacing: 6) {
          Text(style.label)
          if context.state.toolCount > 0 {
            Text(context.state.toolCount == 1 ? "· 1 tool" : "· \(context.state.toolCount) tools")
          }
        }
        .font(.subheadline)
        .foregroundStyle(Color("f5Muted"))
      }
      Spacer()
      Elapsed(state: context.state)
        .font(.subheadline.monospacedDigit())
        .foregroundStyle(Color("f5Muted"))
    }
    .padding(16)
    .accessibilityElement(children: .combine)
  }
}

/// Time since the turn started: counting while it works, "since" while it waits on you, and
/// nothing once it ended, so a finished activity doesn't keep ticking.
private struct Elapsed: View {
  let state: F5ActivityAttributes.ContentState

  var body: some View {
    let start = Date(timeIntervalSince1970: state.startedAt)
    switch state.state {
    case "working":
      Text(timerInterval: start...Date.distantFuture, countsDown: false)
    case "approval", "input":
      Text(start, style: .relative)
    default:
      EmptyView()
    }
  }
}
