import {
  ProjectId,
  ThreadId,
  type OrchestrationReadModel,
  type ServerSettings,
} from "@t3tools/contracts";
import { it, assert } from "@effect/vitest";
import { Clock, Effect, Fiber, Layer, Option, Scope, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vitest";

import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../../orchestration/Services/OrchestrationEngine.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBindingWithMetadata,
  type ProviderSessionDirectoryShape,
} from "../Services/ProviderSessionDirectory.ts";
import { ProviderService, type ProviderServiceShape } from "../Services/ProviderService.ts";
import { ProviderSessionReaper } from "../Services/ProviderSessionReaper.ts";
import { makeProviderSessionReaperLive } from "./ProviderSessionReaper.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  COARSE_RESOURCE_INTERVAL_MS,
  ResourceMonitor,
  type CoarseResourceUsage,
} from "../../resources/ResourceMonitor.ts";
import {
  ThreadBackgroundWork,
  type ThreadBackgroundWorkShape,
} from "../../orchestration/Services/ThreadBackgroundWork.ts";

const makeReadModel = (threadSessionActiveTurnId: string | null = null): OrchestrationReadModel =>
  ({
    snapshotSequence: 1,
    projects: [],
    threads: [
      {
        id: ThreadId.makeUnsafe("thread-idle"),
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "Thread",
        model: "gpt-5-codex",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        latestTurn: null,
        archivedAt: null,
        createdAt: "1970-01-01T00:00:00.000Z",
        lastInteractionAt: "1970-01-01T00:00:00.000Z",
        updatedAt: "1970-01-01T00:00:00.000Z",
        deletedAt: null,
        estimatedContextTokens: null,
        modelContextWindowTokens: null,
        messages: [],
        proposedPlans: [],
        tasks: [],
        tasksTurnId: null,
        tasksUpdatedAt: null,
        compaction: null,
        sessionNotes: null,
        threadReferences: [],
        activities: [],
        checkpoints: [],
        session: {
          threadId: ThreadId.makeUnsafe("thread-idle"),
          status: threadSessionActiveTurnId ? "running" : "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: threadSessionActiveTurnId,
          lastError: null,
          updatedAt: "1970-01-01T00:00:00.000Z",
        },
      },
    ],
    planningWorkflows: [],
    codeReviewWorkflows: [],
    updatedAt: "1970-01-01T00:00:00.000Z",
  }) as unknown as OrchestrationReadModel;

const idleBinding: ProviderRuntimeBindingWithMetadata = {
  threadId: ThreadId.makeUnsafe("thread-idle"),
  projectId: null,
  provider: "codex",
  runtimeMode: "full-access",
  status: "running",
  lastSeenAt: "1970-01-01T00:00:00.000Z",
  resumeCursor: null,
  runtimePayload: null,
};

function makeLayer(input: {
  readonly readModel: OrchestrationReadModel;
  readonly stopSession: ProviderServiceShape["stopSession"];
  readonly listedBindings?: ReadonlyArray<ProviderRuntimeBindingWithMetadata>;
  readonly currentBinding?: Option.Option<ProviderRuntimeBindingWithMetadata>;
  readonly stopTimeoutMs?: number;
  readonly inactivityThresholdMs?: number;
  readonly protectedThreadIds?: ReadonlySet<ThreadId>;
  readonly hasFreshProtectingWork?: boolean;
  readonly performanceSettings?: Partial<ServerSettings>;
  readonly sample?: () => CoarseResourceUsage | null;
}) {
  const listedBindings = input.listedBindings ?? [idleBinding];
  const findBinding = (id: ThreadId) =>
    input.currentBinding ??
    Option.fromNullishOr(listedBindings.find((binding) => binding.threadId === id));
  const directory: ProviderSessionDirectoryShape = {
    removePendingImport: () => Effect.succeed(false),
    upsert: () => Effect.void,
    getProvider: () => Effect.succeed("codex"),
    getBinding: (id) => Effect.succeed(findBinding(id)),
    listThreadIds: () => Effect.succeed([ThreadId.makeUnsafe("thread-idle")]),
    listBindings: () => Effect.succeed(listedBindings),
    updateMcpStateIfCurrent: () => Effect.succeed(true),
    updateHistoryReconciliationIfCurrent: () => Effect.succeed(true),
    updateTerminalLifecycleIfCurrent: () => Effect.succeed(true),
    listBindingsByProject: () => Effect.succeed([]),
  };
  const engine: OrchestrationEngineShape = {
    getReadModel: () => Effect.succeed(input.readModel),
    readEvents: () => Stream.empty,
    dispatch: () => Effect.succeed({ sequence: 1 }),
    acquireMaintenanceLock: () => Scope.make("sequential"),
    streamDomainEvents: Stream.empty,
  };
  const provider = {
    stopSessionIf: ((threadId, check) => {
      const currentBinding = findBinding(threadId);
      return Option.isNone(currentBinding)
        ? Effect.succeed(false)
        : check(currentBinding.value).pipe(
            Effect.flatMap((passed) =>
              passed
                ? input
                    .stopSession({ threadId: currentBinding.value.threadId })
                    .pipe(Effect.as(true))
                : Effect.succeed(false),
            ),
          );
    }) satisfies ProviderServiceShape["stopSessionIf"],
  } as unknown as ProviderServiceShape;
  const backgroundWork: ThreadBackgroundWorkShape = {
    lifecycleChanges: Stream.empty,
    terminalApplied: () => Effect.void,
    readWorkflowWork: () => Effect.succeed({ launches: [], continuations: [] }),
    getOwnedEntries: () => Effect.succeed([]),
    recordProviderEvent: () => Effect.void,
    getSnapshot: Effect.succeed({ entries: [], generatedAt: "1970-01-01T00:00:00.000Z" }),
    getThreadSnapshot: () =>
      Effect.succeed({ entries: [], generatedAt: "1970-01-01T00:00:00.000Z" }),
    dismiss: () => Effect.succeed({ dismissedCount: 0 }),
    expireStale: () => Effect.void,
    listProtectedThreadIds: () => Effect.succeed(input.protectedThreadIds ?? new Set()),
    hasFreshProtectingWork: () => Effect.succeed(input.hasFreshProtectingWork ?? false),
    changes: Stream.empty,
  };

  return makeProviderSessionReaperLive({
    ...(!input.performanceSettings || input.inactivityThresholdMs !== undefined
      ? { inactivityThresholdMs: input.inactivityThresholdMs ?? 1 }
      : {}),
    sweepIntervalMs: 1,
    stopTimeoutMs: input.stopTimeoutMs ?? 10_000,
  }).pipe(
    Layer.provide(Layer.succeed(ProviderSessionDirectory, directory)),
    Layer.provide(Layer.succeed(OrchestrationEngineService, engine)),
    Layer.provide(Layer.succeed(ProviderService, provider)),
    Layer.provide(Layer.succeed(ThreadBackgroundWork, backgroundWork)),
    Layer.provide(
      input.performanceSettings
        ? ServerSettingsService.layerTest(input.performanceSettings)
        : Layer.empty,
    ),
    Layer.provide(
      input.sample
        ? Layer.succeed(ResourceMonitor, {
            latestCoarse: input.sample,
            usage: () => Effect.die("Unexpected RPC"),
          })
        : Layer.empty,
    ),
  );
}

it.effect(
  "ProviderSessionReaperLive terminates idle sessions after the inactivity threshold",
  () => {
    const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(() => Effect.void);

    return Effect.gen(function* () {
      const reaper = yield* ProviderSessionReaper;

      yield* TestClock.adjust("2 millis");
      yield* reaper.sweep();

      assert.strictEqual(stopSession.mock.calls.length, 1);
      assert.deepStrictEqual(stopSession.mock.calls[0]?.[0], {
        threadId: ThreadId.makeUnsafe("thread-idle"),
      });
    }).pipe(
      Effect.provide(
        makeLayer({
          readModel: makeReadModel(),
          stopSession: stopSession as unknown as ProviderServiceShape["stopSession"],
        }),
      ),
    );
  },
);

it.effect("ProviderSessionReaperLive does not terminate sessions with an active turn", () => {
  const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(() => Effect.void);

  return Effect.gen(function* () {
    const reaper = yield* ProviderSessionReaper;

    yield* TestClock.adjust("2 millis");
    yield* reaper.sweep();

    assert.strictEqual(stopSession.mock.calls.length, 0);
  }).pipe(
    Effect.provide(
      makeLayer({
        readModel: makeReadModel("turn-active"),
        stopSession: stopSession as unknown as ProviderServiceShape["stopSession"],
      }),
    ),
  );
});

it.effect(
  "uses a fresh agent-only memory sample and backs off when a stop releases little memory",
  () => {
    const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(() => Effect.void);
    const largest = { ...idleBinding, threadId: ThreadId.makeUnsafe("largest-agent") };
    const terminal = { ...idleBinding, threadId: ThreadId.makeUnsafe("terminal-only") };
    const gib = 1024 ** 3;
    let sample: CoarseResourceUsage | null = null;
    let admissionSample: CoarseResourceUsage | undefined;
    let readsUntilRecovery = 0;
    const measured = (at: number, complete: boolean): CoarseResourceUsage => ({
      at,
      complete,
      managedAgentResidentBytes: 1.25 * gib,
      groups: [
        { group: "agent", residentBytes: 2 * gib, cpuPercent: null, processCount: 2 },
        { group: "terminal", residentBytes: 8 * gib, cpuPercent: null, processCount: 1 },
      ],
      agentSubtreeRss: (threadId) =>
        threadId === largest.threadId ? gib : threadId === terminal.threadId ? undefined : gib / 4,
    });
    return Effect.gen(function* () {
      const reaper = yield* ProviderSessionReaper;
      yield* TestClock.adjust("40 minutes");
      const now = yield* Clock.currentTimeMillis;
      sample = measured(now - 2 * COARSE_RESOURCE_INTERVAL_MS - 1, true);
      yield* reaper.sweep();
      sample = measured(now, false);
      yield* reaper.sweep();
      assert.strictEqual(stopSession.mock.calls.length, 0);
      sample = { ...measured(now, true), managedAgentResidentBytes: gib / 2 };
      yield* reaper.sweep();
      assert.strictEqual(stopSession.mock.calls.length, 0);
      sample = measured(now, true);
      admissionSample = { ...measured(now, true), managedAgentResidentBytes: 0 };
      readsUntilRecovery = 2;
      yield* reaper.sweep();
      assert.strictEqual(stopSession.mock.calls.length, 0);
      yield* reaper.sweep();
      assert.deepStrictEqual(stopSession.mock.calls, [[{ threadId: largest.threadId }]]);
      yield* reaper.sweep();
      yield* TestClock.adjust("1 minute");
      sample = measured(yield* Clock.currentTimeMillis, true);
      yield* reaper.sweep();
      yield* TestClock.adjust("1 minute");
      sample = measured(yield* Clock.currentTimeMillis, true);
      yield* reaper.sweep();
      assert.strictEqual(stopSession.mock.calls.length, 1);
    }).pipe(
      Effect.provide(
        makeLayer({
          readModel: makeReadModel(),
          stopSession,
          listedBindings: [idleBinding, largest, terminal],
          performanceSettings: { agentIdleStopMinutes: null, agentMemoryStopGiB: 1 },
          sample: () => (--readsUntilRecovery === 0 ? (admissionSample ?? sample) : sample),
        }),
      ),
    );
  },
);

it.effect("ProviderSessionReaperLive protects persisted live background work", () => {
  const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(() => Effect.void);

  return Effect.gen(function* () {
    const reaper = yield* ProviderSessionReaper;

    yield* TestClock.adjust("2 millis");
    yield* reaper.sweep();

    assert.strictEqual(stopSession.mock.calls.length, 0);
  }).pipe(
    Effect.provide(
      makeLayer({
        readModel: makeReadModel(),
        stopSession: stopSession as unknown as ProviderServiceShape["stopSession"],
        protectedThreadIds: new Set([ThreadId.makeUnsafe("thread-idle")]),
      }),
    ),
  );
});

it.effect("ProviderSessionReaperLive rechecks background liveness before stopping", () => {
  const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(() => Effect.void);

  return Effect.gen(function* () {
    const reaper = yield* ProviderSessionReaper;

    yield* TestClock.adjust("2 millis");
    yield* reaper.sweep();

    assert.strictEqual(stopSession.mock.calls.length, 0);
  }).pipe(
    Effect.provide(
      makeLayer({
        readModel: makeReadModel(),
        stopSession: stopSession as unknown as ProviderServiceShape["stopSession"],
        hasFreshProtectingWork: true,
      }),
    ),
  );
});

it.effect("ProviderSessionReaperLive skips sessions whose binding changed during the sweep", () => {
  const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(() => Effect.void);

  return Effect.gen(function* () {
    const reaper = yield* ProviderSessionReaper;

    yield* TestClock.adjust("2 millis");
    yield* reaper.sweep();

    assert.strictEqual(stopSession.mock.calls.length, 0);
  }).pipe(
    Effect.provide(
      makeLayer({
        readModel: makeReadModel(),
        currentBinding: Option.some({
          ...idleBinding,
          lastSeenAt: "1970-01-01T00:10:00.000Z",
        }),
        stopSession: stopSession as unknown as ProviderServiceShape["stopSession"],
      }),
    ),
  );
});

it.effect("ProviderSessionReaperLive skips stopped and invalid timestamp bindings", () => {
  const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(() => Effect.void);

  return Effect.gen(function* () {
    const reaper = yield* ProviderSessionReaper;

    yield* TestClock.adjust("2 millis");
    yield* reaper.sweep();

    assert.strictEqual(stopSession.mock.calls.length, 0);
  }).pipe(
    Effect.provide(
      makeLayer({
        readModel: makeReadModel(),
        listedBindings: [
          {
            ...idleBinding,
            status: "stopped",
          },
          {
            ...idleBinding,
            threadId: ThreadId.makeUnsafe("thread-invalid-last-seen"),
            lastSeenAt: "not-a-date",
          },
        ],
        stopSession: stopSession as unknown as ProviderServiceShape["stopSession"],
      }),
    ),
  );
});

it.effect("ProviderSessionReaperLive continues after stopSession times out", () => {
  const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(() => Effect.never);

  return Effect.gen(function* () {
    const reaper = yield* ProviderSessionReaper;

    yield* TestClock.adjust("2 millis");
    const fiber = yield* reaper.sweep().pipe(Effect.forkChild);
    yield* TestClock.adjust("2 millis");
    yield* Fiber.join(fiber);

    assert.strictEqual(stopSession.mock.calls.length, 1);
  }).pipe(
    Effect.provide(
      makeLayer({
        readModel: makeReadModel(),
        stopSession: stopSession as unknown as ProviderServiceShape["stopSession"],
        stopTimeoutMs: 1,
      }),
    ),
  );
});

it.effect("gives a completed long turn a full idle window", () => {
  const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(() => Effect.void);
  const model = makeReadModel();
  const updated = {
    ...model,
    threads: model.threads.map((thread) => ({
      ...thread,
      session: thread.session ? { ...thread.session, updatedAt: "1970-01-01T00:50:00.000Z" } : null,
    })),
  };
  return Effect.gen(function* () {
    const reaper = yield* ProviderSessionReaper;
    yield* TestClock.adjust("60 minutes");
    yield* reaper.sweep();
    assert.strictEqual(stopSession.mock.calls.length, 0);
    yield* TestClock.adjust("30 minutes");
    yield* reaper.sweep();
    assert.strictEqual(stopSession.mock.calls.length, 1);
  }).pipe(
    Effect.provide(
      makeLayer({ readModel: updated, stopSession, inactivityThresholdMs: 30 * 60 * 1000 }),
    ),
  );
});
