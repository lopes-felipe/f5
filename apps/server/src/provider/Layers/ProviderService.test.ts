import { backgroundWorkSessionIdentity } from "../backgroundWorkIdentity.ts";
import { readAgentTranscript } from "../agentTranscript/readAgentTranscript.ts";
import { readIncompleteHistory } from "../runtimePayload.ts";
import { ProviderSessionDirectoryPersistenceError } from "../Errors.ts";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { ServerShutdown, ShutdownRegistry } from "../../shutdown.ts";
import { ProviderControlTarget } from "../controlTarget.ts";
import { DeliveryAttemptContext, TurnAcceptanceSignal } from "../deliveryAttemptContext.ts";
import { PreviewAutomationBroker } from "../../mcp/PreviewAutomationBroker.ts";
import { ComputerAutomationBroker } from "../../computer/ComputerAutomationBroker.ts";
import {
  McpHubGovernanceService,
  type McpHubGovernanceShape,
} from "../../mcp/hub/McpHubGovernanceLive.ts";
import { readPersistedSessionGeneration } from "../sessionCapabilities.ts";
import { reloadCodexMcpConfigAfterLogin } from "../../mcp/reloadCodexMcpConfigAfterLogin.ts";
import { withWorktreeLifecycleLock } from "../../project/Layers/WorktreeLifecycleCoordinator.ts";
import { withProviderThreadAccess } from "../providerThreadAccess.ts";
import { TestClock } from "effect/testing";
import { ServerSettingsService } from "../../serverSettings";
import { beginAccountChange, beginProviderUpdate } from "../../profiles/ProviderAccountGuard.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  ChatAttachment,
  McpReloadResult,
  ProviderApprovalDecision,
  ProviderRuntimeEvent,
  ProviderSession,
  ProviderTurnStartResult,
} from "@t3tools/contracts";
import {
  ApprovalRequestId,
  EventId,
  ProviderDriverKind,
  ProjectId,
  RuntimeItemId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProviderKind,
  ProviderSessionStartInput,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { it, assert, vi } from "@effect/vitest";

import { Deferred, Effect, Fiber, Layer, Metric, Option, PubSub, Ref, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  type ProviderAdapterError,
} from "../Errors.ts";
import type {
  ProviderAdapterShape,
  ProviderOneOffPromptInput,
  ProviderRollbackOptions,
} from "../Services/ProviderAdapter.ts";
import type { ProviderAdapterSendTurnInput } from "../Services/ProviderAdapter.ts";
import {
  ProviderAdapterRegistry,
  type ProviderAdapterRegistryShape,
} from "../Services/ProviderAdapterRegistry.ts";
import type { ProviderInstallTarget } from "../providerInstallChannel.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../Services/ProviderSessionDirectory.ts";
import { makeProviderServiceLive, type ProviderServiceLiveOptions } from "./ProviderService.ts";
import {
  makeAdapterRegistryMock,
  type KindAdapterMap,
} from "../testUtils/providerAdapterRegistryMock.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import { readPersistedCwd, readPersistedUnconvergedMcpConfigVersion } from "../runtimePayload.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectMcpConfigService } from "../../mcp/ProjectMcpConfigService.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import { ProviderSessionRuntimeRepository } from "../../persistence/Services/ProviderSessionRuntime.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import { toProviderTurnDeliveryError } from "../../orchestration/Layers/ProviderCommandReactor.ts";
import { ServerConfig } from "../../config.ts";

const providerServiceConfigLayer = ServerConfig.layerTest(
  process.cwd(),
  path.join(os.tmpdir(), `f5-provider-service-tests-${process.pid}`),
).pipe(Layer.provide(NodeServices.layer));

const asRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.makeUnsafe(value);
const asEventId = (value: string): EventId => EventId.makeUnsafe(value);
const asThreadId = (value: string): ThreadId => ThreadId.makeUnsafe(value);
const asTurnId = (value: string): TurnId => TurnId.makeUnsafe(value);

function makeProjectMcpConfigServiceTestLayer(
  servers: import("@t3tools/contracts").McpProjectServersConfig = {},
) {
  return Layer.succeed(ProjectMcpConfigService, {
    readCommonStoredConfig: () =>
      Effect.succeed({
        scope: "common" as const,
        version: "mcp-version-test",
        servers: {},
      }),
    readProjectStoredConfig: (projectId) =>
      Effect.succeed({
        scope: "project" as const,
        projectId,
        version: "mcp-version-test",
        servers: {},
      }),
    readEffectiveStoredConfig: (projectId) =>
      Effect.succeed({
        projectId,
        commonVersion: "mcp-version-test",
        projectVersion: "mcp-version-test",
        effectiveVersion: "mcp-version-test",
        servers,
      }),
    readEffectiveRuntimeConfig: (projectId) =>
      Effect.succeed({
        projectId,
        commonVersion: "mcp-version-test",
        projectVersion: "mcp-version-test",
        effectiveVersion: "mcp-version-test",
        servers,
      }),
    readCommonConfig: () =>
      Effect.succeed({
        version: "mcp-version-test",
        servers: {},
      }),
    replaceCommonConfig: (_input) =>
      Effect.succeed({
        version: "mcp-version-test",
        servers: {},
      }),
    readProjectConfig: (projectId) =>
      Effect.succeed({
        projectId,
        version: "mcp-version-test",
        servers: {},
      }),
    replaceProjectConfig: (input) =>
      Effect.succeed({
        projectId: input.projectId,
        version: "mcp-version-test",
        servers: {},
      }),
    readEffectiveConfig: (projectId) =>
      Effect.succeed({
        projectId,
        commonVersion: "mcp-version-test",
        projectVersion: "mcp-version-test",
        effectiveVersion: "mcp-version-test",
        servers: {},
      }),
    readCodexServers: (projectId) =>
      Effect.succeed({
        projectId,
        effectiveVersion: "mcp-version-test",
        servers: {},
      }),
  });
}

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: "codex";
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

function makeFakeCodexAdapter(provider: ProviderKind = "codex") {
  const sessions = new Map<ThreadId, ProviderSession>();
  const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());

  const startSession = vi.fn((input: ProviderSessionStartInput) =>
    Effect.sync(() => {
      const now = new Date().toISOString();
      const session: ProviderSession = {
        provider,
        status: "ready",
        runtimeMode: input.runtimeMode,
        threadId: input.threadId,
        resumeCursor: input.resumeCursor ?? { opaque: `cursor-${String(input.threadId)}` },
        cwd: input.cwd ?? process.cwd(),
        createdAt: now,
        updatedAt: now,
      };
      sessions.set(session.threadId, session);
      return session;
    }),
  );

  const sendTurn = vi.fn(
    (
      input: ProviderAdapterSendTurnInput,
    ): Effect.Effect<ProviderTurnStartResult, ProviderAdapterError> => {
      if (!sessions.has(input.threadId)) {
        return Effect.fail(
          new ProviderAdapterSessionNotFoundError({
            provider,
            threadId: input.threadId,
          }),
        );
      }

      return Effect.succeed({
        threadId: input.threadId,
        turnId: TurnId.makeUnsafe(`turn-${String(input.threadId)}`),
      });
    },
  );

  const interruptTurn = vi.fn(
    (_threadId: ThreadId, _turnId?: TurnId): Effect.Effect<void, ProviderAdapterError> =>
      Effect.void,
  );

  const respondToRequest = vi.fn(
    (
      _threadId: ThreadId,
      _requestId: string,
      _decision: ProviderApprovalDecision,
    ): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const respondToUserInput = vi.fn(
    (
      _threadId: ThreadId,
      _requestId: string,
      _answers: Record<string, unknown>,
    ): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const stopSession = vi.fn(
    (threadId: ThreadId): Effect.Effect<void, ProviderAdapterError> =>
      Effect.sync(() => {
        sessions.delete(threadId);
      }),
  );

  const listSessions = vi.fn(
    (): Effect.Effect<ReadonlyArray<ProviderSession>> =>
      Effect.sync(() => Array.from(sessions.values())),
  );

  const hasSession = vi.fn(
    (threadId: ThreadId): Effect.Effect<boolean> => Effect.succeed(sessions.has(threadId)),
  );

  const readThread = vi.fn(
    (
      threadId: ThreadId,
    ): Effect.Effect<
      {
        threadId: ThreadId;
        turns: ReadonlyArray<{ id: TurnId; items: readonly [] }>;
      },
      ProviderAdapterError
    > =>
      Effect.succeed({
        threadId,
        turns: [{ id: asTurnId("turn-1"), items: [] }],
      }),
  );

  const rollbackThread = vi.fn(
    (
      threadId: ThreadId,
      _numTurns: number,
    ): Effect.Effect<{ threadId: ThreadId; turns: readonly [] }, ProviderAdapterError> =>
      Effect.succeed({ threadId, turns: [] }),
  );

  const reloadMcpConfig = vi.fn(
    ({
      threadId,
    }: {
      readonly threadId: ThreadId;
      readonly mcpServers: import("@t3tools/contracts").McpProjectServersConfig | undefined;
    }): Effect.Effect<McpReloadResult, ProviderAdapterError> =>
      sessions.has(threadId)
        ? Effect.succeed({ converged: true, restartRequired: false, servers: [], errors: [] })
        : Effect.fail(
            new ProviderAdapterSessionNotFoundError({
              provider,
              threadId,
            }),
          ),
  );

  const stopAll = vi.fn(
    (): Effect.Effect<void, ProviderAdapterError> =>
      Effect.sync(() => {
        sessions.clear();
      }),
  );

  const adapter: ProviderAdapterShape<ProviderAdapterError> = {
    provider,
    capabilities: {
      sessionModelSwitch: "in-session",
    },
    startSession,
    sendTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    readThread,
    rollbackThread,
    reloadMcpConfig,
    stopAll,
    streamEvents: Stream.fromPubSub(runtimeEventPubSub),
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, event as unknown as ProviderRuntimeEvent));
  };

  return {
    adapter,
    emit,
    startSession,
    sendTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    readThread,
    rollbackThread,
    reloadMcpConfig,
    stopAll,
  };
}

const sleep = (ms: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

function counterValue(
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
): number {
  const snapshot = snapshots.find(
    (entry) =>
      entry.id === id &&
      entry.type === "Counter" &&
      Object.entries(attributes).every(([key, value]) => entry.attributes?.[key] === value),
  );
  return snapshot?.type === "Counter" ? Number(snapshot.state.count) : 0;
}

function histogramCount(
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
): number {
  const snapshot = snapshots.find(
    (entry) =>
      entry.id === id &&
      entry.type === "Histogram" &&
      Object.entries(attributes).every(([key, value]) => entry.attributes?.[key] === value),
  );
  return snapshot?.type === "Histogram" ? snapshot.state.count : 0;
}

function makeProviderServiceLayer(options?: ProviderServiceLiveOptions) {
  const codex = makeFakeCodexAdapter();
  const registry = makeAdapterRegistryMock({ codex: codex.adapter });

  const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
  const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));

  const layer = it.layer(
    Layer.mergeAll(
      makeProviderServiceLive(options).pipe(
        Layer.provide(providerServiceConfigLayer),
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(makeProjectMcpConfigServiceTestLayer()),
      ),
      directoryLayer,

      runtimeRepositoryLayer,
      NodeServices.layer,
    ),
  );

  return {
    codex,
    layer,
  };
}

function makeProviderServiceLayerForAdapters(
  adaptersByProvider: ReadonlyMap<ProviderKind, ProviderAdapterShape<ProviderAdapterError>>,
  overrides: Partial<ProviderAdapterRegistryShape> = {},
  servers: import("@t3tools/contracts").McpProjectServersConfig = {},
  mcpConfigLayer: Layer.Layer<ProjectMcpConfigService> = makeProjectMcpConfigServiceTestLayer(
    servers,
  ),
  options?: ProviderServiceLiveOptions,
) {
  const registry = {
    ...makeAdapterRegistryMock(Object.fromEntries(adaptersByProvider) as KindAdapterMap),
    ...overrides,
  };

  const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));

  return Layer.mergeAll(
    makeProviderServiceLive(options).pipe(
      Layer.provide(providerServiceConfigLayer),
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(mcpConfigLayer),
    ),
    directoryLayer,
    runtimeRepositoryLayer,
    NodeServices.layer,
  );
}

it.effect("keeps an Antigravity startup refusal out of the session directory", () => {
  const fake = makeFakeCodexAdapter("antigravity");
  const refusal = new ProviderAdapterRequestError({
    provider: "antigravity",
    method: "session/start",
    detail: "Reconnect Fixture A in Settings → Providers.",
    deliveryCertainty: "not_sent",
    deliveryRetryable: false,
  });
  const startSession = vi.fn(() => Effect.fail(refusal));
  const layer = makeProviderServiceLayerForAdapters(
    new Map([["antigravity", { ...fake.adapter, startSession }]]),
  );
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const writes = vi.spyOn(directory, "upsert");
    const threadId = asThreadId("fixture-auth-refusal");
    const result = yield* service
      .startSession(threadId, { threadId, provider: "antigravity", runtimeMode: "full-access" })
      .pipe(Effect.flip);
    assert.include(result.message, "Reconnect Fixture A");
    assert.equal(startSession.mock.calls.length, 1);
    assert.equal(fake.sendTurn.mock.calls.length, 0);
    assert.equal((yield* directory.getBinding(threadId))._tag, "None");
    assert.equal(writes.mock.calls.length, 0);
    writes.mockRestore();
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("preserves a pre-prompt Antigravity refusal during recovery of a stopped session", () => {
  const fake = makeFakeCodexAdapter("antigravity");
  let refuse = false;
  const rejection = new ProviderAdapterRequestError({
    provider: "antigravity",
    method: "session/start",
    detail: "Reconnect Fixture A in Settings → Providers.",
    deliveryCertainty: "not_sent",
    deliveryRetryable: false,
  });
  const startSession: typeof fake.adapter.startSession = (input) =>
    refuse ? Effect.fail(rejection) : fake.startSession(input);
  const layer = makeProviderServiceLayerForAdapters(
    new Map([["antigravity", { ...fake.adapter, startSession }]]),
  );
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const threadId = asThreadId("fixture-recovery-refusal");
    yield* service.startSession(threadId, {
      threadId,
      provider: "antigravity",
      runtimeMode: "full-access",
    });
    yield* service.stopSession({ threadId });
    refuse = true;
    const error = yield* service
      .sendTurn({ threadId, input: "fixture", attachments: [] })
      .pipe(Effect.flip);
    assert.deepInclude(toProviderTurnDeliveryError(error), {
      certainty: "not_sent",
      retryable: false,
      detail: rejection.detail + " This message was not sent.",
    });
    assert.equal(fake.sendTurn.mock.calls.length, 0);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("discards a same-instance cursor when a fresh adapter start does not return one", () => {
  const codex = makeFakeCodexAdapter();
  const layer = makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]]));
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("fresh-cursor");
    const input = { provider: "codex" as const, threadId, runtimeMode: "full-access" as const };
    const first = yield* provider.startSession(threadId, input);
    yield* provider.stopSession({ threadId });
    codex.startSession.mockImplementationOnce(() => {
      const { resumeCursor: _old, ...session } = first;
      return Effect.succeed(session);
    });
    yield* provider.startSession(threadId, { ...input, discardResumeCursor: true });
    const binding = yield* directory.getBinding(threadId);
    assert.equal(binding._tag, "Some");
    if (binding._tag === "Some") assert.equal(binding.value.resumeCursor, null);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("conditional stops recheck after the dispatch gate becomes available", () => {
  const codex = makeFakeCodexAdapter();
  const layer = makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]]));
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const threadId = asThreadId("queued-stop");
    yield* provider.startSession(threadId, {
      provider: "codex",
      threadId,
      runtimeMode: "full-access",
    });
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const dispatch = yield* withProviderThreadAccess(
      threadId,
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    let pressure = true;
    let checks = 0;
    const stopped = yield* provider
      .stopSessionIf(threadId, () =>
        Effect.sync(() => {
          checks++;
          return pressure;
        }),
      )
      .pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.equal(checks, 0);
    pressure = false;
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(dispatch);
    assert.equal(yield* Fiber.join(stopped), false);
    assert.equal(checks, 1);
    assert.equal(codex.stopSession.mock.calls.length, 0);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("accepts a delivery when the adapter signals it, before the send returns", () => {
  const codex = makeFakeCodexAdapter();
  const layer = makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]]));
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const threadId = asThreadId("early-acceptance");
    yield* provider.startSession(threadId, {
      provider: "codex",
      threadId,
      runtimeMode: "full-access",
    });
    const release = yield* Deferred.make<void>();
    const turnId = TurnId.make("turn-early");
    codex.sendTurn.mockImplementationOnce((input) =>
      Effect.gen(function* () {
        const signal = yield* TurnAcceptanceSignal;
        const receipt = { threadId: input.threadId, turnId };
        // A second signal is ignored.
        yield* signal!.accept(receipt);
        yield* signal!.accept(receipt);
        yield* Deferred.await(release);
        return receipt;
      }),
    );
    const accepted: Array<string> = [];
    const sending = yield* provider
      .sendTurn({ threadId, input: "Long turn", attachments: [] })
      .pipe(
        Effect.provideService(DeliveryAttemptContext, {
          attemptId: "attempt-1",
          accepted: (receipt) => Effect.sync(() => accepted.push(String(receipt.turnId))),
          prepared: () => Effect.void,
        }),
        Effect.forkChild,
      );
    yield* Effect.promise(() =>
      vi.waitFor(() => {
        if (accepted.length === 0) throw new Error("not accepted yet");
      }),
    );
    assert.isUndefined(sending.pollUnsafe());
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(sending);
    // The fallback after the send returns does not write a second receipt.
    assert.deepEqual(accepted, ["turn-early"]);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("still accepts after the send when the adapter never signals", () => {
  const codex = makeFakeCodexAdapter();
  const layer = makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]]));
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const threadId = asThreadId("fallback-acceptance");
    yield* provider.startSession(threadId, {
      provider: "codex",
      threadId,
      runtimeMode: "full-access",
    });
    const accepted: Array<string> = [];
    const turn = yield* provider.sendTurn({ threadId, input: "Short", attachments: [] }).pipe(
      Effect.provideService(DeliveryAttemptContext, {
        attemptId: "attempt-1",
        accepted: (receipt) => Effect.sync(() => accepted.push(String(receipt.turnId))),
        prepared: () => Effect.void,
      }),
    );
    assert.deepEqual(accepted, [String(turn.turnId)]);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

/** A send that signals acceptance and then settles as `settle` says. */
const earlyAcceptanceHarness = (
  threadName: string,
  settle: (
    turnId: TurnId,
  ) => Effect.Effect<{ threadId: ThreadId; turnId: TurnId }, ProviderAdapterRequestError>,
  accepted: (turnId: string) => Effect.Effect<void>,
) => {
  const codex = makeFakeCodexAdapter();
  const layer = makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]]));
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const threadId = asThreadId(threadName);
    yield* provider.startSession(threadId, {
      provider: "codex",
      threadId,
      runtimeMode: "full-access",
    });
    const turnId = TurnId.make(`${threadName}-turn`);
    codex.sendTurn.mockImplementationOnce(
      (input) =>
        Effect.gen(function* () {
          const signal = yield* TurnAcceptanceSignal;
          yield* signal!.accept({ threadId: input.threadId, turnId });
          return yield* settle(turnId);
        }) as never,
    );
    const events: Array<ProviderRuntimeEvent> = [];
    yield* Stream.runForEach(provider.streamEvents, (event) =>
      Effect.sync(() => {
        if (event.threadId === threadId) events.push(event);
      }),
    ).pipe(Effect.forkChild);
    yield* sleep(20);
    const exit = yield* provider.sendTurn({ threadId, input: "Turn", attachments: [] }).pipe(
      Effect.provideService(DeliveryAttemptContext, {
        attemptId: "attempt-1",
        accepted: (receipt) => accepted(String(receipt.turnId)),
        prepared: () => Effect.void,
      }),
      Effect.exit,
    );
    yield* sleep(20);
    return { exit, events, turnId };
  }).pipe(Effect.provide(layer), Effect.scoped);
};

it.effect("waits for an early acceptance still being written before the send returns", () =>
  Effect.gen(function* () {
    const writes: Array<string> = [];
    const release = yield* Deferred.make<void>();
    const result = yield* earlyAcceptanceHarness(
      "early-acceptance-slow-write",
      (turnId) =>
        Effect.succeed({ threadId: asThreadId("early-acceptance-slow-write"), turnId }).pipe(
          // The send returns while the early write is still pending.
          Effect.tap(() => sleep(10).pipe(Effect.andThen(Deferred.succeed(release, undefined)))),
        ),
      (turnId) =>
        Deferred.await(release).pipe(
          Effect.andThen(sleep(20)),
          Effect.andThen(Effect.sync(() => writes.push(turnId))),
        ),
    );
    assert.equal(result.exit._tag, "Success");
    // One receipt: the early one, committed before the send was reported.
    assert.deepEqual(writes, [String(result.turnId)]);
  }),
);

it.effect("records the acceptance after the send when the early write fails", () =>
  Effect.gen(function* () {
    const writes: Array<string> = [];
    let calls = 0;
    const result = yield* earlyAcceptanceHarness(
      "early-acceptance-failed-write",
      (turnId) => Effect.succeed({ threadId: asThreadId("early-acceptance-failed-write"), turnId }),
      (turnId) =>
        Effect.suspend(() =>
          calls++ === 0
            ? Effect.die(new Error("database busy"))
            : Effect.sync(() => {
                writes.push(turnId);
              }),
        ),
    );
    assert.equal(result.exit._tag, "Success");
    assert.deepEqual(writes, [String(result.turnId)]);
  }),
);

it.effect("settles the turn as failed when the send fails after its delivery was accepted", () =>
  Effect.gen(function* () {
    const writes: Array<string> = [];
    const usageLimit = {
      windows: [],
      resetsAt: "2026-11-24T12:00:00.000Z",
      resetSource: "provider" as const,
      evidence: "typed" as const,
    };
    const result = yield* earlyAcceptanceHarness(
      "early-acceptance-then-failure",
      () =>
        sleep(10).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: "codex",
                method: "session/prompt",
                detail: "Usage limit reached.",
                usageLimit,
              }),
            ),
          ),
        ),
      (turnId) => Effect.sync(() => writes.push(turnId)),
    );
    assert.equal(result.exit._tag, "Failure");
    assert.deepEqual(writes, [String(result.turnId)]);
    const error = result.events.find((event) => event.type === "runtime.error");
    assert.equal(error?.turnId, result.turnId);
    assert.deepInclude(error?.type === "runtime.error" ? error.payload : {}, { usageLimit });
    const completed = result.events.find((event) => event.type === "turn.completed");
    assert.equal(completed?.turnId, result.turnId);
    assert.deepInclude(completed?.type === "turn.completed" ? completed.payload : {}, {
      state: "failed",
    });
  }),
);

it.effect("leaves a failure before acceptance to the delivery worker", () =>
  Effect.gen(function* () {
    const result = yield* earlyAcceptanceHarness(
      "early-acceptance-failed-write-then-failure",
      () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "session/prompt",
            detail: "not sent",
          }),
        ),
      () => Effect.die(new Error("database busy")),
    );
    assert.equal(result.exit._tag, "Failure");
    assert.equal(
      result.events.some((event) => event.type === "turn.completed"),
      false,
    );
  }),
);

it.effect("reads child transcripts without recovering stopped or replacement sessions", () => {
  const codex = makeFakeCodexAdapter();
  const read = vi.fn(() => Effect.succeed({ data: [], nextCursor: null }));
  const adapter = { ...codex.adapter, readChildThreadItems: read };
  const layer = makeProviderServiceLayerForAdapters(new Map([["codex", adapter]]));
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("transcript-routing");
    const instanceId = ProviderInstanceId.make("codex");
    const request = {
      threadId,
      childId: "child",
      providerInstanceId: instanceId,
      cursor: null,
      limit: 50,
    };
    assert.deepStrictEqual(yield* provider.readChildThreadItems!(request), {
      kind: "session-not-running",
    });
    yield* directory.upsert({ threadId, provider: "codex", providerInstanceId: instanceId });
    assert.deepStrictEqual(
      yield* provider.readChildThreadItems!({
        ...request,
        providerInstanceId: ProviderInstanceId.make("other-account"),
      }),
      { kind: "session-not-running" },
    );
    assert.deepStrictEqual(yield* provider.readChildThreadItems!(request), {
      kind: "session-not-running",
    });
    codex.hasSession.mockReturnValue(Effect.succeed(true));
    // This test registry reports no certified executable version.
    assert.deepStrictEqual(yield* provider.readChildThreadItems!(request), {
      kind: "unsupported-provider",
    });
    assert.equal(read.mock.calls.length, 0);
    assert.equal(codex.startSession.mock.calls.length, 0);
    assert.equal(codex.sendTurn.mock.calls.length, 0);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "routes a grouped Codex transcript through the live provider service without sending",
  () => {
    const codex = makeFakeCodexAdapter();
    const read = vi.fn(() =>
      Effect.succeed({
        data: [{ id: "message", type: "agentMessage", text: "Child output" }],
        nextCursor: null,
      }),
    );
    const adapter = {
      ...codex.adapter,
      readChildThreadItems: read,
      getSessionDiscovery: () =>
        Effect.succeed({
          outcome: "discovered" as const,
          executableVersion: "0.166.0",
        }),
    };
    const layer = makeProviderServiceLayerForAdapters(new Map([["codex", adapter]]));
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("grouped-transcript");
      const instanceId = ProviderInstanceId.make("codex");
      yield* directory.upsert({ threadId, provider: "codex", providerInstanceId: instanceId });
      codex.hasSession.mockReturnValue(Effect.succeed(true));
      const row = {
        workItemId: "subagent:child",
        provider: "codex" as const,
        providerInstanceId: instanceId,
        kind: "agent" as const,
        active: true,
        status: "running" as const,
        nativeParentSessionId: null,
        providerSessionIdentity: "session",
      };
      const result = yield* readAgentTranscript(
        { threadId, workItemIds: ["call-spawn", "subagent:child"] },
        {
          service,
          directory,
          work: {
            getOwnedEntries: () => Effect.succeed([{ ...row, workItemId: "call-spawn" }, row]),
          },
          resolveAccount: async () => {
            throw new Error("Unexpected Claude account lookup");
          },
        },
      );
      assert.equal(result.availability, "ok");
      assert.equal(result.items[0]?.id, "message");
      assert.deepEqual(read.mock.calls[0], [threadId, "child", null, 50]);
      assert.equal(codex.startSession.mock.calls.length, 0);
      assert.equal(codex.sendTurn.mock.calls.length, 0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "reads capabilities from exact explicit instances without requiring a legacy default",
  () => {
    const first = makeFakeCodexAdapter("pi");
    const second = {
      ...first.adapter,
      capabilities: { sessionModelSwitch: "restart-session" as const },
    };
    const a = ProviderInstanceId.make("pi-a"),
      b = ProviderInstanceId.make("pi-b");
    const base = makeAdapterRegistryMock({ pi: first.adapter });
    const layer = makeProviderServiceLayerForAdapters(new Map([["pi", first.adapter]]), {
      listInstances: () => Effect.succeed([a, b]),
      getByInstance: (id) =>
        id === a
          ? Effect.succeed(first.adapter)
          : id === b
            ? Effect.succeed(second)
            : base.getByInstance(id),
      getByProvider: (provider) =>
        Effect.die(new Error(`Unexpected legacy capability lookup for ${provider}`)),
      getInstanceInfo: (id) =>
        base
          .getInstanceInfo(ProviderInstanceId.make("pi"))
          .pipe(Effect.map((info) => ({ ...info, instanceId: id }))),
    });
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      assert.equal((yield* provider.getCapabilities("pi", a)).sessionModelSwitch, "in-session");
      assert.equal(
        (yield* provider.getCapabilities("pi", b)).sessionModelSwitch,
        "restart-session",
      );
      const mismatch = yield* provider.getCapabilities("acp", a).pipe(Effect.flip);
      assert.equal(mismatch._tag, "ProviderUnsupportedError");
      assert.equal(first.startSession.mock.calls.length, 0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("ignores a delayed Claude exit cursor from before transcript repair", () => {
  const claude = makeFakeCodexAdapter("claudeAgent");
  const layer = makeProviderServiceLayerForAdapters(new Map([["claudeAgent", claude.adapter]]));
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("thread-delayed-claude-exit");
    const oldCursor = { resume: "session", resumeSessionAt: "missing" };
    const repairedCursor = {
      resume: "session",
      resumeSessionAt: "restored",
      resumeRecoveryGeneration: "repair-generation",
    };
    yield* provider.startSession(threadId, {
      threadId,
      provider: "claudeAgent",
      runtimeMode: "full-access",
      resumeCursor: oldCursor,
    });
    yield* directory.upsert({ threadId, provider: "claudeAgent", resumeCursor: repairedCursor });
    const observed = yield* Stream.runHead(
      Stream.filter(provider.streamEvents, (event) => event.type === "session.exited"),
    ).pipe(Effect.forkChild);
    yield* sleep(20);
    claude.emit({
      type: "session.exited",
      eventId: asEventId("delayed-exit"),
      provider: "claudeAgent",
      threadId,
      createdAt: new Date().toISOString(),
      resumeCursor: oldCursor,
      payload: { reason: "process-exit" },
    } as unknown as LegacyProviderRuntimeEvent);
    yield* Fiber.join(observed);
    const binding = yield* directory.getBinding(threadId);
    assert.deepEqual(Option.getOrThrow(binding).resumeCursor, repairedCursor);
  }).pipe(Effect.provide(layer));
});

it.effect("keeps healthy event lanes flowing while another thread cursor is locked", () => {
  const claude = makeFakeCodexAdapter("claudeAgent");
  const layer = makeProviderServiceLayerForAdapters(new Map([["claudeAgent", claude.adapter]]));
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const blocked = asThreadId("blocked-cursor-lane"),
      healthy = asThreadId("healthy-cursor-lane");
    for (const threadId of [blocked, healthy])
      yield* provider.startSession(threadId, {
        threadId,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
    const acquired = yield* Deferred.make<void>(),
      release = yield* Deferred.make<void>();
    const lock = yield* withProviderThreadAccess(
      blocked,
      Effect.gen(function* () {
        yield* Deferred.succeed(acquired, undefined);
        yield* Deferred.await(release);
      }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(acquired);
    const observed: string[] = [];
    yield* Stream.runForEach(provider.streamEvents, (event) =>
      Effect.sync(() => {
        observed.push(event.eventId);
      }),
    ).pipe(Effect.forkChild);
    yield* sleep(20);
    const emit = (threadId: ThreadId, id: string, resumeCursor?: unknown) =>
      claude.emit({
        type: "session.exited",
        eventId: asEventId(id),
        provider: "claudeAgent",
        threadId,
        createdAt: new Date().toISOString(),
        ...(resumeCursor === undefined ? {} : { resumeCursor }),
        payload: { reason: "process-exit" },
      } as unknown as LegacyProviderRuntimeEvent);
    emit(blocked, "no-cursor");
    yield* Effect.promise(() => vi.waitFor(() => assert.include(observed, "no-cursor")));
    emit(blocked, "locked-cursor", { resume: "blocked" });
    emit(healthy, "healthy-first", { resume: "first" });
    emit(healthy, "healthy-second", { resume: "second" });
    yield* Effect.promise(() => vi.waitFor(() => assert.include(observed, "healthy-second")));
    assert.deepEqual(observed, ["no-cursor", "healthy-first", "healthy-second"]);
    const directory = yield* ProviderSessionDirectory;
    assert.deepEqual(Option.getOrThrow(yield* directory.getBinding(healthy)).resumeCursor, {
      resume: "second",
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(lock);
    yield* Effect.promise(() => vi.waitFor(() => assert.include(observed, "locked-cursor")));
  }).pipe(Effect.provide(layer));
});

it.effect("persists invalidation from the current Claude recovery generation", () => {
  const claude = makeFakeCodexAdapter("claudeAgent");
  const layer = makeProviderServiceLayerForAdapters(new Map([["claudeAgent", claude.adapter]]));
  return Effect.gen(function* () {
    const provider = yield* ProviderService,
      directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("invalidate-repaired-cursor"),
      generation = "repair-generation";
    yield* provider.startSession(threadId, {
      threadId,
      provider: "claudeAgent",
      runtimeMode: "full-access",
      resumeCursor: { resume: "missing", resumeRecoveryGeneration: generation },
    });
    const observed = yield* Stream.runHead(
      Stream.filter(provider.streamEvents, (event) => event.eventId === "current-invalidation"),
    ).pipe(Effect.forkChild);
    yield* sleep(20);
    claude.emit({
      type: "session.exited",
      eventId: asEventId("current-invalidation"),
      provider: "claudeAgent",
      threadId,
      createdAt: new Date().toISOString(),
      resumeCursor: { resumeRecoveryGeneration: generation },
      payload: { reason: "process-exit" },
    } as unknown as LegacyProviderRuntimeEvent);
    yield* Fiber.join(observed);
    assert.deepEqual(Option.getOrThrow(yield* directory.getBinding(threadId)).resumeCursor, {
      resumeRecoveryGeneration: generation,
    });
  }).pipe(Effect.provide(layer));
});

for (const driver of ["grok", "antigravity"] as const)
  for (const profile of ["attended-readonly", "unattended-readonly"] as const)
    it.effect(
      `rejects a custom-named ${driver} instance before opening a ${profile} workflow session`,
      () => {
        const codex = makeFakeCodexAdapter();
        const registry = makeAdapterRegistryMock({ codex: codex.adapter });
        return Effect.gen(function* () {
          const service = yield* ProviderService;
          const failure = yield* service
            .startSession(asThreadId("document"), {
              threadId: asThreadId("document"),
              providerInstanceId: ProviderInstanceId.make("research-account"),
              runtimeMode: "full-access",
              workflowExecutionProfile: profile,
            })
            .pipe(Effect.flip);
          assert.equal(failure._tag, "ProviderValidationError");
          assert.match(failure.message, /cannot enforce read-only/);
          assert.equal(codex.startSession.mock.calls.length, 0);
        }).pipe(
          Effect.provide(
            makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]]), {
              // The custom instance resolves to an adapter that does not declare
              // `enforcesReadOnlyWorkflow`, as Grok-native and Antigravity do not.
              getByInstance: () => Effect.succeed(codex.adapter),
              getInstanceInfo: (instanceId) =>
                registry.getInstanceInfo(ProviderInstanceId.make("codex")).pipe(
                  Effect.map((info) => ({
                    ...info,
                    instanceId,
                    driverKind: driver as typeof info.driverKind,
                  })),
                ),
            }),
          ),
        );
      },
    );

/**
 * A read-only-capable fake on `provider` whose started session reports `reported` as its
 * read-only enforcement (nothing when undefined), behind a service that sees `nestedSandbox`.
 */
function makeUnattendedReadOnlyHarness(input: {
  readonly provider: ProviderKind;
  readonly nestedSandbox: boolean;
  readonly reported?: "sandbox" | "policy";
}) {
  const fake = makeFakeCodexAdapter(input.provider);
  if (input.reported) {
    const start = fake.startSession.getMockImplementation()!;
    const reported = input.reported;
    fake.startSession.mockImplementation((startInput) =>
      start(startInput).pipe(
        Effect.map((session) => ({ ...session, readOnlyEnforcement: reported })),
      ),
    );
  }
  const layer = makeProviderServiceLayerForAdapters(
    new Map([
      [
        input.provider,
        {
          ...fake.adapter,
          capabilities: { ...fake.adapter.capabilities, enforcesReadOnlyWorkflow: true },
        },
      ],
    ]),
    {},
    {},
    makeProjectMcpConfigServiceTestLayer({}),
    { nestedSandboxAvailable: () => input.nestedSandbox },
  );
  return { fake, layer };
}

it.effect.each([
  // F5's macOS desktop backend runs in a Seatbelt sandbox, so Codex's can't start inside it.
  { provider: "codex", nestedSandbox: false, requested: "policy" },
  { provider: "codex", nestedSandbox: true, requested: "sandbox", reported: "sandbox" },
  // A provider without an OS sandbox reports nothing and runs as requested.
  { provider: "claudeAgent", nestedSandbox: true, requested: "policy" },
  { provider: "claudeAgent", nestedSandbox: false, requested: "policy" },
] as const)(
  "starts and dispatches an unattended read-only stage under the enforcement F5 resolves ($provider, nested sandbox: $nestedSandbox)",
  ({ provider: driver, nestedSandbox, requested, ...rest }) => {
    const reported = "reported" in rest ? rest.reported : undefined;
    const { fake, layer } = makeUnattendedReadOnlyHarness({
      provider: driver,
      nestedSandbox,
      ...(reported ? { reported } : {}),
    });
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId(`unattended-${driver}-${String(nestedSandbox)}`);
      yield* provider.startSession(threadId, {
        threadId,
        provider: driver,
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
      });
      assert.equal(fake.startSession.mock.calls[0]?.[0].readOnlyEnforcement, requested);
      yield* provider.sendTurn({
        threadId,
        input: "review",
        attachments: [],
        workflowExecutionProfile: "unattended-readonly",
      });
      assert.lengthOf(fake.sendTurn.mock.calls, 1);
      assert.lengthOf(fake.stopSession.mock.calls, 0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("refuses an unattended read-only session that comes up weaker than requested", () => {
  const { fake, layer } = makeUnattendedReadOnlyHarness({
    provider: "codex",
    nestedSandbox: true,
    reported: "policy",
  });
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const threadId = asThreadId("unattended-downgrade");
    const rejected = yield* provider
      .startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
      })
      .pipe(Effect.flip);
    assert.equal(rejected._tag, "ProviderValidationError");
    assert.match(rejected.message, /did not establish the read-only sandbox F5 requested/);
    assert.equal(fake.startSession.mock.calls[0]?.[0].readOnlyEnforcement, "sandbox");
    assert.deepEqual(
      fake.stopSession.mock.calls.map(([stopped]) => stopped),
      [threadId],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("refuses an unattended turn on a session started without the unattended profile", () => {
  const { fake, layer } = makeUnattendedReadOnlyHarness({
    provider: "claudeAgent",
    nestedSandbox: true,
  });
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const threadId = asThreadId("unattended-without-profile");
    yield* provider.startSession(threadId, {
      threadId,
      provider: "claudeAgent",
      runtimeMode: "full-access",
      workflowExecutionProfile: "attended-readonly",
    });
    const rejected = yield* provider
      .sendTurn({
        threadId,
        input: "review",
        attachments: [],
        workflowExecutionProfile: "unattended-readonly",
      })
      .pipe(Effect.flip);
    assert.match(rejected.message, /Start an unattended workflow session/);
    assert.lengthOf(fake.sendTurn.mock.calls, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("recovers an unattended read-only stage under policy where no sandbox can start", () => {
  const { fake, layer } = makeUnattendedReadOnlyHarness({
    provider: "codex",
    nestedSandbox: false,
  });
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const threadId = asThreadId("unattended-recovery");
    yield* provider.startSession(threadId, {
      threadId,
      provider: "codex",
      cwd: process.cwd(),
      runtimeMode: "full-access",
      workflowExecutionProfile: "unattended-readonly",
    });
    yield* fake.stopAll();
    yield* provider.sendTurn({
      threadId,
      input: "resume",
      attachments: [],
      workflowExecutionProfile: "unattended-readonly",
    });
    assert.lengthOf(fake.startSession.mock.calls, 2);
    assert.equal(fake.startSession.mock.calls[1]?.[0].readOnlyEnforcement, "policy");
    assert.equal(
      fake.startSession.mock.calls[1]?.[0].workflowExecutionProfile,
      "unattended-readonly",
    );
    assert.lengthOf(fake.sendTurn.mock.calls, 1);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  {
    nestedSandbox: true,
    enforcement: "sandbox",
    summary: "Read-only stage: sandboxed (Codex native sandbox)",
  },
  // F5's macOS desktop backend runs in a Seatbelt sandbox, so Codex's can't start inside it.
  { nestedSandbox: false, enforcement: "policy", summary: "Read-only stage: policy-enforced" },
  // Codex's managed requirements left the requested policy stage only the sandbox: the line
  // shows what the session reports, not what F5 asked for.
  {
    nestedSandbox: false,
    enforcement: "policy",
    effective: "sandbox",
    summary: "Read-only stage: sandboxed (Codex native sandbox)",
  },
] as const)(
  "records how a read-only workflow stage is enforced when its session starts (nested sandbox: $nestedSandbox, effective: $effective)",
  ({ nestedSandbox, enforcement, summary, ...rest }) => {
    const effective = "effective" in rest ? rest.effective : undefined;
    const codex = makeFakeCodexAdapter();
    if (effective) {
      const start = codex.startSession.getMockImplementation()!;
      codex.startSession.mockImplementationOnce((input) =>
        start(input).pipe(
          Effect.map((session) => ({ ...session, readOnlyEnforcement: effective })),
        ),
      );
    }
    const adapter = {
      ...codex.adapter,
      capabilities: { ...codex.adapter.capabilities, enforcesReadOnlyWorkflow: true },
    };
    const layer = makeProviderServiceLayerForAdapters(
      new Map([["codex", adapter]]),
      {},
      {},
      makeProjectMcpConfigServiceTestLayer({}),
      { nestedSandboxAvailable: () => nestedSandbox },
    );
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("read-only-stage");
      const configured = yield* Stream.runHead(
        Stream.filter(
          provider.streamEvents,
          (event) => event.type === "session.configured" && event.threadId === threadId,
        ),
      ).pipe(Effect.forkChild);
      yield* sleep(20);
      yield* provider.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
        workflowExecutionProfile: "attended-readonly",
      });
      assert.equal(codex.startSession.mock.calls[0]?.[0].readOnlyEnforcement, enforcement);
      const event = Option.getOrThrow(yield* Fiber.join(configured));
      assert.deepEqual(event.type === "session.configured" ? event.payload.config : undefined, {
        f5ReadOnlyEnforcement: effective ?? enforcement,
        f5ReadOnlyEnforcementSummary: summary,
      });
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect.each([
  // What the adapter reports at the first start and at the recovered one (undefined: as asked).
  { effective: ["sandbox", "sandbox"], lines: ["sandbox"] },
  { effective: [undefined, undefined], lines: ["policy"] },
  // Requirements were relaxed in between: "sandboxed" must not stay over an unsandboxed stage.
  { effective: ["sandbox", undefined], lines: ["sandbox", "policy"] },
  { effective: [undefined, "sandbox"], lines: ["policy", "sandbox"] },
] as const)(
  "labels a recovered read-only stage again only when its mode changed (effective: $effective)",
  ({ effective, lines }) => {
    const codex = makeFakeCodexAdapter();
    const start = codex.startSession.getMockImplementation()!;
    let starts = 0;
    codex.startSession.mockImplementation((input) => {
      const reported = effective[Math.min(starts++, effective.length - 1)];
      return start(input).pipe(
        Effect.map((session) =>
          reported ? { ...session, readOnlyEnforcement: reported } : session,
        ),
      );
    });
    const adapter = {
      ...codex.adapter,
      capabilities: { ...codex.adapter.capabilities, enforcesReadOnlyWorkflow: true },
    };
    const layer = makeProviderServiceLayerForAdapters(
      new Map([["codex", adapter]]),
      {},
      {},
      makeProjectMcpConfigServiceTestLayer({}),
      { nestedSandboxAvailable: () => false },
    );
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("recovered-read-only-stage");
      const seen: Array<unknown> = [];
      yield* Stream.runForEach(
        Stream.filter(
          provider.streamEvents,
          (event) => event.type === "session.configured" && event.threadId === threadId,
        ),
        (event) =>
          Effect.sync(() => {
            if (event.type === "session.configured")
              seen.push(event.payload.config.f5ReadOnlyEnforcement);
          }),
      ).pipe(Effect.forkChild);
      yield* sleep(20);
      yield* provider.startSession(threadId, {
        threadId,
        provider: "codex",
        cwd: process.cwd(),
        runtimeMode: "full-access",
        workflowExecutionProfile: "attended-readonly",
      });
      yield* codex.stopAll();
      yield* provider.sendTurn({ threadId, input: "resume", attachments: [] });
      // Wait for the expected lines, then a moment more for one that shouldn't come.
      for (let attempt = 0; attempt < 100 && seen.length < lines.length; attempt++)
        yield* sleep(20);
      yield* sleep(20);
      // The recovered start asks for the recorded request again.
      assert.equal(codex.startSession.mock.calls.length, 2);
      assert.equal(codex.startSession.mock.calls[1]?.[0].readOnlyEnforcement, "policy");
      assert.deepEqual(seen, [...lines]);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect("persists Codex fork adoption before a failed final read", () => {
  const codex = makeFakeCodexAdapter();
  const adapter = {
    ...codex.adapter,
    rollbackThread: (_threadId: ThreadId, _numTurns: number, options?: ProviderRollbackOptions) =>
      Effect.gen(function* () {
        const old = (yield* codex.listSessions())[0]!;
        yield* Effect.promise(() =>
          options!.onAdoptSession!({
            ...old,
            status: "ready",
            resumeCursor: { threadId: "validated-fork", rewindSourceThreadId: "native-source" },
          }),
        );
        return yield* new ProviderAdapterRequestError({
          provider: "codex",
          method: "thread/read",
          detail: "final read failed",
        });
      }),
  };
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("fork-persist-before-read");
    yield* provider.startSession(threadId, {
      threadId,
      provider: "codex",
      runtimeMode: "full-access",
    });
    const result = yield* Effect.exit(provider.rollbackConversation({ threadId, numTurns: 1 }));
    assert.equal(result._tag, "Failure");
    const binding = yield* directory.getBinding(threadId);
    assert.equal(Option.isSome(binding), true);
    assert.deepEqual(Option.isSome(binding) ? binding.value.resumeCursor : undefined, {
      threadId: "validated-fork",
      rewindSourceThreadId: "native-source",
    });
  }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", adapter]]))));
});
it.effect(
  "quiesces a thread without a provider binding and still releases automation controls",
  () => {
    const codex = makeFakeCodexAdapter();
    const releasedPreview = vi.fn((_threadId: ThreadId) => Effect.void);
    const releasedComputer = vi.fn();
    const layer = makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]])).pipe(
      Layer.provide(
        Layer.succeed(PreviewAutomationBroker, { releaseThread: releasedPreview } as never),
      ),
      Layer.provide(
        Layer.succeed(ComputerAutomationBroker, {
          generation: () => "unbound-control-generation",
          releaseSession: releasedComputer,
        } as never),
      ),
    );
    return Effect.gen(function* () {
      const provider = yield* ProviderService,
        directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("unbound-storage-purge");
      assert.isTrue(Option.isNone(yield* directory.getBinding(threadId)));
      yield* provider.stopSession({ threadId });
      assert.equal(codex.stopSession.mock.calls.length, 0);
      assert.equal(releasedPreview.mock.calls.length, 1);
      assert.deepStrictEqual(releasedComputer.mock.calls, [
        [threadId, "unbound-control-generation"],
      ]);
      assert.isTrue(Option.isNone(yield* directory.getBinding(threadId)));
    }).pipe(Effect.provide(layer));
  },
);

const routing = makeProviderServiceLayer();
it.effect("advances the session generation and refuses steering from a stale browser", () => {
  const codex = makeFakeCodexAdapter();
  const steerTurn = vi.fn((input: ProviderAdapterSendTurnInput) =>
    Effect.succeed({ threadId: input.threadId, turnId: TurnId.makeUnsafe("turn-steered") }),
  );
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const threadId = asThreadId("session-generation");
    const start = {
      provider: "codex" as const,
      threadId,
      cwd: process.cwd(),
      runtimeMode: "full-access" as const,
    };
    const first = yield* service.startSession(threadId, start);
    assert.equal(first.capabilities?.generation, 1);
    const second = yield* service.startSession(threadId, start);
    assert.equal(second.capabilities?.generation, 2);
    assert.equal((yield* service.getSessionCapabilities(threadId))?.generation, 2);

    const stale = yield* service
      .sendTurn({
        threadId,
        input: "steer",
        expectedTurnId: TurnId.makeUnsafe("turn-active"),
        expectedSessionGeneration: 1,
      })
      .pipe(Effect.flip);
    assert.equal(stale._tag, "ProviderSessionActionUnavailableError");
    if (stale._tag === "ProviderSessionActionUnavailableError")
      assert.equal(stale.reason.code, "stale-generation");
    assert.equal(steerTurn.mock.calls.length, 0);

    yield* service.sendTurn({
      threadId,
      input: "steer",
      expectedTurnId: TurnId.makeUnsafe("turn-active"),
      expectedSessionGeneration: 2,
    });
    assert.equal(steerTurn.mock.calls.length, 1);
  }).pipe(
    Effect.provide(
      makeProviderServiceLayerForAdapters(new Map([["codex", { ...codex.adapter, steerTurn }]])),
    ),
  );
});
it("preserves persisted workspace paths exactly", () => {
  assert.equal(readPersistedCwd({ cwd: " /worktree \n" }), " /worktree \n");
  assert.equal(readPersistedCwd({ cwd: "   " }), undefined);
});

it.effect("answers form requests a new session opens while it is still starting", () => {
  const codex = makeFakeCodexAdapter();
  const answers: Array<{ requestId: string; action: string; content?: unknown }> = [];
  const respondToElicitation = vi.fn(
    (
      _threadId: ThreadId,
      requestId: ApprovalRequestId,
      response: { readonly action: "accept" | "decline" | "cancel"; readonly content?: unknown },
    ) =>
      Effect.sync(() => {
        answers.push({ requestId, ...response });
        return "submitted" as const;
      }),
  );
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const threadId = asThreadId("startup-elicitation");
    const opened = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    // The second call falls through to the fake's normal start.
    const startSession = codex.startSession;
    codex.startSession.mockImplementationOnce((input) =>
      Deferred.succeed(opened, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(startSession(input)),
      ),
    );
    const start = yield* service
      .startSession(threadId, {
        provider: "codex",
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      })
      .pipe(Effect.forkChild);
    yield* Deferred.await(opened);
    assert.equal(
      (yield* service.listSessions()).some((session) => session.threadId === threadId),
      false,
    );
    const starting = (yield* service.listStartingWorkspaces()).find(
      (session) => session.threadId === threadId,
    );
    assert.equal(starting?.cwd, process.cwd());
    // Startup is claimed, but provider waits never hold the path lifecycle lock.
    yield* withWorktreeLifecycleLock(process.cwd(), Effect.void).pipe(Effect.timeout("1 second"));

    for (const [requestId, action] of [
      ["startup-submit", "accept"],
      ["startup-decline", "decline"],
      ["startup-cancel", "cancel"],
    ] as const) {
      const result = yield* service.respondToElicitation({
        threadId,
        requestId: asRequestId(requestId),
        generation: 1,
        action,
        ...(action === "accept" ? { content: { token: "abc" } } : {}),
      });
      assert.equal(result, "submitted");
    }
    assert.deepEqual(answers, [
      { requestId: "startup-submit", action: "accept", content: { token: "abc" } },
      { requestId: "startup-decline", action: "decline" },
      { requestId: "startup-cancel", action: "cancel" },
    ]);

    yield* Deferred.succeed(release, undefined);
    const session = yield* Fiber.join(start);
    assert.equal(session.capabilities?.generation, 1);
  }).pipe(
    Effect.provide(
      makeProviderServiceLayerForAdapters(
        new Map([["codex", { ...codex.adapter, respondToElicitation }]]),
      ),
    ),
  );
});
it.effect("stamps and answers a startup form processed before the new binding is written", () => {
  const codex = makeFakeCodexAdapter();
  const respondToElicitation = vi.fn(() => Effect.succeed("submitted" as const));
  const gate = {
    closed: false,
    reached: Deferred.makeUnsafe<void>(),
    open: Deferred.makeUnsafe<void>(),
  };
  const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
  );
  // Holds the binding write of a new session generation while the gate is closed.
  const gatedDirectoryLayer = Layer.effect(
    ProviderSessionDirectory,
    Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory;
      return {
        ...directory,
        upsert: (binding: Parameters<typeof directory.upsert>[0]) =>
          Effect.gen(function* () {
            const payload = binding.runtimePayload as Record<string, unknown> | undefined;
            if (gate.closed && payload && "mcpUnconvergedConfigVersion" in payload) {
              yield* Deferred.succeed(gate.reached, undefined);
              yield* Deferred.await(gate.open);
            }
            return yield* directory.upsert(binding);
          }),
      };
    }),
  ).pipe(Layer.provide(ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer))));
  const registry = makeAdapterRegistryMock({
    codex: { ...codex.adapter, respondToElicitation },
  } as unknown as KindAdapterMap);
  const layer = Layer.mergeAll(
    makeProviderServiceLive().pipe(
      Layer.provide(providerServiceConfigLayer),
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(gatedDirectoryLayer),
      Layer.provide(makeProjectMcpConfigServiceTestLayer()),
    ),
    NodeServices.layer,
  );

  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const threadId = asThreadId("startup-elicitation-gap");
    const start = {
      provider: "codex" as const,
      threadId,
      cwd: process.cwd(),
      runtimeMode: "full-access" as const,
    };
    yield* service.startSession(threadId, start);

    gate.closed = true;
    const restart = yield* service.startSession(threadId, start).pipe(Effect.forkChild);
    yield* Deferred.await(gate.reached);
    assert.equal(service.getStartingSessionIdentity?.(threadId)?.generation, 2);
    // The adapter returned; its form request is processed before generation 2 is stored.
    const requested = yield* Stream.runHead(
      Stream.filter(service.streamEvents, (event) => event.type === "user-input.requested"),
    ).pipe(Effect.forkChild);
    yield* sleep(20);
    codex.emit({
      type: "user-input.requested",
      eventId: asEventId("startup-gap-form"),
      provider: "codex",
      createdAt: new Date().toISOString(),
      threadId,
      requestId: asRequestId("startup-gap-form"),
      payload: { questions: [], elicitation: { mode: "form", message: "Token?", fields: [] } },
    } as unknown as LegacyProviderRuntimeEvent);
    const event = Option.getOrUndefined(yield* Fiber.join(requested));
    assert.equal(
      event?.type === "user-input.requested" ? event.payload.elicitation?.generation : undefined,
      2,
    );
    for (const action of ["accept", "cancel"] as const)
      yield* service.respondToElicitation({
        threadId,
        requestId: asRequestId("startup-gap-form"),
        generation: 2,
        action,
        ...(action === "accept" ? { content: {} } : {}),
      });
    assert.equal(respondToElicitation.mock.calls.length, 2);

    yield* Deferred.succeed(gate.open, undefined);
    const session = yield* Fiber.join(restart);
    assert.equal(session.capabilities?.generation, 2);
  }).pipe(Effect.provide(layer));
});
it.effect(
  "refuses form answers it cannot route to the session that asked, without recovering",
  () => {
    const codex = makeFakeCodexAdapter();
    const respondToElicitation = vi.fn(() => Effect.succeed("submitted" as const));
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const threadId = asThreadId("elicitation-refusals");
      const answer = (generation: number, thread = threadId) =>
        service
          .respondToElicitation({
            threadId: thread,
            requestId: asRequestId("form-1"),
            generation,
            action: "cancel",
          })
          .pipe(Effect.flip);

      const noBinding = yield* answer(1, asThreadId("elicitation-unknown"));
      assert.include(noBinding.message, "no provider session");

      yield* service.startSession(threadId, {
        provider: "codex",
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const stale = yield* answer(0);
      assert.include(stale.message, "earlier provider session");

      // The adapter lost the session; answering must not start a new one.
      yield* codex.stopSession(threadId);
      const inactive = yield* answer(1);
      assert.include(inactive.message, "no longer running");
      assert.equal(codex.startSession.mock.calls.length, 1);
      assert.equal(respondToElicitation.mock.calls.length, 0);
    }).pipe(
      Effect.provide(
        makeProviderServiceLayerForAdapters(
          new Map([["codex", { ...codex.adapter, respondToElicitation }]]),
        ),
      ),
    );
  },
);
it.effect("does not fall back to compaction for explicitly selected unsupported adapters", () => {
  const codex = makeFakeCodexAdapter();
  const compactConversation = vi.fn(() => Effect.succeed({ summary: "unexpected" }));
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const failure = yield* service
      .runOneOffPrompt({
        threadId: asThreadId("summary"),
        provider: "codex",
        prompt: "Summarize",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-luna" },
      })
      .pipe(Effect.flip);
    assert.equal(failure._tag, "ProviderValidationError");
    assert.equal(compactConversation.mock.calls.length, 0);
  }).pipe(
    Effect.provide(
      makeProviderServiceLayerForAdapters(
        new Map([["codex", { ...codex.adapter, compactConversation }]]),
      ),
    ),
  );
});
it.effect(
  "allows a project-only provider while rejecting the same instance in other projects",
  () => {
    const codex = makeFakeCodexAdapter();
    const projectId = ProjectId.makeUnsafe("provider-only-project");
    const settingsLayer = ServerSettingsService.layerTest({
      providers: { codex: { enabled: false } },
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: true } },
        },
      },
    });
    const layer = makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]])).pipe(
      Layer.provideMerge(settingsLayer),
    );
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const threadId = asThreadId("project-only-provider");
      const input = { threadId, provider: "codex" as const, runtimeMode: "full-access" as const };
      const failure = yield* service.startSession(threadId, input).pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderValidationError");
      assert.equal(codex.startSession.mock.calls.length, 0);
      yield* service.startSession(threadId, { ...input, projectId });
      assert.equal(codex.startSession.mock.calls.length, 1);
      const other = asThreadId("other-project-provider");
      const rejected = yield* service
        .startSession(other, {
          ...input,
          threadId: other,
          projectId: ProjectId.makeUnsafe("other-project"),
        })
        .pipe(Effect.result);
      assert.equal(rejected._tag, "Failure");
      assert.equal(codex.startSession.mock.calls.length, 1);
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: {
            providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } },
          },
        },
      });
      const blocked = yield* service
        .sendTurn({ threadId, input: "New work", attachments: [] })
        .pipe(Effect.flip);
      assert.equal(blocked._tag, "ProviderTurnDeliveryError");
      assert.equal(codex.sendTurn.mock.calls.length, 0);
      yield* service.stopSession({ threadId });
    }).pipe(Effect.provide(layer));
  },
);

it.effect("rejects disabled explicit summary instances", () => {
  const codex = makeFakeCodexAdapter();
  const registry = makeAdapterRegistryMock({ codex: codex.adapter });
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const failure = yield* service
      .runOneOffPrompt({
        threadId: asThreadId("summary"),
        provider: "codex",
        prompt: "Summarize",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-luna" },
      })
      .pipe(Effect.flip);
    assert.equal(failure._tag, "ProviderValidationError");
    assert.match(failure.message, /disabled or unsupported/);
  }).pipe(
    Effect.provide(
      makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]]), {
        getInstanceInfo: (instanceId) =>
          registry
            .getInstanceInfo(instanceId)
            .pipe(Effect.map((info) => ({ ...info, enabled: false }))),
      }),
    ),
  );
});
for (const driver of ["codex", "claudeAgent"] as const) {
  it.effect(
    `routes explicit ${driver} one-off selections by instance without source account options`,
    () => {
      const source = makeFakeCodexAdapter("claudeAgent");
      const selected = makeFakeCodexAdapter(driver);
      const requests: Array<ProviderOneOffPromptInput> = [];
      const selectedAdapter = {
        ...selected.adapter,
        runOneOffPrompt: (input: ProviderOneOffPromptInput) =>
          Effect.sync(() => {
            requests.push(input);
            return { text: "notes" };
          }),
      };
      return Effect.gen(function* () {
        const service = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("summary-source");
        yield* directory.upsert({
          threadId,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          runtimePayload: {
            providerOptions: {
              claudeAgent: { binaryPath: "/source/claude" },
              codex: { homePath: "/wrong-account" },
            },
          },
        });
        const modelSelection = {
          instanceId: ProviderInstanceId.make(`${driver}-work`),
          model: driver === "codex" ? "gpt-5.6-luna" : "claude-sonnet-4-6",
          options: [{ id: driver === "codex" ? "reasoningEffort" : "effort", value: "low" }],
        };
        const result = yield* service.runOneOffPrompt({
          threadId,
          ...(driver === "codex" ? { provider: "claudeAgent" as const } : {}),
          model: "gpt-6-astra",
          prompt: "Summarize",
          modelSelection,
        });
        assert.deepStrictEqual(result, { text: "notes" });
        assert.deepStrictEqual(requests, [
          {
            threadId,
            provider: driver,
            prompt: "Summarize",
            model: driver === "codex" ? "gpt-5.6-luna" : "claude-sonnet-4-6",
            modelSelection,
          },
        ]);
        const failure = yield* service
          .runOneOffPrompt({
            threadId,
            provider: driver,
            prompt: "Summarize",
            modelSelection: { ...modelSelection, instanceId: ProviderInstanceId.make("missing") },
          })
          .pipe(Effect.flip);
        assert.equal(failure._tag, "ProviderUnsupportedError");
        assert.equal(requests.length, 1);
        const missingRoute = yield* service
          .runOneOffPrompt({ threadId, prompt: "Summarize" })
          .pipe(Effect.flip);
        assert.equal(missingRoute._tag, "ProviderValidationError");
      }).pipe(
        Effect.provide(
          makeProviderServiceLayerForAdapters(
            new Map([
              ["claudeAgent", source.adapter],
              [`${driver}-work` as ProviderKind, selectedAdapter],
            ]),
          ),
        ),
      );
    },
  );
}

it.effect("keeps legacy one-off provider options from the source binding", () => {
  const selected = makeFakeCodexAdapter();
  const requests: Array<ProviderOneOffPromptInput> = [];
  const adapter = {
    ...selected.adapter,
    runOneOffPrompt: (input: ProviderOneOffPromptInput) =>
      Effect.sync(() => {
        requests.push(input);
        return { text: "notes" };
      }),
  };
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("legacy-summary");
    const providerOptions = { codex: { homePath: "/source-account" } };
    yield* directory.upsert({ threadId, provider: "codex", runtimePayload: { providerOptions } });
    yield* service.runOneOffPrompt({ threadId, provider: "codex", prompt: "Summarize" });
    assert.deepStrictEqual(requests[0]?.providerOptions, providerOptions);
  }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", adapter]]))));
});
it.effect("ProviderServiceLive keeps persisted resumable sessions on startup", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-"));
    const dbPath = path.join(tempDir, "orchestration.sqlite");

    const codex = makeFakeCodexAdapter();
    const registry = makeAdapterRegistryMock({ codex: codex.adapter });

    const persistenceLayer = makeSqlitePersistenceLive(dbPath);
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(persistenceLayer),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));

    yield* Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory;
      yield* directory.upsert({
        provider: "codex",
        threadId: ThreadId.makeUnsafe("thread-stale"),
      });
    }).pipe(Effect.provide(directoryLayer));

    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(providerServiceConfigLayer),
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(makeProjectMcpConfigServiceTestLayer()),
    );

    yield* Effect.gen(function* () {
      yield* ProviderService;
    }).pipe(Effect.provide(providerLayer));

    const persistedProvider = yield* Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory;
      return yield* directory.getProvider(asThreadId("thread-stale"));
    }).pipe(Effect.provide(directoryLayer));
    assert.equal(persistedProvider, "codex");

    const runtime = yield* Effect.gen(function* () {
      const repository = yield* ProviderSessionRuntimeRepository;
      return yield* repository.getByThreadId({ threadId: asThreadId("thread-stale") });
    }).pipe(Effect.provide(runtimeRepositoryLayer));
    assert.equal(Option.isSome(runtime), true);

    const legacyTableRows = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table' AND name = 'provider_sessions'
      `;
    }).pipe(Effect.provide(persistenceLayer));
    assert.equal(legacyTableRows.length, 0);

    fs.rmSync(tempDir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive restores rollback routing after restart using persisted thread mapping",
  () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-restart-"));
      const dbPath = path.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(persistenceLayer),
      );

      const firstCodex = makeFakeCodexAdapter();
      const firstRegistry = makeAdapterRegistryMock({ codex: firstCodex.adapter });

      const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const firstProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(providerServiceConfigLayer),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, firstRegistry)),
        Layer.provide(firstDirectoryLayer),
        Layer.provide(makeProjectMcpConfigServiceTestLayer()),
      );

      const started = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-1");
        const session = yield* provider.startSession(threadId, {
          provider: "codex",
          cwd: process.cwd(),
          runtimeMode: "full-access",
          threadId,
        });
        const turn = yield* provider.sendTurn({
          threadId,
          input: "work across restart",
          attachments: [],
        });
        return { session, turn };
      }).pipe(Effect.provide(firstProviderLayer));

      const persistedAfterStopAll = yield* Effect.gen(function* () {
        const repository = yield* ProviderSessionRuntimeRepository;
        return yield* repository.getByThreadId({ threadId: started.session.threadId });
      }).pipe(Effect.provide(runtimeRepositoryLayer));
      assert.equal(Option.isSome(persistedAfterStopAll), true);
      if (Option.isSome(persistedAfterStopAll)) {
        assert.equal(persistedAfterStopAll.value.status, "stopped");
        assert.deepEqual(persistedAfterStopAll.value.resumeCursor, started.session.resumeCursor);
        const payload = persistedAfterStopAll.value.runtimePayload;
        assert.equal(payload !== null && typeof payload === "object", true);
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
          const payloadRecord = payload as Record<string, unknown>;
          assert.equal(payloadRecord.activeTurnId, started.turn.turnId);
          assert.equal(payloadRecord.lastRuntimeEvent, "provider.stopAll");
          assert.equal(typeof payloadRecord.lastRuntimeEventAt, "string");
        }
      }

      const secondCodex = makeFakeCodexAdapter();
      const secondRegistry = makeAdapterRegistryMock({ codex: secondCodex.adapter });
      const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const secondProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(providerServiceConfigLayer),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, secondRegistry)),
        Layer.provide(secondDirectoryLayer),
        Layer.provide(makeProjectMcpConfigServiceTestLayer()),
      );

      secondCodex.startSession.mockClear();
      secondCodex.rollbackThread.mockClear();

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        yield* provider.rollbackConversation({
          threadId: started.session.threadId,
          numTurns: 1,
        });
      }).pipe(Effect.provide(secondProviderLayer));

      assert.equal(secondCodex.startSession.mock.calls.length, 1);
      const resumedStartInput = secondCodex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, process.cwd());
        assert.deepEqual(startPayload.resumeCursor, started.session.resumeCursor);
        assert.equal(startPayload.threadId, started.session.threadId);
      }
      assert.equal(secondCodex.rollbackThread.mock.calls.length, 1);
      const rollbackCall = secondCodex.rollbackThread.mock.calls[0];
      assert.equal(typeof rollbackCall?.[0], "string");
      assert.equal(rollbackCall?.[1], 1);

      fs.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive shutdown leaves settled stopped sessions untouched", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-settled-"));
    const persistenceLayer = makeSqlitePersistenceLive(path.join(tempDir, "orchestration.sqlite"));
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(persistenceLayer),
    );
    const settledThreadId = asThreadId("thread-settled");
    const settledRow = {
      threadId: settledThreadId,
      projectId: null,
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      adapterKey: "codex",
      runtimeMode: "full-access",
      status: "stopped",
      lastSeenAt: "2026-01-01T00:00:00.000Z",
      mcpEffectiveConfigVersion: null,
      launchFingerprint: null,
      resumeCursor: { threadId: "provider-thread-settled" },
      runtimePayload: {
        lastRuntimeEvent: "provider.stopSession",
        lastRuntimeEventAt: "2026-01-01T00:00:00.000Z",
      },
    } as const;
    yield* Effect.gen(function* () {
      const repository = yield* ProviderSessionRuntimeRepository;
      yield* repository.upsert(settledRow);
    }).pipe(Effect.provide(runtimeRepositoryLayer));

    const codex = makeFakeCodexAdapter();
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(providerServiceConfigLayer),
      Layer.provide(
        Layer.succeed(ProviderAdapterRegistry, makeAdapterRegistryMock({ codex: codex.adapter })),
      ),
      Layer.provide(ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer))),
      Layer.provide(makeProjectMcpConfigServiceTestLayer()),
    );
    const liveThreadId = asThreadId("thread-live");
    yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      yield* provider.startSession(liveThreadId, {
        provider: "codex",
        cwd: process.cwd(),
        runtimeMode: "full-access",
        threadId: liveThreadId,
      });
    }).pipe(Effect.provide(providerLayer));

    const [settled, live] = yield* Effect.gen(function* () {
      const repository = yield* ProviderSessionRuntimeRepository;
      return [
        yield* repository.getByThreadId({ threadId: settledThreadId }),
        yield* repository.getByThreadId({ threadId: liveThreadId }),
      ] as const;
    }).pipe(Effect.provide(runtimeRepositoryLayer));
    assert.equal(Option.getOrUndefined(settled)?.lastSeenAt, settledRow.lastSeenAt);
    assert.deepEqual(Option.getOrUndefined(settled)?.runtimePayload, settledRow.runtimePayload);
    assert.equal(Option.getOrUndefined(live)?.status, "stopped");
    assert.equal(
      (Option.getOrUndefined(live)?.runtimePayload as Record<string, unknown> | undefined)
        ?.lastRuntimeEvent,
      "provider.stopAll",
    );

    fs.rmSync(tempDir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

routing.layer("ProviderServiceLive routing", (it) => {
  it.effect("does not recover an idle or stopped binding just to interrupt", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("stop-without-recovery");
      yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        runtimeMode: "full-access",
      });
      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      yield* provider.interruptTurn({ threadId });
      assert.equal(routing.codex.startSession.mock.calls.length, 0);
      yield* provider.stopSession({ threadId });
      yield* provider.interruptTurn({ threadId });
      assert.equal(routing.codex.startSession.mock.calls.length, 0);
    }),
  );

  it.effect("adds authorized local attachment paths only at the adapter boundary", () => {
    const codex = makeFakeCodexAdapter("codex");
    const layer = makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]]));
    const attachment: ChatAttachment = {
      type: "image",
      id: "thread-provider-context-12345678-1234-1234-1234-123456789abc",
      name: "screen shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const attachmentPath = path.join(
      os.tmpdir(),
      `f5-provider-service-tests-${process.pid}`,
      "attachments",
      `${attachment.id}.png`,
    );

    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-provider-context");
      fs.mkdirSync(path.dirname(attachmentPath), { recursive: true });
      fs.writeFileSync(attachmentPath, Uint8Array.from([1, 2, 3, 4]));

      yield* provider.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId,
        input: "Inspect this image",
        attachments: [attachment],
      });

      const adapterInput = codex.sendTurn.mock.calls.at(-1)?.[0];
      assert.equal(adapterInput?.resolvedAttachments?.length, 1);
      assert.deepEqual(adapterInput?.resolvedAttachments?.[0], {
        ...attachment,
        localPath: attachmentPath,
      });
      yield* provider.respondToUserInput({
        threadId,
        requestId: asRequestId("answer-with-media"),
        answers: { choices: ["A", "B"], record: { answers: ["C"] }, scalar: "D" },
        attachments: [attachment],
      });
      assert.deepEqual(codex.respondToUserInput.mock.calls.at(-1)?.[2], {
        choices: { answers: ["A", "B", `saved at ${attachmentPath}`] },
        record: { answers: ["C", `saved at ${attachmentPath}`] },
        scalar: { answers: ["D", `saved at ${attachmentPath}`] },
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (fs.existsSync(attachmentPath)) {
            fs.unlinkSync(attachmentPath);
          }
        }),
      ),
      Effect.provide(layer),
    );
  });

  for (const kind of ["codex", "claudeAgent", "opencode"] as const) {
    it.effect(`delivers 40 MiB PDF and HEIC paths plus image overflow to ${kind}`, () => {
      const adapter = makeFakeCodexAdapter(kind);
      const layer = makeProviderServiceLayerForAdapters(new Map([[kind, adapter.adapter]]));
      const threadId = asThreadId(`media-${kind}`);
      const root = path.join(
        os.tmpdir(),
        `f5-provider-service-tests-${process.pid}`,
        "attachments",
      );
      const attachments: ChatAttachment[] = [
        {
          type: "file",
          id: `${threadId}-12345678-1234-1234-1234-123456789abc`,
          name: "document.pdf",
          mimeType: "application/pdf",
          sizeBytes: 40 * 1024 * 1024,
        },
        {
          type: "file",
          id: `${threadId}-12345678-1234-1234-1234-123456789abd`,
          name: "photo.heic",
          mimeType: "application/octet-stream",
          sizeBytes: 16,
        },
        ...Array.from({ length: 21 }, (_, i) => ({
          type: "image" as const,
          id: `${threadId}-12345678-1234-1234-1234-${String(i).padStart(12, "0")}`,
          name: `${i}.png`,
          mimeType: "image/png",
          sizeBytes: 4,
        })),
      ];
      const files = attachments.map((file) =>
        path.join(
          root,
          `${file.id}${file.type === "image" ? ".png" : file.name.endsWith(".pdf") ? ".pdf" : ".bin"}`,
        ),
      );
      return Effect.gen(function* () {
        const provider = yield* ProviderService;
        fs.mkdirSync(root, { recursive: true });
        files.forEach((file, i) => {
          fs.writeFileSync(file, "file");
          fs.truncateSync(file, attachments[i]!.sizeBytes);
        });
        yield* provider.startSession(threadId, {
          threadId,
          provider: kind,
          runtimeMode: "full-access",
        });
        yield* provider.sendTurn({ threadId, input: "Inspect these files", attachments });
        const sent = adapter.sendTurn.mock.calls.at(-1)?.[0];
        assert.equal(sent?.resolvedAttachments?.length, 23);
        assert.equal(sent?.attachments?.filter((file) => file.type === "image").length, 20);
        assert.equal(
          sent?.attachments?.filter((file) => file.type === "file").length,
          kind === "opencode" ? 1 : 0,
        );
        assert.deepEqual(
          sent?.resolvedAttachments?.map((file) => file.localPath),
          files,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() =>
            files.forEach((file) => {
              if (fs.existsSync(file)) fs.unlinkSync(file);
            }),
          ),
        ),
        Effect.provide(layer),
      );
    });
  }

  it.effect("fails the turn when a referenced attachment file is missing", () => {
    const codex = makeFakeCodexAdapter("codex");
    const layer = makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]]));
    const attachment: ChatAttachment = {
      type: "image",
      id: "thread-missing-context-12345678-1234-1234-1234-123456789abc",
      name: "missing.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };

    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-missing-context");
      yield* provider.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
      });
      const result = yield* provider
        .sendTurn({
          threadId,
          input: "Inspect this image",
          attachments: [attachment],
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure._tag, "ProviderValidationError");
        assert.match(result.failure.message, /no longer available/);
      }
      assert.equal(codex.sendTurn.mock.calls.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "reloads MCP through each binding's own instance and advances on a reached reload",
    () => {
      const defaultClaude = makeFakeCodexAdapter("claudeAgent");
      const customClaude = makeFakeCodexAdapter("claudeAgent");
      const customInstance = ProviderInstanceId.makeUnsafe("claude-work");
      const layer = makeProviderServiceLayerForAdapters(
        new Map([["claudeAgent", defaultClaude.adapter]]),
        {
          getByInstance: (instanceId) =>
            instanceId === customInstance
              ? Effect.succeed(customClaude.adapter)
              : Effect.succeed(defaultClaude.adapter),
        },
      );

      return Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const projectId = ProjectId.makeUnsafe("project-custom-instance");
        const threadId = asThreadId("thread-custom-instance");
        yield* directory.upsert({
          provider: "claudeAgent",
          providerInstanceId: customInstance,
          projectId,
          threadId,
          status: "running",
          runtimeMode: "full-access",
          mcpEffectiveConfigVersion: "older-version",
        });
        defaultClaude.hasSession.mockImplementation(() => Effect.succeed(false));
        customClaude.hasSession.mockImplementation(() => Effect.succeed(true));
        // A broken server: retrying cannot fix it, and neither can a restart.
        customClaude.reloadMcpConfig.mockImplementation(() =>
          Effect.succeed({
            converged: false,
            restartRequired: false,
            servers: [{ name: "docs", status: "failed", owned: true, error: "spawn ENOENT" }],
            errors: [{ server: "docs", message: "spawn ENOENT" }],
          }),
        );

        const outcome = yield* provider.reloadMcpConfigForProject({
          provider: "claudeAgent",
          projectId,
          retry: false,
        });

        assert.equal(defaultClaude.reloadMcpConfig.mock.calls.length, 0);
        assert.equal(customClaude.reloadMcpConfig.mock.calls.length, 1);
        assert.equal(outcome.sessions[0]?.result.converged, false);
        // The failure is reported, but the version advances so no restart is scheduled.
        const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
        assert.equal(binding?.mcpEffectiveConfigVersion, "mcp-version-test");
        // ...and is marked unconverged, so an explicit Apply still retries it.
        assert.equal(
          readPersistedUnconvergedMcpConfigVersion(binding?.runtimePayload),
          "mcp-version-test",
        );

        // Once the server is fixed, a converged retry clears the mark.
        customClaude.reloadMcpConfig.mockImplementation(() =>
          Effect.succeed({ converged: true, restartRequired: false, servers: [], errors: [] }),
        );
        yield* provider.reloadMcpConfigForProject({
          provider: "claudeAgent",
          projectId,
          retry: false,
        });
        const retried = Option.getOrUndefined(yield* directory.getBinding(threadId));
        // The version write kept the binding on its own instance.
        assert.equal(retried?.providerInstanceId, customInstance);
        assert.equal(customClaude.reloadMcpConfig.mock.calls.length, 2);
        assert.equal(readPersistedUnconvergedMcpConfigVersion(retried?.runtimePayload), undefined);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("rejects unsupported runtime modes before starting a provider", () => {
    const cursor = makeFakeCodexAdapter("cursor");
    const layer = makeProviderServiceLayerForAdapters(new Map([["cursor", cursor.adapter]]));

    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-cursor-auto");
      const result = yield* provider
        .startSession(threadId, {
          threadId,
          provider: "cursor",
          runtimeMode: "auto",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure._tag, "ProviderValidationError");
        assert.equal(result.failure.message.includes("Auto review is not available"), true);
      }
      assert.equal(cursor.startSession.mock.calls.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("stops stale cross-provider sessions before starting a new provider session", () => {
    const codex = makeFakeCodexAdapter("codex");
    const claude = makeFakeCodexAdapter("claudeAgent");
    const layer = makeProviderServiceLayerForAdapters(
      new Map([
        ["codex", codex.adapter],
        ["claudeAgent", claude.adapter],
      ]),
    );

    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-cross-provider");

      yield* claude.adapter.startSession({
        threadId,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* provider.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
      });

      assert.equal(claude.stopSession.mock.calls.length, 1);
      assert.deepEqual(claude.stopSession.mock.calls[0], [threadId]);
      assert.equal(codex.startSession.mock.calls.length, 1);

      const reverseThreadId = asThreadId("thread-cross-provider-reverse");
      yield* codex.adapter.startSession({
        threadId: reverseThreadId,
        provider: "codex",
        runtimeMode: "full-access",
      });

      yield* provider.startSession(reverseThreadId, {
        threadId: reverseThreadId,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      assert.deepEqual(codex.stopSession.mock.calls[0], [reverseThreadId]);
      assert.equal(claude.startSession.mock.calls.length, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not start a new provider session when stale cross-provider cleanup fails", () => {
    const codex = makeFakeCodexAdapter("codex");
    const claude = makeFakeCodexAdapter("claudeAgent");
    claude.stopSession.mockImplementation((threadId) =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "claudeAgent",
          method: "stopSession",
          detail: `failed to stop ${threadId}`,
        }),
      ),
    );
    const layer = makeProviderServiceLayerForAdapters(
      new Map([
        ["codex", codex.adapter],
        ["claudeAgent", claude.adapter],
      ]),
    );

    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-cross-provider-failure");

      yield* claude.adapter.startSession({
        threadId,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const result = yield* Effect.result(
        provider.startSession(threadId, {
          threadId,
          provider: "codex",
          runtimeMode: "full-access",
        }),
      );

      assert.equal(result._tag, "Failure");
      assert.equal(codex.startSession.mock.calls.length, 0);
      assert.equal(claude.stopSession.mock.calls.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("records observability metrics for provider session, turn, and runtime events", () =>
    Effect.gen(function* () {
      const before = yield* Metric.snapshot;
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-observability");

      yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        cwd: process.cwd(),
        model: "gpt-5-codex",
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId,
        input: "hello observability",
        model: "gpt-5-codex",
        attachments: [],
      });

      const after = yield* Metric.snapshot;
      assert.equal(
        counterValue(after, "t3_provider_sessions_total", {
          provider: "codex",
          operation: "start",
          outcome: "success",
        }) -
          counterValue(before, "t3_provider_sessions_total", {
            provider: "codex",
            operation: "start",
            outcome: "success",
          }),
        1,
      );
      assert.equal(
        counterValue(after, "t3_provider_turns_total", {
          provider: "codex",
          modelFamily: "gpt",
          operation: "send",
          outcome: "success",
        }) -
          counterValue(before, "t3_provider_turns_total", {
            provider: "codex",
            modelFamily: "gpt",
            operation: "send",
            outcome: "success",
          }),
        1,
      );
      assert.equal(
        histogramCount(after, "t3_provider_turn_duration", {
          provider: "codex",
          modelFamily: "gpt",
          operation: "send",
        }) -
          histogramCount(before, "t3_provider_turn_duration", {
            provider: "codex",
            modelFamily: "gpt",
            operation: "send",
          }),
        1,
      );

      yield* provider.stopSession({ threadId });
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();
      routing.codex.stopSession.mockClear();
    }),
  );

  it.effect("routes provider operations, preserves stopped bindings, and recovers after stop", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: "codex",
        threadId: asThreadId("thread-1"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      assert.equal(session.provider, "codex");

      const sessions = yield* provider.listSessions();
      assert.equal(sessions.length, 1);

      const directory = yield* ProviderSessionDirectory;
      yield* directory.upsert({
        threadId: asThreadId("historical-only"),
        provider: "codex",
        runtimeMode: "full-access",
        status: "stopped",
      });
      const listThreadIds = vi.spyOn(directory, "listThreadIds");
      const getBinding = vi.spyOn(directory, "getBinding");
      try {
        yield* provider.listSessions();
        assert.equal(listThreadIds.mock.calls.length, 0);
        assert.deepEqual(getBinding.mock.calls, [[session.threadId]]);
      } finally {
        listThreadIds.mockRestore();
        getBinding.mockRestore();
      }

      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);

      yield* provider.interruptTurn({ threadId: session.threadId });
      assert.deepEqual(routing.codex.interruptTurn.mock.calls, [[session.threadId, undefined]]);

      yield* provider.respondToRequest({
        threadId: session.threadId,
        requestId: asRequestId("req-1"),
        decision: "accept",
      });
      assert.deepEqual(routing.codex.respondToRequest.mock.calls, [
        [session.threadId, asRequestId("req-1"), "accept"],
      ]);

      yield* provider.respondToUserInput({
        threadId: session.threadId,
        requestId: asRequestId("req-user-input-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
      });
      assert.deepEqual(routing.codex.respondToUserInput.mock.calls, [
        [
          session.threadId,
          asRequestId("req-user-input-1"),
          {
            sandbox_mode: "workspace-write",
          },
        ],
      ]);

      yield* provider.rollbackConversation({
        threadId: session.threadId,
        numTurns: 0,
      });

      yield* provider.stopSession({ threadId: session.threadId });
      const stoppedRuntime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(stoppedRuntime), true);
      if (Option.isSome(stoppedRuntime)) {
        assert.equal(stoppedRuntime.value.status, "stopped");
        assert.match(stoppedRuntime.value.launchFingerprint ?? "", /^[a-f0-9]{64}$/);
        const payload = stoppedRuntime.value.runtimePayload;
        assert.equal(payload !== null && typeof payload === "object", true);
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
          const runtimePayload = payload as {
            activeTurnId?: string | null;
            lastRuntimeEvent?: string | null;
          };
          assert.equal(runtimePayload.activeTurnId, `turn-${String(session.threadId)}`);
          assert.equal(runtimePayload.lastRuntimeEvent, "provider.stopSession");
        }
      }

      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      const sendAfterStop = yield* provider.sendTurn({
        threadId: session.threadId,
        input: "after-stop",
        attachments: [],
      });
      assert.equal(sendAfterStop.threadId, session.threadId);
      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("resumes an idle Codex cursor for compaction without a wake-up turn", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-resume-compact");
      const session = yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();
      yield* provider.resumeForCompaction!(threadId);
      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      assert.deepEqual(
        routing.codex.startSession.mock.calls[0]?.[0].resumeCursor,
        session.resumeCursor,
      );
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
    }),
  );

  it.effect("routes provider thread reads and recovers stale sessions before reading", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-read"), {
        provider: "codex",
        threadId: asThreadId("thread-read"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      const firstSnapshot = yield* provider.readThread(session.threadId);
      assert.equal(firstSnapshot.threadId, session.threadId);
      assert.equal(routing.codex.readThread.mock.calls.length, 1);
      assert.deepEqual(routing.codex.readThread.mock.calls[0], [session.threadId]);

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.readThread.mockClear();

      const recoveredSnapshot = yield* provider.readThread(session.threadId);
      assert.equal(recoveredSnapshot.threadId, session.threadId);
      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      assert.equal(routing.codex.readThread.mock.calls.length, 1);
      assert.deepEqual(routing.codex.readThread.mock.calls[0], [session.threadId]);
    }),
  );

  it.effect("settles a persisted active turn before recovering its provider session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-orphaned-recovery");
      const session = yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        runtimeMode: "full-access",
      });
      const turn = yield* provider.sendTurn({
        threadId,
        input: "keep working",
        attachments: [],
      });

      const terminalEventFiber = yield* Stream.runHead(
        Stream.filter(provider.streamEvents, (event) => event.type === "session.exited"),
      ).pipe(Effect.forkChild);
      yield* sleep(20);
      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();

      yield* provider.readThread(threadId);
      const terminalEvent = Option.getOrUndefined(yield* Fiber.join(terminalEventFiber));

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      assert.equal(terminalEvent?.type, "session.exited");
      assert.equal(terminalEvent?.threadId, threadId);
      assert.equal(terminalEvent?.turnId, turn.turnId);
      assert.equal(
        terminalEvent?.eventId,
        `provider:orphaned-session-exit:${threadId}:${turn.turnId}`,
      );
      assert.equal(session.resumeCursor !== undefined, true);
    }),
  );

  it.effect("refuses mismatched recovery evidence and forwards the explicit interrupt", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-orphaned-mismatch");
      yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId,
        input: "keep working",
        attachments: [],
      });
      yield* routing.codex.stopAll();
      routing.codex.interruptTurn.mockClear();

      const projectedTurnId = asTurnId("turn-from-projection");
      yield* provider.interruptTurn({ threadId, turnId: projectedTurnId });

      assert.deepEqual(routing.codex.interruptTurn.mock.calls, [[threadId, projectedTurnId]]);
    }),
  );

  const startStoppedTurn = (threadId: ThreadId, options: { readonly sendTurn: boolean }) =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        runtimeMode: "full-access",
      });
      const turn = options.sendTurn
        ? yield* provider.sendTurn({ threadId, input: "keep working", attachments: [] })
        : undefined;
      // Stopping a live session keeps the persisted active turn for recovery.
      yield* provider.stopSession({ threadId });
      routing.codex.interruptTurn.mockClear();
      return turn?.turnId;
    });
  const nextOrphanedSettlement = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      return yield* Stream.runHead(
        Stream.filter(
          provider.streamEvents,
          (event) =>
            event.type === "session.exited" &&
            event.threadId === threadId &&
            event.eventId.startsWith("provider:orphaned-session-exit:"),
        ),
      ).pipe(Effect.forkChild);
    });

  it.effect("settles the persisted active turn when interrupting a stopped session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-stopped-interrupt");
      const turnId = yield* startStoppedTurn(threadId, { sendTurn: true });
      const settlement = yield* nextOrphanedSettlement(threadId);
      yield* sleep(20);

      yield* provider.interruptTurn({ threadId, turnId: turnId! });
      const event = Option.getOrUndefined(yield* Fiber.join(settlement));

      assert.equal(routing.codex.interruptTurn.mock.calls.length, 0);
      assert.equal(event?.type, "session.exited");
      assert.equal(event?.turnId, turnId);
      assert.equal(event?.eventId, `provider:orphaned-session-exit:${threadId}:${turnId}`);
      // Like recovery, ingestion gates it on the projected turn, not a generation.
      assert.equal(event?.sessionGeneration, undefined);
    }),
  );

  it.effect("settles the persisted active turn when stopping an already stopped session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-stopped-stop");
      const turnId = yield* startStoppedTurn(threadId, { sendTurn: true });
      const settlement = yield* nextOrphanedSettlement(threadId);
      yield* sleep(20);

      yield* provider.stopSession({ threadId });
      const event = Option.getOrUndefined(yield* Fiber.join(settlement));

      assert.equal(event?.turnId, turnId);
    }),
  );

  // Each thread's runtime events stay ordered, so a later settlement on the
  // same thread proves no earlier one was queued (no timing-based "absence").
  it.effect("does not settle a stopped session for a conflicting turn", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-stopped-conflict");
      const persisted = yield* startStoppedTurn(threadId, { sendTurn: true });
      const settlement = yield* nextOrphanedSettlement(threadId);
      yield* sleep(20);
      yield* provider.interruptTurn({ threadId, turnId: asTurnId("turn-from-elsewhere") });
      yield* provider.stopSession({ threadId });
      assert.equal(Option.getOrUndefined(yield* Fiber.join(settlement))?.turnId, persisted);
    }),
  );

  it.effect("lets a control-origin stop settle the captured turn of a stopped session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-stopped-control-stop");
      const session = yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        runtimeMode: "full-access",
      });
      const turn = yield* provider.sendTurn({ threadId, input: "keep working", attachments: [] });
      yield* provider.stopSession({ threadId });
      const settlement = yield* nextOrphanedSettlement(threadId);
      yield* sleep(20);
      const origin = {
        threadId,
        provider: "codex",
        instanceId: "codex",
        generation: session.capabilities!.generation,
        activeTurnId: turn.turnId,
      };

      yield* provider
        .stopSession({ threadId })
        .pipe(Effect.provideService(ProviderControlTarget, origin));
      assert.equal(Option.getOrUndefined(yield* Fiber.join(settlement))?.turnId, turn.turnId);
    }),
  );

  it.effect("still refuses a control-origin interrupt when a live session holds another turn", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-live-control-interrupt");
      const session = yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({ threadId, input: "keep working", attachments: [] });
      routing.codex.interruptTurn.mockClear();
      const error = yield* provider.interruptTurn({ threadId }).pipe(
        Effect.provideService(ProviderControlTarget, {
          threadId,
          provider: "codex",
          instanceId: "codex",
          generation: session.capabilities!.generation,
          activeTurnId: "turn-no-longer-running",
        }),
        Effect.flip,
      );
      assert.equal(error._tag, "ProviderValidationError");
      assert.equal(routing.codex.interruptTurn.mock.calls.length, 0);
    }),
  );

  it.effect("does not settle a stopped session when no turn is named or persisted", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-stopped-idle");
      yield* startStoppedTurn(threadId, { sendTurn: false });
      const settlement = yield* nextOrphanedSettlement(threadId);
      yield* sleep(20);
      yield* provider.interruptTurn({ threadId });
      yield* provider.stopSession({ threadId });
      const marker = asTurnId("turn-named-by-projection");
      yield* provider.interruptTurn({ threadId, turnId: marker });
      assert.equal(Option.getOrUndefined(yield* Fiber.join(settlement))?.turnId, marker);
    }),
  );

  it.effect("recovers stale persisted sessions for rollback by resuming thread identity", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: "codex",
        threadId: asThreadId("thread-1"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* routing.codex.stopSession(initial.threadId);
      routing.codex.startSession.mockClear();
      routing.codex.rollbackThread.mockClear();

      yield* provider.rollbackConversation({
        threadId: initial.threadId,
        numTurns: 1,
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, process.cwd());
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.rollbackThread.mock.calls.length, 1);
      const rollbackCall = routing.codex.rollbackThread.mock.calls[0];
      assert.equal(rollbackCall?.[1], 1);
    }),
  );

  it.effect("admits a new turn only once an in-place branch switch releases its directory", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-admission-lock");
      yield* provider.startSession(threadId, {
        threadId,
        provider: "codex",
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const calls = routing.codex.sendTurn.mock.calls.length;
      // Stands in for a switch holding the lock between validation and checkout.
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const switching = yield* withWorktreeLifecycleLock(
        process.cwd(),
        Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const send = yield* provider
        .sendTurn({ threadId, input: "Peer work", attachments: [] })
        .pipe(Effect.forkChild);
      // Real time, not the test clock: give the send every chance to run.
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 150)));
      assert.equal(routing.codex.sendTurn.mock.calls.length, calls);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(switching);
      yield* Fiber.join(send);
      assert.equal(routing.codex.sendTurn.mock.calls.length, calls + 1);
    }),
  );

  it.effect("recovers stale sessions for sendTurn using persisted cwd", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: "codex",
        threadId: asThreadId("thread-1"),
        cwd: process.cwd(),
        model: "gpt-5.3-codex",
        modelOptions: { codex: { reasoningEffort: "high" } },
        providerOptions: { codex: { homePath: "/tmp/codex-recovery-home" } },
        projectTitle: "Project title",
        threadTitle: "Recovery thread",
        priorWorkSummary: "Earlier work",
        runtimeMode: "full-access",
      });

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          projectTitle?: string;
          threadTitle?: string;
          priorWorkSummary?: string;
          model?: string;
          modelOptions?: { codex?: { reasoningEffort?: string } };
          providerOptions?: { codex?: { homePath?: string } };
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, process.cwd());
        assert.equal(startPayload.projectTitle, "Project title");
        assert.equal(startPayload.threadTitle, "Recovery thread");
        assert.equal(startPayload.priorWorkSummary, "Earlier work");
        assert.equal(startPayload.model, "gpt-5.3-codex");
        assert.equal(startPayload.modelOptions?.codex?.reasoningEffort, "high");
        assert.equal(startPayload.providerOptions?.codex?.homePath, "/tmp/codex-recovery-home");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("reports a failed sendTurn recovery as not sent", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: "codex",
        threadId: asThreadId("thread-1"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* routing.codex.stopAll();
      routing.codex.sendTurn.mockClear();
      routing.codex.startSession.mockImplementationOnce(
        () =>
          Effect.fail(
            new ProviderAdapterProcessError({
              provider: "codex",
              threadId: initial.threadId,
              detail: "The saved conversation cannot be resumed.",
            }),
          ) as never,
      );

      const error = yield* Effect.flip(
        provider.sendTurn({ threadId: initial.threadId, input: "resume", attachments: [] }),
      );

      assert.deepInclude(error, {
        _tag: "ProviderTurnDeliveryError",
        certainty: "not_sent",
        retryable: false,
        detail: "The saved conversation cannot be resumed. This message was not sent.",
      });
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
    }),
  );

  it.effect("preserves Codex recovery context after the first turn", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const initial = yield* provider.startSession(asThreadId("thread-first-turn"), {
        provider: "codex",
        threadId: asThreadId("thread-first-turn"),
        cwd: process.cwd(),
        projectTitle: "Project title",
        priorWorkSummary: "Earlier work",
        restoredTasks: ["[pending] Finish the task"],
        providerOptions: {
          codex: {
            homePath: "/tmp/codex-home",
          },
        },
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "hello",
        attachments: [],
      });

      const persistedRuntime = yield* runtimeRepository.getByThreadId({
        threadId: initial.threadId,
      });
      assert.equal(Option.isSome(persistedRuntime), true);
      if (Option.isSome(persistedRuntime)) {
        const payload = persistedRuntime.value.runtimePayload;
        assert.equal(payload !== null && typeof payload === "object", true);
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
          const runtimePayload = payload as {
            firstTurnSent?: boolean;
          };
          assert.equal(runtimePayload.firstTurnSent, true);
        }
      }

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          projectTitle?: string;
          priorWorkSummary?: string;
          restoredTasks?: ReadonlyArray<string>;
          cwd?: string;
          providerOptions?: {
            codex?: {
              homePath?: string;
            };
          };
        };
        assert.equal(startPayload.projectTitle, "Project title");
        assert.equal(startPayload.priorWorkSummary, "Earlier work");
        assert.deepEqual(startPayload.restoredTasks, ["[pending] Finish the task"]);
        assert.equal(startPayload.cwd, process.cwd());
        assert.equal(startPayload.providerOptions?.codex?.homePath, "/tmp/codex-home");
      }

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume again",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const secondResumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(
        typeof secondResumedStartInput === "object" && secondResumedStartInput !== null,
        true,
      );
      if (secondResumedStartInput && typeof secondResumedStartInput === "object") {
        const startPayload = secondResumedStartInput as {
          projectTitle?: string;
          priorWorkSummary?: string;
          restoredTasks?: ReadonlyArray<string>;
          cwd?: string;
          providerOptions?: {
            codex?: {
              homePath?: string;
            };
          };
        };
        assert.equal(startPayload.projectTitle, "Project title");
        assert.equal(startPayload.priorWorkSummary, "Earlier work");
        assert.deepEqual(startPayload.restoredTasks, ["[pending] Finish the task"]);
        assert.equal(startPayload.cwd, process.cwd());
        assert.equal(startPayload.providerOptions?.codex?.homePath, "/tmp/codex-home");
      }
    }),
  );

  it.effect("preserves absent start config fields and records sanitized clears as null", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const threadId = asThreadId("thread-start-config");

      yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        model: "gpt-5.3-codex",
        modelOptions: { codex: { reasoningEffort: "high" } },
        providerOptions: { codex: { homePath: "/tmp/codex-start-config" } },
        runtimeMode: "full-access",
      });
      yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        providerOptions: undefined,
        runtimeMode: "full-access",
      });

      const preserved = yield* runtimeRepository.getByThreadId({ threadId });
      assert.equal(Option.isSome(preserved), true);
      if (Option.isSome(preserved)) {
        const payload = preserved.value.runtimePayload as {
          startConfig?: Record<string, unknown>;
        };
        assert.deepEqual(payload.startConfig, {
          providerOptions: { codex: { homePath: "/tmp/codex-start-config" } },
          modelOptions: { codex: { reasoningEffort: "high" } },
          model: "gpt-5.3-codex",
        });
      }

      yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        providerOptions: {
          mcpServers: {
            filesystem: { type: "stdio", command: "node" },
          },
        },
        runtimeMode: "full-access",
      });

      const cleared = yield* runtimeRepository.getByThreadId({ threadId });
      assert.equal(Option.isSome(cleared), true);
      if (Option.isSome(cleared)) {
        const payload = cleared.value.runtimePayload as {
          startConfig?: Record<string, unknown>;
        };
        assert.deepEqual(payload.startConfig, {
          providerOptions: null,
          modelOptions: { codex: { reasoningEffort: "high" } },
          model: "gpt-5.3-codex",
        });
      }
    }),
  );

  it.effect("lists no sessions after adapter runtime clears", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      yield* provider.startSession(asThreadId("thread-1"), {
        provider: "codex",
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });
      yield* provider.startSession(asThreadId("thread-2"), {
        provider: "codex",
        threadId: asThreadId("thread-2"),
        runtimeMode: "full-access",
      });

      yield* routing.codex.stopAll();

      const remaining = yield* provider.listSessions();
      assert.equal(remaining.length, 0);
    }),
  );

  it.effect("persists runtime status transitions in provider_session_runtime", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: "codex",
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const runningRuntime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runningRuntime), true);
      if (Option.isSome(runningRuntime)) {
        assert.equal(runningRuntime.value.status, "running");
        assert.deepEqual(runningRuntime.value.resumeCursor, session.resumeCursor);
        const payload = runningRuntime.value.runtimePayload;
        assert.equal(payload !== null && typeof payload === "object", true);
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
          const runtimePayload = payload as {
            cwd: string;
            model: string | null;
            activeTurnId: string | null;
            lastError: string | null;
            lastRuntimeEvent: string | null;
          };
          assert.equal(runtimePayload.cwd, process.cwd());
          assert.equal(runtimePayload.model, null);
          assert.equal(runtimePayload.activeTurnId, `turn-${String(session.threadId)}`);
          assert.equal(runtimePayload.lastError, null);
          assert.equal(runtimePayload.lastRuntimeEvent, "provider.sendTurn");
        }
      }
    }),
  );

  it.effect("persists the running native turn after accepting a queued follow-up", () =>
    Effect.gen(function* () {
      const service = yield* ProviderService;
      const repository = yield* ProviderSessionRuntimeRepository;
      const threadId = asThreadId("queued-stop");
      yield* service.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
      });
      const running = asTurnId("running-native-turn");
      const queued = asTurnId("queued-native-turn");
      const originalList = routing.codex.listSessions.getMockImplementation()!;
      const originalSend = routing.codex.sendTurn.getMockImplementation()!;
      try {
        routing.codex.listSessions.mockImplementation(() =>
          originalList().pipe(
            Effect.map((sessions) =>
              sessions.map((session) =>
                session.threadId === threadId
                  ? { ...session, status: "running" as const, activeTurnId: running }
                  : session,
              ),
            ),
          ),
        );
        routing.codex.sendTurn.mockReturnValueOnce(Effect.succeed({ threadId, turnId: running }));
        routing.codex.sendTurn.mockReturnValueOnce(Effect.succeed({ threadId, turnId: queued }));
        yield* service.sendTurn({ threadId, input: "work" });
        const accepted = yield* service.sendTurn({ threadId, input: "follow-up" });
        assert.equal(accepted.turnId, queued);
        const row = yield* repository.getByThreadId({ threadId });
        assert(Option.isSome(row));
        assert.equal((row.value.runtimePayload as { activeTurnId: string }).activeTurnId, running);
        yield* service.interruptTurn({ threadId, turnId: running });
        assert.deepEqual(routing.codex.interruptTurn.mock.lastCall, [threadId, running]);
      } finally {
        routing.codex.listSessions.mockImplementation(originalList);
        routing.codex.sendTurn.mockImplementation(originalSend);
      }
    }),
  );
});

let terminalReceiptPersisted = false;
let persistedTerminalFailure: string | undefined;
const durableFanout = makeProviderServiceLayer({
  recordTerminalEvent: (event) =>
    Effect.sync(() => {
      terminalReceiptPersisted = true;
      if (event.type === "turn.completed") persistedTerminalFailure = event.payload.errorMessage;
    }),
});
for (const userStop of [false, true]) {
  it.effect(
    userStop
      ? "keeps a user Stop in flight at the retry deadline from becoming a retry failure"
      : "records a failed turn before the exit of a session stopped for a stalled retry",
    () => {
      const codex = makeFakeCodexAdapter();
      let terminalError: string | undefined;
      const layer = makeProviderServiceLayerForAdapters(
        new Map([["codex", codex.adapter]]),
        {},
        {},
        undefined,
        {
          recordTerminalEvent: (event) =>
            Effect.sync(() => {
              if (event.type === "turn.completed") terminalError = event.payload.errorMessage;
            }),
        },
      );
      return Effect.gen(function* () {
        const provider = yield* ProviderService;
        const repository = yield* ProviderSessionRuntimeRepository;
        const threadId = asThreadId("thread-stalled-retry");
        yield* provider.startSession(threadId, {
          provider: "codex",
          threadId,
          runtimeMode: "full-access",
        });
        const { turnId } = yield* provider.sendTurn({ threadId, input: "Work" });
        const binding = yield* repository.getByThreadId({ threadId });
        assert(Option.isSome(binding));
        const generation = readPersistedSessionGeneration(binding.value.runtimePayload);
        const base = { provider: "codex", threadId, createdAt: new Date().toISOString() } as const;
        const armed = yield* Deferred.make<void>();
        const observed = yield* provider.streamEvents.pipe(
          Stream.filter((event) => event.threadId === threadId),
          Stream.tap((event) =>
            event.providerRetry?.status === "running"
              ? Deferred.succeed(armed, undefined)
              : Effect.void,
          ),
          Stream.takeUntil((event) =>
            userStop ? event.type === "turn.completed" : event.type === "session.exited",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        const list = codex.listSessions.getMockImplementation()!;
        const stop = codex.stopSession.getMockImplementation()!;
        codex.listSessions.mockImplementation(() =>
          list().pipe(
            Effect.map((sessions) =>
              sessions.map((session) =>
                session.threadId === threadId
                  ? { ...session, status: "running", activeTurnId: turnId }
                  : session,
              ),
            ),
          ),
        );
        codex.stopSession.mockImplementationOnce(() =>
          stop(threadId).pipe(
            Effect.andThen(
              Effect.sync(() =>
                codex.emit({
                  ...base,
                  type: "session.exited",
                  eventId: asEventId("evt-stalled-retry-exit"),
                  sessionGeneration: generation,
                  payload: { reason: "Session stopped" },
                }),
              ),
            ),
          ),
        );
        yield* sleep(20);
        codex.emit({
          ...base,
          turnId,
          type: "runtime.warning",
          eventId: asEventId("evt-stalled-retry"),
          payload: { message: "Retrying" },
          providerRetry: { status: "running", delayMs: 60_000, message: "Provider overloaded" },
        });
        yield* Deferred.await(armed);
        if (userStop) {
          yield* TestClock.adjust("959 seconds");
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          codex.interruptTurn.mockImplementationOnce(() =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          );
          const stopping = yield* provider
            .interruptTurn({ threadId, turnId })
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* TestClock.adjust("11 seconds");
          assert.deepEqual(codex.interruptTurn.mock.calls, [[threadId, turnId]]);
          assert.equal(codex.stopSession.mock.calls.length, 0);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(stopping);
          codex.emit({
            ...base,
            turnId,
            type: "turn.completed",
            eventId: asEventId("evt-user-interrupt"),
            payload: { state: "interrupted" },
          });
          const events = Array.from(yield* Fiber.join(observed));
          assert.deepEqual(events.at(-1)?.payload, { state: "interrupted" });
          return;
        }
        yield* TestClock.adjust("16 minutes");
        assert.deepEqual(codex.interruptTurn.mock.lastCall, [threadId, turnId]);
        yield* TestClock.adjust("10 seconds");
        const events = Array.from(yield* Fiber.join(observed));
        const failure = events.at(-2);
        assert.equal(failure?.type, "turn.completed");
        assert.equal(failure?.turnId, turnId);
        assert.deepEqual(failure?.payload, {
          state: "failed",
          errorMessage: "Provider overloaded",
        });
        assert.equal(terminalError, "Provider overloaded");
      }).pipe(Effect.provide(layer));
    },
  );
}

durableFanout.layer("ProviderServiceLive durable terminal fanout", (it) => {
  it.effect("redacts terminal errors before the recovery receipt and subscriber fanout", () =>
    Effect.gen(function* () {
      persistedTerminalFailure = undefined;
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-redacted-terminal");
      yield* provider.startSession(threadId, {
        provider: "codex",
        threadId,
        runtimeMode: "full-access",
      });
      const consumer = yield* provider.streamEvents.pipe(
        Stream.filter((event) => event.threadId === threadId && event.type === "turn.completed"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* sleep(20);
      durableFanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-redacted-terminal"),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId,
        turnId: asTurnId("turn-redacted-terminal"),
        payload: { state: "failed", errorMessage: "clientSecret=private refresh_token=private" },
      });
      const observed = Array.from(yield* Fiber.join(consumer))[0];
      const expected = "clientSecret=[REDACTED] refresh_token=[REDACTED]";
      assert.equal(persistedTerminalFailure, expected);
      assert.equal(observed?.type === "turn.completed" && observed.payload.errorMessage, expected);
    }),
  );
  it.effect("persists terminal events before subscribers observe them", () =>
    Effect.gen(function* () {
      terminalReceiptPersisted = false;
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-durable-terminal"), {
        provider: "codex",
        threadId: asThreadId("thread-durable-terminal"),
        runtimeMode: "full-access",
      });
      const observedPersistedState = yield* Ref.make(false);
      const consumer = yield* Stream.take(provider.streamEvents, 1).pipe(
        Stream.runForEach(() => Ref.set(observedPersistedState, terminalReceiptPersisted)),
        Effect.forkChild,
      );
      yield* sleep(20);

      durableFanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-durable-terminal"),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId: session.threadId,
        turnId: asTurnId("turn-durable-terminal"),
        payload: { state: "completed" },
      });

      yield* Fiber.join(consumer);
      assert.equal(yield* Ref.get(observedPersistedState), true);
    }),
  );
});

const fanout = makeProviderServiceLayer();
fanout.layer("ProviderServiceLive fanout", (it) => {
  it.effect("fans out adapter turn completion events", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: "codex",
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });

      const eventsRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const consumer = yield* Stream.runForEach(provider.streamEvents, (event) =>
        Ref.update(eventsRef, (current) => [...current, event]),
      ).pipe(Effect.forkChild);
      yield* sleep(20);

      const completedEvent: LegacyProviderRuntimeEvent = {
        type: "turn.completed",
        eventId: asEventId("evt-1"),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      };

      fanout.codex.emit(completedEvent);
      yield* sleep(20);

      const events = yield* Ref.get(eventsRef);
      yield* Fiber.interrupt(consumer);

      assert.equal(
        events.some((entry) => entry.type === "turn.completed"),
        true,
      );
    }),
  );

  it.effect("persists resume cursor updates carried on runtime events", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const session = yield* provider.startSession(asThreadId("thread-resume-cursor"), {
        provider: "codex",
        threadId: asThreadId("thread-resume-cursor"),
        runtimeMode: "full-access",
      });

      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-resume-cursor"),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId: session.threadId,
        turnId: asTurnId("turn-resume-cursor"),
        resumeCursor: {
          opaque: "cursor-after-turn",
          turnCount: 1,
        },
        payload: {
          state: "completed",
        },
      });
      yield* sleep(20);

      const binding = yield* directory.getBinding(session.threadId);
      assert.equal(Option.isSome(binding), true);
      if (Option.isSome(binding)) {
        assert.deepEqual(binding.value.resumeCursor, {
          opaque: "cursor-after-turn",
          turnCount: 1,
        });
      }
    }),
  );

  it.effect("fans out canonical runtime events in emission order", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-seq"), {
        provider: "codex",
        threadId: asThreadId("thread-seq"),
        runtimeMode: "full-access",
      });

      const receivedRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const consumer = yield* Stream.take(provider.streamEvents, 3).pipe(
        Stream.runForEach((event) => Ref.update(receivedRef, (current) => [...current, event])),
        Effect.forkChild,
      );
      yield* sleep(20);

      fanout.codex.emit({
        type: "tool.started",
        eventId: asEventId("evt-seq-1"),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        toolKind: "command",
        title: "Ran command",
      });
      fanout.codex.emit({
        type: "tool.completed",
        eventId: asEventId("evt-seq-2"),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        toolKind: "command",
        title: "Ran command",
      });
      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-seq-3"),
        provider: "codex",
        createdAt: new Date().toISOString(),
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      });

      yield* Fiber.join(consumer);
      const received = yield* Ref.get(receivedRef);
      assert.deepEqual(
        received.map((event) => event.eventId),
        [asEventId("evt-seq-1"), asEventId("evt-seq-2"), asEventId("evt-seq-3")],
      );
    }),
  );

  it.effect("keeps subscriber delivery ordered and isolates failing subscribers", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: "codex",
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });

      const receivedByHealthy: string[] = [];
      const expectedEventIds = new Set<string>(["evt-ordered-1", "evt-ordered-2", "evt-ordered-3"]);
      const healthyFiber = yield* Stream.take(provider.streamEvents, 3).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            receivedByHealthy.push(event.eventId);
          }),
        ),
        Effect.forkChild,
      );
      const failingFiber = yield* Stream.take(provider.streamEvents, 1).pipe(
        Stream.runForEach(() => Effect.fail("listener crash")),
        Effect.forkChild,
      );
      yield* sleep(20);

      const events: ReadonlyArray<LegacyProviderRuntimeEvent> = [
        {
          type: "tool.completed",
          eventId: asEventId("evt-ordered-1"),
          provider: "codex",
          createdAt: new Date().toISOString(),
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          toolKind: "command",
          title: "Ran command",
          detail: "echo one",
        },
        {
          type: "message.delta",
          eventId: asEventId("evt-ordered-2"),
          provider: "codex",
          createdAt: new Date().toISOString(),
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          delta: "hello",
        },
        {
          type: "turn.completed",
          eventId: asEventId("evt-ordered-3"),
          provider: "codex",
          createdAt: new Date().toISOString(),
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          status: "completed",
        },
      ];

      for (const event of events) {
        fanout.codex.emit(event);
      }
      const failingResult = yield* Effect.result(Fiber.join(failingFiber));
      assert.equal(failingResult._tag, "Failure");
      yield* Fiber.join(healthyFiber);

      assert.deepEqual(
        receivedByHealthy.filter((eventId) => expectedEventIds.has(eventId)).slice(0, 3),
        ["evt-ordered-1", "evt-ordered-2", "evt-ordered-3"],
      );
    }),
  );

  it.effect("skips stopped bindings when reloading MCP config for a project", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const projectId = ProjectId.makeUnsafe("project-reload");

      yield* directory.upsert({
        provider: "codex",
        projectId,
        threadId: asThreadId("thread-live"),
        status: "running",
        runtimeMode: "full-access",
        runtimePayload: {
          providerOptions: {
            codex: {
              binaryPath: "/tmp/codex",
              homePath: "/tmp/codex-home",
            },
          },
        },
      });

      yield* directory.upsert({
        provider: "codex",
        projectId,
        threadId: asThreadId("thread-stopped"),
        status: "stopped",
        runtimeMode: "full-access",
        runtimePayload: {
          providerOptions: {
            codex: {
              binaryPath: "/tmp/codex",
              homePath: "/tmp/codex-home",
            },
          },
        },
      });

      fanout.codex.hasSession.mockImplementationOnce(() => Effect.succeed(true));
      fanout.codex.reloadMcpConfig.mockReset();
      fanout.codex.reloadMcpConfig.mockImplementation(() =>
        Effect.succeed({ converged: true, restartRequired: false, servers: [], errors: [] }),
      );

      const outcome = yield* provider.reloadMcpConfigForProject({
        provider: "codex",
        projectId,
        providerOptions: {
          codex: {
            binaryPath: "/tmp/codex",
            homePath: "/tmp/codex-home",
          },
        },
      });

      assert.equal(fanout.codex.reloadMcpConfig.mock.calls.length, 1);
      assert.deepEqual(fanout.codex.reloadMcpConfig.mock.calls[0], [
        { threadId: asThreadId("thread-live"), mcpServers: {} },
      ]);
      assert.deepEqual(
        outcome.sessions.map((session) => session.threadId),
        [asThreadId("thread-live")],
      );

      const updatedBinding = yield* directory.getBinding(asThreadId("thread-live"));
      assert.equal(Option.isSome(updatedBinding), true);
      if (Option.isSome(updatedBinding)) {
        assert.equal(updatedBinding.value.mcpEffectiveConfigVersion, "mcp-version-test");
      }
    }),
  );

  it.effect("keeps the MCP config version stale and warns when a session needs a restart", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const projectId = ProjectId.makeUnsafe("project-reload-restart");
      const threadId = asThreadId("thread-mcp-restart");

      yield* directory.upsert({
        provider: "codex",
        projectId,
        threadId,
        status: "running",
        runtimeMode: "full-access",
        mcpEffectiveConfigVersion: "older-version",
      });
      fanout.codex.hasSession.mockImplementationOnce(() => Effect.succeed(true));
      fanout.codex.reloadMcpConfig.mockReset();
      fanout.codex.reloadMcpConfig.mockImplementation(() =>
        Effect.succeed({
          converged: false,
          restartRequired: true,
          servers: [],
          errors: [{ message: "This runtime cannot change MCP servers in place." }],
        }),
      );
      const warning = yield* Stream.runHead(
        Stream.filter(
          provider.streamEvents,
          (event) => event.type === "runtime.warning" && event.threadId === threadId,
        ),
      ).pipe(Effect.forkChild);
      yield* sleep(20);

      // `warn: false` (the post-login loop) only defers retryable warnings.
      const outcome = yield* provider.reloadMcpConfigForProject({
        provider: "codex",
        projectId,
        warn: false,
      });

      // A restart-required result is final: no retries, and it warns at once.
      assert.equal(fanout.codex.reloadMcpConfig.mock.calls.length, 1);
      assert.equal(outcome.sessions[0]?.result.restartRequired, true);
      const binding = yield* directory.getBinding(threadId);
      assert.equal(Option.getOrUndefined(binding)?.mcpEffectiveConfigVersion, "older-version");
      const event = Option.getOrUndefined(yield* Fiber.join(warning));
      assert.equal(
        event?.type === "runtime.warning" && event.payload.message.includes("next idle turn"),
        true,
      );
    }),
  );
});

const validation = makeProviderServiceLayer();
validation.layer("ProviderServiceLive validation", (it) => {
  it.effect("returns ProviderValidationError for invalid input payloads", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const failure = yield* Effect.result(
        provider.startSession(asThreadId("thread-validation"), {
          threadId: asThreadId("thread-validation"),
          provider: "invalid-provider",
          runtimeMode: "full-access",
        } as never),
      );

      assert.equal(failure._tag, "Failure");
      if (failure._tag !== "Failure") {
        return;
      }
      assert.equal(failure.failure._tag, "ProviderValidationError");
      if (failure.failure._tag !== "ProviderValidationError") {
        return;
      }
      assert.equal(failure.failure.operation, "ProviderService.startSession");
      assert.equal(failure.failure.issue.includes("invalid-provider"), true);
    }),
  );

  it.effect("returns concise validation errors for oversized turn input", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      validation.codex.sendTurn.mockClear();

      const failure = yield* Effect.result(
        provider.sendTurn({
          threadId: asThreadId("thread-validation-oversized"),
          input: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1),
        }),
      );

      assert.equal(failure._tag, "Failure");
      if (failure._tag !== "Failure") {
        return;
      }
      assert.equal(failure.failure._tag, "ProviderValidationError");
      if (failure.failure._tag !== "ProviderValidationError") {
        return;
      }
      assert.equal(failure.failure.operation, "ProviderService.sendTurn");
      assert.equal(failure.failure.issue.includes("120,000 character provider input limit"), true);
      assert.equal(failure.failure.issue.length < 240, true);
      assert.equal(validation.codex.sendTurn.mock.calls.length, 0);
    }),
  );

  it.effect("accepts startSession when adapter has not emitted provider thread id yet", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      validation.codex.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
        Effect.sync(() => {
          const now = new Date().toISOString();
          return {
            provider: "codex",
            status: "ready",
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            cwd: input.cwd ?? process.cwd(),
            createdAt: now,
            updatedAt: now,
          } satisfies ProviderSession;
        }),
      );

      const session = yield* provider.startSession(asThreadId("thread-missing"), {
        provider: "codex",
        threadId: asThreadId("thread-missing"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      assert.equal(session.threadId, asThreadId("thread-missing"));

      const runtime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runtime), true);
      if (Option.isSome(runtime)) {
        assert.equal(runtime.value.threadId, session.threadId);
      }
    }),
  );
});

it.effect("blocks session creation and turn dispatch during an account change", () => {
  const fake = makeFakeCodexAdapter("antigravity");
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const threadId = asThreadId("account-guard");
    const instanceId = ProviderInstanceId.make("antigravity");
    yield* service.startSession(threadId, {
      threadId,
      providerInstanceId: instanceId,
      runtimeMode: "full-access",
    });
    const release = beginAccountChange(
      path.join(os.tmpdir(), `f5-provider-service-tests-${process.pid}`),
      instanceId,
    );
    try {
      const sendFailure = yield* service
        .sendTurn({ threadId, input: "hello", attachments: [] })
        .pipe(Effect.flip);
      assert.equal(sendFailure._tag, "ProviderValidationError");
      assert.match(sendFailure.message, /Account change in progress/);
      const startFailure = yield* service
        .startSession(asThreadId("blocked"), {
          threadId: asThreadId("blocked"),
          providerInstanceId: instanceId,
          runtimeMode: "full-access",
        })
        .pipe(Effect.flip);
      assert.match(startFailure.message, /Account change in progress/);
      assert.equal(fake.sendTurn.mock.calls.length, 0);
      assert.equal(fake.startSession.mock.calls.length, 1);
    } finally {
      release();
    }
    yield* service.sendTurn({ threadId, input: "hello", attachments: [] });
    assert.equal(fake.sendTurn.mock.calls.length, 1);
  }).pipe(
    Effect.provide(makeProviderServiceLayerForAdapters(new Map([["antigravity", fake.adapter]]))),
  );
});

it.effect("does not settle an admitted send after its binding disappears", () => {
  const fake = makeFakeCodexAdapter();
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("stable-admission");
    yield* service.startSession(threadId, {
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "full-access",
    });
    const original = directory.getBinding.bind(directory);
    let reads = 0;
    const spy = vi.spyOn(directory, "getBinding").mockImplementation((id) => {
      reads++;
      // A second routing read simulates a concurrent removal/rebind.
      return reads === 1 ? original(id) : Effect.succeed(Option.none());
    });
    try {
      const error = yield* service
        .sendTurn({ threadId, input: "hello", attachments: [] })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderTurnDeliveryError");
      assert.equal(reads, 3);
      assert.equal(fake.sendTurn.mock.calls.length, 0);
    } finally {
      spy.mockRestore();
    }
  }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))));
});

it.effect("does not mark an accepted running usage recovery for another restart continuation", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "f5-recovery-restart-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => fs.rmSync(tempDir, { recursive: true, force: true })),
    );
    const persistence = makeSqlitePersistenceLive(path.join(tempDir, "state.sqlite"));
    const repository = ProviderSessionRuntimeRepositoryLive.pipe(Layer.provide(persistence));
    const directory = ProviderSessionDirectoryLive.pipe(Layer.provide(repository));
    const codex = makeFakeCodexAdapter();
    const listReadySessions = codex.listSessions.getMockImplementation()!;
    codex.listSessions.mockImplementation(() =>
      listReadySessions().pipe(
        Effect.map((sessions) =>
          sessions.map((session) => ({
            ...session,
            status: "running" as const,
            activeTurnId: asTurnId(`turn-${session.threadId}`),
          })),
        ),
      ),
    );

    const registry = makeAdapterRegistryMock({ codex: codex.adapter });
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(providerServiceConfigLayer),
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directory),
      Layer.provide(makeProjectMcpConfigServiceTestLayer()),
      Layer.provide(ServerSettingsService.layerTest({ resumeActiveTurnsAfterRestart: true })),
      Layer.provideMerge(persistence),
    );
    yield* Effect.gen(function* () {
      const service = yield* ProviderService;
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-10-01T00:00:00Z";
      for (const id of ["recovering", "ordinary"]) {
        const threadId = asThreadId(id);
        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model, created_at, last_interaction_at, updated_at) VALUES (${id}, 'project', ${id}, 'gpt-5', ${at}, ${at}, ${at})`;
        yield* service.startSession(threadId, {
          provider: "codex",
          cwd: process.cwd(),
          runtimeMode: "full-access",
          threadId,
        });
        const turn = yield* service.sendTurn({ threadId, input: "continue", attachments: [] });
        const pendingMessageId =
          id === "recovering" ? `usage-resume:${id}:instance:codex:turn:limited` : "user-message";
        yield* sql`INSERT INTO projection_turns (thread_id, turn_id, pending_message_id, state, requested_at, started_at, checkpoint_files_json) VALUES (${id}, ${turn.turnId}, ${pendingMessageId}, 'running', ${at}, ${at}, '[]')`;
      }
      const sessions = yield* service.listSessions();
      assert.equal(sessions.filter((session) => session.activeTurnId !== undefined).length, 2);
    }).pipe(Effect.provide(providerLayer));
    // Disposing the production provider layer runs markRestartTurns before shutdown.
    const markers = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{
        readonly thread_id: string;
      }>`SELECT thread_id FROM restart_turn_markers ORDER BY thread_id`;
    }).pipe(Effect.provide(persistence));
    assert.deepEqual(
      markers.map((row) => row.thread_id),
      ["ordinary"],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("only admits trusted planning compaction on a resumed read-only Codex author", () => {
  const codex = makeFakeCodexAdapter();
  const dispatch = vi.fn(() => Effect.succeed({ native: true }));
  const adapter = {
    ...codex.adapter,
    capabilities: { ...codex.adapter.capabilities, enforcesReadOnlyWorkflow: true },
    executeNativeOperation: dispatch,
    getSessionDiscovery: () =>
      Effect.succeed({
        outcome: "discovered" as const,
        executableVersion: "0.166.0",
      }),
  };
  const layer = makeProviderServiceLayerForAdapters(new Map([["codex", adapter]])).pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
  );
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const threadId = asThreadId("revision-compact");
    yield* provider.startSession(threadId, {
      threadId,
      provider: "codex",
      runtimeMode: "full-access",
      cwd: process.cwd(),
      workflowExecutionProfile: "attended-readonly",
    });
    yield* codex.stopAll();
    const capabilities = yield* provider.resumeForCompaction!(threadId);
    const input = {
      threadId,
      generation: capabilities!.generation,
      operationId: "manual",
      command: { kind: "compact" as const },
    };
    const execute = provider.nativeOperations!.executeWithApply!;
    const refused = yield* Effect.flip(execute(input, () => Effect.void));
    assert.match(refused.message, /unavailable during a workflow stage/);
    const other = yield* Effect.flip(
      execute(
        {
          ...input,
          operationId: "other",
          command: { kind: "fork", targetThreadId: asThreadId("target"), cwd: process.cwd() },
        },
        () => Effect.void,
        undefined,
        { planningRevision: true },
      ),
    );
    assert.match(other.message, /unavailable during a workflow stage/);
    const record = yield* execute(
      { ...input, operationId: "revision" },
      () => Effect.void,
      undefined,
      { planningRevision: true },
    );
    assert.equal(record.state, "completed");
    assert.equal(dispatch.mock.calls.length, 1);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "returns durable admission before native settlement and keeps list polling read-only",
  () => {
    const claude = makeFakeCodexAdapter("claudeAgent");
    let settle!: (result: unknown) => void;
    const dispatch = vi.fn(() =>
      Effect.promise(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      ),
    );
    const adapter = { ...claude.adapter, executeNativeOperation: dispatch };
    const layer = makeProviderServiceLayerForAdapters(new Map([["claudeAgent", adapter]])).pipe(
      Layer.provideMerge(SqlitePersistenceMemory),
    );
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("native-async-readonly-poll");
      yield* provider.startSession(threadId, {
        threadId,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
      });
      const capabilities = yield* provider.getSessionCapabilities(threadId);
      const record = yield* provider.nativeOperations!.execute({
        threadId,
        operationId: "async-fork",
        generation: capabilities!.generation,
        command: {
          kind: "fork",
          targetThreadId: asThreadId("native-async-target"),
          cwd: "/tmp/native-async-target",
        },
      });
      assert.equal(record.state, "requested");
      yield* Effect.promise(() => vi.waitFor(() => assert.equal(dispatch.mock.calls.length, 1)));
      const before = claude.startSession.mock.calls.length;
      const restart = yield* Effect.exit(
        provider.startSession(threadId, {
          threadId,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        }),
      );
      assert.equal(restart._tag, "Failure");
      assert.equal(claude.startSession.mock.calls.length, before);
      yield* provider.stopSession({ threadId });
      for (let index = 0; index < 3; index++) yield* provider.nativeOperations!.list(threadId);
      assert.equal(claude.startSession.mock.calls.length, before);
      settle({ resumeCursor: { resume: "fork-session" } });
      yield* Effect.promise(() =>
        vi.waitFor(async () => {
          const records = await Effect.runPromise(provider.nativeOperations!.list(threadId));
          assert.equal(records[0]?.state, "completed");
        }),
      );
    }).pipe(Effect.provide(layer));
  },
);

for (const kind of [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "opencode",
  "antigravity",
  "muse",
] as const) {
  it.effect(
    `${kind}: controls and another thread progress while transport is unresolved; stopped generations stay stopped`,
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const fake = makeFakeCodexAdapter(kind);
        const steerTurn = vi.fn((input: ProviderAdapterSendTurnInput) =>
          Effect.succeed({ threadId: input.threadId, turnId: input.expectedTurnId! }),
        );
        fake.sendTurn.mockImplementation((input) =>
          Effect.gen(function* () {
            if (input.input === "unresolved") {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(finish);
            }
            return { threadId: input.threadId, turnId: asTurnId(`turn:${input.threadId}`) };
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* ProviderService;
          const directory = yield* ProviderSessionDirectory;
          const threadId = asThreadId(`unresolved:${kind}`);
          const other = asThreadId(`other:${kind}`);
          yield* service.startSession(threadId, {
            threadId,
            provider: kind,
            runtimeMode: "full-access",
          });
          const pending = yield* service
            .sendTurn({ threadId, input: "unresolved" })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(entered);
          yield* service.respondToRequest({
            threadId,
            requestId: asRequestId("approval"),
            decision: "accept",
          });
          yield* service.respondToUserInput({
            threadId,
            requestId: asRequestId("input"),
            answers: { answer: "yes" },
          });
          if (kind !== "opencode")
            yield* service.sendTurn({
              threadId,
              input: "steer",
              expectedTurnId: asTurnId(`turn:${threadId}`),
            });
          yield* service.interruptTurn({ threadId });
          yield* service.startSession(other, {
            threadId: other,
            provider: kind,
            runtimeMode: "full-access",
          });
          yield* service.sendTurn({ threadId: other, input: "unrelated" });
          assert.equal(fake.respondToRequest.mock.calls.length, 1);
          assert.equal(fake.respondToUserInput.mock.calls.length, 1);
          assert.equal(fake.interruptTurn.mock.calls.length, 1);
          assert.equal(steerTurn.mock.calls.length, kind === "opencode" ? 0 : 1);
          yield* service.stopSession({ threadId });
          yield* Deferred.succeed(finish, undefined);
          const outcome = yield* Fiber.join(pending).pipe(Effect.flip);
          assert.equal(outcome._tag, "ProviderTurnDeliveryError");
          const binding = yield* directory.getBinding(threadId);
          assert.equal(Option.isSome(binding) && binding.value.status, "stopped");
        }).pipe(
          Effect.provide(
            makeProviderServiceLayerForAdapters(new Map([[kind, { ...fake.adapter, steerTurn }]])),
          ),
        );
      }),
  );
}

it.effect(
  "owns separate acceptance and terminal-completion signals independently of the waiting caller",
  () => {
    const fake = makeFakeCodexAdapter();
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const threadId = asThreadId("owned-signals");
      yield* service.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
      });
      const handle = yield* service.submitTurn!({ threadId, input: "hello" });
      const accepted = yield* handle.acceptance;
      const completion = yield* handle.completion.pipe(Effect.forkScoped);
      assert.equal(completion.pollUnsafe(), undefined);
      fake.emit({
        type: "turn.completed",
        eventId: asEventId("owned-completed"),
        provider: "codex",
        threadId,
        turnId: accepted.turnId,
        createdAt: new Date().toISOString(),
        payload: { state: "completed" },
      });
      yield* Fiber.join(completion);
    }).pipe(
      Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))),
    );
  },
);

for (const terminalType of ["turn.aborted", "session.exited"] as const) {
  it.effect(`settles owned completion on ${terminalType} without turn.completed`, () => {
    const fake = makeFakeCodexAdapter();
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const threadId = asThreadId(`terminal-signal:${terminalType}`);
      yield* service.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
      });
      const handle = yield* service.submitTurn!({ threadId, input: "hello" });
      const accepted = yield* handle.acceptance;
      fake.emit({
        type: terminalType,
        eventId: asEventId(`end:${terminalType}`),
        provider: "codex",
        threadId,
        ...(terminalType === "turn.aborted" ? { turnId: accepted.turnId } : {}),
        createdAt: new Date().toISOString(),
        payload: {},
      } as never);
      yield* handle.completion.pipe(Effect.timeout("2 seconds"));
    }).pipe(
      Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))),
    );
  });
}

it.effect(
  "a failed stop preserves the unresolved submission reservation and its settlement",
  () => {
    const fake = makeFakeCodexAdapter();
    const send = fake.sendTurn.getMockImplementation()!;
    return Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      fake.sendTurn.mockImplementation((input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(finish);
          return yield* send(input);
        }),
      );
      const service = yield* ProviderService;
      const threadId = asThreadId("stop-failure-reservation");
      yield* service.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
      });
      const pending = yield* service
        .sendTurn({ threadId, input: "pending" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      fake.stopSession.mockImplementation(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "stopSession",
            detail: "stop failed",
          }),
        ),
      );
      const stop = yield* Effect.exit(service.stopSession({ threadId }));
      assert.equal(stop._tag, "Failure");
      const second = yield* service.sendTurn({ threadId, input: "must wait" }).pipe(Effect.flip);
      assert.equal(second._tag, "ProviderTurnDeliveryError");
      yield* Deferred.succeed(finish, undefined);
      assert.ok((yield* Fiber.join(pending)).turnId);
    }).pipe(
      Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))),
    );
  },
);

it.effect("reports invalid stored reload config per target without invoking an adapter", () => {
  const codex = makeFakeCodexAdapter();
  const servers = Object.fromEntries(
    Array.from({ length: 33 }, (_, i) => [
      `legacy-${i}`,
      { type: "stdio" as const, command: "node" },
    ]),
  );
  const layer = makeProviderServiceLayerForAdapters(
    new Map([["codex", codex.adapter]]),
    {},
    servers,
  );
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("invalid-reload-config");
    const projectId = ProjectId.makeUnsafe("invalid-reload-project");
    yield* directory.upsert({
      threadId,
      projectId,
      provider: "codex",
      status: "running",
      mcpEffectiveConfigVersion: "old",
    });
    const outcome = yield* service.reloadMcpConfigForProject({ provider: "codex", projectId });
    assert.equal(outcome.sessions.length, 1);
    assert.equal(outcome.sessions[0]?.result.converged, false);
    assert.include(outcome.sessions[0]?.result.errors[0]?.message, "32-server limit");
    assert.equal(codex.reloadMcpConfig.mock.calls.length, 0);
    const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
    assert.equal(binding?.mcpEffectiveConfigVersion, "old");
  }).pipe(Effect.provide(layer));
});

it.effect(
  "rejects starts, recovery and sends for both known instances and new physical aliases during an update",
  () => {
    const fake = makeFakeCodexAdapter();
    let targetAvailable = true;
    const physical: ProviderInstallTarget = {
      channel: "self-update",
      executablePath: "/cli",
      realPath: "/versions/1.0.0",
      installKey: "shared-install",
      updateEnvironment: {},
      latestSource: null,
      sourceKey: null,
      guidance: "test",
    };
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const known = ProviderInstanceId.make("codex");
      const alias = ProviderInstanceId.make("codex-alias");
      const first = asThreadId("update-first");
      const second = asThreadId("update-alias");
      for (const [threadId, providerInstanceId] of [
        [first, known],
        [second, alias],
      ] as const)
        yield* service.startSession(threadId, {
          threadId,
          providerInstanceId,
          runtimeMode: "full-access",
        });
      const release = beginProviderUpdate(
        path.join(os.tmpdir(), `f5-provider-service-tests-${process.pid}`),
        physical.installKey,
        [known],
      );
      try {
        for (const threadId of [first, second]) {
          const failure = yield* service
            .sendTurn({ threadId, input: "must wait", attachments: [] })
            .pipe(Effect.flip);
          assert.match(failure.message, /update in progress/);
        }
        const failure = yield* service
          .startSession(asThreadId("update-new"), {
            threadId: asThreadId("update-new"),
            providerInstanceId: alias,
            runtimeMode: "full-access",
          })
          .pipe(Effect.flip);
        assert.match(failure.message, /update in progress/);
        // Stopped bindings ordinarily recover; the gate must reject before launching a replacement.
        yield* service.stopSession({ threadId: second });
        assert.match(
          (yield* service
            .sendTurn({ threadId: second, input: "recover", attachments: [] })
            .pipe(Effect.flip)).message,
          /update in progress/,
        );
        targetAvailable = false;
        const unresolved = yield* service
          .startSession(asThreadId("update-missing-alias"), {
            threadId: asThreadId("update-missing-alias"),
            providerInstanceId: alias,
            runtimeMode: "full-access",
          })
          .pipe(Effect.flip);
        assert.match(
          unresolved.message,
          /Could not identify this installation while a provider update is running/,
        );
        assert.equal(fake.sendTurn.mock.calls.length, 0);
        assert.equal(fake.startSession.mock.calls.length, 2);
      } finally {
        release();
        targetAvailable = true;
      }
      yield* service.sendTurn({ threadId: second, input: "after update", attachments: [] });
      assert.equal(fake.sendTurn.mock.calls.length, 1);
    }).pipe(
      Effect.provide(
        makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]), {
          getByInstance: () => Effect.succeed(fake.adapter),
          getInstanceInfo: (instanceId) =>
            Effect.succeed({
              instanceId,
              driverKind: ProviderDriverKind.make("codex"),
              displayName: "Codex",
              enabled: true,
              continuationIdentity: {
                driverKind: ProviderDriverKind.make("codex"),
                continuationKey: String(instanceId),
              },
              resolveInstallTarget: async () => (targetAvailable ? physical : null),
            }),
        }),
      ),
    );
  },
);

it.effect("fences a late MCP reload against an externally replaced generation", () => {
  const fake = makeFakeCodexAdapter();
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("late-mcp"),
      projectId = ProjectId.makeUnsafe("late-project");
    const instanceId = ProviderInstanceId.make("codex");
    const entered = yield* Deferred.make<void>(),
      release = yield* Deferred.make<void>();
    fake.hasSession.mockImplementation(() => Effect.succeed(true));
    fake.reloadMcpConfig.mockImplementation(() =>
      Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
        return { converged: true, restartRequired: false, servers: [], errors: [] };
      }),
    );
    yield* directory.upsert({
      threadId,
      projectId,
      provider: "codex",
      providerInstanceId: instanceId,
      runtimePayload: { sessionGeneration: 1 },
      mcpEffectiveConfigVersion: "old",
    });
    const pending = yield* service
      .reloadMcpConfigForProject({ provider: "codex", projectId, retry: false })
      .pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* directory.upsert({
      threadId,
      provider: "codex",
      providerInstanceId: instanceId,
      runtimePayload: { sessionGeneration: 2 },
      mcpEffectiveConfigVersion: "replacement",
    });
    yield* Deferred.succeed(release, undefined);
    const outcome = yield* Fiber.join(pending);
    assert.equal(outcome.sessions[0]?.disposition, "superseded");
    assert.equal(outcome.sessions[0]?.generation, 1);
    assert.equal(outcome.sessions[0]?.attemptedVersion, "mcp-version-test");
    assert.equal(
      Option.getOrThrow(yield* directory.getBinding(threadId)).mcpEffectiveConfigVersion,
      "replacement",
    );
  }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))));
});

it.effect("serializes Apply and post-login reloads with lifecycle replacement", () => {
  const fake = makeFakeCodexAdapter();
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("serialized-mcp"),
      projectId = ProjectId.makeUnsafe("serialized-project");
    const instanceId = ProviderInstanceId.make("codex");
    const entered = yield* Deferred.make<void>(),
      release = yield* Deferred.make<void>();
    let active = 0,
      maximum = 0;
    fake.hasSession.mockImplementation(() => Effect.succeed(true));
    fake.reloadMcpConfig.mockImplementation(() =>
      Effect.gen(function* () {
        active++;
        maximum = Math.max(maximum, active);
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
        active--;
        return { converged: true, restartRequired: false, servers: [], errors: [] };
      }),
    );
    yield* directory.upsert({
      threadId,
      projectId,
      provider: "codex",
      providerInstanceId: instanceId,
      runtimePayload: { sessionGeneration: 1 },
      mcpEffectiveConfigVersion: "old",
    });
    const first = yield* service
      .reloadMcpConfigForProject({ provider: "codex", projectId, retry: false })
      .pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    const second = yield* reloadCodexMcpConfigAfterLogin({
      providerService: service,
      projectId,
      instanceId,
      retryDelaysMs: [],
    }).pipe(Effect.forkChild);
    const replacement = yield* service
      .replaceSession(
        threadId,
        { threadId, projectId, provider: "codex", runtimeMode: "full-access" },
        { instanceId, generation: 1 },
      )
      .pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.equal(fake.startSession.mock.calls.length, 0);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    assert.isNotNull(yield* Fiber.join(replacement));
    assert.equal(maximum, 1);
    assert.equal(
      Option.getOrThrow(yield* directory.getBinding(threadId)).runtimePayload &&
        readPersistedSessionGeneration(
          Option.getOrThrow(yield* directory.getBinding(threadId)).runtimePayload,
        ),
      2,
    );
  }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))));
});

it.effect("keeps the live session when a Claude append file cannot be read", () => {
  const codex = makeFakeCodexAdapter("codex");
  const claude = makeFakeCodexAdapter("claudeAgent");
  const badLaunch = {
    cwd: os.tmpdir(),
    providerOptions: {
      claudeAgent: { launchArgs: { "append-system-prompt-file": "missing-append-file.md" } },
    },
  };
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("claude-append-replace");
    yield* service.startSession(threadId, {
      threadId,
      provider: "claudeAgent",
      runtimeMode: "full-access",
    });
    const generation = readPersistedSessionGeneration(
      Option.getOrThrow(yield* directory.getBinding(threadId)).runtimePayload,
    );
    const replaced = yield* service
      .replaceSession(
        threadId,
        { threadId, provider: "claudeAgent", runtimeMode: "full-access", ...badLaunch },
        { instanceId: ProviderInstanceId.make("claudeAgent"), generation },
      )
      .pipe(Effect.flip);
    assert.equal(replaced._tag, "ProviderValidationError");
    assert.match(String(replaced.message), /missing-append-file\.md/);
    assert.equal(claude.stopSession.mock.calls.length, 0);
    assert.equal(claude.startSession.mock.calls.length, 1);

    // A switch from another provider checks before stopping the live session too.
    const switchThreadId = asThreadId("claude-append-switch");
    yield* service.startSession(switchThreadId, {
      threadId: switchThreadId,
      provider: "codex",
      runtimeMode: "full-access",
    });
    const switched = yield* service
      .startSession(switchThreadId, {
        threadId: switchThreadId,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        ...badLaunch,
      })
      .pipe(Effect.flip);
    assert.equal(switched._tag, "ProviderValidationError");
    assert.equal(codex.stopSession.mock.calls.length, 0);
    assert.equal(claude.startSession.mock.calls.length, 1);
  }).pipe(
    Effect.provide(
      makeProviderServiceLayerForAdapters(
        new Map([
          ["codex", codex.adapter],
          ["claudeAgent", claude.adapter],
        ]),
      ),
    ),
  );
});

it.effect(
  "keeps one effective snapshot across retries when a newer save lands during Apply",
  () => {
    const fake = makeFakeCodexAdapter();
    let version = "v1";
    const servers = { docs: { type: "stdio" as const, command: "old-command" } };
    let reads = 0;
    const config = Layer.effect(
      ProjectMcpConfigService,
      Effect.gen(function* () {
        const service = yield* ProjectMcpConfigService;
        return {
          ...service,
          readEffectiveRuntimeConfig: (projectId: ProjectId) =>
            Effect.sync(() => {
              reads++;
              return { projectId, effectiveVersion: version, servers };
            }),
        };
      }),
    ).pipe(Layer.provide(makeProjectMcpConfigServiceTestLayer()));
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("snapshot-mcp"),
        projectId = ProjectId.makeUnsafe("snapshot-project");
      fake.hasSession.mockImplementation(() => Effect.succeed(true));
      fake.reloadMcpConfig.mockImplementation(({ mcpServers }) =>
        Effect.sync(() => {
          assert.equal(
            mcpServers?.docs?.type === "stdio" && mcpServers.docs.command,
            "old-command",
          );
          version = "v2";
          servers.docs.command = "new-command";
          return {
            converged: fake.reloadMcpConfig.mock.calls.length >= 2,
            restartRequired: false,
            servers: [],
            errors: [],
          };
        }),
      );
      yield* directory.upsert({
        threadId,
        projectId,
        provider: "codex",
        mcpEffectiveConfigVersion: "old",
      });
      const pending = yield* service
        .reloadMcpConfigForProject({ provider: "codex", projectId, requestedVersion: "v1" })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const outcome = yield* Fiber.join(pending);
      assert.equal(reads, 1);
      assert.equal(outcome.sessions[0]?.attemptedVersion, "v1");
      assert.equal(
        Option.getOrThrow(yield* directory.getBinding(threadId)).mcpEffectiveConfigVersion,
        "v1",
      );
      assert.equal(version, "v2");
    }).pipe(
      Effect.provide(
        makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]), {}, {}, config),
      ),
    );
  },
);

it.effect(
  "allows stopping a session during MCP retry backoff without waiting for the delay",
  () => {
    const fake = makeFakeCodexAdapter();
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("stop-during-mcp-backoff");
      const projectId = ProjectId.makeUnsafe("backoff-project");
      const entered = yield* Deferred.make<void>();
      fake.hasSession.mockImplementation(() => Effect.succeed(true));
      fake.reloadMcpConfig.mockImplementation(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          return { converged: false, restartRequired: false, servers: [], errors: [] };
        }),
      );
      yield* directory.upsert({
        threadId,
        projectId,
        provider: "codex",
        mcpEffectiveConfigVersion: "old",
      });
      const pending = yield* service
        .reloadMcpConfigForProject({ provider: "codex", projectId, retryDelaysMs: [5000] })
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* TestClock.adjust(1);
      // No clock advance through the backoff: stop must acquire the released gate now.
      yield* service.stopSession({ threadId });
      assert.equal(fake.stopSession.mock.calls.length, 1);
      yield* TestClock.adjust("5 seconds");
      const outcome = yield* Fiber.join(pending);
      assert.equal(outcome.sessions[0]?.disposition, "superseded");
      assert.equal(fake.reloadMcpConfig.mock.calls.length, 1);
    }).pipe(
      Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))),
    );
  },
);

it.effect("supersedes sleeping retries when a newer reconciliation finishes", () => {
  const fake = makeFakeCodexAdapter();
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("superseded-mcp-backoff");
    const projectId = ProjectId.makeUnsafe("superseded-backoff-project");
    const entered = yield* Deferred.make<void>();
    fake.hasSession.mockImplementation(() => Effect.succeed(true));
    fake.reloadMcpConfig.mockImplementation(() =>
      Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined);
        return {
          converged: fake.reloadMcpConfig.mock.calls.length > 1,
          restartRequired: false,
          servers: [],
          errors: [],
        };
      }),
    );
    yield* directory.upsert({
      threadId,
      projectId,
      provider: "codex",
      mcpEffectiveConfigVersion: "old",
    });
    const pending = yield* service
      .reloadMcpConfigForProject({ provider: "codex", projectId, retryDelaysMs: [5000] })
      .pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* TestClock.adjust(1);
    const newer = yield* service.reloadMcpConfigForProject({
      provider: "codex",
      projectId,
      retry: false,
    });
    assert.equal(newer.sessions[0]?.disposition, "applied");
    yield* TestClock.adjust("5 seconds");
    assert.equal((yield* Fiber.join(pending)).sessions[0]?.disposition, "superseded");
    assert.equal(fake.reloadMcpConfig.mock.calls.length, 2);
  }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))));
});

it.effect("preserves a newer applied version when a reload requires restart", () => {
  const fake = makeFakeCodexAdapter();
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("preserve-mcp-version");
    const projectId = ProjectId.makeUnsafe("preserve-version-project");
    fake.hasSession.mockImplementation(() => Effect.succeed(true));
    fake.reloadMcpConfig.mockImplementation(() =>
      Effect.gen(function* () {
        yield* directory
          .upsert({ threadId, provider: "codex", mcpEffectiveConfigVersion: "newer-applied" })
          .pipe(Effect.orDie);
        return { converged: false, restartRequired: true, servers: [], errors: [] };
      }),
    );
    yield* directory.upsert({
      threadId,
      projectId,
      provider: "codex",
      mcpEffectiveConfigVersion: "old",
    });
    const outcome = yield* service.reloadMcpConfigForProject({ provider: "codex", projectId });
    assert.equal(outcome.sessions[0]?.disposition, "restart-required");
    assert.equal(
      Option.getOrThrow(yield* directory.getBinding(threadId)).mcpEffectiveConfigVersion,
      "newer-applied",
    );
    assert.equal(
      (
        Option.getOrThrow(yield* directory.getBinding(threadId)).runtimePayload as Record<
          string,
          unknown
        >
      ).mcpUnconvergedConfigVersion,
      "mcp-version-test",
    );
  }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))));
});

it.effect(
  "selects the newest current-version conversation using metadata and reads only that session",
  () => {
    const fake = makeFakeCodexAdapter();
    fake.hasSession.mockImplementation(() => Effect.succeed(true));
    const reads: ThreadId[] = [];
    const adapter = {
      ...fake.adapter,
      getMcpServerStatuses: (threadId: ThreadId) =>
        Effect.sync(() => {
          reads.push(threadId);
          return {
            servers: [],
            complete: true,
            capabilities: { tools: true, inputSchemas: true, resources: true },
          };
        }),
    };
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const projectId = ProjectId.make("observation-project");
      for (const [name, version] of [
        ["current", "desired"],
        ["newer-stale", "stale"],
      ])
        yield* directory.upsert({
          threadId: asThreadId(name!),
          provider: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          projectId,
          status: "running",
          mcpEffectiveConfigVersion: version!,
          runtimePayload: { sessionGeneration: 1 },
        });
      const result = yield* service.readMcpSessionStatuses!({
        provider: "codex",
        instanceId: ProviderInstanceId.make("codex"),
        projectId,
        desiredVersion: "desired",
      });
      assert.equal(result.selected?.threadId, "current");
      assert.deepEqual(reads, [asThreadId("current")]);
      assert.equal(result.sessions.length, 2);
      const failure = yield* service.readMcpSessionStatuses!({
        provider: "codex",
        projectId,
        threadId: asThreadId("not-in-scope"),
        desiredVersion: "desired",
      }).pipe(Effect.flip);
      assert.include(failure.message, "not running");
      assert.equal(reads.length, 1);
    }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", adapter]]))));
  },
);
it.effect(
  "fences an MCP read when the session is replaced while the provider is responding",
  () => {
    const fake = makeFakeCodexAdapter();
    fake.hasSession.mockImplementation(() => Effect.succeed(true));
    let reader!: NonNullable<ProviderAdapterShape<ProviderAdapterError>["getMcpServerStatuses"]>;
    const adapter = {
      ...fake.adapter,
      getMcpServerStatuses: (threadId: ThreadId) => reader(threadId),
    };
    return Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("fenced-read"),
        projectId = ProjectId.make("fenced-project");
      reader = () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({
            servers: [],
            complete: true,
            capabilities: { tools: true, inputSchemas: true, resources: true },
          }),
        );
      yield* directory.upsert({
        threadId,
        projectId,
        provider: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "running",
        runtimePayload: { sessionGeneration: 1 },
      });
      const pending = yield* service.readMcpSessionStatuses!({
        provider: "codex",
        projectId,
        threadId,
        desiredVersion: "desired",
      }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* directory.upsert({
        threadId,
        provider: "codex",
        runtimePayload: { sessionGeneration: 2 },
      });
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(pending).pipe(Effect.flip);
      assert.include(result.message, "superseded");
    }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", adapter]]))));
  },
);

it.effect(
  "validates every reconnect target before touching any session and reports success, skips, and failures",
  () => {
    const fake = makeFakeCodexAdapter("claudeAgent");
    fake.hasSession.mockImplementation(() => Effect.succeed(true));
    const reconnect = vi.fn(({ threadId }: { threadId: ThreadId }) =>
      threadId === "broken"
        ? Effect.fail(
            new ProviderAdapterRequestError({
              provider: "claudeAgent",
              method: "reconnectMcpServer",
              detail: "fixture connection failed",
            }),
          )
        : Effect.succeed(threadId === "owned"),
    );
    const adapter = {
      ...fake.adapter,
      reconnectMcpServer: reconnect,
      getOwnedMcpServerNames: (threadId: ThreadId) =>
        Effect.succeed(threadId === "unowned" ? [] : ["docs"]),
    };
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const projectId = ProjectId.make("reconnect-project"),
        instanceId = ProviderInstanceId.make("claudeAgent");
      for (const id of ["owned", "unowned", "broken"])
        yield* directory.upsert({
          threadId: asThreadId(id),
          projectId,
          provider: "claudeAgent",
          providerInstanceId: instanceId,
          status: "running",
          mcpEffectiveConfigVersion: "saved",
          runtimePayload: { sessionGeneration: 1 },
        });
      yield* service.reconnectMcpServerForProject!({
        provider: "claudeAgent",
        projectId,
        instanceId,
        serverName: "docs",
        threadIds: [asThreadId("owned"), asThreadId("missing")],
      }).pipe(Effect.flip);
      assert.equal(reconnect.mock.calls.length, 0);
      assert.deepEqual(
        (yield* service.getMcpReconnectTargets!({
          provider: "claudeAgent",
          projectId,
          instanceId,
          serverName: "docs",
        })).threadIds.toSorted(),
        [asThreadId("broken"), asThreadId("owned")],
      );
      const result = yield* service.reconnectMcpServerForProject!({
        provider: "claudeAgent",
        projectId,
        instanceId,
        serverName: "docs",
      });
      assert.equal(result.settingsConnectionReloaded, false);
      assert.equal(result.sessionsMatched, 2);
      assert.equal(result.sessionsReconnected, 1);
      assert.equal(result.failures.length, 1);
      assert.deepEqual(result.sessions?.map((session) => session.disposition).toSorted(), [
        "applied",
        "failed",
      ]);
    }).pipe(
      Effect.provide(makeProviderServiceLayerForAdapters(new Map([["claudeAgent", adapter]]))),
    );
  },
);
it.effect("routes MCP sign-in to the requested or default-selected live conversation", () => {
  const fake = makeFakeCodexAdapter();
  fake.hasSession.mockImplementation(() => Effect.succeed(true));
  const calls: Array<{ threadId: ThreadId; serverName: string }> = [];
  const adapter = {
    ...fake.adapter,
    authenticateMcpServer: (input: { threadId: ThreadId; serverName: string }) =>
      Effect.sync(() => {
        calls.push(input);
        return {
          authUrl: "https://auth.example.test/authorize",
          callbackExpected: true,
          ownership: "external" as const,
        };
      }),
  };
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const projectId = ProjectId.make("sign-in-project"),
      instanceId = ProviderInstanceId.make("claudeAgent");
    for (const [name, version] of [
      ["current", "desired"],
      ["newer-stale", "stale"],
    ])
      yield* directory.upsert({
        threadId: asThreadId(name!),
        provider: "claudeAgent",
        providerInstanceId: instanceId,
        projectId,
        status: "running",
        mcpEffectiveConfigVersion: version!,
        runtimePayload: { sessionGeneration: 4 },
      });
    const input = {
      provider: "claudeAgent" as const,
      projectId,
      instanceId,
      serverName: "docs",
      desiredVersion: "desired",
    };
    const selected = yield* service.authenticateMcpServerForProject!(input);
    assert.deepEqual(selected, {
      authUrl: "https://auth.example.test/authorize",
      callbackExpected: true,
      ownership: "external",
      threadId: asThreadId("current"),
      instanceId,
      generation: 4,
    });
    const targeted = yield* service.authenticateMcpServerForProject!({
      ...input,
      threadId: asThreadId("newer-stale"),
    });
    assert.equal(targeted.threadId, asThreadId("newer-stale"));
    const outOfScope = yield* service.authenticateMcpServerForProject!({
      ...input,
      threadId: asThreadId("not-in-scope"),
    }).pipe(Effect.flip);
    assert.include(outOfScope.message, "not running");
    const wrongProject = yield* service.authenticateMcpServerForProject!({
      ...input,
      projectId: ProjectId.make("other-project"),
      threadId: asThreadId("current"),
    }).pipe(Effect.flip);
    assert.include(wrongProject.message, "not running");
    const noSession = yield* service.authenticateMcpServerForProject!({
      ...input,
      projectId: ProjectId.make("empty-project"),
    }).pipe(Effect.flip);
    assert.include(noSession.message, "Start a conversation in this project");
    const lookup = { provider: "claudeAgent" as const, projectId, instanceId };
    assert.equal(
      (yield* service.getLiveMcpSession!({ ...lookup, threadId: asThreadId("current") }))
        ?.generation,
      4,
    );
    assert.equal(
      yield* service.getLiveMcpSession!({ ...lookup, threadId: asThreadId("not-in-scope") }),
      undefined,
    );
    assert.deepEqual(calls, [
      { threadId: asThreadId("current"), serverName: "docs" },
      { threadId: asThreadId("newer-stale"), serverName: "docs" },
    ]);
  }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["claudeAgent", adapter]]))));
});
it.effect("reconnects external servers by exact name and skips excluded conversations", () => {
  const fake = makeFakeCodexAdapter();
  fake.hasSession.mockImplementation(() => Effect.succeed(true));
  const reconnect = vi.fn(
    (_input: { threadId: ThreadId; serverName: string; allowExternal?: boolean }) =>
      Effect.succeed(true),
  );
  const adapter = {
    ...fake.adapter,
    reconnectMcpServer: reconnect,
    getOwnedMcpServerNames: () => Effect.succeed([] as string[]),
  };
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const projectId = ProjectId.make("external-reconnect"),
      instanceId = ProviderInstanceId.make("claudeAgent");
    for (const id of ["source", "sibling"])
      yield* directory.upsert({
        threadId: asThreadId(id),
        projectId,
        provider: "claudeAgent",
        providerInstanceId: instanceId,
        status: "running",
        runtimePayload: { sessionGeneration: 1 },
      });
    const input = { provider: "claudeAgent" as const, projectId, instanceId, serverName: "linear" };
    const managedOnly = yield* service.reconnectMcpServerForProject!(input);
    assert.equal(managedOnly.sessionsReconnected, 0);
    assert.equal(reconnect.mock.calls.length, 0);
    const result = yield* service.reconnectMcpServerForProject!({
      ...input,
      allowExternal: true,
      excludeThreadIds: [asThreadId("source")],
    });
    assert.equal(result.sessionsReconnected, 1);
    assert.deepEqual(reconnect.mock.calls, [
      [{ threadId: asThreadId("sibling"), serverName: "linear", allowExternal: true }],
    ]);
  }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["claudeAgent", adapter]]))));
});
it.effect("stamps MCP runtime activity with the live binding's account and generation", () => {
  const fake = makeFakeCodexAdapter();
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const threadId = asThreadId("stamped-mcp");
    yield* service.startSession(threadId, {
      threadId,
      provider: "codex",
      runtimeMode: "full-access",
    });
    const observed = yield* Stream.runHead(
      Stream.filter(service.streamEvents, (event) => event.type === "mcp.status.updated"),
    ).pipe(Effect.forkChild);
    yield* sleep(20);
    fake.emit({
      type: "mcp.status.updated",
      eventId: asEventId("mcp-stamp"),
      provider: "codex",
      threadId,
      createdAt: new Date().toISOString(),
      payload: { status: { name: "docs", status: "ready", toolCount: 4 } },
    } as unknown as LegacyProviderRuntimeEvent);
    const event = Option.getOrThrow(yield* Fiber.join(observed));
    assert.equal(event.type, "mcp.status.updated");
    if (event.type === "mcp.status.updated")
      assert.deepEqual(event.payload.status, {
        name: "docs",
        status: "ready",
        toolCount: 4,
        providerInstanceId: ProviderInstanceId.make("codex"),
        sessionGeneration: 1,
      });
  }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))));
});

it.effect(
  "excludes dead running rows from observation and reports them without blocking live reconnects",
  () => {
    const fake = makeFakeCodexAdapter();
    fake.hasSession.mockImplementation((threadId) => Effect.succeed(threadId === "live-mcp"));
    const read = vi.fn(() =>
      Effect.succeed({
        servers: [],
        complete: true,
        capabilities: { tools: true, inputSchemas: true, resources: true },
      }),
    );
    const reconnect = vi.fn(() => Effect.succeed(true));
    const adapter = {
      ...fake.adapter,
      getMcpServerStatuses: read,
      getOwnedMcpServerNames: () => Effect.succeed(["GitHub"]),
      reconnectMcpServer: reconnect,
    };
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const projectId = ProjectId.make("dead-mcp-project");
      for (const id of ["live-mcp", "dead-mcp"])
        yield* directory.upsert({
          threadId: asThreadId(id),
          provider: "codex",
          projectId,
          status: "running",
          mcpEffectiveConfigVersion: "desired",
          runtimePayload: { sessionGeneration: 1 },
        });
      const input = { projectId, provider: "codex" as const, serverName: "github" };
      const observed = yield* service.readMcpSessionStatuses!({
        ...input,
        desiredVersion: "desired",
      });
      assert.deepEqual(
        observed.sessions.map((session) => session.threadId),
        [asThreadId("live-mcp")],
      );
      assert.equal(observed.selected?.threadId, "live-mcp");
      assert.equal(read.mock.calls.length, 1);
      const targets = yield* service.getMcpReconnectTargets!(input);
      assert.deepEqual(targets.threadIds, [asThreadId("live-mcp")]);
      assert.equal(targets.failures[0]?.threadId, "dead-mcp");
      const result = yield* service.reconnectMcpServerForProject!(input);
      assert.equal(result.sessionsReconnected, 1);
      assert.equal(result.failures[0]?.threadId, "dead-mcp");
      assert.equal(reconnect.mock.calls.length, 1);
      fake.hasSession.mockImplementation(() => Effect.succeed(false));
      const empty = yield* service.readMcpSessionStatuses!({ ...input, desiredVersion: "desired" });
      assert.equal(empty.sessions.length, 0);
      assert.isUndefined(empty.selected);
    }).pipe(Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", adapter]]))));
  },
);

it.effect("times out a reconnect and releases the conversation gate for stopping", () => {
  const fake = makeFakeCodexAdapter("claudeAgent");
  fake.hasSession.mockImplementation(() => Effect.succeed(true));
  return Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const adapter = {
      ...fake.adapter,
      getOwnedMcpServerNames: () => Effect.succeed(["docs"]),
      reconnectMcpServer: () =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    };
    yield* Effect.gen(function* () {
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("hung-reconnect"),
        projectId = ProjectId.make("hung-reconnect-project");
      yield* directory.upsert({
        threadId,
        projectId,
        provider: "claudeAgent",
        status: "running",
        runtimePayload: { sessionGeneration: 1 },
      });
      const pending = yield* service.reconnectMcpServerForProject!({
        provider: "claudeAgent",
        projectId,
        serverName: "docs",
      }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("11 seconds");
      const result = yield* Fiber.join(pending);
      assert.include(result.failures[0]?.message ?? "", "timed out");
      yield* service.stopSession({ threadId });
      assert.equal(fake.stopSession.mock.calls.length, 1);
    }).pipe(
      Effect.provide(makeProviderServiceLayerForAdapters(new Map([["claudeAgent", adapter]]))),
    );
  });
});

it.effect(
  "drops an MCP event emitted by a superseded session instead of stamping it as current",
  () => {
    const fake = makeFakeCodexAdapter();
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const threadId = asThreadId("late-mcp");
      const input = { threadId, provider: "codex" as const, runtimeMode: "full-access" as const };
      yield* service.startSession(threadId, input);
      yield* service.stopSession({ threadId });
      yield* service.startSession(threadId, input);
      const observed = yield* Stream.runHead(
        Stream.filter(service.streamEvents, (event) => event.type === "mcp.status.updated"),
      ).pipe(Effect.forkChild);
      yield* sleep(20);
      for (const generation of [1, 2])
        fake.emit({
          type: "mcp.status.updated",
          eventId: asEventId(`late-mcp-${generation}`),
          provider: "codex",
          threadId,
          createdAt: new Date().toISOString(),
          payload: {
            status: {
              name: "docs",
              status: "ready",
              toolCount: generation,
              providerInstanceId: ProviderInstanceId.make("codex"),
              sessionGeneration: generation,
            },
          },
        } as unknown as LegacyProviderRuntimeEvent);
      const event = Option.getOrThrow(yield* Fiber.join(observed));
      assert.equal(event.eventId, "late-mcp-2");
      assert.equal(event.type, "mcp.status.updated");
      if (event.type === "mcp.status.updated")
        assert.equal(event.payload.status.sessionGeneration, 2);
    }).pipe(
      Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))),
    );
  },
);

it.effect("marks only an opted-in idle session's owned live background work for restart", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "f5-background-restart-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => fs.rmSync(tempDir, { recursive: true, force: true })),
    );
    const persistence = makeSqlitePersistenceLive(path.join(tempDir, "state.sqlite"));
    const repository = ProviderSessionRuntimeRepositoryLive.pipe(Layer.provide(persistence));
    const directory = ProviderSessionDirectoryLive.pipe(Layer.provide(repository));
    const codex = makeFakeCodexAdapter();
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(providerServiceConfigLayer),
      Layer.provide(
        Layer.succeed(ProviderAdapterRegistry, makeAdapterRegistryMock({ codex: codex.adapter })),
      ),
      Layer.provide(directory),
      Layer.provide(makeProjectMcpConfigServiceTestLayer()),
      Layer.provide(
        ServerSettingsService.layerTest({
          resumeActiveTurnsAfterRestart: true,
          projectSettingsOverrides: {
            [ProjectId.makeUnsafe("opted-out")]: { resumeActiveTurnsAfterRestart: false },
          },
        }),
      ),
      Layer.provideMerge(persistence),
    );
    yield* Effect.gen(function* () {
      const service = yield* ProviderService;
      const sql = yield* SqlClient.SqlClient;
      const directoryService = yield* ProviderSessionDirectory;
      const at = new Date().toISOString();
      for (const id of [
        "owned",
        "other-owner",
        "old-generation",
        "inert",
        "workflow",
        "empty",
        "opted-out",
        "archived",
      ]) {
        const threadId = asThreadId(id);
        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model, created_at, last_interaction_at, updated_at, archived_at) VALUES (${id}, ${id}, ${id}, 'gpt-5', ${at}, ${at}, ${at}, ${id === "archived" ? at : null})`;
        yield* sql`INSERT INTO projection_turns (thread_id, turn_id, pending_message_id, state, requested_at, started_at, checkpoint_files_json) VALUES (${id}, ${`turn-${id}`}, 'user-message', 'completed', ${at}, ${at}, '[]')`;
        yield* service.startSession(threadId, {
          provider: "codex",
          cwd: process.cwd(),
          runtimeMode: "full-access",
          threadId,
        });
        const binding = Option.getOrThrow(yield* directoryService.getBinding(threadId));
        const identity = backgroundWorkSessionIdentity(
          id === "old-generation"
            ? { ...binding, runtimePayload: { sessionGeneration: 0 } }
            : binding,
        );
        if (id !== "empty")
          yield* sql`INSERT INTO projection_thread_background_work (thread_id, provider_work_item_id, provider_name, provider_instance_id, provider_session_identity, turn_id, classification, ownership, status, active, kind, started_at, updated_at, last_seen_at) VALUES (${id}, 'native-task', 'codex', ${binding.providerInstanceId}, ${id === "other-owner" ? "other-owner" : identity}, ${`turn-${id}`}, ${id === "inert" ? "inert" : "working"}, ${id === "workflow" ? "workflow" : "direct-subagent"}, 'running', 1, 'agent', ${at}, ${at}, ${at})`;
      }
      yield* sql`WITH RECURSIVE extra(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM extra WHERE n < 250) INSERT INTO projection_thread_background_work (thread_id, provider_work_item_id, provider_name, provider_instance_id, provider_session_identity, turn_id, classification, ownership, status, active, kind, started_at, updated_at, last_seen_at) SELECT w.thread_id, 'overflow-' || extra.n, w.provider_name, w.provider_instance_id, w.provider_session_identity, w.turn_id, w.classification, w.ownership, w.status, w.active, w.kind, w.started_at, w.updated_at, w.last_seen_at FROM projection_thread_background_work w CROSS JOIN extra WHERE w.thread_id = 'owned' AND w.provider_work_item_id = 'native-task'`;
      assert.equal(
        (yield* service.listSessions()).every((session) => !session.activeTurnId),
        true,
      );
    }).pipe(Effect.provide(Layer.mergeAll(providerLayer, directory)));
    const markers = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{
        thread_id: string;
      }>`SELECT thread_id FROM restart_turn_markers ORDER BY thread_id`;
    }).pipe(Effect.provide(persistence));
    assert.deepEqual(
      markers.map((row) => row.thread_id),
      ["owned"],
    );
    const counts = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql`SELECT interrupted_background_work FROM restart_turn_markers WHERE thread_id = 'owned'`;
    }).pipe(Effect.provide(persistence));
    assert.deepEqual(counts, [{ interrupted_background_work: 201 }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["interrupt", "approval", "input", "stop"] as const)(
  "refuses a stale %s target after acquiring provider thread ownership",
  (control) => {
    const codex = makeFakeCodexAdapter();
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const threadId = asThreadId(`stale-${control}`);
      const start = {
        provider: "codex" as const,
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access" as const,
      };
      const first = yield* service.startSession(threadId, start);
      yield* service.startSession(threadId, start);
      codex.stopSession.mockClear();
      const requestId = ApprovalRequestId.makeUnsafe("old-request");
      const action =
        control === "stop"
          ? service.stopSession({ threadId })
          : control === "interrupt"
            ? service.interruptTurn({ threadId })
            : control === "approval"
              ? service.respondToRequest({ threadId, requestId, decision: "accept" })
              : service.respondToUserInput({ threadId, requestId, answers: {} });
      const error = yield* action.pipe(
        Effect.provideService(ProviderControlTarget, {
          threadId,
          provider: "codex",
          instanceId: "codex",
          generation: first.capabilities!.generation,
          activeTurnId: null,
        }),
        Effect.flip,
      );
      assert.equal(error._tag, "ProviderValidationError");
      assert.equal(codex.stopSession.mock.calls.length, 0);
      assert.equal(codex.interruptTurn.mock.calls.length, 0);
      assert.equal(codex.respondToRequest.mock.calls.length, 0);
      assert.equal(codex.respondToUserInput.mock.calls.length, 0);
      assert.equal((yield* service.listSessions()).length, 1);
    }).pipe(
      Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", codex.adapter]]))),
    );
  },
);

it.live(
  "shutdown refuses new provider starts and turns while allowing existing session controls",
  () => {
    const adapter = makeFakeCodexAdapter();
    const shutdown = new ShutdownRegistry();
    const layer = makeProviderServiceLayerForAdapters(new Map([["codex", adapter.adapter]])).pipe(
      Layer.provide(Layer.succeed(ServerShutdown, shutdown)),
    );
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const threadId = asThreadId("shutdown-admission");
      yield* service.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
        cwd: process.cwd(),
      });
      shutdown.register({
        name: "test-existing-control",
        phase: "flush",
        run: () => Effect.runPromise(service.interruptTurn({ threadId })),
      });
      const results = yield* Effect.promise(() => shutdown.run());
      assert.equal(
        results.every((result) => result.outcome === "complete"),
        true,
      );
      assert.equal(adapter.interruptTurn.mock.calls.length, 1);
      const before = adapter.startSession.mock.calls.length;
      const start = yield* service
        .startSession(threadId, {
          threadId,
          provider: "codex",
          runtimeMode: "full-access",
          cwd: process.cwd(),
        })
        .pipe(Effect.flip);
      assert.equal(start._tag, "ProviderTurnDeliveryError");
      const send = yield* service
        .sendTurn({ threadId, input: "not sent", attachments: [] })
        .pipe(Effect.flip);
      assert.equal(send._tag, "ProviderTurnDeliveryError");
      if (send._tag === "ProviderTurnDeliveryError") assert.equal(send.certainty, "not_sent");
      const prompt = yield* service
        .runOneOffPrompt({ threadId, provider: "codex", prompt: "not sent" })
        .pipe(Effect.flip);
      assert.equal(prompt._tag, "ProviderTurnDeliveryError");
      assert.equal(adapter.startSession.mock.calls.length, before);
      assert.equal(adapter.sendTurn.mock.calls.length, 0);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "stops the matching live turn after ingestion failure and preserves its conversation",
  () => {
    const adapter = makeFakeCodexAdapter();
    const layer = makeProviderServiceLayerForAdapters(new Map([["codex", adapter.adapter]]));
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("failed-ingestion");
      const started = yield* service.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
        cwd: process.cwd(),
      });
      const activeTurnId = asTurnId("failed-ingestion-turn");
      adapter.listSessions.mockReturnValue(
        Effect.succeed([{ ...started, activeTurnId, status: "running" }]),
      );
      const event: ProviderRuntimeEvent = {
        type: "runtime.error",
        provider: "codex",
        threadId,
        turnId: activeTurnId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        sessionGeneration: started.capabilities!.generation,
        eventId: asEventId("lost-output"),
        createdAt: new Date().toISOString(),
        payload: { message: "disk full" },
      };
      // A late event must not interrupt the current turn.
      yield* service.requireHistoryReconciliation!({ ...event, turnId: asTurnId("old-turn") });
      yield* service.requireHistoryReconciliation!({ ...event, turnId: undefined });
      yield* Effect.yieldNow;
      assert.equal(adapter.interruptTurn.mock.calls.length, 0);
      yield* service.requireHistoryReconciliation!(event);
      while (adapter.interruptTurn.mock.calls.length === 0) yield* Effect.yieldNow;
      assert.deepEqual(adapter.interruptTurn.mock.calls, [[threadId, activeTurnId]]);
      assert.equal(adapter.stopSession.mock.calls.length, 0);
      const binding = Option.getOrUndefined(yield* directory.getBinding(threadId))!;
      assert.deepEqual(binding.resumeCursor, started.resumeCursor);
      const result = yield* service
        .sendTurn({ threadId, input: "continue", attachments: [] })
        .pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.equal(adapter.sendTurn.mock.calls.length, 0);
      adapter.interruptTurn.mockReturnValue(
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "interrupt",
            detail: "native stream failed",
          }),
        ),
      );
      yield* service.requireHistoryReconciliation!(event);
      while (adapter.stopSession.mock.calls.length === 0) yield* Effect.yieldNow;
      assert.equal(adapter.stopSession.mock.calls.length, 1);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("fences history without waiting for a held thread lock or blocking other threads", () => {
  const adapter = makeFakeCodexAdapter();
  const layer = makeProviderServiceLayerForAdapters(new Map([["codex", adapter.adapter]]));
  return Effect.gen(function* () {
    const service = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("locked-ingestion");
    const started = yield* service.startSession(threadId, {
      threadId,
      provider: "codex",
      runtimeMode: "full-access",
      cwd: process.cwd(),
    });
    const activeTurnId = asTurnId("locked-turn");
    adapter.listSessions.mockReturnValue(Effect.succeed([{ ...started, activeTurnId }]));
    const locked = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const holder = yield* withProviderThreadAccess(
      threadId,
      Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(locked);
    yield* service.requireHistoryReconciliation!({
      type: "runtime.error",
      provider: "codex",
      threadId,
      turnId: activeTurnId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      sessionGeneration: started.capabilities!.generation,
      eventId: asEventId("locked-output"),
      createdAt: new Date().toISOString(),
      payload: { message: "disk full" },
    });
    const binding = Option.getOrUndefined(yield* directory.getBinding(threadId))!;
    assert.equal(readIncompleteHistory(binding.runtimePayload)?.eventId, "locked-output");
    assert.equal(adapter.interruptTurn.mock.calls.length, 0);
    const other = asThreadId("unrelated-ingestion");
    yield* service.startSession(other, {
      threadId: other,
      provider: "codex",
      runtimeMode: "full-access",
    });
    const received = yield* service.streamEvents.pipe(
      Stream.filter((event) => event.eventId === asEventId("unrelated-output")),
      Stream.runHead,
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    adapter.emit({
      type: "runtime.error",
      provider: "codex",
      threadId: other,
      eventId: asEventId("unrelated-output"),
      createdAt: new Date().toISOString(),
      payload: { message: "unrelated event" },
    });
    assert.isTrue(Option.isSome(yield* Fiber.join(received)));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    while (adapter.interruptTurn.mock.calls.length === 0) yield* Effect.yieldNow;
    assert.deepEqual(adapter.interruptTurn.mock.calls, [[threadId, activeTurnId]]);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect(
  "refuses turns with durable incomplete history until the matching recovery is acknowledged",
  () => {
    const adapter = makeFakeCodexAdapter();
    const layer = makeProviderServiceLayerForAdapters(new Map([["codex", adapter.adapter]]));
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("durable-incomplete-history");
      const started = yield* service.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
        cwd: process.cwd(),
      });
      const instanceId = ProviderInstanceId.make("codex");
      const generation = started.capabilities!.generation;
      yield* directory.updateHistoryReconciliationIfCurrent({
        threadId,
        instanceId,
        generation,
        marker: { eventId: "lost", turnId: "turn-old", historyIdentity: "native-thread" },
      });
      const error = yield* service
        .sendTurn({ threadId, input: "wait for history", attachments: [] })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderTurnDeliveryError");
      if (error._tag === "ProviderTurnDeliveryError") {
        assert.equal(error.certainty, "not_sent");
        assert.equal(error.retryable, false);
      }
      assert.equal(adapter.sendTurn.mock.calls.length, 0);
      const acknowledge = service.acknowledgeHistoryReconciliation!;
      const recovery = {
        threadId,
        markerId: "lost",
        historyIdentity: "native-thread",
        instanceId,
        generation,
      };
      assert.isFalse(yield* acknowledge({ ...recovery, generation: generation - 1 }));
      assert.isFalse(yield* acknowledge({ ...recovery, markerId: "different" }));
      assert.isFalse(yield* acknowledge({ ...recovery, historyIdentity: "unrelated" }));
      assert.isTrue(yield* acknowledge(recovery));
      yield* service.sendTurn({ threadId, input: "history repaired", attachments: [] });
      assert.equal(adapter.sendTurn.mock.calls.length, 1);
    }).pipe(Effect.provide(layer));
  },
);

it.live(
  "a provider shutdown failure does not cancel sibling stops or masquerade as success",
  () => {
    const failing = makeFakeCodexAdapter("codex"),
      healthy = makeFakeCodexAdapter("opencode");
    const shutdown = new ShutdownRegistry();
    failing.stopAll.mockReturnValue(
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "codex",
          method: "stopAll",
          detail: "injected stop failure",
        }),
      ),
    );
    const layer = makeProviderServiceLayerForAdapters(
      new Map([
        ["codex", failing.adapter],
        ["opencode", healthy.adapter],
      ]),
    ).pipe(Layer.provide(Layer.succeed(ServerShutdown, shutdown)));
    return Effect.gen(function* () {
      const started = yield* Deferred.make<void>(),
        release = yield* Deferred.make<void>();
      let finished = false;
      healthy.stopAll.mockImplementation(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(
            Effect.sync(() => {
              finished = true;
            }),
          ),
        ),
      );
      yield* ProviderService;
      const closing = yield* Effect.forkChild(Effect.promise(() => shutdown.run()));
      yield* Deferred.await(started);
      assert.isFalse(finished);
      yield* Deferred.succeed(release, undefined);
      const results = yield* Fiber.join(closing);
      assert.isTrue(finished);
      assert.equal(failing.stopAll.mock.calls.length, 1);
      assert.equal(healthy.stopAll.mock.calls.length, 1);
      assert.equal(results.find((result) => result.name === "providers")?.outcome, "failed");
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

for (const terminalType of ["session.exited", "turn.completed", "turn.aborted"] as const) {
  it.effect(`ignores retired ${terminalType} when correlating a replacement submission`, () => {
    const fake = makeFakeCodexAdapter();
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const threadId = asThreadId(`retired-completion:${terminalType}`);
      const input = { threadId, provider: "codex" as const, runtimeMode: "full-access" as const };
      yield* service.startSession(threadId, input);
      yield* service.startSession(threadId, input);
      const generation = service.getStartingSessionIdentity?.(threadId);
      assert.equal(generation, undefined);
      const handle = yield* service.submitTurn!({ threadId, input: "new turn" });
      const accepted = yield* handle.acceptance;
      const completion = yield* handle.completion.pipe(Effect.forkScoped);
      const observed = yield* Stream.runHead(
        Stream.filter(
          service.streamEvents,
          (event) => event.eventId === asEventId("retired-terminal"),
        ),
      ).pipe(Effect.forkScoped);
      yield* sleep(20);
      fake.emit({
        type: terminalType,
        eventId: asEventId("retired-terminal"),
        provider: "codex",
        threadId,
        turnId: accepted.turnId,
        sessionGeneration: 1,
        createdAt: new Date().toISOString(),
        payload: terminalType === "turn.completed" ? { state: "completed" } : {},
      } as unknown as LegacyProviderRuntimeEvent);
      yield* Fiber.join(observed);
      assert.equal(completion.pollUnsafe(), undefined);
      fake.emit({
        type: "turn.completed",
        eventId: asEventId("current-terminal"),
        provider: "codex",
        threadId,
        turnId: accepted.turnId,
        sessionGeneration: 2,
        createdAt: new Date().toISOString(),
        payload: { state: "completed" },
      } as unknown as LegacyProviderRuntimeEvent);
      yield* Fiber.join(completion).pipe(Effect.timeout("2 seconds"));
    }).pipe(
      Effect.provide(makeProviderServiceLayerForAdapters(new Map([["codex", fake.adapter]]))),
    );
  });
}

it.effect(
  "explicit acceptance recovers non-text history only for the inspected generation and marker",
  () => {
    const adapter = makeFakeCodexAdapter();
    const layer = makeProviderServiceLayerForAdapters(new Map([["codex", adapter.adapter]]));
    return Effect.gen(function* () {
      const service = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("non-text-recovery");
      const session = yield* service.startSession(threadId, {
        threadId,
        provider: "codex",
        runtimeMode: "full-access",
        cwd: process.cwd(),
      });
      const instanceId = ProviderInstanceId.make("codex"),
        generation = session.capabilities!.generation;
      yield* directory.updateHistoryReconciliationIfCurrent({
        threadId,
        instanceId,
        generation,
        marker: {
          eventId: "missing-tool-image-reasoning",
          turnId: "turn-with-non-text",
          historyIdentity: "native-thread",
        },
      });
      const recovery = service.nativeOperations!.historyRecovery!;
      const inspected = (yield* recovery({ threadId, action: "inspect" }))!;
      assert.deepEqual(inspected, {
        instanceId,
        generation,
        eventId: "missing-tool-image-reasoning",
      });
      for (const expected of [
        { ...inspected, generation: generation - 1 },
        { ...inspected, eventId: "stale-marker" },
      ]) {
        assert.isTrue(
          (yield* recovery({ threadId, action: "acknowledge", expected }).pipe(Effect.exit))
            ._tag === "Failure",
        );
      }
      assert.equal(adapter.stopSession.mock.calls.length, 0);
      assert.equal(adapter.sendTurn.mock.calls.length, 0);
      yield* recovery({ threadId, action: "acknowledge", expected: inspected });
      assert.equal(adapter.stopSession.mock.calls.length, 1);
      assert.equal(adapter.sendTurn.mock.calls.length, 0);
      assert.isNull(yield* recovery({ threadId, action: "inspect" }));
      yield* service.sendTurn({ threadId, input: "explicit next turn", attachments: [] });
      assert.equal(adapter.sendTurn.mock.calls.length, 1);
    }).pipe(Effect.provide(layer));
  },
);

it.live(
  "bounded receipt persistence failure releases its lane, reports recovery and fences sends",
  () => {
    const adapter = makeFakeCodexAdapter();
    let attempts = 0;
    const failingThread = asThreadId("failing-event-persistence"),
      healthyThread = asThreadId("healthy-event-persistence");
    const layer = makeProviderServiceLayerForAdapters(
      new Map([["codex", adapter.adapter]]),
      {},
      {},
      undefined,
      {
        recordTerminalEvent: (event) =>
          event.threadId === failingThread
            ? Effect.suspend(() => {
                attempts++;
                return Effect.fail(
                  new PersistenceSqlError({
                    operation: "record terminal event",
                    detail: "injected outage",
                  }),
                );
              })
            : Effect.void,
      },
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ProviderService;
        for (const threadId of [failingThread, healthyThread])
          yield* service.startSession(threadId, {
            threadId,
            provider: "codex",
            runtimeMode: "full-access",
            cwd: process.cwd(),
          });
        const received: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(service.streamEvents, (event) =>
          Effect.sync(() => {
            received.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* sleep(20);
        for (const threadId of [failingThread, healthyThread])
          adapter.emit({
            type: "turn.completed",
            provider: "codex",
            threadId,
            turnId: asTurnId(`turn-${threadId}`),
            eventId: asEventId(`terminal-${threadId}`),
            createdAt: new Date().toISOString(),
            payload: { state: "completed" },
          });
        yield* Effect.suspend(function wait(): Effect.Effect<void> {
          return received.some(
            (event) => event.threadId === failingThread && event.type === "runtime.error",
          ) &&
            received.some(
              (event) => event.threadId === healthyThread && event.type === "turn.completed",
            )
            ? Effect.void
            : Effect.sleep("10 millis").pipe(Effect.andThen(Effect.suspend(wait)));
        }).pipe(Effect.timeout("2 seconds"));
        assert.equal(attempts, 3);
        const error = yield* service
          .sendTurn({ threadId: failingThread, input: "must wait for recovery", attachments: [] })
          .pipe(Effect.flip);
        assert.equal(error._tag, "ProviderTurnDeliveryError");
        assert.equal(adapter.sendTurn.mock.calls.length, 0);
        const warning = (yield* service.nativeOperations!.historyRecovery!({
          threadId: failingThread,
          action: "inspect",
        }))!;
        assert.equal(warning.eventId, `terminal-${failingThread}:persistence-failed`);
        // A later event for the failed lane also progresses; the lane is not poisoned.
        adapter.emit({
          type: "content.delta",
          provider: "codex",
          threadId: failingThread,
          eventId: asEventId("later-output"),
          createdAt: new Date().toISOString(),
          itemId: RuntimeItemId.makeUnsafe("later-item"),
          payload: { streamKind: "assistant_text", delta: "later" },
        });
        yield* Effect.suspend(function wait(): Effect.Effect<void> {
          return received.some((event) => event.eventId === "later-output")
            ? Effect.void
            : Effect.sleep("10 millis").pipe(Effect.andThen(Effect.suspend(wait)));
        }).pipe(Effect.timeout("1 second"));
      }),
    ).pipe(Effect.provide(layer));
  },
);

it.live(
  "failed history-marker persistence remains fenced in memory and can be explicitly recovered",
  () => {
    const adapter = makeFakeCodexAdapter();
    const layer = makeProviderServiceLayerForAdapters(new Map([["codex", adapter.adapter]]));
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("marker-persistence-failure");
        yield* service.startSession(threadId, {
          threadId,
          provider: "codex",
          runtimeMode: "full-access",
          cwd: process.cwd(),
        });
        const received: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(service.streamEvents, (event) =>
          Effect.sync(() => {
            received.push(event);
          }),
        ).pipe(Effect.forkChild);
        let attempts = 0;
        const spy = vi.spyOn(directory, "updateHistoryReconciliationIfCurrent").mockReturnValue(
          Effect.suspend(() => {
            attempts++;
            return Effect.fail(
              new ProviderSessionDirectoryPersistenceError({
                operation: "update history marker",
                detail: "injected disk error",
              }),
            );
          }),
        );
        try {
          yield* sleep(20);
          adapter.emit({
            type: "runtime.error",
            provider: "codex",
            threadId,
            eventId: asEventId("lost-with-disk-error"),
            createdAt: new Date().toISOString(),
            payload: {
              class: "transport_error",
              message: "Output incomplete",
              historyReconciliationRequired: true,
            },
          });
          yield* Effect.suspend(function wait(): Effect.Effect<void> {
            return received.some(
              (event) => event.eventId === "lost-with-disk-error:persistence-failed",
            )
              ? Effect.void
              : Effect.sleep("10 millis").pipe(Effect.andThen(Effect.suspend(wait)));
          }).pipe(Effect.timeout("2 seconds"));
          assert.equal(attempts, 6);
          assert.equal(spy.mock.calls.length, 2);
        } finally {
          spy.mockRestore();
        }
        const error = yield* service
          .sendTurn({ threadId, input: "cannot bypass", attachments: [] })
          .pipe(Effect.flip);
        assert.equal(error._tag, "ProviderTurnDeliveryError");
        assert.equal(adapter.sendTurn.mock.calls.length, 0);
        const recovery = service.nativeOperations!.historyRecovery!;
        const expected = (yield* recovery({ threadId, action: "inspect" }))!;
        assert.equal(expected.eventId, "lost-with-disk-error:persistence-failed");
        const originalStop = adapter.stopSession.getMockImplementation()!;
        adapter.stopSession.mockImplementationOnce(() =>
          Effect.gen(function* () {
            const late = vi
              .spyOn(directory, "updateHistoryReconciliationIfCurrent")
              .mockReturnValue(
                Effect.fail(
                  new ProviderSessionDirectoryPersistenceError({
                    operation: "late marker",
                    detail: "disk still unavailable",
                  }),
                ),
              );
            try {
              yield* service.requireHistoryReconciliation!({
                type: "runtime.error",
                provider: "codex",
                threadId,
                providerInstanceId: expected.instanceId,
                sessionGeneration: expected.generation,
                eventId: asEventId("late-source-output-loss"),
                createdAt: new Date().toISOString(),
                payload: {
                  class: "transport_error",
                  message: "late source output",
                  historyReconciliationRequired: true,
                },
              }).pipe(Effect.ignore);
            } finally {
              late.mockRestore();
            }
            yield* originalStop(threadId);
          }),
        );
        assert.isTrue(
          (yield* recovery({ threadId, action: "acknowledge", expected }).pipe(Effect.exit))
            ._tag === "Failure",
        );
        const latest = (yield* recovery({ threadId, action: "inspect" }))!;
        assert.equal(latest.eventId, "late-source-output-loss");
        yield* recovery({ threadId, action: "acknowledge", expected: latest });
        assert.isNull(yield* recovery({ threadId, action: "inspect" }));
        assert.equal(adapter.stopSession.mock.calls.length, 1);
      }),
    ).pipe(Effect.provide(layer));
  },
);

it.effect("shows the MCP hub's approvals and answers them without the provider", () => {
  const codex = makeFakeCodexAdapter();
  const answers: Array<[string, string, string]> = [];
  return Effect.gen(function* () {
    const events = yield* PubSub.unbounded<ProviderRuntimeEvent>();
    const governance = {
      approvalEvents: Stream.fromPubSub(events),
      isHubRequest: (requestId: string) => requestId.startsWith("mcp-hub-"),
      respondToApproval: (threadId: string, requestId: string, decision: string) => {
        answers.push([threadId, requestId, decision]);
        return requestId === "mcp-hub-open";
      },
    } as unknown as McpHubGovernanceShape;
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const layer = Layer.mergeAll(
      makeProviderServiceLive().pipe(
        Layer.provide(providerServiceConfigLayer),
        Layer.provide(
          Layer.succeed(ProviderAdapterRegistry, makeAdapterRegistryMock({ codex: codex.adapter })),
        ),
        Layer.provide(directoryLayer),
        Layer.provide(makeProjectMcpConfigServiceTestLayer()),
        Layer.provide(Layer.succeed(McpHubGovernanceService, governance)),
      ),
      NodeServices.layer,
    );
    yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("hub-approval");
      const seen = yield* provider.streamEvents.pipe(
        Stream.filter((event) => event.threadId === threadId),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );
      for (let turn = 0; turn < 5; turn++) yield* Effect.yieldNow;
      yield* PubSub.publish(events, {
        type: "request.opened",
        eventId: EventId.makeUnsafe("hub-event"),
        provider: "codex",
        threadId,
        createdAt: new Date().toISOString(),
        requestId: "mcp-hub-open",
        payload: { requestType: "mcp_elicitation_approval", appName: "github" },
      } as unknown as ProviderRuntimeEvent);
      const [opened] = [...(yield* Fiber.join(seen))];
      assert.equal(opened?.type, "request.opened");

      // No provider session exists: the hub answers on its own.
      yield* provider.respondToRequest({
        threadId,
        requestId: asRequestId("mcp-hub-open"),
        decision: "accept",
      });
      assert.deepEqual(answers, [[threadId, "mcp-hub-open", "accept"]]);
      assert.equal(codex.respondToRequest.mock.calls.length, 0);
      const always = yield* provider
        .respondToRequest({
          threadId,
          requestId: asRequestId("mcp-hub-open"),
          decision: "acceptAlways",
        })
        .pipe(Effect.flip);
      assert.include(String(always.message), "set it to Allow in MCP settings");
      const stale = yield* provider
        .respondToRequest({
          threadId,
          requestId: asRequestId("mcp-hub-gone"),
          decision: "decline",
        })
        .pipe(Effect.flip);
      assert.include(String(stale.message), "no longer waiting");
    }).pipe(Effect.provide(layer), Effect.scoped);
  });
});
