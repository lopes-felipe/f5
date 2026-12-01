import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Collects what was shared, lets the person pick where it goes, and leaves it in the App Group
/// outbox. The app turns it into a draft the next time it opens; nothing is sent from here.
final class ShareViewController: UIViewController {
  private let model = ShareModel()

  override func viewDidLoad() {
    super.viewDidLoad()
    model.finish = { [weak self] in
      self?.extensionContext?.completeRequest(returningItems: nil)
    }
    model.cancel = { [weak self] in
      self?.extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
    }
    let host = UIHostingController(rootView: ShareView(model: model))
    addChild(host)
    host.view.frame = view.bounds
    host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(host.view)
    host.didMove(toParent: self)
    let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
    Task { await model.load(items.flatMap { $0.attachments ?? [] }) }
  }
}

@MainActor
final class ShareModel: ObservableObject {
  static let maxImages = 10

  @Published var text = ""
  @Published var images: [UIImage] = []
  @Published var target: WidgetSnapshot.ShareTarget?
  @Published var saved = false
  @Published var failed = false
  let snapshot = F5Shared.readSnapshot()
  var finish: () -> Void = {}
  var cancel: () -> Void = {}

  var targets: [WidgetSnapshot.ShareTarget] { snapshot?.shareTargets ?? [] }

  func load(_ providers: [NSItemProvider]) async {
    var parts: [String] = []
    for provider in providers {
      if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier),
        images.count < Self.maxImages,
        let image = await loadImage(provider)
      {
        images.append(image)
      } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
        let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL
      {
        parts.append(url.absoluteString)
      } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
        let string = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier)
          as? String
      {
        parts.append(string)
      }
    }
    text = parts.joined(separator: "\n\n")
    target = targets.first
  }

  private func loadImage(_ provider: NSItemProvider) async -> UIImage? {
    guard let item = try? await provider.loadItem(forTypeIdentifier: UTType.image.identifier) else {
      return nil
    }
    if let image = item as? UIImage { return image }
    if let url = item as? URL, let data = try? Data(contentsOf: url) { return UIImage(data: data) }
    if let data = item as? Data { return UIImage(data: data) }
    return nil
  }

  func save() {
    guard let root = F5Shared.container?.appendingPathComponent(F5Shared.outboxDirectory) else {
      failed = true
      return
    }
    let id = UUID().uuidString.lowercased()
    let folder = root.appendingPathComponent(id, isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      var paths: [String] = []
      for (index, image) in images.enumerated() {
        guard let data = image.jpegData(compressionQuality: 0.85) else { continue }
        let name = "image-\(index).jpg"
        try data.write(to: folder.appendingPathComponent(name), options: .completeFileProtectionUntilFirstUserAuthentication)
        paths.append(id + "/" + name)
      }
      let item = ShareItem(
        id: id,
        createdAt: ISO8601DateFormatter().string(from: Date()),
        target: target.map { ShareItem.Target(kind: $0.kind, id: $0.id) },
        text: String(text.prefix(20_000)),
        imagePaths: paths
      )
      try JSONEncoder().encode(item).write(
        to: folder.appendingPathComponent("item.json"),
        options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
      )
      saved = true
    } catch {
      try? FileManager.default.removeItem(at: folder)
      failed = true
    }
  }
}

struct ShareView: View {
  @ObservedObject var model: ShareModel

  var body: some View {
    NavigationStack {
      Form {
        if model.saved {
          Section {
            Label("Saved to F5", systemImage: "checkmark.circle.fill")
              .foregroundStyle(.green)
            Text("Open F5 to review the draft and send it.")
              .foregroundStyle(.secondary)
          }
        } else if model.snapshot == nil {
          Section {
            Text("Open F5 and pair with your host first.")
          }
        } else {
          Section("Send to") {
            Picker("Conversation", selection: $model.target) {
              ForEach(model.targets) { target in
                Text(label(for: target)).tag(Optional(target))
              }
            }
            .pickerStyle(.inline)
            .labelsHidden()
          }
          Section("Message") {
            TextField("Add a note", text: $model.text, axis: .vertical)
              .lineLimit(3...8)
            if !model.images.isEmpty {
              Text(model.images.count == 1 ? "1 photo" : "\(model.images.count) photos")
                .foregroundStyle(.secondary)
            }
          }
          if model.failed {
            Section { Text("F5 couldn't save this. Try again.").foregroundStyle(.red) }
          }
        }
      }
      .navigationTitle("F5")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          if !model.saved { Button("Cancel", action: model.cancel) }
        }
        ToolbarItem(placement: .confirmationAction) {
          if model.saved {
            Button("Done", action: model.finish)
          } else {
            Button("Save", action: model.save)
              .disabled(
                model.snapshot == nil || model.target == nil
                  || (model.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && model.images.isEmpty))
          }
        }
      }
    }
  }

  private func label(for target: WidgetSnapshot.ShareTarget) -> String {
    let title = target.title ?? (target.kind == "project" ? "Project" : "Conversation")
    return target.kind == "project" ? "New conversation in \(title)" : title
  }
}
