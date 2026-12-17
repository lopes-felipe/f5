import ExpoModulesCore

/// The state a Live Activity shows, as JavaScript sends it.
struct ActivityStateRecord: Record {
  @Field var state: String = "working"
  @Field var startedAt: Double = 0
  @Field var toolCount: Int = 0
  @Field var summary: String?

  var content: F5ActivityAttributes.ContentState {
    .init(state: state, startedAt: startedAt, toolCount: toolCount, summary: summary)
  }
}

/// JavaScript bindings for `src/native/f5Native.ts`. The work lives in F5NativeCore.swift.
public final class F5NativeModule: Module {
  @MainActor private lazy var activities: F5ActivityController = {
    let controller = F5ActivityController()
    controller.onPushToStartToken = { [weak self] token in
      self?.sendEvent("onPushToStartToken", ["token": token])
    }
    controller.onActivityToken = { [weak self] activityId, threadId, token in
      self?.sendEvent(
        "onActivityToken", ["activityId": activityId, "threadId": threadId, "token": token])
    }
    controller.onActivityEnded = { [weak self] activityId, threadId in
      self?.sendEvent("onActivityEnded", ["activityId": activityId, "threadId": threadId])
    }
    return controller
  }()

  public func definition() -> ModuleDefinition {
    Name("F5Native")

    Events("onPushToStartToken", "onActivityToken", "onActivityEnded")

    OnStartObserving {
      Task { @MainActor in self.activities.startObserving() }
    }

    OnStopObserving {
      Task { @MainActor in self.activities.stopObserving() }
    }

    Function("areActivitiesEnabled") { () -> Bool in
      ActivityAuthorizationInfoReader.enabled
    }

    AsyncFunction("startActivity") {
      (serverId: String, threadId: String, title: String, state: ActivityStateRecord) async throws
        -> String in
      try await MainActor.run {
        try self.activities.start(
          serverId: serverId, threadId: threadId, title: title, state: state.content)
      }
    }

    AsyncFunction("updateActivity") { (activityId: String, state: ActivityStateRecord) async in
      await self.activities.update(activityId: activityId, state: state.content)
    }

    AsyncFunction("endActivity") {
      (activityId: String, state: ActivityStateRecord?, dismissAfterSeconds: Double) async in
      await self.activities.end(
        activityId: activityId, state: state?.content, dismissAfter: dismissAfterSeconds)
    }

    AsyncFunction("activeActivities") { () async -> [[String: String]] in
      await MainActor.run { self.activities.active() }
    }

    Function("writeAppGroupSnapshot") { (json: String) in
      F5AppGroup.writeSnapshot(json)
    }

    Function("reloadWidgets") {
      F5AppGroup.reloadWidgets()
    }

    Function("readShareOutbox") { () -> String in
      F5AppGroup.readShareOutbox()
    }

    Function("removeShareItem") { (id: String) in
      F5AppGroup.removeShareItem(id)
    }
  }
}
