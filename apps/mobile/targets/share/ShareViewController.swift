import ImageIO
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
      self?.model.discard()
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
  /// Photos are downsampled here, so the extension never holds a full-size image in memory.
  nonisolated static let maxPixels = 2048

  @Published var text = ""
  /// Downsampled JPEGs already written to this item's staging folder.
  @Published var images: [URL] = []
  @Published var target: WidgetSnapshot.ShareTarget?
  @Published var loading = true
  @Published var saved = false
  @Published var failed = false
  let snapshot = F5Shared.readSnapshot()
  var finish: () -> Void = {}
  var cancel: () -> Void = {}

  private let id = UUID().uuidString.lowercased()
  private var outbox: URL? {
    F5Shared.container?.appendingPathComponent(F5Shared.outboxDirectory, isDirectory: true)
  }
  /// Hidden until complete: the app skips folders whose names start with a dot.
  private var staging: URL? { outbox?.appendingPathComponent(".staging-" + id, isDirectory: true) }

  var targets: [WidgetSnapshot.ShareTarget] { snapshot?.shareTargets ?? [] }

  func load(_ providers: [NSItemProvider]) async {
    defer { loading = false }
    var parts: [String] = []
    let folder = staging
    if let folder {
      try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }
    for provider in providers {
      if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
        guard images.count < Self.maxImages, let folder else { continue }
        if let image = await Self.downsampledImage(provider, into: folder) { images.append(image) }
      } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
        let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL
      {
        // A shared file arrives as a file URL; its local path means nothing on the host.
        if !url.isFileURL { parts.append(url.absoluteString) }
      } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
        let string = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier)
          as? String
      {
        parts.append(string)
      }
    }
    // Whatever the person typed or picked while this loaded stays.
    let shared = parts.joined(separator: "\n\n")
    if text.isEmpty {
      text = shared
    } else if !shared.isEmpty {
      text = shared + "\n\n" + text
    }
    if target == nil { target = targets.first }
  }

  /// Reads the shared photo from disk and writes at most a `maxPixels` JPEG, off the main actor.
  private nonisolated static func downsampledImage(_ provider: NSItemProvider, into folder: URL)
    async -> URL?
  {
    await withCheckedContinuation { continuation in
      _ = provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
        // The file is deleted once this returns, so the work happens here.
        guard let url, url.isFileURL else {
          continuation.resume(returning: nil)
          return
        }
        continuation.resume(returning: ShareModel.downsample(url, into: folder))
      }
    }
  }

  private nonisolated static func downsample(_ source: URL, into folder: URL) -> URL? {
    guard
      let image = CGImageSourceCreateWithURL(
        source as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary)
    else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: ShareModel.maxPixels,
    ]
    guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(image, 0, options as CFDictionary)
    else { return nil }
    let target = folder.appendingPathComponent("image-\(UUID().uuidString.lowercased()).jpg")
    guard
      let destination = CGImageDestinationCreateWithURL(
        target as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(
      destination, thumbnail, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { return nil }
    try? (target as NSURL).setResourceValue(
      URLFileProtection.completeUntilFirstUserAuthentication, forKey: .fileProtectionKey)
    return target
  }

  func save() {
    guard let outbox, let staging else {
      failed = true
      return
    }
    let manager = FileManager.default
    do {
      try manager.createDirectory(at: staging, withIntermediateDirectories: true)
      let item = ShareItem(
        id: id,
        createdAt: ISO8601DateFormatter().string(from: Date()),
        target: target.map { ShareItem.Target(kind: $0.kind, id: $0.id) },
        text: String(text.prefix(20_000)),
        imagePaths: images.map { id + "/" + $0.lastPathComponent }
      )
      try JSONEncoder().encode(item).write(
        to: staging.appendingPathComponent("item.json"),
        options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
      )
      // The app sees the item only once it is complete.
      try manager.moveItem(at: staging, to: outbox.appendingPathComponent(id, isDirectory: true))
      saved = true
    } catch {
      failed = true
    }
  }

  /// Removes the staged photos when the person cancels.
  func discard() {
    if let staging, !saved { try? FileManager.default.removeItem(at: staging) }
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
            if model.loading {
              ProgressView()
            } else if !model.images.isEmpty {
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
                model.loading || model.snapshot == nil || model.target == nil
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
