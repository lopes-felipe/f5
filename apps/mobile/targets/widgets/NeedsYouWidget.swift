import SwiftUI
import WidgetKit

struct NeedsYouEntry: TimelineEntry {
  let date: Date
  let snapshot: WidgetSnapshot?
}

struct NeedsYouProvider: TimelineProvider {
  func placeholder(in context: Context) -> NeedsYouEntry {
    NeedsYouEntry(date: Date(), snapshot: nil)
  }

  func getSnapshot(in context: Context, completion: @escaping (NeedsYouEntry) -> Void) {
    completion(NeedsYouEntry(date: Date(), snapshot: F5Shared.readSnapshot()))
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<NeedsYouEntry>) -> Void) {
    // The app and the notification service reload timelines when data changes; the refresh
    // keeps "Updated … ago" honest in between.
    let entry = NeedsYouEntry(date: Date(), snapshot: F5Shared.readSnapshot())
    completion(Timeline(entries: [entry], policy: .after(Date().addingTimeInterval(15 * 60))))
  }
}

struct NeedsYouWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "F5NeedsYou", provider: NeedsYouProvider()) { entry in
      NeedsYouView(entry: entry)
        .containerBackground(for: .widget) { Color("$widgetBackground") }
    }
    .configurationDisplayName("Needs you")
    .description("Conversations waiting for an approval, an answer or a review.")
    .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular])
  }
}

struct NeedsYouView: View {
  @Environment(\.widgetFamily) private var family
  let entry: NeedsYouEntry

  private var needsYou: Int { entry.snapshot?.needsYou ?? 0 }
  private var running: Int { entry.snapshot?.running ?? 0 }

  var body: some View {
    switch family {
    case .accessoryCircular:
      ZStack {
        AccessoryWidgetBackground()
        VStack(spacing: 0) {
          Image(systemName: needsYou > 0 ? "hand.raised.fill" : "checkmark")
            .font(.caption2)
          Text("\(needsYou)").font(.title3.weight(.semibold))
        }
      }
      .widgetURL(Links.inbox)
      .accessibilityLabel(needsYou == 1 ? "1 conversation needs you" : "\(needsYou) conversations need you")
    case .accessoryRectangular:
      VStack(alignment: .leading, spacing: 2) {
        Text("F5").font(.headline)
        Text(needsYou == 0 ? "All clear" : needsYou == 1 ? "1 needs you" : "\(needsYou) need you")
        if running > 0 { Text("\(running) running").foregroundStyle(.secondary) }
      }
      .widgetURL(Links.inbox)
    case .systemMedium:
      medium
    default:
      small
    }
  }

  private var small: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Image(systemName: needsYou > 0 ? "hand.raised.fill" : "checkmark.circle.fill")
          .foregroundStyle(needsYou > 0 ? Color("f5Warning") : Color("f5Success"))
        Spacer()
        Text("F5").font(.caption.weight(.semibold)).foregroundStyle(Color("f5Muted"))
      }
      Spacer(minLength: 0)
      Text("\(needsYou)")
        .font(.system(size: 40, weight: .semibold, design: .rounded))
        .foregroundStyle(Color("f5Foreground"))
        .contentTransition(.numericText())
      Text(needsYou == 1 ? "needs you" : needsYou == 0 ? "All clear" : "need you")
        .font(.subheadline.weight(.medium))
        .foregroundStyle(Color("f5Foreground"))
      footer
    }
    .widgetURL(Links.inbox)
  }

  private var medium: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("Needs you").font(.headline).foregroundStyle(Color("f5Foreground"))
        Text("\(needsYou)").font(.headline).foregroundStyle(Color("f5Muted"))
        Spacer()
        if running > 0 {
          Label("\(running)", systemImage: "circle.dotted")
            .font(.caption.weight(.medium))
            .foregroundStyle(Color("f5Info"))
        }
      }
      if let snapshot = entry.snapshot, !snapshot.threads.isEmpty {
        ForEach(snapshot.threads.prefix(3)) { thread in
          Link(destination: Links.thread(serverId: snapshot.serverId, threadId: thread.id)) {
            ThreadLine(thread: thread)
          }
        }
      } else {
        Spacer(minLength: 0)
        // A push can raise the count before the app refreshes the list.
        Text(
          entry.snapshot == nil
            ? "Open F5 to pair with your host."
            : needsYou > 0 ? "Open F5 to see what needs you." : "Nothing needs you right now."
        )
          .font(.subheadline)
          .foregroundStyle(Color("f5Muted"))
      }
      Spacer(minLength: 0)
      footer
    }
    .widgetURL(Links.inbox)
  }

  @ViewBuilder private var footer: some View {
    if let updated = entry.snapshot?.updatedDate {
      Text("Updated \(updated, style: .relative) ago")
        .font(.caption2)
        .foregroundStyle(Color("f5Muted"))
    }
  }
}

private struct ThreadLine: View {
  let thread: WidgetSnapshot.Thread

  var body: some View {
    let style = ThreadStyle(state: thread.state)
    HStack(spacing: 8) {
      Image(systemName: style.symbol)
        .font(.caption)
        .foregroundStyle(style.color)
        .frame(width: 16)
      VStack(alignment: .leading, spacing: 0) {
        // Titles are shared only while notification previews are on.
        Text(thread.title ?? style.label)
          .font(.subheadline.weight(.medium))
          .foregroundStyle(Color("f5Foreground"))
          .lineLimit(1)
        if let project = thread.projectName {
          Text(project).font(.caption2).foregroundStyle(Color("f5Muted")).lineLimit(1)
        }
      }
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(style.label): \(thread.title ?? "Conversation")")
  }
}
