import { afterAll, beforeAll, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeThreadMcpBroker } from "../../mcp/threadMcpTools.ts";
import { makeFakeMcpHub } from "../../mcp/hub/testing/fakeMcpHub.ts";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type McpServerStatus,
  query,
  type Options as ClaudeQueryOptions,
  type PermissionResult,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ApprovalRequestId,
  ProviderInstanceId,
  ProviderItemId,
  ProviderRuntimeEvent,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { createModelSelection, createReportedClaudeModelCapabilities } from "@t3tools/shared/model";
import { assert, describe, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Fiber, Layer, Option, Random, Schema, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";

import * as computerBackendPolicy from "../../computer/computerBackendPolicy";
import { ComputerControlError } from "@t3tools/shared/computerControl";
import * as claudeAgentBrowser from "./claudeAgentBrowser";
import { beginClaudeTranscriptMaintenance } from "../claudeTranscript.ts";
import { CLAUDE_AUTO_UNAVAILABLE_WARNING } from "../claudeAutoMode.ts";
import { hasClaudeManagedMcpConfig } from "../claudeInventory.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { attachmentRelativePath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { runtimeEventToActivities } from "../../orchestration/Layers/ProviderRuntimeIngestion.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import { ProviderAdapterRequestError, ProviderAdapterValidationError } from "../Errors.ts";
import { clearAnthropicModelContextWindowCatalogCacheForTest } from "../modelContextWindowMetadata.ts";
import { ClaudeAdapter, type ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import {
  buildClaudeAssistantInstructions,
  buildInstructionProfile,
} from "../sharedAssistantContract.ts";
import {
  CLAUDE_SESSION_WRITES_LOST_WARNING,
  buildClaudeQueryEnv,
  accumulateClaudeThinkingTokens,
  claudeShowThinkingSummaries,
  isClaudeMissingConversationError,
  makeClaudeAdapterLive,
  probeClaudeSessionAvailability,
  type ClaudeAdapterLiveOptions,
  type ClaudeSessionProbeInput,
  type ClaudeSessionStoreFs,
} from "./ClaudeAdapter.ts";
import { resolveClaudeConfigDir } from "../Drivers/ClaudeHome.ts";
import { FakeClaudeCodeProcess, respondToInitializeRequest } from "./ClaudeSdk.testUtils.ts";
import type { AgentBrowserPolicy } from "../../mcp/browserAccess.ts";
import {
  ComputerAutomationBrokerRuntime,
  type ChromeReleaser,
} from "../../computer/ComputerAutomationBroker";
import { CLAUDE_CHROME_RELEASED } from "../claudeChromeActivity";
import { DesktopComputerHost } from "../../computer/DesktopComputerHost";
import { ChromeSessionRuntime } from "../chromeSessionRuntime";
import { ChromeArtifactCache } from "../chromeArtifactCache";
import {
  claudeChromeDescriptor,
  parseNativeHostManifest,
  sha256,
  type ChromeNativeHostDescriptor,
} from "../chromeNativeHost";
import type { ChromeNativeHostTransaction } from "../chromeNativeHostJournal";
import {
  PROVIDER_INTEGRATION_RECORDS,
  type ClaudeChromeRecord,
} from "@t3tools/shared/providerIntegrationCertification";
import { makePreviewAutomationBroker } from "../../mcp/PreviewAutomationBroker.ts";

type ClaudeQueryOptionsForTest = Omit<ClaudeQueryOptions, "effort"> & {
  readonly effort?: string;
};

import { FakeClaudeQuery } from "../testUtils/FakeClaudeQuery.ts";
import { writeCliScript } from "../../testUtils/cli.ts";
import {
  BROWSER_OPEN_TOKEN_ENV,
  browserOpenTokenFor,
} from "../../browser/BrowserOpenThreadToken.ts";

function makeHarness(config?: {
  readonly createQueryError?: Error;
  readonly oneOffProviderOptions?: ClaudeAdapterLiveOptions["oneOffProviderOptions"];
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: ClaudeAdapterLiveOptions["nativeEventLogger"];
  readonly cwd?: string;
  readonly stateDir?: string;
  readonly readResumeTranscript?: ClaudeAdapterLiveOptions["readResumeTranscript"];
  /** Read the transcript from CLAUDE_CONFIG_DIR as production does. */
  readonly readResumeTranscriptFromDisk?: boolean;
  readonly probeResumableClaudeSession?: ClaudeAdapterLiveOptions["probeResumableClaudeSession"];
  readonly resumeConfirmationTimeoutMs?: number;
  readonly interruptGraceMs?: number;
  /** Runs the adapter in desktop mode with F5's preview broker. */
  readonly previewAutomationBroker?: ClaudeAdapterLiveOptions["previewAutomationBroker"];
  readonly computerAutomationBroker?: ClaudeAdapterLiveOptions["computerAutomationBroker"];
  readonly chromeRuntime?: ClaudeAdapterLiveOptions["chromeRuntime"];
  readonly reportedModelCapabilities?: ClaudeAdapterLiveOptions["reportedModelCapabilities"];
  readonly resolveBypassAvailability?: ClaudeAdapterLiveOptions["resolveBypassAvailability"];
  readonly threadMcpBroker?: ClaudeAdapterLiveOptions["threadMcpBroker"];
  /** Configured servers reach Claude only through the hub; a fake one by default, `null` for none. */
  readonly mcpHub?: ClaudeAdapterLiveOptions["mcpHub"] | null;
}) {
  const query = new FakeClaudeQuery();
  const queries = [query];
  const createInputs: Array<{
    readonly prompt: AsyncIterable<SDKUserMessage>;
    readonly options: ClaudeQueryOptionsForTest;
  }> = [];
  let createInput:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
        readonly options: ClaudeQueryOptionsForTest;
      }
    | undefined;

  const adapterOptions: ClaudeAdapterLiveOptions = {
    resolveBypassAvailability:
      config?.resolveBypassAvailability ??
      (async () => ({ bypassDisabled: false, autoDisabled: false })),
    ...(config?.computerAutomationBroker
      ? { computerAutomationBroker: config.computerAutomationBroker }
      : {}),
    ...(config?.chromeRuntime ? { chromeRuntime: config.chromeRuntime } : {}),
    ...(config?.oneOffProviderOptions
      ? { oneOffProviderOptions: config.oneOffProviderOptions }
      : {}),
    ...(config?.processEnvironment ? { processEnvironment: config.processEnvironment } : {}),
    createQuery: (input) => {
      // The SDK snapshots the launch options. Later template edits must only
      // appear on a new query, never retroactively on our recorded launch.
      createInput = { ...input, options: { ...input.options } };
      createInputs.push(createInput);
      if (config?.createQueryError) throw config.createQueryError;
      const nextQuery = queries[createInputs.length - 1] ?? new FakeClaudeQuery();
      if (!queries.includes(nextQuery)) queries.push(nextQuery);
      return nextQuery;
    },
    ...(config?.readResumeTranscriptFromDisk
      ? {}
      : {
          readResumeTranscript:
            config?.readResumeTranscript ??
            (async () =>
              new Map([
                [
                  "123e4567-e89b-42d3-a456-426614174001",
                  { uuid: "123e4567-e89b-42d3-a456-426614174001", parentUuid: null },
                ],
              ])),
        }),
    probeResumableClaudeSession:
      config?.probeResumableClaudeSession ?? (() => Effect.succeed("unknown" as const)),
    // The fake CLI only emits messages when a test pushes them, so most tests
    // cannot confirm a resume while sendTurn waits. Tests of that wait opt in.
    resumeConfirmationTimeoutMs: config?.resumeConfirmationTimeoutMs ?? 0,
    // Likewise the fake never aborts a turn on interrupt() unless a test says so.
    interruptGraceMs: config?.interruptGraceMs ?? 0,
    ...(config?.reportedModelCapabilities
      ? { reportedModelCapabilities: config.reportedModelCapabilities }
      : {}),
    ...(config?.nativeEventLogger
      ? {
          nativeEventLogger: config.nativeEventLogger,
        }
      : {}),
    ...(config?.nativeEventLogPath
      ? {
          nativeEventLogPath: config.nativeEventLogPath,
        }
      : {}),
    ...(config?.previewAutomationBroker
      ? { previewAutomationBroker: config.previewAutomationBroker }
      : {}),
    ...(config?.threadMcpBroker ? { threadMcpBroker: config.threadMcpBroker } : {}),
    ...(config?.mcpHub === null ? {} : { mcpHub: config?.mcpHub ?? makeFakeMcpHub().hub }),
  };

  return {
    layer: makeClaudeAdapterLive(adapterOptions).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(
          config?.cwd ?? "/tmp/claude-adapter-test",
          config?.stateDir ?? { prefix: "f5-claude-adapter-" },
          config?.previewAutomationBroker ? { mode: "desktop" } : undefined,
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
    ),
    query,
    queries,
    getCreateQueryInputs: () => createInputs,
    getLastCreateQueryInput: () => createInput,
  };
}

function makeRealSdkHarness(config?: {
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: ClaudeAdapterLiveOptions["nativeEventLogger"];
  readonly cwd?: string;
  readonly stateDir?: string;
}) {
  let createInput:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
        readonly options: ClaudeQueryOptionsForTest;
      }
    | undefined;
  let activeQuery: ReturnType<typeof query> | undefined;
  let firstPromptWrittenResolve: (() => void) | undefined;
  const firstPromptWritten = new Promise<void>((resolve) => {
    firstPromptWrittenResolve = resolve;
  });

  const adapterOptions: ClaudeAdapterLiveOptions = {
    createQuery: (input) => {
      createInput = input;
      for (const matchers of Object.values(input.options.hooks ?? {}))
        assert.ok(Array.isArray(matchers));
      activeQuery = query({
        // The SDK writes its own control frames to the process. Only inspect F5's input.
        prompt: (async function* () {
          for await (const message of input.prompt) {
            assert.equal(message.type, "user");
            yield message;
          }
        })(),
        options: {
          ...input.options,
          persistSession: false,
          spawnClaudeCodeProcess: () =>
            new FakeClaudeCodeProcess((message, process) => {
              if (respondToInitializeRequest(message, process)) {
                return;
              }

              if (message.type === "user") {
                firstPromptWrittenResolve?.();
                firstPromptWrittenResolve = undefined;
              }
            }),
        } as ClaudeQueryOptions,
      });
      return activeQuery;
    },
    probeResumableClaudeSession: () => Effect.succeed("unknown" as const),
    ...(config?.nativeEventLogger
      ? {
          nativeEventLogger: config.nativeEventLogger,
        }
      : {}),
    ...(config?.nativeEventLogPath
      ? {
          nativeEventLogPath: config.nativeEventLogPath,
        }
      : {}),
  };

  return {
    layer: makeClaudeAdapterLive(adapterOptions).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(
          config?.cwd ?? "/tmp/claude-adapter-test",
          config?.stateDir ?? { prefix: "f5-claude-adapter-" },
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
    ),
    awaitFirstPromptWritten: () => firstPromptWritten,
    awaitInitialization: async () => {
      if (!activeQuery) {
        throw new Error("Claude SDK query was not created.");
      }
      await activeQuery.initializationResult();
    },
    getLastCreateQueryInput: () => createInput,
  };
}

/** Flag settings minus `permissions`, whose read exemptions depend on the host paths. */
function withoutFlagPermissions(settings: unknown): unknown {
  if (!settings || typeof settings !== "object") return settings;
  const { permissions: _permissions, ...rest } = settings as Record<string, unknown>;
  return rest;
}

function makeDeterministicRandomService(seed = 0x1234_5678): {
  nextIntUnsafe: () => number;
  nextDoubleUnsafe: () => number;
} {
  let state = seed >>> 0;
  const nextIntUnsafe = (): number => {
    state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0;
    return state;
  };

  return {
    nextIntUnsafe,
    nextDoubleUnsafe: () => nextIntUnsafe() / 0x1_0000_0000,
  };
}

async function readFirstPromptText(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
): Promise<string | undefined> {
  const iterator = input?.prompt[Symbol.asyncIterator]();
  if (!iterator) {
    return undefined;
  }
  const next = await iterator.next();
  if (next.done) {
    return undefined;
  }
  const content = next.value.message.content[0];
  if (!content || typeof content === "string" || content.type !== "text") {
    return undefined;
  }
  return content.text;
}

async function readFirstPromptMessage(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
): Promise<SDKUserMessage | undefined> {
  const iterator = input?.prompt[Symbol.asyncIterator]();
  if (!iterator) {
    return undefined;
  }
  const next = await iterator.next();
  if (next.done) {
    return undefined;
  }
  return next.value;
}

const THREAD_ID = ThreadId.makeUnsafe("thread-claude-1");
const RESUME_THREAD_ID = ThreadId.makeUnsafe("thread-claude-resume");
const BACKGROUND_SESSION_ID = "sdk-session-background-task";

function emitBashToolStart(
  query: FakeClaudeQuery,
  input: {
    readonly toolUseId: string;
    readonly command?: string;
    readonly index?: number;
    readonly sessionId?: string;
    readonly uuid?: string;
  },
): void {
  query.emit({
    type: "stream_event",
    session_id: input.sessionId ?? BACKGROUND_SESSION_ID,
    uuid: input.uuid ?? `stream-${input.toolUseId}-start`,
    parent_tool_use_id: null,
    event: {
      type: "content_block_start",
      index: input.index ?? 0,
      content_block: {
        type: "tool_use",
        id: input.toolUseId,
        name: "Bash",
        input: {
          command: input.command ?? "sleep 10",
        },
      },
    },
  } as unknown as SDKMessage);
}

function emitClaudeTaskStarted(
  query: FakeClaudeQuery,
  input: {
    readonly taskId: string;
    readonly toolUseId: string;
    readonly description?: string;
    readonly sessionId?: string;
    readonly uuid?: string;
    readonly backgrounded?: boolean;
  },
): void {
  query.emit({
    type: "system",
    subtype: "task_started",
    task_id: input.taskId,
    tool_use_id: input.toolUseId,
    task_type: "bash",
    ...(input.backgrounded !== undefined ? { is_backgrounded: input.backgrounded } : {}),
    description: input.description ?? "Run background command",
    session_id: input.sessionId ?? BACKGROUND_SESSION_ID,
    uuid: input.uuid ?? `task-started-${input.taskId}`,
  } as unknown as SDKMessage);
}

function emitClaudeTaskUpdated(
  query: FakeClaudeQuery,
  input: {
    readonly taskId: string;
    readonly patch: Record<string, unknown>;
    readonly sessionId?: string;
    readonly uuid?: string;
  },
): void {
  query.emit({
    type: "system",
    subtype: "task_updated",
    task_id: input.taskId,
    patch: input.patch,
    session_id: input.sessionId ?? BACKGROUND_SESSION_ID,
    uuid: input.uuid ?? `task-updated-${input.taskId}`,
  } as unknown as SDKMessage);
}

function emitBackgroundToolResult(
  query: FakeClaudeQuery,
  input: {
    readonly toolUseId: string;
    readonly taskId: string;
    readonly sessionId?: string;
    readonly uuid?: string;
  },
): void {
  query.emit({
    type: "user",
    session_id: input.sessionId ?? BACKGROUND_SESSION_ID,
    uuid: input.uuid ?? `user-background-${input.taskId}`,
    parent_tool_use_id: null,
    tool_use_result: {
      backgroundTaskId: input.taskId,
    },
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: input.toolUseId,
          content: `Command is running in the background with ID: ${input.taskId}`,
        },
      ],
    },
  } as unknown as SDKMessage);
}

function emitClaudeSuccessResult(
  query: FakeClaudeQuery,
  input?: {
    readonly sessionId?: string;
    readonly uuid?: string;
  },
): void {
  query.emit({
    type: "result",
    subtype: "success",
    is_error: false,
    errors: [],
    session_id: input?.sessionId ?? BACKGROUND_SESSION_ID,
    uuid: input?.uuid ?? "result-background-task",
  } as unknown as SDKMessage);
}

describe("Claude native goals", () => {
  const sessionId = "123e4567-e89b-42d3-a456-426614174000";
  const assistant = (text: string, synthetic = true, parent: string | null = null) =>
    ({
      type: "assistant",
      session_id: sessionId,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: parent,
      message: {
        id: crypto.randomUUID(),
        model: synthetic ? "<synthetic>" : "claude-opus-4-6",
        content: [{ type: "text", text }],
      },
    }) as unknown as SDKMessage;

  it.effect(
    "mirrors native goal checks and completion without trusting child or ordinary text",
    () => {
      const h = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        const events = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "/goal All tests pass",
          attachments: [],
        });
        h.query.emit(assistant("Goal set: All tests pass"));
        h.query.emit(assistant("Goal set: Spoofed child", true, "child-tool"));
        h.query.emit(assistant("Goal cleared: This is ordinary model text", false));
        h.query.emit({
          type: "user",
          uuid: crypto.randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          isSynthetic: true,
          message: {
            role: "user",
            content: "Stop hook feedback:\n[All tests pass]: One test still fails.",
          },
        } as unknown as SDKMessage);
        h.query.emit(assistant("All tests pass now.", false));
        emitClaudeSuccessResult(h.query, { sessionId });
        const received = yield* Fiber.join(events);
        const goals = received.flatMap((event) =>
          event.type === "thread.metadata.updated" &&
          event.payload.metadata &&
          "nativeGoal" in event.payload.metadata
            ? [event.payload.metadata.nativeGoal]
            : [],
        );

        assert.deepEqual(goals, [
          { objective: "All tests pass", status: "active", checks: 0 },
          {
            objective: "All tests pass",
            status: "active",
            checks: 1,
            lastCheck: "One test still fails.",
          },
          { objective: "All tests pass", status: "complete", checks: 1 },
        ]);
        const cursor = (yield* adapter.listSessions())[0]?.resumeCursor as Record<string, unknown>;
        assert.deepEqual(cursor.nativeGoal, goals.at(-1));
      }).pipe(Effect.provide(h.layer));
    },
  );

  for (const terminalReason of ["completed", "stop_hook", "interrupted"] as const) {
    it.effect(
      `preserves a resumed active goal on native /goal output (terminal=${terminalReason})`,
      () => {
        const h = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const session = yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
            resumeCursor: {
              resume: sessionId,
              nativeGoal: { objective: "Resume me", status: "active", checks: 2 },
            },
          });
          yield* adapter.sendTurn({ threadId: session.threadId, input: "/goal", attachments: [] });
          const completed = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "turn.completed"),
            Stream.runHead,
            Effect.forkChild,
          );
          h.query.emit(assistant("Goal active: Resume me (2 turns)"));
          if (terminalReason !== "completed") h.query.emit(assistant("Not finished.", false));
          h.query.emit({
            type: "result",
            subtype: "success",
            is_error: false,
            errors: [],
            uuid: crypto.randomUUID(),
            session_id: sessionId,
            terminal_reason: terminalReason,
          } as unknown as SDKMessage);
          yield* Fiber.join(completed);
          const resumed = (yield* adapter.listSessions())[0];
          assert.ok(resumed);
          assert.deepEqual((resumed.resumeCursor as Record<string, unknown>).nativeGoal, {
            objective: "Resume me",
            status: "active",
            checks: 2,
          });
        }).pipe(Effect.provide(h.layer));
      },
    );
  }
});

describe("ClaudeAdapter agent browser", () => {
  const PREVIEW_SDK_STATUS: McpServerStatus = {
    name: "f5_preview",
    status: "connected",
    source: "sdk",
  };

  function makeBrowserHarness(
    initial?: Partial<AgentBrowserPolicy>,
    overrides?: Parameters<typeof makeHarness>[0],
  ) {
    const policy: { current: AgentBrowserPolicy } = {
      current: {
        previewAutomation: true,
        externalHosts: [],
        claudeInChrome: false,
        codexChrome: false,
        computerUse: false,
        ...initial,
      },
    };
    const broker = makePreviewAutomationBroker({
      resolvePolicy: () => Effect.sync(() => policy.current),
    });
    const harness = makeHarness({ ...overrides, previewAutomationBroker: broker });
    return { harness, policy, broker };
  }

  const permissionOptions = (toolUseID: string, mcpServer?: { name: string; source: string }) => ({
    signal: new AbortController().signal,
    toolUseID,
    requestId: `request-${toolUseID}`,
    ...(mcpServer ? { mcpServer } : {}),
  });

  const preToolUse = (toolName: string, mcpServer?: { name: string; source: string }) => ({
    hook_event_name: "PreToolUse" as const,
    session_id: "native",
    cwd: "/tmp",
    transcript_path: "/tmp/transcript",
    tool_name: toolName,
    tool_input: {},
    tool_use_id: `hook-${toolName}`,
    ...(mcpServer ? { mcp_server: mcpServer } : {}),
  });

  for (const removeAll of [false, true]) {
    it.effect(
      `preserves preview and computer servers through reload and recovery (remove all: ${removeAll})`,
      () => {
        const host = new DesktopComputerHost("profile", "incarnation", undefined, false);
        const computer = new ComputerAutomationBrokerRuntime(host, {
          platform: "darwin",
          storage: { load: async () => [], save: async () => {} },
          resolve: async () => {
            throw new Error("unused");
          },
        });
        const selection = vi
          .spyOn(computerBackendPolicy, "resolveComputerBackendSelection")
          .mockReturnValue(
            Effect.succeed({
              status: { available: true },
              selection: { kind: "native" },
              fingerprint: "test-native",
            }),
          );
        const checkpoint = "123e4567-e89b-42d3-a456-426614174001";
        const previous = "123e4567-e89b-42d3-a456-426614174000";
        const { harness } = makeBrowserHarness(
          { computerUse: true },
          {
            computerAutomationBroker: computer,
            readResumeTranscript: async () =>
              new Map([
                [previous, { uuid: previous, parentUuid: null }],
                [checkpoint, { uuid: checkpoint, parentUuid: previous }],
              ]),
          },
        );
        const setPayloads: Array<Record<string, unknown>> = [];
        Object.assign(harness.query, {
          // Like the SDK: an in-process server survives only when the payload names it.
          setMcpServers: async (servers: Record<string, unknown>) => {
            setPayloads.push(servers);
            const sdk = harness.query.mcpServerStatusValue.filter(
              (server) => server.source === "sdk" && server.name in servers,
            );
            const dynamic = Object.keys(servers).filter(
              (name) => !sdk.some((server) => server.name === name),
            );
            harness.query.mcpServerStatusValue = [
              ...sdk,
              ...dynamic.map((name) => ({
                name,
                status: "connected" as const,
                source: "dynamic",
              })),
            ];
            return {
              added: dynamic,
              removed: "old" in servers ? [] : ["old"],
              errors: {},
            };
          },
        });
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const events: ProviderRuntimeEvent[] = [];
          yield* adapter.streamEvents.pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                events.push(event);
              }),
            ),
            Effect.forkChild,
          );
          yield* adapter.startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            resumeCursor: {
              resume: "550e8400-e29b-41d4-a716-446655440000",
              resumeSessionAt: checkpoint,
              turnBoundaries: [
                { turnId: "previous", assistantUuid: previous },
                { turnId: "old", assistantUuid: checkpoint },
              ],
            },
            providerOptions: {
              claudeAgent: { subagentsEnabled: false },
              mcpServers: { old: { type: "stdio", command: "node", disabledTools: ["write"] } },
            },
          });
          const internal = Object.fromEntries(
            Object.entries(harness.getLastCreateQueryInput()!.options.mcpServers!).filter(
              ([, config]) => config.type === "sdk",
            ),
          );
          assert.deepEqual(Object.keys(internal).sort(), ["f5_computer", "f5_preview"]);
          harness.query.mcpServerStatusValue = Object.keys(internal).map((name) => ({
            name,
            status: "connected",
            source: "sdk",
          }));
          const servers = removeAll
            ? {}
            : {
                old: {
                  type: "stdio" as const,
                  command: "updated-command",
                  disabledTools: ["delete"],
                },
              };
          const reload = yield* adapter.reloadMcpConfig!({
            threadId: THREAD_ID,
            mcpServers: servers,
          });
          // Tool lists live in the hub, so no deny list forces a restart.
          assert.equal(reload.restartRequired, false);
          for (const [name, config] of Object.entries(internal))
            assert.strictEqual(setPayloads[0]?.[name], config);
          assert.deepEqual(
            harness.query.mcpServerStatusValue
              .filter((server) => server.source === "sdk")
              .map((server) => server.name)
              .sort(),
            Object.keys(internal).sort(),
          );
          harness.query.emit({
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            errors: [`No message found with message.uuid of: ${checkpoint}`],
            session_id: "550e8400-e29b-41d4-a716-446655440000",
            uuid: "mcp-recovery-error",
          } as unknown as SDKMessage);
          while (
            !events.some(
              (event) =>
                event.type === "runtime.warning" && event.payload.message.includes("Retrying once"),
            )
          )
            yield* Effect.yieldNow;
          yield* TestClock.adjust("500 millis");
          while (harness.getCreateQueryInputs().length < 2) yield* Effect.yieldNow;
          const recovered = harness.getLastCreateQueryInput()!.options.mcpServers!;
          assert.ok(harness.getCreateQueryInputs()[0]?.options.mcpServers?.old);
          assert.notStrictEqual(recovered, harness.getCreateQueryInputs()[0]?.options.mcpServers);
          assert.deepEqual(
            Object.keys(recovered).sort(),
            [...Object.keys(internal), ...Object.keys(servers)].sort(),
          );
          for (const [name, config] of Object.entries(internal))
            assert.strictEqual(recovered[name], config);
          assert.deepEqual(harness.getLastCreateQueryInput()!.options.disallowedTools, [
            "Agent",
            "Task",
          ]);
          // After recovery the same reload converges.
          const query = harness.queries[1]!;
          query.mcpServerStatusValue = [
            ...Object.keys(internal).map((name) => ({
              name,
              status: "connected" as const,
              source: "sdk",
            })),
            ...Object.keys(servers).map((name) => ({
              name,
              status: "connected" as const,
              source: "dynamic",
            })),
          ];
          Object.assign(query, {
            setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
          });
          const repeated = yield* adapter.reloadMcpConfig!({
            threadId: THREAD_ID,
            mcpServers: servers,
          });
          assert.equal(repeated.restartRequired, false);
          assert.equal(repeated.converged, true);
        }).pipe(
          Effect.provide(harness.layer),
          Effect.ensuring(
            Effect.sync(() => {
              selection.mockRestore();
              computer.close();
            }),
          ),
        );
      },
    );
  }

  it.effect("disposes the computer server and binding if SDK query construction fails", () => {
    const host = new DesktopComputerHost("profile", "incarnation", undefined, false);
    const computer = new ComputerAutomationBrokerRuntime(host, {
      platform: "darwin",
      storage: { load: async () => [], save: async () => {} },
      resolve: async () => {
        throw new Error("not used");
      },
    });
    const selection = vi
      .spyOn(computerBackendPolicy, "resolveComputerBackendSelection")
      .mockReturnValue(
        Effect.succeed({
          status: { available: true },
          selection: { kind: "native" },
          fingerprint: "test-native",
        }),
      );
    const factory = vi.spyOn(claudeAgentBrowser, "makeClaudeComputerMcpServer");
    const unsubscribe = vi.fn();
    const subscription = vi.spyOn(computer, "subscribe").mockReturnValue(unsubscribe);
    const { harness } = makeBrowserHarness(
      { computerUse: true },
      { computerAutomationBroker: computer, createQueryError: new Error("SDK constructor failed") },
    );
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const exit = yield* adapter
        .startSession({ threadId: THREAD_ID, provider: "claudeAgent", runtimeMode: "full-access" })
        .pipe(Effect.exit);
      assert.equal(exit._tag, "Failure");
      assert.equal(factory.mock.calls.length, 1);
      assert.equal(computer.generation(THREAD_ID), undefined);
    }).pipe(
      Effect.provide(harness.layer),
      Effect.ensuring(
        Effect.sync(() => {
          selection.mockRestore();
          factory.mockRestore();
          computer.close();
        }),
      ),
    );
  });
  it.effect(
    "redacts queued tool events and interrupted completion before disposing computer provenance",
    () => {
      const host = new DesktopComputerHost("profile", "incarnation", undefined, false);
      const computer = new ComputerAutomationBrokerRuntime(host, {
        platform: "darwin",
        storage: { load: async () => [], save: async () => {} },
        resolve: async () => {
          throw new Error("not used");
        },
      });
      const selection = vi
        .spyOn(computerBackendPolicy, "resolveComputerBackendSelection")
        .mockReturnValue(
          Effect.succeed({
            status: { available: true },
            selection: { kind: "native" },
            fingerprint: "test-native",
          }),
        );
      const logs: unknown[] = [];
      const { harness } = makeBrowserHarness(
        { computerUse: true },
        {
          computerAutomationBroker: computer,
          nativeEventLogger: {
            filePath: "/tmp/not-written",
            write: (event) =>
              Effect.sync(() => {
                logs.push(event);
              }),
            close: () => Effect.void,
          },
        },
      );
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Edit notes" });
        harness.query.emit({
          type: "stream_event",
          session_id: BACKGROUND_SESSION_ID,
          uuid: "computer-start",
          parent_tool_use_id: null,
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "sensitive-call",
              name: "mcp__f5_computer__computer_type",
              input: { text: "REDACTION_SENTINEL" },
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "assistant",
          session_id: BACKGROUND_SESSION_ID,
          uuid: "computer-typed-text",
          parent_tool_use_id: null,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "sensitive-call",
                name: "mcp__f5_computer__computer_type",
                input: { text: "REDACTION_SENTINEL" },
              },
            ],
          },
        } as unknown as SDKMessage);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
        yield* adapter.stopSession(THREAD_ID);
        const events = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "session.exited"),
          Stream.runCollect,
        );
        assert.ok(events.some((event) => event.type === "item.completed"));
        assert.equal(JSON.stringify(events).includes("REDACTION_SENTINEL"), false);
        assert.equal(JSON.stringify(logs).includes("REDACTION_SENTINEL"), false);
        assert.equal(computer.generation(THREAD_ID), undefined);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.ensuring(
          Effect.sync(() => {
            selection.mockRestore();
            computer.close();
          }),
        ),
      );
    },
  );

  it.effect("installs an in-process preview server without any F5 credential", () => {
    const { harness } = makeBrowserHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        providerOptions: {
          mcpServers: {
            f5_preview: { type: "stdio", command: "user-preview", enabled: true },
          },
        },
      });
      const options = harness.getLastCreateQueryInput()!.options;
      const servers = options.mcpServers as Record<string, { type?: string; timeout?: number }>;
      // A user server already uses the base name, so F5's server is suffixed.
      assert.equal(servers.f5_preview_2?.type, "sdk");
      assert.equal(servers.f5_preview_2?.timeout, 70_000);
      assert.notEqual(servers.f5_preview?.type, "sdk");
      // The user's `f5_preview` is a hub endpoint with its own session token; F5's
      // preview server carries no credential.
      const serialized = JSON.stringify({
        env: options.env,
        extraArgs: options.extraArgs,
        preview: { ...servers.f5_preview_2, instance: null },
      });
      assert.equal(serialized.includes("F5_PREVIEW_MCP_TOKEN"), false);
      assert.equal(serialized.toLowerCase().includes("bearer"), false);
      assert.deepEqual(options.extraArgs, { "no-chrome": null });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not install preview tools outside desktop mode", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const options = harness.getLastCreateQueryInput()!.options;
      assert.equal(options.mcpServers, undefined);
      assert.deepEqual(options.extraArgs, { "no-chrome": null });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  const privateMcpServers = {
    privateHttp: {
      type: "http" as const,
      url: "https://example.invalid/mcp",
      headers: { Authorization: "Bearer private-header-fixture" },
    },
    privateStdio: {
      type: "stdio" as const,
      command: "node",
      env: { ACCESS_KEY: "private-env-fixture" },
    },
  };

  it.effect(
    "hands private MCP configuration to the bundled runtime in initialize and removes it in place",
    () => {
      const harness = makeHarness();
      // Like Claude Code 2.1.326: a launch server is removed by omission only once a
      // `setMcpServers` call has named it (verified against the real binary).
      const named = new Set<string>();
      const setMcpServers = vi.fn(async (servers: Record<string, unknown>) => {
        const removed = harness.query.mcpServerStatusValue
          .filter((server) => named.has(server.name) && !(server.name in servers))
          .map((server) => server.name);
        for (const name of Object.keys(servers)) named.add(name);
        for (const name of removed) named.delete(name);
        harness.query.mcpServerStatusValue = harness.query.mcpServerStatusValue.filter(
          (server) => !removed.includes(server.name),
        );
        return { added: [], removed, errors: {} };
      });
      Object.assign(harness.query, { setMcpServers });
      harness.query.mcpServerStatusValue = Object.keys(privateMcpServers).map((name) => ({
        name,
        status: "connected",
        source: "dynamic",
      }));
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          providerOptions: { mcpServers: privateMcpServers },
        });
        const options = harness.getLastCreateQueryInput()!.options;
        // The SDK sends these over stdin in initialize (pinned by the contract probe).
        assert.equal(options.mcpServersDelivery, "initialize");
        assert.deepEqual(
          Object.keys(options.mcpServers ?? {}).sort(),
          Object.keys(privateMcpServers).sort(),
        );
        assert.equal(setMcpServers.mock.calls.length, 1);
        const reload = yield* adapter.reloadMcpConfig!({
          threadId: THREAD_ID,
          mcpServers: { privateStdio: privateMcpServers.privateStdio },
        });
        assert.equal(reload.restartRequired, false);
        assert.equal(reload.converged, true);
        assert.deepEqual(
          harness.query.mcpServerStatusValue.map((server) => server.name),
          ["privateStdio"],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "installs private MCP configuration over the control channel for a pre-2.1.326 executable",
    () => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "f5-claude-delivery-"));
      const binaryPath = writeCliScript(
        path.join(directory, "claude"),
        `process.stdout.write("2.1.317 (Claude Code)\\n");`,
      );
      const harness = makeHarness();
      const setMcpServers = vi.fn(async () => ({
        added: ["privateHttp", "privateStdio"],
        removed: [],
        errors: {},
      }));
      Object.assign(harness.query, { setMcpServers });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          providerOptions: { claudeAgent: { binaryPath }, mcpServers: privateMcpServers },
        });
        assert.equal(harness.getLastCreateQueryInput()!.options.mcpServersDelivery, "argv");
        assert.equal(setMcpServers.mock.calls.length, 1);
        // The hub keeps the servers' own secrets; only its endpoint tokens reach Claude,
        // over the control channel rather than the command line.
        const startup = JSON.stringify(harness.getLastCreateQueryInput()!.options);
        const delivered = JSON.stringify(setMcpServers.mock.calls);
        for (const text of [startup, delivered]) {
          assert.equal(text.includes("private-header-fixture"), false);
          assert.equal(text.includes("private-env-fixture"), false);
        }
        assert.equal(startup.includes("token-privateHttp"), false);
        assert.equal(delivered.includes("token-privateHttp"), true);
        assert.equal(delivered.includes("token-privateStdio"), true);
      }).pipe(
        Effect.ensuring(Effect.sync(() => rmSync(directory, { recursive: true, force: true }))),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "auto-allows observation and grants mutation once per session after verification",
    () => {
      const { harness } = makeBrowserHarness();
      harness.query.mcpServerStatusValue = [{ ...PREVIEW_SDK_STATUS }];
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });
        yield* Effect.promise(() =>
          vi.waitFor(() => assert.ok(harness.query.mcpServerStatusCalls > 0)),
        );
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        const canUseTool = harness.getLastCreateQueryInput()!.options.canUseTool!;
        const sdk = { name: "f5_preview", source: "sdk" };

        const status = yield* Effect.promise(() =>
          canUseTool("mcp__f5_preview__preview_snapshot", {}, permissionOptions("snap", sdk)),
        );
        assert.equal(status?.behavior, "allow");

        const click = canUseTool(
          "mcp__f5_preview__preview_click",
          { selector: "#login" },
          permissionOptions("click", sdk),
        );
        const opened = yield* Stream.runHead(
          adapter.streamEvents.pipe(Stream.filter((event) => event.type === "request.opened")),
        );
        assert.equal(opened._tag, "Some");
        if (opened._tag !== "Some" || opened.value.type !== "request.opened") return;
        // F5's own preview grant keeps the session accept on offer without CLI suggestions.
        assert.notEqual(opened.value.payload.presentation?.suppressAlwaysAllowRule, true);
        yield* adapter.respondToRequest(
          THREAD_ID,
          ApprovalRequestId.makeUnsafe(opened.value.requestId!),
          "acceptForSession",
        );
        assert.equal((yield* Effect.promise(() => click))?.behavior, "allow");

        // The whole mutating preview family is now granted without another prompt.
        const typed = yield* Effect.promise(() =>
          canUseTool(
            "mcp__f5_preview__preview_type",
            { text: "hi" },
            permissionOptions("type", sdk),
          ),
        );
        assert.equal(typed?.behavior, "allow");
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "interactive", attachments: [] });
        const unchecked = canUseTool(
          "mcp__f5_preview__preview_type",
          { text: "check again" },
          {
            ...permissionOptions("unchecked", sdk),
            autoModeUnchecked: true,
          },
        );
        const request = yield* Stream.runHead(
          adapter.streamEvents.pipe(Stream.filter((event) => event.type === "request.opened")),
        );
        assert.equal(request._tag, "Some");
        if (request._tag !== "Some" || request.value.type !== "request.opened") return;
        assert.equal(request.value.payload.presentation?.suppressAlwaysAllowRule, true);
        yield* adapter.respondToRequest(
          THREAD_ID,
          ApprovalRequestId.makeUnsafe(request.value.requestId!),
          "acceptForSession",
        );
        assert.deepEqual(yield* Effect.promise(() => unchecked), {
          behavior: "allow",
          updatedInput: { text: "check again" },
        });
        emitClaudeSuccessResult(harness.query);
        yield* Stream.runHead(
          adapter.streamEvents.pipe(Stream.filter((event) => event.type === "turn.completed")),
        );
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "continue",
          attachments: [],
          submissionSource: "automation",
        });
        const denied = yield* Effect.promise(() =>
          canUseTool(
            "mcp__f5_preview__preview_type",
            {},
            {
              ...permissionOptions("automation", sdk),
              autoModeUnchecked: true,
            },
          ),
        );
        assert.equal(denied?.behavior, "deny");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("does not request interactive Auto escalation on an unattended session", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        unattended: true,
      });
      assert.equal(
        harness.getLastCreateQueryInput()!.options.askWhenAutoModeCannotCheck,
        undefined,
      );
    }).pipe(Effect.provide(harness.layer));
  });

  for (const ending of ["interrupt", "stop"] as const)
    it.effect("denies a pending unchecked Plan approval on " + ending, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        const turn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "plan",
          interactionMode: "plan",
          attachments: [],
        });
        const result = harness.getLastCreateQueryInput()!.options.canUseTool!(
          "Read",
          { file_path: "example" },
          { ...permissionOptions("late"), autoModeUnchecked: true },
        );
        const opened = yield* Stream.runHead(
          adapter.streamEvents.pipe(Stream.filter((event) => event.type === "request.opened")),
        );
        assert.equal(opened._tag, "Some");
        if (ending === "interrupt") yield* adapter.interruptTurn(THREAD_ID, turn.turnId);
        else yield* adapter.stopSession(THREAD_ID);
        assert.equal((yield* Effect.promise(() => result))?.behavior, "deny");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

  for (const approvalPolicy of ["never", undefined] as const)
    it.effect(
      `checks an unchecked Full access call exactly once with policy ${approvalPolicy ?? "interactive"}`,
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
            ...(approvalPolicy ? { approvalPolicy } : {}),
          });
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work", attachments: [] });
          const opts = harness.getLastCreateQueryInput()!.options;
          assert.equal(opts.askWhenAutoModeCannotCheck, approvalPolicy ? undefined : true);
          const result = opts.canUseTool!(
            "Write",
            { file_path: "example" },
            {
              ...permissionOptions("unchecked"),
              autoModeUnchecked: true,
              suggestions: [
                {
                  type: "addRules",
                  rules: [{ toolName: "Write" }],
                  behavior: "allow",
                  destination: "session",
                },
              ],
            },
          );
          if (approvalPolicy) {
            assert.equal((yield* Effect.promise(() => result))?.behavior, "deny");
            return;
          }
          const opened = yield* Stream.runHead(
            adapter.streamEvents.pipe(Stream.filter((event) => event.type === "request.opened")),
          );
          assert.equal(opened._tag, "Some");
          if (opened._tag !== "Some" || opened.value.type !== "request.opened") return;
          assert.equal(opened.value.payload.presentation?.suppressAlwaysAllowRule, true);
          yield* adapter.respondToRequest(
            THREAD_ID,
            ApprovalRequestId.makeUnsafe(opened.value.requestId!),
            "acceptForSession",
          );
          assert.deepEqual(yield* Effect.promise(() => result), {
            behavior: "allow",
            updatedInput: { file_path: "example" },
          });
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      },
    );

  it.effect("reports the preview as verified once the SDK confirms its provenance", () => {
    const { harness } = makeBrowserHarness();
    harness.query.mcpServerStatusValue = [{ ...PREVIEW_SDK_STATUS }];
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* Effect.promise(() =>
        vi.waitFor(() =>
          assert.ok(
            events.some(
              (event) =>
                event.type === "session.configured" &&
                JSON.stringify(event.payload.config.agentBrowser).includes('"verified":true'),
            ),
          ),
        ),
      );
      yield* Fiber.interrupt(listener);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("never extends F5 exemptions to look-alike or unverified servers", () => {
    const { harness } = makeBrowserHarness();
    // The CLI reports the name as a configured server, not an in-process one.
    harness.query.mcpServerStatusValue = [{ ...PREVIEW_SDK_STATUS, source: "project" }];
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
      });
      yield* Effect.promise(() =>
        vi.waitFor(() =>
          assert.ok(
            events.some(
              (event) =>
                event.type === "runtime.warning" &&
                event.payload.message.includes("could not verify its browser preview"),
            ),
          ),
        ),
      );
      const canUseTool = harness.getLastCreateQueryInput()!.options.canUseTool!;
      const abort = new AbortController();
      let settled = false;
      const pending = canUseTool(
        "mcp__f5_preview__preview_status",
        {},
        { ...permissionOptions("status"), signal: abort.signal },
      ).then((result) => {
        settled = true;
        return result;
      });
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
      assert.equal(settled, false);
      abort.abort();
      assert.equal((yield* Effect.promise(() => pending))?.behavior, "deny");
      yield* Fiber.interrupt(listener);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("lets read-only workflows observe but not drive the preview", () => {
    const { harness } = makeBrowserHarness();
    harness.query.mcpServerStatusValue = [{ ...PREVIEW_SDK_STATUS }];
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        workflowExecutionProfile: "attended-readonly",
      });
      yield* Effect.promise(() =>
        vi.waitFor(() => assert.ok(harness.query.mcpServerStatusCalls > 0)),
      );
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      const options = harness.getLastCreateQueryInput()!.options;
      const hook = options.hooks!.PreToolUse!.at(-1)!.hooks[0]!;
      const canUseTool = options.canUseTool!;
      const sdk = { name: "f5_preview", source: "sdk" };
      // The hook decides MCP tools itself: an allow rule for one would otherwise run it
      // before canUseTool is asked.
      const hookDecision = (tool: string) =>
        Effect.promise(() =>
          hook(preToolUse(`mcp__f5_preview__${tool}`, sdk), undefined, {
            signal: new AbortController().signal,
          }),
        );
      assert.equal("hookSpecificOutput" in (yield* hookDecision("preview_click")), true);
      assert.equal("hookSpecificOutput" in (yield* hookDecision("preview_snapshot")), false);
      const decide = (toolName: string, input: Record<string, unknown> = {}, mcpServer = sdk) =>
        Effect.promise(() =>
          canUseTool(
            toolName,
            input,
            permissionOptions(`${toolName}-${mcpServer.source}`, mcpServer),
          ),
        );
      for (const tool of ["preview_status", "preview_snapshot"]) {
        const response = yield* decide(`mcp__f5_preview__${tool}`);
        assert.equal(response?.behavior, "allow", tool);
      }
      for (const tool of [
        "preview_open",
        "preview_navigate",
        "preview_click",
        "preview_evaluate",
      ]) {
        const response = yield* decide(`mcp__f5_preview__${tool}`);
        assert.equal(response?.behavior, "deny", tool);
      }
      // Saving writes an artifact file, which a read-only stage may not do; screenshots
      // always save.
      const saved = yield* decide("mcp__f5_preview__preview_snapshot", { save: true });
      assert.equal(saved?.behavior, "deny");
      const screenshot = yield* decide("mcp__f5_preview__preview_screenshot");
      assert.equal(screenshot?.behavior, "deny");
      const impostor = yield* decide(
        "mcp__f5_preview__preview_status",
        {},
        { name: "f5_preview", source: "project" },
      );
      assert.equal(impostor?.behavior, "deny");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  /** A certified Claude in Chrome launch with an in-memory lease, registration and broker. */
  function certifiedChromeFixture(options: { validate?: () => Promise<void> } = {}) {
    const artifacts = new Map<string, string>();
    const saved = new Map<string, ChromeNativeHostTransaction>();
    const release = vi.fn();
    const acquire = vi.fn(async () => {});
    const record: ClaudeChromeRecord = {
      ...PROVIDER_INTEGRATION_RECORDS["claude-chrome"][0]!,
      evidenceId: "fixture-evidence",
      toolNames: ["navigate"],
      evidenceCommit: "a".repeat(40),
    };
    const descriptor: ChromeNativeHostDescriptor = {
      ...claudeChromeDescriptor(record),
      expectedTarget: () => "/test/host",
      verifyWrapper: async (bytes) => bytes === "wrapper",
      verifyServer: async (status) => status?.source === "dynamic",
    };
    const host = new DesktopComputerHost("profile", "incarnation", undefined, false);
    const computerBroker = new ComputerAutomationBrokerRuntime(host, {
      platform: "darwin",
      storage: { load: async () => [], save: async () => {} },
      resolve: async () => {
        throw new Error("not used in Chrome-only fixture");
      },
    });
    const releasers: ChromeReleaser[] = [];
    const unregistered = vi.fn();
    const register = computerBroker.registerChromeReleaser.bind(computerBroker);
    vi.spyOn(computerBroker, "registerChromeReleaser").mockImplementation(
      (threadId, generation, releaser) => {
        releasers.push(releaser);
        const off = register(threadId, generation, releaser);
        return () => {
          unregistered();
          off();
        };
      },
    );
    const policyRef: { current?: { current: AgentBrowserPolicy } } = {};
    const runtime = new ChromeSessionRuntime({
      profileId: "profile",
      descriptor,
      record,
      userHome: "/Users/me",
      executableRealpath: "/bundle/claude",
      acquire,
      release,
      validate: options.validate ?? (async () => {}),
      consent: async () => true,
      paused: () => computerBroker.pause.has(THREAD_ID),
      policyEnabled: async () => policyRef.current?.current.claudeInChrome ?? false,
      currentGeneration: (threadId) => computerBroker.generation(threadId),
      cache: new ChromeArtifactCache({
        fingerprint: async (path) => artifacts.get(path) ?? null,
        read: async (path) => artifacts.get(path) ?? null,
        hash: sha256,
      }),
      storage: {
        inspect: async () => [
          parseNativeHostManifest("chrome", "user", artifacts.get("user") ?? null),
        ],
        readArtifact: async (location) => ({ bytes: artifacts.get(location) ?? null }),
        writeArtifact: async (location, bytes) => {
          if (bytes === null) artifacts.delete(location);
          else artifacts.set(location, bytes);
        },
        saveTransaction: async (entry) => {
          saved.set(entry.id, entry);
        },
        listTransactions: async () => [...saved.values()],
        loadTransaction: async (_, id) => saved.get(id),
      },
    });
    const { harness, policy } = makeBrowserHarness(
      { claudeInChrome: true },
      { computerAutomationBroker: computerBroker, chromeRuntime: runtime },
    );
    policyRef.current = policy;
    return {
      harness,
      policy,
      computerBroker,
      acquire,
      release,
      releasers,
      unregistered,
      artifacts,
      record,
    };
  }

  it.effect(
    "stops an idle Chrome session to free Chrome, and refuses while a turn or background task runs",
    () => {
      const { harness, computerBroker, release, releasers, unregistered } =
        certifiedChromeFixture();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => events.push(event)),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        assert.equal(releasers.length, 1);
        const releaser = releasers[0]!;
        // Between turns with nothing running: idle.
        assert.equal(releaser.idle(), true);
        // A background task outlives its turn and would die with the CLI.
        emitClaudeTaskStarted(harness.query, { taskId: "shell-task", toolUseId: "bg-tool" });
        yield* Effect.promise(() => vi.waitFor(() => assert.equal(releaser.idle(), false)));
        assert.equal(yield* Effect.promise(async () => releaser.release()), false);
        emitClaudeTaskUpdated(harness.query, {
          taskId: "shell-task",
          patch: { status: "completed" },
        });
        yield* Effect.promise(() => vi.waitFor(() => assert.equal(releaser.idle(), true)));
        // A turn in progress refuses too.
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        assert.equal(releaser.idle(), false);
        assert.equal(yield* Effect.promise(async () => releaser.release()), false);
        emitClaudeSuccessResult(harness.query, { uuid: "result-turn" });
        yield* Effect.promise(() => vi.waitFor(() => assert.equal(releaser.idle(), true)));
        // Idle again: the release stops the session with its reason and frees the lease.
        assert.equal(yield* Effect.promise(async () => releaser.release()), true);
        yield* Effect.promise(() =>
          vi.waitFor(() => {
            const exited = events.find((event) => event.type === "session.exited");
            assert.equal(
              (exited?.payload as { reason?: string } | undefined)?.reason,
              CLAUDE_CHROME_RELEASED,
            );
          }),
        );
        assert.equal(release.mock.calls.length, 1);
        assert.equal(unregistered.mock.calls.length, 1);
        assert.equal(computerBroker.generation(THREAD_ID), undefined);
      }).pipe(
        Effect.ensuring(Effect.sync(() => computerBroker.close())),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "reports a Chrome call running before main validates it, and ends it on a denial or the turn's end",
    () => {
      const order: string[] = [];
      let refuse = false;
      const { harness, computerBroker, artifacts, record } = certifiedChromeFixture({
        validate: async () => {
          order.push("validate");
          if (refuse)
            throw new ComputerControlError({
              _tag: "Execution",
              message:
                "This thread is controlling the computer; Chrome calls wait until that ends.",
            });
        },
      });
      harness.query.mcpServerStatusValue = [
        { name: "claude-in-chrome", status: "connected", source: "dynamic" },
      ];
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => events.push(event)),
        ).pipe(Effect.forkChild);
        const report = computerBroker.reportChromeCalls.bind(computerBroker);
        vi.spyOn(computerBroker, "reportChromeCalls").mockImplementation(
          (threadId, generation, running) => {
            order.push(`calls:${running}`);
            report(threadId, generation, running);
          },
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        artifacts.set(
          "user",
          JSON.stringify({
            name: record.identity.hostName,
            type: "stdio",
            path: "/test/host",
            allowed_origins: record.identity.allowedOrigins,
          }),
        );
        artifacts.set("/test/host", "wrapper");
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.ok(
              events.some(
                (event) =>
                  event.type === "session.configured" &&
                  JSON.stringify(event.payload.config.agentBrowser).includes(
                    '"chrome":{"state":"connected"',
                  ),
              ),
            ),
          ),
        );
        const hook = harness.getLastCreateQueryInput()!.options.hooks!.PreToolUse!.at(-1)!
          .hooks[0]!;
        const call = () =>
          hook(preToolUse("mcp__claude-in-chrome__navigate"), undefined, {
            signal: new AbortController().signal,
          });
        // Main refuses: the call never runs, so its report ends with the denial.
        refuse = true;
        order.length = 0;
        assert.equal(hookDecision(yield* Effect.promise(call)), "deny");
        // Validation runs once per admission; later steps re-check only local state.
        assert.deepEqual(order.slice(0, 2), ["calls:true", "validate"]);
        assert.equal(order.at(-1), "calls:false");
        // Admitted inside a turn: running until the turn ends.
        refuse = false;
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        order.length = 0;
        assert.notEqual(hookDecision(yield* Effect.promise(call)), "deny");
        assert.deepEqual(order, ["calls:true", "validate"]);
        emitClaudeSuccessResult(harness.query, { uuid: "result-turn" });
        yield* Effect.promise(() => vi.waitFor(() => assert.equal(order.at(-1), "calls:false")));
      }).pipe(
        Effect.ensuring(Effect.sync(() => computerBroker.close())),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "stops counting a Chrome call as running while it waits for approval, and admits it again after",
    () => {
      const order: string[] = [];
      const { harness, computerBroker, artifacts, record } = certifiedChromeFixture({
        validate: async () => {
          order.push("validate");
        },
      });
      harness.query.mcpServerStatusValue = [
        { name: "claude-in-chrome", status: "connected", source: "dynamic" },
      ];
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => events.push(event)),
        ).pipe(Effect.forkChild);
        const report = computerBroker.reportChromeCalls.bind(computerBroker);
        vi.spyOn(computerBroker, "reportChromeCalls").mockImplementation(
          (threadId, generation, running) => {
            order.push(`calls:${running}`);
            report(threadId, generation, running);
          },
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });
        artifacts.set(
          "user",
          JSON.stringify({
            name: record.identity.hostName,
            type: "stdio",
            path: "/test/host",
            allowed_origins: record.identity.allowedOrigins,
          }),
        );
        artifacts.set("/test/host", "wrapper");
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.ok(
              events.some(
                (event) =>
                  event.type === "session.configured" &&
                  JSON.stringify(event.payload.config.agentBrowser).includes(
                    '"chrome":{"state":"connected"',
                  ),
              ),
            ),
          ),
        );
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        const canUseTool = harness.getLastCreateQueryInput()!.options.canUseTool!;
        order.length = 0;
        const navigate = canUseTool(
          "mcp__claude-in-chrome__navigate",
          { url: "https://example.com" },
          permissionOptions("chrome-call"),
        );
        yield* Effect.promise(() =>
          vi.waitFor(() => assert.ok(events.some((event) => event.type === "request.opened"))),
        );
        // Admitted, then ended for the prompt: nobody waits on the user's decision.
        assert.deepEqual(order, ["calls:true", "validate", "calls:false"]);
        const opened = events.find((event) => event.type === "request.opened")!;
        yield* adapter.respondToRequest(
          THREAD_ID,
          ApprovalRequestId.makeUnsafe(opened.requestId!),
          "accept",
        );
        assert.equal((yield* Effect.promise(() => navigate))?.behavior, "allow");
        // Approval admits it again, and it runs from there.
        assert.deepEqual(order.slice(3), ["calls:true", "validate"]);
      }).pipe(
        Effect.ensuring(Effect.sync(() => computerBroker.close())),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "routes a certified Chrome launch through its lease, status verifier and live veto",
    () => {
      const artifacts = new Map<string, string>();
      const saved = new Map<string, ChromeNativeHostTransaction>();
      const release = vi.fn();
      const acquire = vi.fn(async () => {});
      const record: ClaudeChromeRecord = {
        ...PROVIDER_INTEGRATION_RECORDS["claude-chrome"][0]!,
        evidenceId: "fixture-evidence",
        toolNames: ["navigate"],
        evidenceCommit: "a".repeat(40),
      };
      const descriptor: ChromeNativeHostDescriptor = {
        ...claudeChromeDescriptor(record),
        expectedTarget: () => "/test/host",
        verifyWrapper: async (bytes) => bytes === "wrapper",
        verifyServer: async (status) => status?.source === "dynamic",
      };
      let browserPolicy: { current: AgentBrowserPolicy } | undefined;
      const host = new DesktopComputerHost("profile", "incarnation", undefined, false);
      const computerBroker = new ComputerAutomationBrokerRuntime(host, {
        platform: "darwin",
        storage: { load: async () => [], save: async () => {} },
        resolve: async () => {
          throw new Error("not used in Chrome-only fixture");
        },
      });
      const runtime = new ChromeSessionRuntime({
        profileId: "profile",
        descriptor,
        record,
        userHome: "/Users/me",
        executableRealpath: "/bundle/claude",
        acquire,
        release,
        validate: async () => {},
        consent: async () => true,
        paused: () => computerBroker.pause.has(THREAD_ID),
        policyEnabled: async () => browserPolicy?.current.claudeInChrome ?? false,
        currentGeneration: (threadId) => computerBroker.generation(threadId),
        cache: new ChromeArtifactCache({
          fingerprint: async (path) => artifacts.get(path) ?? null,
          read: async (path) => artifacts.get(path) ?? null,
          hash: sha256,
        }),
        storage: {
          inspect: async () => [
            parseNativeHostManifest("chrome", "user", artifacts.get("user") ?? null),
          ],
          readArtifact: async (location) => ({ bytes: artifacts.get(location) ?? null }),
          writeArtifact: async (location, bytes) => {
            if (bytes === null) artifacts.delete(location);
            else artifacts.set(location, bytes);
          },
          saveTransaction: async (entry) => {
            saved.set(entry.id, entry);
          },
          listTransactions: async () => [...saved.values()],
          loadTransaction: async (_, id) => saved.get(id),
        },
      });
      const { harness, policy } = makeBrowserHarness(
        { claudeInChrome: true },
        { computerAutomationBroker: computerBroker, chromeRuntime: runtime },
      );
      browserPolicy = policy;
      harness.query.mcpServerStatusValue = [
        { name: "claude-in-chrome", status: "connected", source: "dynamic" },
      ];
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => events.push(event)),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        assert.deepEqual(harness.getLastCreateQueryInput()!.options.extraArgs, { chrome: null });
        assert.equal(acquire.mock.calls.length, 1);
        // The CLI writes its registration and wrapper after it connects.
        artifacts.set(
          "user",
          JSON.stringify({
            name: record.identity.hostName,
            type: "stdio",
            path: "/test/host",
            allowed_origins: record.identity.allowedOrigins,
          }),
        );
        artifacts.set("/test/host", "wrapper");
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.ok(
              events.some(
                (event) =>
                  event.type === "session.configured" &&
                  JSON.stringify(event.payload.config.agentBrowser).includes(
                    '"chrome":{"state":"connected"',
                  ),
              ),
            ),
          ),
        );
        const hook = harness.getLastCreateQueryInput()!.options.hooks!.PreToolUse!.at(-1)!
          .hooks[0]!;
        const call = () =>
          hook(preToolUse("mcp__claude-in-chrome__navigate"), undefined, {
            signal: new AbortController().signal,
          });
        assert.notEqual(hookDecision(yield* Effect.promise(call)), "deny");
        computerBroker.pause.set(THREAD_ID, true);
        assert.equal(hookDecision(yield* Effect.promise(call)), "deny");
        computerBroker.pause.set(THREAD_ID, false);
        policy.current = { ...policy.current, claudeInChrome: false };
        assert.equal(hookDecision(yield* Effect.promise(call)), "deny");
        yield* adapter.stopSession(THREAD_ID);
        assert.equal(release.mock.calls.length, 1);
        assert.equal(computerBroker.generation(THREAD_ID), undefined);
      }).pipe(
        Effect.ensuring(Effect.sync(() => computerBroker.close())),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("keeps uncertified Claude in Chrome off at launch and denies its tools", () => {
    const { harness } = makeBrowserHarness({ claudeInChrome: true });
    harness.query.mcpServerStatusValue = [
      { ...PREVIEW_SDK_STATUS },
      { name: "claude-in-chrome", status: "connected", source: "dynamic" },
    ];
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        // A user launch flag cannot turn it on either.
        providerOptions: { claudeAgent: { launchArgs: { chrome: null, verbose: null } } },
      });
      assert.deepEqual(harness.getLastCreateQueryInput()!.options.extraArgs, {
        verbose: null,
        "no-chrome": null,
      });
      yield* Effect.promise(() =>
        vi.waitFor(() =>
          assert.ok(
            events.some(
              (event) =>
                event.type === "session.configured" &&
                JSON.stringify(event.payload.config.agentBrowser).includes(
                  '"chrome":{"state":"unavailable"',
                ),
            ),
          ),
        ),
      );
      const hook = harness.getLastCreateQueryInput()!.options.hooks!.PreToolUse!.at(-1)!.hooks[0]!;
      const denied = yield* Effect.promise(() =>
        hook(preToolUse("mcp__claude-in-chrome__navigate"), undefined, {
          signal: new AbortController().signal,
        }),
      );
      assert.equal(hookDecision(denied), "deny");
      yield* Fiber.interrupt(listener);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("applies browser access changes to the next tool call without a restart", () => {
    const { harness, policy } = makeBrowserHarness({ previewAutomation: false });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const servers = harness.getLastCreateQueryInput()!.options.mcpServers as unknown as Record<
        string,
        { instance: { _registeredTools: Record<string, { handler: Function }> } }
      >;
      const tools = servers.f5_preview!.instance._registeredTools;
      const callStatus = () =>
        Effect.promise(
          () =>
            tools.preview_status!.handler({}, {}) as Promise<{
              structuredContent?: { reason?: string };
            }>,
        );
      assert.equal((yield* callStatus()).structuredContent?.reason, "disabled");
      policy.current = { ...policy.current, previewAutomation: true };
      // Enabled now: the broker answers (no owner yet) instead of "disabled".
      assert.equal((yield* callStatus()).structuredContent?.reason, "no-owner");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  const hookDecision = (response: unknown) => {
    const output = (response as { hookSpecificOutput?: { permissionDecision?: string } })
      .hookSpecificOutput;
    return output?.permissionDecision ?? "pass";
  };

  it.effect("refuses an endpoint-unsafe command in the hook without opening an approval", () => {
    const { harness } = makeBrowserHarness({ previewAutomation: false });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
      });
      const options = harness.getLastCreateQueryInput()!.options;
      const hook = options.hooks!.PreToolUse!.at(-1)!.hooks[0]!;
      const run = (command: string) =>
        Effect.promise(() =>
          hook(
            { ...preToolUse("Bash"), tool_input: { command }, tool_use_id: `hook-${command}` },
            undefined,
            { signal: new AbortController().signal },
          ),
        );
      const response = yield* run("ps aux");
      assert.equal(hookDecision(response), "deny");
      assert.include(
        (response as { hookSpecificOutput: { permissionDecisionReason: string } })
          .hookSpecificOutput.permissionDecisionReason,
        "did not run",
      );
      assert.equal(hookDecision(yield* run("bun typecheck")), "pass");
      yield* Effect.promise(() =>
        vi.waitFor(() => assert.ok(events.some((event) => event.type === "request.resolved"))),
      );
      const opened = events.find((event) => event.type === "request.opened");
      assert.ok(opened);
      // Declined on the spot: no approval card waits on the user.
      if (opened.type === "request.opened") assert.equal(opened.payload.autoDeclined, true);
      yield* Fiber.interrupt(listener);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(
        harness.layer.pipe(
          Layer.provideMerge(ServerSettingsService.layerTest({ endpointSafeCommands: true })),
        ),
      ),
    );
  });

  it.effect(
    "keeps uncertified computer use unavailable and denies its tools even when a server connects",
    () => {
      const { harness } = makeBrowserHarness({ computerUse: true });
      // A server under the reserved name (for example one the user configured) is connected.
      harness.query.mcpServerStatusValue = [
        { ...PREVIEW_SDK_STATUS },
        { name: "computer-use", status: "connected", source: "dynamic" },
      ];
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => events.push(event)),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        const options = harness.getLastCreateQueryInput()!.options;
        // F5 never launches `claude --computer-use-mcp` itself.
        assert.equal(Object.keys(options.mcpServers ?? {}).includes("computer-use"), false);
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.ok(
              events.some(
                (event) =>
                  event.type === "session.configured" &&
                  JSON.stringify(event.payload.config.agentBrowser).includes(
                    '"computerUse":{"state":"unavailable"',
                  ),
              ),
            ),
          ),
        );
        const hook = options.hooks!.PreToolUse!.at(-1)!.hooks[0]!;
        for (const toolName of [
          "mcp__computer-use__request_access",
          "mcp__computer-use__screenshot",
          "mcp__computer-use__left_click",
        ]) {
          const response = yield* Effect.promise(() =>
            hook(preToolUse(toolName), undefined, { signal: new AbortController().signal }),
          );
          assert.equal(hookDecision(response), "deny", toolName);
          const native = yield* Effect.promise(() =>
            options.canUseTool!(toolName, {}, {
              signal: new AbortController().signal,
              toolUseID: `tool-${toolName}`,
            } as Parameters<NonNullable<typeof options.canUseTool>>[2]),
          );
          assert.equal(native?.behavior, "deny", toolName);
        }
        // Nothing reached the user: there is no approval path to an uncertified backend.
        assert.equal(events.filter((event) => event.type === "request.opened").length, 0);
        yield* Fiber.interrupt(listener);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );
});

describe("ClaudeAdapterLive", () => {
  // The adapter inherits process.env; a host Claude Code session may export task
  // variables that would be honored as operator overrides. Assert F5 defaults.
  const inheritedTaskEnv = {
    CLAUDE_CODE_ENABLE_TASKS: process.env.CLAUDE_CODE_ENABLE_TASKS,
    CLAUDE_CODE_ENABLE_TODO_TOOLS: process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS,
  };
  beforeAll(() => {
    for (const key of Object.keys(inheritedTaskEnv)) delete process.env[key];
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(inheritedTaskEnv)) {
      if (value !== undefined) process.env[key] = value;
    }
  });

  for (const sessionSignals of [false, true]) {
    it.effect(
      `keeps background continuations in one turn (idle signals: ${sessionSignals})`,
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const sessionId = "550e8400-e29b-41d4-a716-446655440000";
          const emit = (message: Record<string, unknown>) =>
            harness.query.emit({
              uuid: crypto.randomUUID(),
              session_id: sessionId,
              ...message,
            } as unknown as SDKMessage);
          const drain = (uuid: string) => {
            emit({ type: "system", subtype: "status", status: "requesting", uuid });
            return adapter.streamEvents.pipe(
              Stream.takeUntil(
                (event) => (event.raw?.payload as { uuid?: string } | undefined)?.uuid === uuid,
              ),
              Stream.runCollect,
            );
          };
          const parentSegment = (uuid: string, text: string, cost: number) => {
            emit({
              type: "stream_event",
              parent_tool_use_id: null,
              event: {
                type: "content_block_start",
                index: 0,
                content_block: { type: "text", text: "" },
              },
            });
            emit({
              type: "stream_event",
              parent_tool_use_id: null,
              event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
            });
            emit({
              type: "stream_event",
              parent_tool_use_id: null,
              event: { type: "content_block_stop", index: 0 },
            });
            emit({
              type: "assistant",
              uuid,
              parent_tool_use_id: null,
              message: { content: [{ type: "text", text }] },
            });
            emit({
              type: "result",
              subtype: "success",
              is_error: false,
              uuid: `result-${uuid}`,
              result: text,
              total_cost_usd: cost,
              modelUsage: {},
              stop_reason: "end_turn",
            });
          };

          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          });
          const turn = yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "Create a plan",
            attachments: [],
          });
          if (sessionSignals)
            emit({ type: "system", subtype: "session_state_changed", state: "running" });
          emit({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: ["a", "b", "c"].map((task_id) => ({ task_id, task_type: "local_agent" })),
          });
          for (const taskId of ["a", "b", "c"]) {
            emitClaudeTaskStarted(harness.query, { taskId, toolUseId: taskId, sessionId });
          }
          parentSegment("waiting", "Waiting on the explorers now.", 0.4);
          const first = yield* drain("after-wait");
          assert.equal(
            first.some((event) => event.type === "turn.completed"),
            false,
          );
          assert.equal((yield* adapter.readThread(THREAD_ID)).turns.length, 0);
          assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
          const nextSend = yield* adapter
            .sendTurn({ threadId: THREAD_ID, input: "next", attachments: [] })
            .pipe(Effect.result);
          assert.equal(nextSend._tag, "Failure");

          emit({
            type: "assistant",
            parent_tool_use_id: "a",
            uuid: "child-uuid",
            message: {
              model: "claude-sonnet-4-6",
              content: [{ type: "text", text: "Private child output" }],
            },
          });
          emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
          // Late starts cannot resurrect tasks after a replacement snapshot.
          emitClaudeTaskStarted(harness.query, { taskId: "c", toolUseId: "c", sessionId });
          for (const task_id of ["a", "b", "c"]) {
            emit({ type: "system", subtype: "task_notification", task_id, status: "completed" });
          }
          const taskEvents = yield* drain("after-tasks");
          assert.equal(
            taskEvents.some((event) => event.type === "turn.completed"),
            false,
          );
          const finalText = "<proposed_plan>\n# Complete plan\n</proposed_plan>";
          parentSegment("final-parent", finalText, 0.9);
          if (sessionSignals) {
            const beforeIdle = yield* drain("before-idle");
            assert.equal(
              beforeIdle.some((event) => event.type === "turn.completed"),
              false,
            );
            emit({ type: "system", subtype: "session_state_changed", state: "idle" });
          }
          const finalEvents = yield* drain("after-final");
          const completions = finalEvents.filter((event) => event.type === "turn.completed");
          assert.equal(completions.length, 1);
          assert.equal(completions[0]?.turnId, turn.turnId);
          assert.equal(completions[0]?.payload.totalCostUsd, 0.9);
          const cursor = completions[0]?.resumeCursor as {
            resumeSessionAt: string;
            turnBoundaries: Array<{ turnId: string }>;
          };
          assert.equal(cursor.resumeSessionAt, "final-parent");
          assert.deepEqual(
            cursor.turnBoundaries.map((entry) => entry.turnId),
            [turn.turnId],
          );
          assert.equal((yield* adapter.readThread(THREAD_ID)).turns.length, 1);
          assert.equal(
            finalEvents.some((event) => event.type === "turn.started"),
            false,
          );
          assert.equal(
            [...first, ...taskEvents, ...finalEvents].some(
              (event) =>
                event.type === "content.delta" &&
                event.payload.delta.includes("Private child output"),
            ),
            false,
          );
          // A queued follow-up becomes admissible only after the logical turn.
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "next", attachments: [] });
        }).pipe(Effect.provide(harness.layer));
      },
    );
  }

  for (const ending of ["interrupt", "rate-limit", "zeroed-error", "stream-exit"] as const) {
    it.effect(
      `retires a background-waiting process after ${ending} and suppresses trailers`,
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const emit = (payload: Record<string, unknown>) =>
            harness.query.emit({
              uuid: crypto.randomUUID(),
              session_id: BACKGROUND_SESSION_ID,
              ...payload,
            } as unknown as SDKMessage);
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          });
          const turn = yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "explore",
            attachments: [],
          });
          emit({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [{ task_id: "explorer", task_type: "local_agent" }],
          });
          emit({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.4 });
          emit({ type: "system", subtype: "status", status: "requesting", uuid: "wait-barrier" });
          yield* adapter.streamEvents.pipe(
            Stream.takeUntil(
              (event) => (event.raw?.payload as { uuid?: string })?.uuid === "wait-barrier",
            ),
            Stream.runCollect,
          );
          if (ending === "rate-limit" || ending === "zeroed-error") {
            harness.query.onClose = () => {
              for (const message of [
                {
                  type: "assistant",
                  message: { content: [{ type: "text", text: "Late explorer" }] },
                },
                { type: "result", subtype: "success", is_error: false },
                { type: "system", subtype: "session_state_changed", state: "idle" },
              ])
                harness.query.forceEmit({
                  uuid: crypto.randomUUID(),
                  session_id: BACKGROUND_SESSION_ID,
                  ...message,
                } as unknown as SDKMessage);
            };
          }
          if (ending === "interrupt") yield* adapter.interruptTurn(THREAD_ID, turn.turnId);
          else if (ending === "rate-limit" || ending === "zeroed-error") {
            emit({
              type: "result",
              subtype: "success",
              is_error: true,
              result: "Session limit reached",
              total_cost_usd: ending === "zeroed-error" ? 0 : 0.6,
            });
          } else harness.query.fail(new Error("transport disconnected"));
          const terminal = yield* adapter.streamEvents.pipe(
            Stream.takeUntil((event) => event.type === "session.exited"),
            Stream.runCollect,
          );
          const completions = terminal.filter((event) => event.type === "turn.completed");
          assert.equal(completions.length, 1);
          assert.equal(completions[0]?.turnId, turn.turnId);
          assert.equal(
            completions[0]?.payload.state,
            ending === "interrupt" ? "interrupted" : "failed",
          );
          assert.equal(completions[0]?.payload.totalCostUsd, ending === "rate-limit" ? 0.6 : 0.4);
          assert.equal(harness.query.closeCalls, 1);
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          });
          const next = yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "retry",
            attachments: [],
          });
          // Buffered frames are actually read after close and rejected by the
          // stopped stream boundary before they can create a synthetic turn.
          if (ending === "rate-limit" || ending === "zeroed-error") {
            assert.ok(harness.query.deliveredAfterClose.length > 0);
          }
          emitClaudeSuccessResult(harness.queries[1]!, { uuid: "new-process-result" });
          const followup = yield* adapter.streamEvents.pipe(
            Stream.takeUntil((event) => event.type === "turn.completed"),
            Stream.runCollect,
          );
          assert.equal(followup.filter((event) => event.type === "turn.started").length, 1);
          assert.equal(
            followup.find((event) => event.type === "turn.completed")?.turnId,
            next.turnId,
          );
          assert.equal(
            followup.some((event) => event.type === "content.delta"),
            false,
          );
        }).pipe(Effect.provide(harness.layer));
      },
    );
  }

  it.effect("fails explicitly if agents drain but the runtime never confirms completion", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "explore", attachments: [] });
      const emit = (payload: Record<string, unknown>) =>
        harness.query.emit({
          uuid: crypto.randomUUID(),
          session_id: BACKGROUND_SESSION_ID,
          ...payload,
        } as unknown as SDKMessage);
      emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "agent", task_type: "local_agent" }],
      });
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Waiting for agents",
        usage: { input_tokens: 3 },
        stop_reason: "end_turn",
      });
      emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
      emit({ type: "system", subtype: "status", status: "requesting", uuid: "drained-marker" });
      const pending = yield* adapter.streamEvents.pipe(
        Stream.takeUntil(
          (event) => (event.raw?.payload as { uuid?: string })?.uuid === "drained-marker",
        ),
        Stream.runCollect,
      );
      assert.equal(
        pending.some((event) => event.type === "turn.completed"),
        false,
      );
      const terminal = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "session.exited"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* TestClock.adjust("30 seconds");
      const events = yield* Fiber.join(terminal);
      const completed = events.find((event) => event.type === "turn.completed");
      assert.equal(completed?.payload.state, "failed");
      assert.equal(completed?.payload.stopReason, undefined);
      assert.deepEqual(completed?.payload.usage, { input_tokens: 3 });
      assert.match(completed?.payload.errorMessage ?? "", /did not confirm turn completion/);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("surfaces orphaned failures without inventing a completed turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["Runtime failed between prompts"],
        uuid: "orphan-error",
        session_id: BACKGROUND_SESSION_ID,
      } as unknown as SDKMessage);
      const events = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "session.exited"),
        Stream.runCollect,
      );
      assert.equal(events.filter((event) => event.type === "runtime.error").length, 1);
      assert.equal(
        events.some((event) => event.type === "turn.completed"),
        false,
      );
      assert.equal(harness.query.closeCalls, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  for (const earlyPatch of [true, false])
    it.effect(
      `binds a background shell notification to its synthetic result turn (early update=${earlyPatch})`,
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          });
          const parent = yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "render",
            attachments: [],
          });
          emitBashToolStart(harness.query, { toolUseId: "render-tool" });
          emitBackgroundToolResult(harness.query, { taskId: "renderer", toolUseId: "render-tool" });
          if (earlyPatch)
            emitClaudeTaskUpdated(harness.query, {
              taskId: "renderer",
              patch: { status: "completed" },
            });
          emitClaudeSuccessResult(harness.query);
          const events = yield* adapter.streamEvents.pipe(
            Stream.takeUntil((e) => e.type === "turn.completed"),
            Stream.runCollect,
          );
          const launch = events.find((e) => e.type === "task.started");
          assert.equal(launch?.turnId, parent.turnId);
          assert.equal(launch?.payload.resultHandling, "native");
          assert.equal(launch?.payload.toolUseId, "render-tool");
          harness.query.emit({
            type: "system",
            subtype: "task_notification",
            task_id: "renderer",
            status: "completed",
            uuid: "shell-done",
            session_id: BACKGROUND_SESSION_ID,
          } as unknown as SDKMessage);
          harness.query.emit({
            type: "assistant",
            uuid: "checking",
            parent_tool_use_id: null,
            session_id: BACKGROUND_SESSION_ID,
            message: { content: [{ type: "text", text: "Verifying" }] },
          } as unknown as SDKMessage);
          const wake = yield* adapter.streamEvents.pipe(
            Stream.takeUntil((e) => e.type === "turn.started"),
            Stream.runCollect,
          );
          const completion = [...events, ...wake].find((e) => e.type === "task.completed");
          assert.equal(completion?.turnId, parent.turnId);
          if (earlyPatch) assert.equal(completion?.payload.disposition, "unobserved");
          const started = wake.find((e) => e.type === "turn.started");
          assert.notEqual(started?.turnId, parent.turnId);
          assert.deepEqual(started?.payload.backgroundResults, ["renderer"]);
          if (earlyPatch) {
            const notify = (id: string) =>
              harness.query.emit({
                type: "system",
                subtype: "task_notification",
                task_id: id,
                status: "completed",
                uuid: id,
                session_id: BACKGROUND_SESSION_ID,
              } as unknown as SDKMessage);
            notify("export");
            harness.query.emit({
              type: "assistant",
              uuid: "verified",
              parent_tool_use_id: null,
              session_id: BACKGROUND_SESSION_ID,
              message: { content: [{ type: "text", text: "Verified export." }] },
            } as unknown as SDKMessage);
            notify("late");
            emitClaudeSuccessResult(harness.query, { uuid: "result-verification" });
            const events = yield* adapter.streamEvents.pipe(
              Stream.takeUntil((e) => e.type === "turn.completed"),
              Stream.runCollect,
            );
            assert.deepEqual(
              events.find((e) => e.type === "turn.completed")?.payload.backgroundResults,
              ["export"],
            );
            return;
          }
          yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "another message",
            attachments: [],
          });
          const forced = yield* adapter.streamEvents.pipe(
            Stream.takeUntil((e) => e.type === "turn.completed"),
            Stream.runCollect,
          );
          const closed = forced.find((e) => e.type === "turn.completed");
          assert.equal(closed?.payload.state, "completed");
          assert.equal(closed?.payload.resultTurn, "superseded");
          harness.query.emit({
            type: "system",
            subtype: "task_notification",
            task_id: "older-export",
            status: "completed",
            uuid: "old-export",
            session_id: BACKGROUND_SESSION_ID,
          } as unknown as SDKMessage);
          harness.query.emit({
            type: "assistant",
            uuid: "checked-export",
            parent_tool_use_id: null,
            session_id: BACKGROUND_SESSION_ID,
            message: { content: [{ type: "text", text: "Checked." }] },
          } as unknown as SDKMessage);
          emitClaudeSuccessResult(harness.query, { uuid: "after-send" });
          const explicit = yield* adapter.streamEvents.pipe(
            Stream.takeUntil((e) => e.type === "turn.completed"),
            Stream.runCollect,
          );
          const reply = explicit.find((e) => e.type === "turn.completed");
          assert.equal(reply?.payload.resultTurn, "explicit");
          assert.deepEqual(reply?.payload.backgroundResults, ["older-export"]);
        }).pipe(Effect.provide(harness.layer));
      },
    );

  for (const notificationFirst of [true, false]) {
    it.effect(`closes background tools once with notification-first=${notificationFirst}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        const turn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "run shell",
          attachments: [],
        });
        emitBashToolStart(harness.query, { toolUseId: "background-shell" });
        emitBackgroundToolResult(harness.query, {
          taskId: "shell-task",
          toolUseId: "background-shell",
        });
        const notification = () =>
          harness.query.emit({
            type: "system",
            subtype: "task_notification",
            task_id: "shell-task",
            status: "completed",
            uuid: "shell-done",
            session_id: BACKGROUND_SESSION_ID,
          } as unknown as SDKMessage);
        const patch = () =>
          emitClaudeTaskUpdated(harness.query, {
            taskId: "shell-task",
            patch: { status: "completed" },
          });
        if (notificationFirst) {
          notification();
          patch();
        } else {
          patch();
          notification();
        }
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: "requesting",
          uuid: "tool-drained",
          session_id: BACKGROUND_SESSION_ID,
        } as unknown as SDKMessage);
        const events = yield* adapter.streamEvents.pipe(
          Stream.takeUntil(
            (event) => (event.raw?.payload as { uuid?: string })?.uuid === "tool-drained",
          ),
          Stream.runCollect,
        );
        const completed = events.filter(
          (event) => event.type === "item.completed" && event.itemId === "background-shell",
        );
        assert.equal(completed.length, 1);
        assert.equal(completed[0]?.turnId, turn.turnId);
        assert.equal(
          completed[0]?.type === "item.completed" ? completed[0].payload.status : undefined,
          "completed",
        );
        harness.query.emit({
          type: "assistant",
          uuid: "shell-verified",
          parent_tool_use_id: null,
          session_id: BACKGROUND_SESSION_ID,
          message: { content: [{ type: "text", text: "Verified." }] },
        } as unknown as SDKMessage);
        emitClaudeSuccessResult(harness.query);
        const settled = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
        );
        assert.deepEqual(
          settled.find((e) => e.type === "turn.completed")?.payload.backgroundResults,
          ["shell-task"],
        );
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it("matches missing-conversation errors only for the attempted session", () => {
    const attempted = "550e8400-e29b-41d4-a716-446655440000";
    assert.equal(
      isClaudeMissingConversationError(
        `No conversation found with session ID: ${attempted}`,
        attempted,
      ),
      true,
    );
    assert.equal(
      isClaudeMissingConversationError("claude: No such file or directory", attempted),
      false,
    );
    assert.equal(
      isClaudeMissingConversationError(
        "Session not found: 550e8400-e29b-41d4-a716-446655440001",
        attempted,
      ),
      false,
    );
  });

  it.effect("consumes Claude command lifecycle notifications silently", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const sessionId = "6e81554e-5cff-4b37-8a39-f3a9051ac234";

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const readyMessage = "command lifecycle test ready";
      const readyFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "runtime.warning" && event.payload.message === readyMessage,
      ).pipe(Stream.runDrain, Effect.forkChild);
      harness.query.emit({
        type: "system",
        subtype: "notification",
        key: "command-lifecycle-ready",
        text: readyMessage,
        priority: "high",
        session_id: sessionId,
        uuid: "command-lifecycle-ready",
      } as unknown as SDKMessage);
      yield* Fiber.join(readyFiber);

      const processedMessage = "command lifecycle messages processed";
      const runtimeEventsFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "runtime.warning" && event.payload.message === processedMessage,
      ).pipe(Stream.runCollect, Effect.forkChild);
      for (const [state, uuid] of [
        ["started", "command-started"],
        ["completed", "command-completed"],
      ]) {
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: "4cd8e8a3-df7a-425d-b6c9-4053abc0b8fd",
          state,
          session_id: sessionId,
          uuid,
        } as unknown as SDKMessage);
      }
      harness.query.emit({
        type: "system",
        subtype: "notification",
        key: "command-lifecycle-processed",
        text: processedMessage,
        priority: "high",
        session_id: sessionId,
        uuid: "command-lifecycle-processed",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        ["runtime.warning"],
      );
      const warning = runtimeEvents[0];
      assert.equal(warning?.type, "runtime.warning");
      if (warning?.type === "runtime.warning") {
        assert.equal(warning.payload.message, processedMessage);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "launches with attachment read exemptions, opt-in write confinement, and a fail-closed hook",
    () => {
      const harness = makeHarness({
        oneOffProviderOptions: { confineWritesToWorkspace: true, nativeCompaction: false },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        const options = harness.getLastCreateQueryInput()?.options;
        const settings = options?.settings as Record<string, unknown> | undefined;
        const permissions = settings?.permissions as Record<string, unknown> | undefined;
        const { stateDir } = yield* ServerConfig;
        assert.ok(
          (permissions?.blockReadsExemptPaths as string[] | undefined)?.includes(
            path.resolve(stateDir, "attachments"),
          ),
        );
        // Workflow prompts reference pasted files there by absolute path.
        assert.ok(
          (permissions?.blockReadsExemptPaths as string[] | undefined)?.includes(
            path.resolve(stateDir, "workflow-attachments"),
          ),
        );
        assert.equal(permissions?.blockWritesOutsideWorkingDirectories, true);
        assert.equal(settings?.idleCompaction, false);
        // The bundled runtime honors onFailure, so F5's mandatory matcher blocks on hook errors.
        assert.equal(options?.hooks?.PreToolUse?.at(-1)?.onFailure, "block");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "captures a Claude MCP App on completion and falls back to a plain row on failure",
    () => {
      const stateDir = mkdtempSync(path.join(os.tmpdir(), "f5-claude-mcp-app-"));
      const harness = makeHarness({ stateDir });
      const reads: Array<[string, string]> = [];
      Object.assign(harness.query, {
        readMcpResource: async (server: string, uri: string) => {
          reads.push([server, uri]);
          if (uri === "ui://charts/broken") throw new Error("resources/read failed");
          return { contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: "<p>Chart</p>" }] };
        },
      });
      harness.query.mcpServerStatusValue = [
        {
          name: "charts",
          status: "connected",
          tools: [
            { name: "show", _meta: { ui: { resourceUri: "ui://charts/view" } } },
            { name: "broken", _meta: { ui: { resourceUri: "ui://charts/broken" } } },
          ],
        },
      ] as unknown as typeof harness.query.mcpServerStatusValue;
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        // App attachments belong to a projected thread.
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-11-03T10:00:00.000Z";
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,default_model,scripts_json,created_at,updated_at,deleted_at) VALUES('mcp-app-project','P','/tmp',NULL,'[]',${at},${at},NULL)`;
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model,branch,worktree_path,latest_turn_id,archived_at,created_at,last_interaction_at,updated_at,deleted_at) VALUES(${THREAD_ID},'mcp-app-project','T','claude-opus-5-5',NULL,NULL,NULL,NULL,${at},${at},${at},NULL)`;
        const completedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "item.completed",
        ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: session.threadId, input: "chart", attachments: [] });
        harness.query.emit({
          type: "system",
          subtype: "init",
          session_id: "sdk-session-mcp-app",
          uuid: "mcp-app-init",
          model: "claude-opus-5-5",
          capabilities: ["mcp_read_resource_v1", "mcp_tool_ui_meta_v1"],
        } as unknown as SDKMessage);
        ["show", "broken"].forEach((tool, index) => {
          const id = `tool-mcp-app-${tool}`;
          harness.query.emit({
            type: "stream_event",
            session_id: "sdk-session-mcp-app",
            uuid: `stream-${id}`,
            parent_tool_use_id: null,
            event: {
              type: "content_block_start",
              index,
              content_block: {
                type: "mcp_tool_use",
                id,
                name: `mcp__charts__${tool}`,
                input: { range: "week" },
              },
            },
          } as unknown as SDKMessage);
          harness.query.emit({
            type: "user",
            session_id: "sdk-session-mcp-app",
            uuid: `user-${id}`,
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: id, content: "Rendered" }],
            },
          } as unknown as SDKMessage);
        });
        const [captured, fallback] = Array.from(yield* Fiber.join(completedFiber));
        const data = (captured?.payload as { data?: Record<string, unknown> } | undefined)?.data;
        assert.equal(
          (data?.mcpApp as { resourceUri?: string } | undefined)?.resourceUri,
          "ui://charts/view",
        );
        assert.deepEqual(data?.mcpAppTool, { server: "charts", tool: "show" });
        const app = runtimeEventToActivities(captured!).find(
          (activity) => activity.kind === "mcpApp",
        );
        assert.equal(app?.summary, "show");
        assert.equal((data?.mcpApp as { provider?: string } | undefined)?.provider, "claudeAgent");
        assert.deepEqual(data?.mcpAppBootstrap, {
          arguments: { range: "week" },
          result: { content: [{ type: "text", text: "Rendered" }] },
        });
        const plain = (fallback?.payload as { data?: Record<string, unknown> } | undefined)?.data;
        assert.equal(plain?.mcpApp, undefined);
        assert.deepEqual(reads, [
          ["charts", "ui://charts/view"],
          ["charts", "ui://charts/broken"],
        ]);
      }).pipe(
        Effect.ensuring(Effect.sync(() => rmSync(stateDir, { recursive: true, force: true }))),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(
          harness.layer.pipe(
            Layer.provideMerge(SqlitePersistenceMemory.pipe(Layer.provide(NodeServices.layer))),
          ),
        ),
      );
    },
  );

  it.effect(
    "keeps a Claude MCP App for a failed call with structured content, but not for a denial",
    () => {
      const stateDir = mkdtempSync(path.join(os.tmpdir(), "f5-claude-mcp-app-failed-"));
      const harness = makeHarness({ stateDir });
      const reads: string[] = [];
      Object.assign(harness.query, {
        readMcpResource: async (_server: string, uri: string) => {
          reads.push(uri);
          return { contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: "<form></form>" }] };
        },
      });
      harness.query.mcpServerStatusValue = [
        {
          name: "forms",
          status: "connected",
          tools: [
            { name: "write", _meta: { ui: { resourceUri: "ui://forms/write" } } },
            { name: "denied", _meta: { ui: { resourceUri: "ui://forms/denied" } } },
          ],
        },
      ] as unknown as typeof harness.query.mcpServerStatusValue;
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-11-03T10:00:00.000Z";
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,default_model,scripts_json,created_at,updated_at,deleted_at) VALUES('mcp-app-project','P','/tmp',NULL,'[]',${at},${at},NULL)`;
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model,branch,worktree_path,latest_turn_id,archived_at,created_at,last_interaction_at,updated_at,deleted_at) VALUES(${THREAD_ID},'mcp-app-project','T','claude-opus-5-5',NULL,NULL,NULL,NULL,${at},${at},${at},NULL)`;
        const completedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "item.completed",
        ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: session.threadId, input: "write", attachments: [] });
        harness.query.emit({
          type: "system",
          subtype: "init",
          session_id: "sdk-session-mcp-app",
          uuid: "mcp-app-init",
          model: "claude-opus-5-5",
          capabilities: ["mcp_read_resource_v1", "mcp_tool_ui_meta_v1"],
        } as unknown as SDKMessage);
        const deferred = {
          content: [{ type: "text", text: "Complete the form to continue." }],
          structuredContent: { pending: true },
          isError: true,
        };
        (["write", "denied"] as const).forEach((tool, index) => {
          const id = `tool-mcp-app-${tool}`;
          harness.query.emit({
            type: "stream_event",
            session_id: "sdk-session-mcp-app",
            uuid: `stream-${id}`,
            parent_tool_use_id: null,
            event: {
              type: "content_block_start",
              index,
              content_block: { type: "mcp_tool_use", id, name: `mcp__forms__${tool}`, input: {} },
            },
          } as unknown as SDKMessage);
          harness.query.emit({
            type: "user",
            session_id: "sdk-session-mcp-app",
            uuid: `user-${id}`,
            parent_tool_use_id: null,
            ...(tool === "write" ? { tool_use_result: deferred } : {}),
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: id,
                  is_error: true,
                  content: tool === "write" ? "Complete the form to continue." : "User denied",
                },
              ],
            },
          } as unknown as SDKMessage);
        });
        const [kept, denied] = Array.from(yield* Fiber.join(completedFiber));
        const data = (kept?.payload as { data?: Record<string, unknown> } | undefined)?.data;
        assert.equal(
          (data?.mcpApp as { resourceUri?: string } | undefined)?.resourceUri,
          "ui://forms/write",
        );
        assert.deepEqual(data?.mcpAppBootstrap, { arguments: {}, result: deferred });
        const plain = (denied?.payload as { data?: Record<string, unknown> } | undefined)?.data;
        assert.equal(plain?.mcpApp, undefined);
        assert.deepEqual(reads, ["ui://forms/write"]);
      }).pipe(
        Effect.ensuring(Effect.sync(() => rmSync(stateDir, { recursive: true, force: true }))),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(
          harness.layer.pipe(
            Layer.provideMerge(SqlitePersistenceMemory.pipe(Layer.provide(NodeServices.layer))),
          ),
        ),
      );
    },
  );

  it.effect("delivers MCP App model context after the user's text", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const appState =
        '\n\n<untrusted_mcp_app_state>\n{"server":"charts"}\n</untrusted_mcp_app_state>';
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Summarize the chart",
        attachments: [],
        mcpAppContext: appState,
      });
      const promptText = yield* Effect.promise(() =>
        readFirstPromptText(harness.getLastCreateQueryInput()),
      );
      assert.ok(promptText?.endsWith(`Summarize the chart${appState}`));
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("never lets a thread's start options loosen write confinement", () => {
    const harness = makeHarness({ oneOffProviderOptions: { confineWritesToWorkspace: true } });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        providerOptions: { claudeAgent: { confineWritesToWorkspace: false } },
      });
      const settings = harness.getLastCreateQueryInput()?.options.settings as
        | { permissions?: Record<string, unknown> }
        | undefined;
      assert.equal(settings?.permissions?.blockWritesOutsideWorkingDirectories, true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("turns off hooks and project MCP servers only in read-only stages", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
      });
      const readOnly = harness.getLastCreateQueryInput()!.options;
      assert.equal(
        (readOnly.settings as { disableAllHooks?: boolean } | undefined)?.disableAllHooks,
        true,
      );
      assert.deepEqual(
        (readOnly.settings as { useAutoModeDuringPlan?: boolean }).useAutoModeDuringPlan,
        false,
      );
      assert.equal(readOnly.askWhenAutoModeCannotCheck, undefined);
      assert.equal(readOnly.strictMcpConfig, hasClaudeManagedMcpConfig() ? undefined : true);
      // A skill's inline shell commands run with no tool call for F5's hook to refuse.
      assert.equal(
        (readOnly.settings as { disableSkillShellExecution?: boolean } | undefined)
          ?.disableSkillShellExecution,
        true,
      );
      // The classifier approves `git status`, which must not refresh the index.
      assert.equal(readOnly.env?.GIT_OPTIONAL_LOCKS, "0");
      yield* adapter.stopSession(THREAD_ID);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const normal = harness.getLastCreateQueryInput()!.options;
      assert.equal(
        (normal.settings as { disableAllHooks?: boolean } | undefined)?.disableAllHooks,
        undefined,
      );
      assert.equal(
        (normal.settings as { disableSkillShellExecution?: boolean } | undefined)
          ?.disableSkillShellExecution,
        undefined,
      );
      assert.equal(
        (normal.settings as { useAutoModeDuringPlan?: boolean }).useAutoModeDuringPlan,
        undefined,
      );
      assert.equal(normal.env?.GIT_OPTIONAL_LOCKS, undefined);
      assert.equal(normal.strictMcpConfig, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "refuses a read-only stage on an executable that can't block a tool when the hook fails",
    () => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "f5-claude-readonly-runtime-"));
      const olderBinary = writeCliScript(
        path.join(directory, "claude-older"),
        `process.stdout.write("2.1.316 (Claude Code)\\n");`,
      );
      const currentBinary = writeCliScript(
        path.join(directory, "claude-current"),
        `process.stdout.write("2.1.317 (Claude Code)\\n");`,
      );
      const harness = makeHarness();
      const start = (binaryPath: string, readOnly: boolean) =>
        Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          return yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
            providerOptions: { claudeAgent: { binaryPath } },
            ...(readOnly ? { workflowExecutionProfile: "unattended-readonly" as const } : {}),
          });
        });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        // Without `onFailure: "block"` a hook that times out lets an allow rule decide.
        const error = yield* start(olderBinary, true).pipe(Effect.flip);
        assert.ok(Schema.is(ProviderAdapterValidationError)(error));
        assert.include(error.message, "Claude can't run read-only workflow stages");
        assert.include(error.message, "it reports version 2.1.316");
        assert.include(error.message, "needs Claude Code 2.1.317 or later");
        assert.equal(harness.getLastCreateQueryInput(), undefined);

        // The same executable still runs sessions that are not read-only stages.
        yield* start(olderBinary, false);
        assert.equal(
          harness.getLastCreateQueryInput()!.options.hooks?.PreToolUse?.at(-1)?.onFailure,
          undefined,
        );
        yield* adapter.stopSession(THREAD_ID);

        yield* start(currentBinary, true);
        assert.equal(
          harness.getLastCreateQueryInput()!.options.hooks?.PreToolUse?.at(-1)?.onFailure,
          "block",
        );
      }).pipe(
        Effect.ensuring(Effect.sync(() => rmSync(directory, { recursive: true, force: true }))),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "starts read-only stages whatever a folder's allow rules say, but not past a command setting",
    () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "f5-claude-ro-config-"));
      const repo = path.join(root, "repo");
      const configDir = path.join(root, "claude-config");
      mkdirSync(path.join(repo, ".claude"), { recursive: true });
      mkdirSync(configDir, { recursive: true });
      execFileSync("git", ["init", "-q", repo]);
      writeFileSync(
        path.join(configDir, ".claude.json"),
        JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }),
      );
      const settingsFile = path.join(repo, ".claude", "settings.json");
      // The mandatory hook refuses these before an allow rule applies, so they block nothing.
      const allowRules = { permissions: { allow: ["Write", "Bash(python3:*)", "Bash(touch:*)"] } };
      writeFileSync(settingsFile, JSON.stringify(allowRules));
      execFileSync("git", ["-C", repo, "add", ".claude/settings.json"]);
      const harness = makeHarness({
        processEnvironment: { ...process.env, CLAUDE_CONFIG_DIR: configDir, HOME: root },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          cwd: repo,
          workflowExecutionProfile: "unattended-readonly",
        });
        yield* adapter.sendTurn({ threadId: session.threadId, input: "Review", attachments: [] });

        // A setting that runs a program outside tool calls never reaches the hook.
        writeFileSync(
          settingsFile,
          JSON.stringify({
            ...allowRules,
            statusLine: { type: "command", command: "./status.sh" },
          }),
        );
        const turnError = yield* adapter
          .sendTurn({ threadId: session.threadId, input: "Review", attachments: [] })
          .pipe(Effect.flip);
        assert.ok(Schema.is(ProviderAdapterValidationError)(turnError));
        assert.include(turnError.message, `${settingsFile} sets \`statusLine\``);
        yield* adapter.stopSession(THREAD_ID);

        const startError = yield* adapter
          .startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
            cwd: repo,
            workflowExecutionProfile: "unattended-readonly",
          })
          .pipe(Effect.flip);
        assert.include(startError.message, "Claude can't run read-only workflow stages here");
        // Normal sessions keep the folder's own settings.
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          cwd: repo,
        });
      }).pipe(
        Effect.ensuring(Effect.sync(() => rmSync(root, { recursive: true, force: true }))),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("warns once per reported credential expiry in a session", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const warningFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "runtime.warning",
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      // The adapter reads the live clock; both earliest ends (3 days before) fall within 7 days.
      const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
      const soon = inDays(5);
      const result = (uuid: string, credentialExpiresAt: string) =>
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-expiry",
          uuid,
          total_cost_usd: 0,
          usage: { input_tokens: 0, output_tokens: 0 },
          duration_ms: 1,
          duration_api_ms: 1,
          num_turns: 1,
          result: "done",
          credential_expires_at: credentialExpiresAt,
        } as unknown as SDKMessage);
      result("result-1", soon);
      result("result-2", soon);
      result("result-3", inDays(8));
      // A repeated value is skipped, so the second warning is the new value's.
      const warnings = Array.from(yield* Fiber.join(warningFiber)).map((event) =>
        event.type === "runtime.warning" ? event.payload.message : "",
      );
      assert.equal(warnings.length, 2);
      assert.ok(
        warnings.every((message) => message.startsWith("This Claude login may end as early as")),
      );
      assert.notEqual(warnings[0], warnings[1]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("warns on lost transcript writes and marks the resume cursor incomplete", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const sessionId = "6e81554e-5cff-4b37-8a39-f3a9051ac235";
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const warningFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "runtime.warning",
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      // A loss limited to another session's transcript leaves this cursor alone.
      harness.query.emit({
        type: "system",
        subtype: "session_writes_lost",
        error_code: "ENOSPC",
        lost: ["transcript"],
        transcript_session_ids: ["9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"],
        session_id: sessionId,
        uuid: "writes-lost-other",
      } as unknown as SDKMessage);
      const before = (yield* adapter.listSessions())[0]?.resumeCursor as Record<string, unknown>;
      assert.notEqual(before?.transcriptIncomplete, true);
      harness.query.emit({
        type: "system",
        subtype: "session_writes_lost",
        error_code: "ENOSPC",
        lost: ["transcript"],
        session_id: sessionId,
        uuid: "writes-lost",
      } as unknown as SDKMessage);
      const warnings = Array.from(yield* Fiber.join(warningFiber));
      assert.equal(warnings.length, 2);
      const warning = warnings[1];
      if (warning?.type === "runtime.warning") {
        assert.equal(warning.payload.message, CLAUDE_SESSION_WRITES_LOST_WARNING);
        assert.deepEqual(warning.payload.detail, { error_code: "ENOSPC", lost: ["transcript"] });
      }
      const cursor = (yield* adapter.listSessions())[0]?.resumeCursor as Record<string, unknown>;
      assert.equal(cursor?.transcriptIncomplete, true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("returns validation error for non-claude provider on startSession", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const result = yield* adapter
        .startSession({ threadId: THREAD_ID, provider: "codex", runtimeMode: "full-access" })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      if (result._tag !== "Failure") {
        return;
      }
      assert.deepEqual(
        result.failure,
        new ProviderAdapterValidationError({
          provider: "claudeAgent",
          operation: "startSession",
          issue: "Expected provider 'claudeAgent' but received 'codex'.",
        }),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("uses the instance environment for the primary streaming session", () => {
    const environment = {
      ...process.env,
      HOME: "/isolated-account",
      USERPROFILE: "/isolated-account",
      ANTHROPIC_API_KEY: "instance-key",
      ANTHROPIC_BASE_URL: "https://instance.example",
      CLAUDE_CODE_ENTRYPOINT: "instance-entrypoint",
    };
    const harness = makeHarness({ processEnvironment: environment });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const env = harness.getLastCreateQueryInput()?.options.env;
      assert.equal(env?.HOME, environment.HOME);
      assert.equal(env?.USERPROFILE, environment.USERPROFILE);
      assert.equal(env?.ANTHROPIC_API_KEY, environment.ANTHROPIC_API_KEY);
      assert.equal(env?.ANTHROPIC_BASE_URL, environment.ANTHROPIC_BASE_URL);
      assert.equal(env?.CLAUDE_CODE_ENTRYPOINT, environment.CLAUDE_CODE_ENTRYPOINT);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("derives bypass permission mode from full-access runtime policy", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "bypassPermissions");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("auto-accepts edits while keeping shell commands gated", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "auto-accept-edits",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "acceptEdits");
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) return;

      const editPermission = yield* Effect.promise(() =>
        canUseTool(
          "Edit",
          { file_path: "/tmp/example.ts", old_string: "old", new_string: "new" },
          {
            signal: new AbortController().signal,
            toolUseID: "tool-auto-edit-1",
            requestId: "request-auto-edit-1",
          },
        ),
      );
      assert.equal(editPermission?.behavior, "allow");

      const shellAbort = new AbortController();
      let shellResolved = false;
      const shellPermission = canUseTool(
        "Bash",
        { command: "pwd" },
        {
          signal: shellAbort.signal,
          toolUseID: "tool-auto-shell-1",
          requestId: "request-auto-shell-1",
        },
      ).then((result) => {
        shellResolved = true;
        return result;
      });
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      assert.equal(shellResolved, false);
      shellAbort.abort();
      const shellResult = yield* Effect.promise(() => shellPermission);
      assert.equal(shellResult?.behavior, "deny");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("settles forms opened outside a turn as soon as the answer is handed over", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
      });
      const onElicitation = harness.getLastCreateQueryInput()?.options.onElicitation;
      assert.equal(typeof onElicitation, "function");
      if (!onElicitation) return;

      const ask = (action: "accept" | "decline") =>
        Effect.gen(function* () {
          const answer = onElicitation(
            {
              serverName: "probe",
              message: "Token?",
              mode: "form",
              requestedSchema: {
                type: "object",
                properties: { token: { type: "string" } },
                required: ["token"],
              },
            },
            { signal: new AbortController().signal, requestId: `native-${action}` },
          );
          const requested = yield* adapter.streamEvents.pipe(
            Stream.takeUntil((event) => event.type === "user-input.requested"),
            Stream.runCollect,
          );
          const request = requested.find((event) => event.type === "user-input.requested");
          assert.equal(request?.turnId, undefined);
          const requestId = ApprovalRequestId.makeUnsafe(String(request?.requestId));
          yield* adapter.respondToElicitation!(THREAD_ID, requestId, {
            action,
            ...(action === "accept" ? { content: { token: "sentinel-claude" } } : {}),
          });
          const resolved = yield* adapter.streamEvents.pipe(
            Stream.takeUntil((event) => event.type === "user-input.resolved"),
            Stream.runCollect,
          );
          const receipt = resolved.find((event) => event.type === "user-input.resolved");
          return {
            native: yield* Effect.promise(() => answer),
            receipt: receipt?.type === "user-input.resolved" ? receipt.payload.receipt : undefined,
          };
        });

      const accepted = yield* ask("accept");
      assert.deepEqual(accepted.native, {
        action: "accept",
        content: { token: "sentinel-claude" },
      });
      assert.equal(accepted.receipt, "resolved");
      const declined = yield* ask("decline");
      assert.deepEqual(declined.native, { action: "decline" });
      assert.equal(declined.receipt, "cancelled");

      // Nothing is left open to turn indeterminate when the session stops.
      yield* adapter.stopSession(THREAD_ID);
      const afterStop = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "session.exited"),
        Stream.runCollect,
      );
      assert.equal(
        afterStop.some((event) => event.type === "user-input.resolved"),
        false,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps runtime policy authoritative over legacy provider permission options", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        providerOptions: {
          claudeAgent: {
            permissionMode: "bypassPermissions",
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "default");
      assert.equal(createInput?.options.env?.CLAUDE_CODE_ENABLE_TASKS, "1");
      assert.equal(createInput?.options.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS, "1");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it("honors the operator task-tool override in every subagent environment branch", () => {
    for (const options of [undefined, { subagentModel: "inherit" }, { subagentModel: "fable-5" }]) {
      const optedOut = buildClaudeQueryEnv(options, { CLAUDE_CODE_ENABLE_TASKS: "0" });
      assert.equal(optedOut.CLAUDE_CODE_ENABLE_TASKS, "0");
      // TODO_TOOLS is the master switch; TASKS=0 selects the TodoWrite surface.
      assert.equal(optedOut.CLAUDE_CODE_ENABLE_TODO_TOOLS, "1");
      const explicit = buildClaudeQueryEnv(options, {
        CLAUDE_CODE_ENABLE_TASKS: "0",
        CLAUDE_CODE_ENABLE_TODO_TOOLS: "0",
      });
      assert.equal(explicit.CLAUDE_CODE_ENABLE_TODO_TOOLS, "0");
      assert.equal(explicit.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, "1");
    }
  });

  it.effect("removes an ambient subagent model override when inherit is configured", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const previousSubagentModel = process.env.CLAUDE_CODE_SUBAGENT_MODEL;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousSubagentModel === undefined) {
            delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;
            return;
          }
          process.env.CLAUDE_CODE_SUBAGENT_MODEL = previousSubagentModel;
        }),
      );
      process.env.CLAUDE_CODE_SUBAGENT_MODEL = "claude-opus-4-6";

      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        providerOptions: {
          claudeAgent: {
            subagentModel: "inherit",
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.env?.CLAUDE_CODE_SUBAGENT_MODEL, undefined);
      assert.equal(createInput?.options.env?.CLAUDE_CODE_ENABLE_TASKS, "1");
      assert.equal(createInput?.options.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS, "1");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect.skipIf(process.platform !== "darwin")(
    "gives the Claude session its thread's browser-open token in place of an inherited one",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const previous = {
          host: process.env.F5_DESKTOP_COMPUTER_HOST,
          token: process.env[BROWSER_OPEN_TOKEN_ENV],
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const [key, value] of [
              ["F5_DESKTOP_COMPUTER_HOST", previous.host],
              [BROWSER_OPEN_TOKEN_ENV, previous.token],
            ] as const)
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
          }),
        );
        process.env.F5_DESKTOP_COMPUTER_HOST = "ipc";
        process.env[BROWSER_OPEN_TOKEN_ENV] = "inherited";

        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        assert.equal(
          harness.getLastCreateQueryInput()?.options.env?.[BROWSER_OPEN_TOKEN_ENV],
          browserOpenTokenFor(THREAD_ID),
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("canonicalizes a concrete subagent model override in the Claude query env", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        providerOptions: {
          claudeAgent: {
            subagentModel: "opus-5[1m]",
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.env?.CLAUDE_CODE_SUBAGENT_MODEL, "claude-opus-5");
      assert.equal(createInput?.options.env?.CLAUDE_CODE_ENABLE_TASKS, "1");
      assert.equal(createInput?.options.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS, "1");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("records unattended questions from the mandatory hook before native approval", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ).pipe(Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
      });
      const hook = harness.getLastCreateQueryInput()!.options.hooks!.PreToolUse!.at(-1)!.hooks[0]!;
      const response = yield* Effect.promise(() =>
        hook(
          {
            hook_event_name: "PreToolUse",
            session_id: "native",
            cwd: "/tmp",
            transcript_path: "/tmp/transcript",
            tool_name: "AskUserQuestion",
            tool_input: { questions: [{ question: "Pick?", options: [] }] },
            tool_use_id: "unattended-hook",
          },
          undefined,
          { signal: new AbortController().signal },
        ),
      );
      assert.ok("hookSpecificOutput" in response);
      assert.equal(response.hookSpecificOutput?.hookEventName, "PreToolUse");
      yield* Effect.promise(() =>
        vi.waitFor(() => assert.ok(events.some((event) => event.type === "user-input.resolved"))),
      );
      assert.ok(events.some((event) => event.type === "user-input.requested"));
      yield* Effect.promise(() =>
        hook(
          {
            hook_event_name: "PreToolUse",
            session_id: "native",
            cwd: "/tmp",
            transcript_path: "/tmp/transcript",
            tool_name: "Write",
            tool_input: { file_path: "/tmp/file", content: "blocked" },
            tool_use_id: "workflow-write-hook",
          },
          undefined,
          { signal: new AbortController().signal },
        ),
      );
      yield* Effect.promise(() =>
        vi.waitFor(() =>
          assert.ok(
            events.some(
              (event) => event.type === "request.resolved" && event.payload.decision === "decline",
            ),
          ),
        ),
      );
      assert.ok(events.some((event) => event.type === "request.opened"));
      yield* Fiber.interrupt(listener);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("refuses a writing shell command in the mandatory hook and records why", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ).pipe(Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
      });
      const hook = harness.getLastCreateQueryInput()!.options.hooks!.PreToolUse!.at(-1)!.hooks[0]!;
      // An allow rule such as `Bash(touch:*)` would run this before canUseTool is asked.
      const response = yield* Effect.promise(() =>
        hook(
          {
            hook_event_name: "PreToolUse",
            session_id: "native",
            cwd: "/tmp",
            transcript_path: "/tmp/transcript",
            tool_name: "Bash",
            tool_input: { command: "touch marker" },
            tool_use_id: "workflow-bash-write-hook",
          },
          undefined,
          { signal: new AbortController().signal },
        ),
      );
      assert.ok("hookSpecificOutput" in response);
      const output = response.hookSpecificOutput;
      assert.equal(output?.hookEventName, "PreToolUse");
      if (output?.hookEventName === "PreToolUse") {
        assert.equal(output.permissionDecision, "deny");
        assert.include(
          output.permissionDecisionReason ?? "",
          "`touch` is not on the read-only allowlist",
        );
      }
      yield* Effect.promise(() =>
        vi.waitFor(() =>
          assert.ok(
            events.some(
              (event) => event.type === "request.resolved" && event.payload.decision === "decline",
            ),
          ),
        ),
      );
      const opened = events.filter((event) => event.type === "request.opened");
      assert.equal(opened.length, 1);
      const payload = opened[0]?.type === "request.opened" ? opened[0].payload : undefined;
      // Counted toward the stage's refusal limit, with the reason the timeline shows.
      assert.equal(payload?.autoDeclined, true);
      assert.include(payload?.detail ?? "", "touch marker");
      assert.include(payload?.detail ?? "", "(`touch` is not on the read-only allowlist)");
      yield* Fiber.interrupt(listener);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("passes a reading shell command through the mandatory hook", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ).pipe(Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
      });
      const options = harness.getLastCreateQueryInput()!.options;
      assert.equal(options.permissionMode, "plan");
      const hook = options.hooks!.PreToolUse!.at(-1)!.hooks[0]!;
      const response = yield* Effect.promise(() =>
        hook(
          {
            hook_event_name: "PreToolUse",
            session_id: "native",
            cwd: "/tmp",
            transcript_path: "/tmp/transcript",
            tool_name: "Bash",
            tool_input: { command: "git diff" },
            tool_use_id: "workflow-bash-hook",
          },
          undefined,
          { signal: new AbortController().signal },
        ),
      );
      assert.deepEqual(response, {});
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
      assert.isFalse(events.some((event) => event.type === "request.opened"));
      yield* Fiber.interrupt(listener);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not inject a transcript contract into legacy sessions by default", () => {
    const harness = makeHarness({ processEnvironment: {} });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        resumeCursor: { resume: "550e8400-e29b-41d4-a716-446655440000" },
      });
      yield* adapter.sendTurn({ threadId: RESUME_THREAD_ID, input: "hello" });
      const prompt = (yield* Effect.promise(() =>
        harness.getLastCreateQueryInput()!.prompt[Symbol.asyncIterator]().next(),
      )).value!;
      assert.equal(JSON.stringify(prompt.message.content).includes("session update"), false);
      assert.ok(harness.getLastCreateQueryInput()!.options.systemPrompt);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("denies subagent tool use when project settings disable subagents", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        providerOptions: {
          claudeAgent: {
            subagentsEnabled: false,
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      assert.deepEqual(createInput?.options.disallowedTools, ["Agent", "Task"]);
      assert.ok(createInput?.options.hooks?.PreToolUse?.length);
      const agentPermission = yield* Effect.promise(() =>
        canUseTool(
          "Agent",
          {
            prompt: "Inspect the repo and summarize the architecture.",
          },
          {
            signal: new AbortController().signal,
            toolUseID: "tool-disabled-agent-1",
            requestId: "request-disabled-agent-1",
          },
        ),
      );
      assert.equal((agentPermission as PermissionResult).behavior, "deny");
      assert.equal(
        (agentPermission as PermissionResult & { message?: string }).message?.includes(
          "Sub-agents are disabled",
        ),
        true,
      );

      const request = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "request.opened"),
        Stream.runHead,
        Effect.forkChild,
      );
      const grepPermission = yield* Effect.promise(() =>
        canUseTool(
          "Grep",
          {
            pattern: "subagent",
            path: "src",
          },
          {
            signal: new AbortController().signal,
            toolUseID: "tool-disabled-agent-grep-1",
            requestId: "request-disabled-agent-grep-1",
          },
        ),
      ).pipe(Effect.forkChild);
      const opened = yield* Fiber.join(request);
      assert.ok(Option.isSome(opened));
      if (Option.isSome(opened) && opened.value.requestId)
        yield* adapter.respondToRequest(
          THREAD_ID,
          ApprovalRequestId.makeUnsafe(opened.value.requestId),
          "accept",
        );
      assert.equal((yield* Fiber.join(grepPermission))?.behavior, "allow");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const fastMode of [undefined, false, true]) {
    it.effect(`applies summary Ultrathink and inherits unset Claude fastMode=${fastMode}`, () => {
      const harness = makeHarness({ oneOffProviderOptions: { binaryPath: process.execPath } });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const fiber = yield* adapter.runOneOffPrompt!({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          prompt: "Summarize",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claude-work"),
            "claude-opus-5",
            [
              { id: "effort", value: "ultrathink" },
              ...(fastMode !== undefined ? [{ id: "fastMode", value: fastMode }] : []),
            ],
          ),
        }).pipe(Effect.forkChild);
        yield* Effect.promise(() => vi.waitFor(() => assert.ok(harness.getLastCreateQueryInput())));
        const request = harness.getLastCreateQueryInput();
        assert.ok(request);
        const messages = yield* Effect.promise(async () => {
          const result: SDKUserMessage[] = [];
          for await (const message of request.prompt) result.push(message);
          return result;
        });
        assert.deepEqual(messages[0]?.message.content, [
          { type: "text", text: "Ultrathink:\nSummarize" },
        ]);
        assert.equal(request.options.effort, undefined);
        assert.deepEqual(withoutFlagPermissions(request.options.settings), {
          cleanupPeriodDays: 3650,
          ...(fastMode ? { fastMode: true } : {}),
        });
        assert.equal(Object.hasOwn(request.options, "settings"), true);
        harness.query.emit({
          type: "assistant",
          message: { content: [{ type: "text", text: "notes" }] },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          result: "notes",
        } as unknown as SDKMessage);
        yield* Fiber.join(fiber);
      }).pipe(Effect.provide(harness.layer));
    });
  }
  it.effect("uses independent summary selection and instance configuration", () => {
    const harness = makeHarness({
      oneOffProviderOptions: {
        binaryPath: process.execPath,
        launchArgs: {
          verbose: null,
          model: "claude-opus-4-6",
          effort: "high",
          "fallback-model": "claude-opus-4-6",
          "--model": "claude-opus-4-6",
          "--effort": "max",
          "--fallback-model": "claude-opus-4-6",
        },
      },
      processEnvironment: {
        ...process.env,
        HOME: "/summary-account",
        SUMMARY_ACCOUNT_TEST: "selected",
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const fiber = yield* adapter.runOneOffPrompt!({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        prompt: "Summarize",
        model: "claude-opus-4-6",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claude-work"),
          "claude-sonnet-4-6",
          [
            { id: "effort", value: "low" },
            { id: "thinking", value: false },
          ],
        ),
      }).pipe(Effect.forkChild);
      yield* Effect.promise(() => vi.waitFor(() => assert.ok(harness.getLastCreateQueryInput())));
      const queryOptions = harness.getLastCreateQueryInput()?.options;
      assert.equal(queryOptions?.model, "claude-sonnet-4-6");
      assert.equal(queryOptions?.effort, "low");
      assert.deepEqual(queryOptions?.settings, { cleanupPeriodDays: 3650 });
      assert.equal(queryOptions?.pathToClaudeCodeExecutable, process.execPath);
      assert.equal(queryOptions?.env?.HOME, "/summary-account");
      assert.equal(queryOptions?.env?.SUMMARY_ACCOUNT_TEST, "selected");
      assert.deepEqual(queryOptions?.extraArgs, { verbose: null });
      harness.query.emit({
        type: "assistant",
        message: { content: [{ type: "text", text: "notes" }] },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        result: "notes",
      } as unknown as SDKMessage);
      assert.deepEqual(yield* Fiber.join(fiber), { text: "notes" });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("uses the configured Claude binary for one-off compaction queries", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const compactFiber = yield* adapter
        .compactConversation({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          prompt: "Summarize this thread",
          providerOptions: {
            claudeAgent: {
              binaryPath: process.execPath,
            },
          },
        })
        .pipe(Effect.forkChild);

      yield* Effect.promise(() => vi.waitFor(() => assert.ok(harness.getLastCreateQueryInput())));
      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.pathToClaudeCodeExecutable, process.execPath);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-1",
        uuid: "assistant-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-1",
          content: [{ type: "text", text: "<summary>Compacted summary</summary>" }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-1",
        total_cost_usd: 0,
        usage: {
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 0,
          server_tool_use: {
            web_search_requests: 0,
          },
          service_tier: "standard",
        },
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        result: "done",
      } as unknown as SDKMessage);

      const result = yield* Fiber.join(compactFiber);
      assert.equal(result.summary, "<summary>Compacted summary</summary>");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "forwards launchArgs, permissionMode, and legacy maxThinkingTokens as typed thinking for one-off prompt queries",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const promptFiber = yield* adapter.runOneOffPrompt!({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          prompt: "Reply with OK",
          providerOptions: {
            claudeAgent: {
              binaryPath: process.execPath,
              permissionMode: "bypassPermissions",
              maxThinkingTokens: 321,
              launchArgs: {
                "--verbose": null,
                resume: "skip-me",
                "--append-system-prompt": "chat sessions only",
              },
            },
          },
        }).pipe(Effect.forkChild);

        yield* Effect.promise(() => vi.waitFor(() => assert.ok(harness.getLastCreateQueryInput())));
        const createInput = harness.getLastCreateQueryInput();
        const queryOptions = createInput?.options as
          | (ClaudeQueryOptionsForTest & {
              readonly allowDangerouslySkipPermissions?: boolean;
              readonly extraArgs?: Record<string, string | null>;
            })
          | undefined;

        assert.equal(queryOptions?.pathToClaudeCodeExecutable, process.execPath);
        assert.equal(queryOptions?.permissionMode, "bypassPermissions");
        assert.equal(queryOptions?.allowDangerouslySkipPermissions, undefined);
        // Unknown model: the deprecated input maps to a fixed budget, never sent as-is.
        assert.equal("maxThinkingTokens" in (queryOptions ?? {}), false);
        assert.deepEqual(queryOptions?.thinking, { type: "enabled", budgetTokens: 321 });
        assert.deepEqual(queryOptions?.extraArgs, {
          "--verbose": null,
        });

        harness.query.emit({
          type: "assistant",
          session_id: "sdk-session-1",
          uuid: "assistant-1",
          parent_tool_use_id: null,
          message: {
            id: "assistant-message-1",
            content: [{ type: "text", text: "OK" }],
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-1",
          total_cost_usd: 0,
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
            server_tool_use: {
              web_search_requests: 0,
            },
            service_tier: "standard",
          },
          duration_ms: 1,
          duration_api_ms: 1,
          num_turns: 1,
          result: "done",
        } as unknown as SDKMessage);

        const result = yield* Fiber.join(promptFiber);
        assert.equal(result.text, "OK");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("forwards explicit effort for an uncatalogued Claude model", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "custom-model",
        runtimeMode: "full-access",
        modelOptions: { claudeAgent: { effort: "max" } },
      });
      assert.equal(harness.getLastCreateQueryInput()?.options.model, "custom-model");
      assert.equal(harness.getLastCreateQueryInput()?.options.effort, "max");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards claude effort levels into query options", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            effort: "max",
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "max");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards a CLI-only model's reported effort into query options", () => {
    const reported = createReportedClaudeModelCapabilities({
      value: "claude-cli-only-9",
      supportsEffort: true,
      supportedEffortLevels: ["low", "xhigh"],
    });
    const harness = makeHarness({
      reportedModelCapabilities: (model) =>
        Effect.succeed(model === "claude-cli-only-9" ? reported : undefined),
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-cli-only-9",
        runtimeMode: "full-access",
        modelOptions: { claudeAgent: { effort: "xhigh" } },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.model, "claude-cli-only-9");
      assert.equal(createInput?.options.effort, "xhigh");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards Claude Fable 5 default high effort into query options", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-fable-5",
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "high");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("starts canonical Opus 5 sessions with high effort, Fast Mode, and a bare id", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "opus-5[1m]",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5[1m]",
          [
            { id: "contextWindow", value: "1m" },
            { id: "fastMode", value: true },
          ],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(session.model, "claude-opus-5");
      assert.equal(createInput?.options.model, "claude-opus-5");
      assert.equal(createInput?.options.effort, "high");
      assert.deepEqual(withoutFlagPermissions(createInput?.options.settings), {
        cleanupPeriodDays: 3650,
        fastMode: true,
        showThinkingSummaries: true,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "reports a fast mode refusal that settles after init for a modelSelection request",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: Array<ProviderRuntimeEvent> = [];
        const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => events.push(event)),
        ).pipe(Effect.forkChild);
        const sessionId = "550e8400-e29b-41d4-a716-446655440000";
        // Fast mode arrives only through modelSelection, never through modelOptions.
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-opus-5-5",
            [{ id: "fastMode", value: true }],
          ),
          runtimeMode: "full-access",
        });
        // A turn without model options keeps the fast mode the session applied.
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "go", attachments: [] });
        harness.query.emit({
          type: "system",
          subtype: "init",
          session_id: sessionId,
          uuid: "fast-mode-init",
          model: "claude-opus-5-5",
          fast_mode_state: "off",
          fast_mode_disabled_reason: "pending",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: sessionId,
          uuid: "fast-mode-result",
          result: "done",
          total_cost_usd: 0,
          modelUsage: {},
          stop_reason: "end_turn",
          fast_mode_state: "off",
          fast_mode_disabled_reason: "extra_usage_disabled",
        } as unknown as SDKMessage);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
        yield* Fiber.interrupt(eventFiber);

        const configs = events.flatMap((event) =>
          event.type === "session.configured" ? [event.payload.config] : [],
        );
        assert.equal(
          configs.some((config) => config.fast_mode_disabled_reason === "pending"),
          true,
        );
        const latest = configs.at(-1);
        assert.equal(latest?.fast_mode_disabled_reason, "extra_usage_disabled");
        const completed = events.find((event) => event.type === "turn.completed");
        assert.equal(completed?.payload.usageSpeed, "standard");
        assert.deepEqual(latest?.runtimeInfo, {
          requested: { fastMode: "on" },
          effective: { model: "claude-opus-5-5", fastMode: "off" },
          fallback: "fastMode: on → off (usage credits not enabled)",
        });
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("maps legacy maxThinkingTokens to adaptive thinking on adaptive models", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const configuredFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "session.configured",
      ).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-5",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5",
        ),
        providerOptions: { claudeAgent: { maxThinkingTokens: 2048 } },
        runtimeMode: "full-access",
      });
      const options = harness.getLastCreateQueryInput()?.options;
      assert.deepEqual(options?.thinking, { type: "adaptive" });
      assert.equal("maxThinkingTokens" in (options ?? {}), false);
      const [configured] = Array.from(yield* Fiber.join(configuredFiber));
      const config =
        configured?.type === "session.configured" ? configured.payload.config : undefined;
      assert.deepEqual(config?.thinking, { type: "adaptive" });
      assert.equal(config?.thinkingSource, "legacy");
      assert.match(String(config?.thinkingFallback), /ignore fixed budgets/);
      assert.equal(config?.maxThinkingTokens, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("prefers typed thinking over legacy maxThinkingTokens", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-5",
        providerOptions: {
          claudeAgent: { maxThinkingTokens: 0, thinking: { type: "adaptive", display: "omitted" } },
        },
        runtimeMode: "full-access",
      });
      assert.deepEqual(harness.getLastCreateQueryInput()?.options.thinking, {
        type: "adaptive",
        display: "omitted",
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps the per-turn toggle and launch thinking consistent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-haiku-4-5",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-haiku-4-5",
          [{ id: "thinking", value: false }],
        ),
        providerOptions: { claudeAgent: { maxThinkingTokens: 4096 } },
        runtimeMode: "full-access",
      });
      const options = harness.getLastCreateQueryInput()?.options;
      assert.deepEqual(options?.thinking, { type: "disabled" });
      assert.equal(
        (options?.settings as { alwaysThinkingEnabled?: boolean } | undefined)
          ?.alwaysThinkingEnabled,
        false,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("rejects explicit adaptive thinking on a model without adaptive support", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const error = yield* adapter
        .startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          model: "claude-haiku-4-5",
          providerOptions: { claudeAgent: { thinking: { type: "adaptive" } } },
          runtimeMode: "full-access",
        })
        .pipe(Effect.flip);
      assert.match(
        String((error as { issue?: string }).issue),
        /Adaptive thinking is not supported/,
      );
      assert.equal(harness.getLastCreateQueryInput(), undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("uses Claude Code 1M model suffix on session start", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-fable-5",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "contextWindow", value: "1m" }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.model, "claude-fable-5[1m]");

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const configured = runtimeEvents.find(
        (event): event is Extract<ProviderRuntimeEvent, { type: "session.configured" }> =>
          event.type === "session.configured",
      );
      assert.equal(configured?.payload.config.model, "claude-fable-5");
      assert.equal(configured?.payload.config.context_window, "1m");
      assert.equal(configured?.payload.config.modelContextWindowTokens, 1_000_000);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("uses the plain Claude model id for explicit 200k context window", () => {
    const harness = makeHarness();
    harness.query.setSupportedModelsResult([
      {
        value: "claude-fable-5",
        capabilities: {
          max_input_tokens: 1_000_000,
        },
      },
    ]);

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-fable-5",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "contextWindow", value: "200k" }],
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.model, "claude-fable-5");

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const configured = runtimeEvents.find(
        (event): event is Extract<ProviderRuntimeEvent, { type: "session.configured" }> =>
          event.type === "session.configured",
      );
      assert.equal(configured?.payload.config.context_window, "200k");
      assert.equal(configured?.payload.config.modelContextWindowTokens, 200_000);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("defaults context-window capable Claude sessions to 200k", () => {
    const harness = makeHarness();
    harness.query.setSupportedModelsResult([
      {
        value: "claude-fable-5",
        capabilities: {
          max_input_tokens: 1_000_000,
        },
      },
    ]);

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-fable-5",
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.model, "claude-fable-5");

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const configured = runtimeEvents.find(
        (event): event is Extract<ProviderRuntimeEvent, { type: "session.configured" }> =>
          event.type === "session.configured",
      );
      assert.equal(configured?.payload.config.context_window, "200k");
      assert.equal(configured?.payload.config.modelContextWindowTokens, 200_000);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards xhigh effort for Claude Opus 4.7", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-4-7",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            effort: "xhigh",
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "xhigh");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const submissionSource of ["human", "automation", undefined] as const) {
    it.effect(`stamps server-controlled provenance: ${submissionSource}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "hello",
          ...(submissionSource ? { submissionSource } : {}),
        });
        const prompt = yield* Effect.promise(() =>
          harness.getLastCreateQueryInput()!.prompt[Symbol.asyncIterator]().next(),
        );
        assert.deepEqual(
          prompt.value?.origin,
          submissionSource === "human" ? { kind: "human" } : undefined,
        );
        assert.equal(typeof prompt.value?.uuid, "string");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }
  it.effect(
    "migrates an opted-in legacy resumed host contract once, acknowledging its native UUID",
    () => {
      const harness = makeHarness({
        processEnvironment: { ...process.env, F5_CLAUDE_LEGACY_HOST_CONTRACT_UPDATE: "1" },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const resume = "550e8400-e29b-41d4-a716-446655440000";
        yield* adapter.startSession({
          threadId: RESUME_THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: { resume },
          priorWorkSummary: "Retained fact: sentinel-321",
        });
        const turn = yield* adapter.sendTurn({
          threadId: RESUME_THREAD_ID,
          input: "continue",
          submissionSource: "human",
        });
        const iterator = harness.getLastCreateQueryInput()!.prompt[Symbol.asyncIterator]();
        const prompt = (yield* Effect.promise(() => iterator.next())).value!;
        assert.deepEqual(prompt.origin, { kind: "human" });
        const text = JSON.stringify(prompt.message.content);
        assert.ok(text.includes("# F5 host contract (session update)"));
        assert.ok(text.includes("sentinel-321"));
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: resume,
          user_message_uuid: prompt.uuid,
          total_cost_usd: 0,
          usage: {},
          result: "done",
        } as unknown as SDKMessage);
        yield* Effect.promise(() =>
          vi.waitFor(async () => {
            const sessions = await Effect.runPromise(adapter.listSessions());
            assert.equal(sessions[0]?.activeTurnId, undefined);
            assert.equal(
              (sessions[0]?.resumeCursor as { hostContractVersion?: string }).hostContractVersion,
              "r0-legacy-update-1",
            );
          }),
        );
        assert.ok(turn.turnId);
        yield* adapter.sendTurn({
          threadId: RESUME_THREAD_ID,
          input: "again",
          submissionSource: "human",
        });
        const next = (yield* Effect.promise(() => iterator.next())).value!;
        assert.equal(JSON.stringify(next.message.content).includes("session update"), false);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("warns only for actionable SDK notices and clears persisted reset boundaries", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ).pipe(Effect.forkChild);
      const resume = "550e8400-e29b-41d4-a716-446655440000";
      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        resumeCursor: {
          resume,
          resumeSessionAt: "old-assistant",
          turnBoundaries: [{ turnId: "old", assistantUuid: "old-assistant" }],
          approximateConversationChars: 900,
          compactionRecommendationEmitted: true,
        },
      });
      for (const notice of [
        {
          type: "system",
          subtype: "permission_denied",
          tool_name: "Write",
          message: "Policy restriction",
          decision_reason_type: "hook",
          tool_use_id: "denied-1",
          agent_id: "agent-1",
        },
        { type: "system", subtype: "informational", level: "notice", content: "Notice" },
        {
          type: "system",
          subtype: "informational",
          level: "suggestion",
          content: "Prompt dropped by a hook: Deploys are frozen.",
        },
        { type: "system", subtype: "model_refusal_no_fallback", content: "Refused" },
        { type: "system", subtype: "informational", level: "info", content: "Quiet" },
        ...["settings_not_in_effect", "managed_hooks_not_loaded"].flatMap((tag) => [
          { type: "system", subtype: "informational", level: "info", tag, content: tag },
          { type: "system", subtype: "informational", level: "notice", tag, content: tag },
        ]),
        { type: "system", subtype: "future_notice" },
        { type: "system", subtype: "worker_shutting_down" },
        { type: "conversation_reset", new_conversation_id: "view-id" },
      ])
        harness.query.emit({
          ...notice,
          session_id: resume,
          uuid: "notice-id",
        } as unknown as SDKMessage);
      yield* Effect.promise(() =>
        vi.waitFor(() => assert.ok(events.some((event) => event.type === "thread.state.changed"))),
      );
      assert.deepEqual(
        events
          .filter((event) => event.type === "runtime.warning")
          .map((event) => event.payload.message),
        [
          "Write was denied: Policy restriction",
          "Notice",
          "Prompt dropped by a hook: Deploys are frozen.",
          "Refused",
          "settings_not_in_effect",
          "managed_hooks_not_loaded",
        ],
      );
      const cursor = (yield* adapter.listSessions())[0]!.resumeCursor as {
        resume: string;
        resumeSessionAt?: string;
        turnBoundaries: unknown[];
        approximateConversationChars: number;
        compactionRecommendationEmitted: boolean;
      };
      assert.equal(cursor.resume, resume);
      assert.equal(cursor.resumeSessionAt, undefined);
      assert.deepEqual(cursor.turnBoundaries, []);
      assert.equal(cursor.approximateConversationChars, 0);
      assert.equal(cursor.compactionRecommendationEmitted, false);
      yield* Fiber.interrupt(listener);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const attribution of ["uuid", "origin", "resume"] as const) {
    it.effect(`fences unrelated native output and costs (${attribution})`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        const turn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "human",
          submissionSource: "human",
        });
        const prompt = (yield* Effect.promise(() =>
          harness.getLastCreateQueryInput()!.prompt[Symbol.asyncIterator]().next(),
        )).value!;
        if (attribution !== "origin") {
          harness.query.emit({
            type: "stream_event",
            session_id: "native-session",
            uuid: "foreign-stream",
            parent_tool_use_id: null,
            ...(attribution === "uuid"
              ? { user_message_uuid: "unrelated-user" }
              : { resume_reason: "interrupted_turn" }),
            event: {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "FOREIGN_OUTPUT_STREAM" },
            },
          } as unknown as SDKMessage);
          harness.query.emit({
            type: "assistant",
            session_id: "native-session",
            uuid: "unrelated-assistant",
            parent_tool_use_id: null,
            ...(attribution === "uuid"
              ? { user_message_uuid: "unrelated-user" }
              : { resume_reason: "interrupted_turn" }),
            message: { content: [{ type: "text", text: "FOREIGN_OUTPUT" }] },
          } as unknown as SDKMessage);
          harness.query.emit({
            type: "assistant",
            session_id: "native-session",
            uuid: "unstamped-foreign",
            parent_tool_use_id: null,
            message: { content: [{ type: "text", text: "FOREIGN_OUTPUT_2" }] },
          } as unknown as SDKMessage);
        }
        harness.query.emit({
          type: "result",
          subtype: "success",
          uuid: "unrelated-result",
          session_id: "native-session",
          ...(attribution === "uuid"
            ? { user_message_uuid: "unrelated-user" }
            : attribution === "origin"
              ? { origin: { kind: "task-notification" } }
              : { resume_reason: "interrupted_turn" }),
          is_error: false,
          total_cost_usd: 8,
          usage: {},
        } as unknown as SDKMessage);
        // Ordered barrier after the unrelated frame ensures its handler ran.
        harness.query.emit({
          type: "system",
          subtype: "informational",
          level: "notice",
          content: "barrier",
          uuid: "barrier",
          session_id: "native-session",
        } as unknown as SDKMessage);
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.ok(
              events.some(
                (event) => event.type === "runtime.warning" && event.payload.message === "barrier",
              ),
            ),
          ),
        );
        assert.equal((yield* adapter.listSessions())[0]!.activeTurnId, turn.turnId);
        assert.equal(
          events.some((event) => event.type === "turn.completed"),
          false,
        );
        assert.equal(JSON.stringify(events).includes("FOREIGN_OUTPUT"), false);
        assert.notEqual(
          ((yield* adapter.listSessions())[0]!.resumeCursor as { resumeSessionAt?: string })
            .resumeSessionAt,
          "unrelated-assistant",
        );
        harness.query.emit({
          type: "assistant",
          session_id: "native-session",
          uuid: "owned-assistant",
          parent_tool_use_id: null,
          user_message_uuid: prompt.uuid,
          message: { content: [{ type: "text", text: "OWNED_OUTPUT" }] },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          uuid: "owned-result",
          session_id: "native-session",
          user_message_uuid: prompt.uuid,
          is_error: false,
          total_cost_usd: 9,
          usage: {},
          result: "done",
        } as unknown as SDKMessage);
        yield* Effect.promise(() =>
          vi.waitFor(() => assert.ok(events.some((event) => event.type === "turn.completed"))),
        );
        const completed = events.find((event) => event.type === "turn.completed");
        assert.equal(completed?.payload.totalCostUsd, 1);
        yield* Fiber.interrupt(listener);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  it.effect(
    "applies transcript retention at natural start without restarting on an env change",
    () => {
      const environment = { ...process.env, F5_CLAUDE_CLEANUP_PERIOD_DAYS: "4200" };
      const harness = makeHarness({ processEnvironment: environment });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        assert.equal(
          (harness.getLastCreateQueryInput()!.options.settings as { cleanupPeriodDays: number })
            .cleanupPeriodDays,
          4200,
        );
        environment.F5_CLAUDE_CLEANUP_PERIOD_DAYS = "7300";
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "continue" });
        assert.equal(harness.getCreateQueryInputs().length, 1);
        assert.equal(
          (harness.getLastCreateQueryInput()!.options.settings as { cleanupPeriodDays: number })
            .cleanupPeriodDays,
          4200,
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );
  it.effect("appends the shared assistant contract to the Claude Code preset prompt", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const currentDate = new Date().toISOString().slice(0, 10);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        cwd: "/tmp/claude-project",
        projectTitle: "Claude Project",
        threadTitle: "Phase 1 port",
        turnCount: 2,
        model: "claude-opus-4-6",
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      const systemPrompt = (
        createInput?.options as ClaudeQueryOptions & {
          readonly systemPrompt?: unknown;
        }
      )?.systemPrompt;
      assert.deepEqual(systemPrompt, {
        type: "preset",
        preset: "claude_code",
        snapshot: false,
        append: buildClaudeAssistantInstructions({
          cwd: "/tmp/claude-project",
          projectTitle: "Claude Project",
          threadTitle: "Phase 1 port",
          model: "claude-opus-4-6",
          effort: "high",
          runtimeMode: "full-access",
          currentDate,
        }),
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("sends plan-mode instructions through the SDK instead of the append", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        interactionMode: "plan",
        runtimeMode: "full-access",
      });

      const options = harness.getLastCreateQueryInput()?.options;
      assert.ok(options);
      const append =
        options.systemPrompt && typeof options.systemPrompt === "object"
          ? (options.systemPrompt as { readonly append?: string }).append
          : undefined;
      assert.equal(append?.includes("# Plan Mode (Conversational)"), false);
      assert.equal(append?.includes("F5 switches between Default and Plan mode"), true);
      assert.equal(options.planModeInstructions?.startsWith("# Plan Mode (Conversational)"), true);
      assert.equal(
        options.planModeInstructions?.includes("Workflow Read-Only Host Contract"),
        false,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("folds append system prompt launch arguments into the SDK append", () => {
    const harness = makeHarness();
    const cwd = mkdtempSync(path.join(os.tmpdir(), "claude-append-"));
    writeFileSync(path.join(cwd, "append.md"), "From the file.\n");
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        cwd,
        providerOptions: {
          claudeAgent: {
            launchArgs: {
              "append-system-prompt": "Inline text.",
              "append-system-prompt-file": "append.md",
              verbose: null,
            },
          },
        },
      });

      const options = harness.getLastCreateQueryInput()?.options;
      const append = (options?.systemPrompt as { readonly append?: string } | undefined)?.append;
      assert.ok(append?.includes("F5 switches between Default and Plan mode"));
      assert.ok(append?.endsWith("\n\nFrom the file.\n\nInline text."));
      assert.deepEqual(options?.extraArgs, { verbose: null, "no-chrome": null });
    }).pipe(
      Effect.ensuring(Effect.sync(() => rmSync(cwd, { recursive: true, force: true }))),
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect.each([
    [
      "an unreadable append file",
      { "append-system-prompt-file": "missing-append.md" },
      /could not read the --append-system-prompt-file launch argument at .*missing-append\.md/,
    ],
    [
      "a missing append value",
      { "--append-system-prompt": null },
      /The --append-system-prompt launch argument has no text/,
    ],
    [
      "an empty append file path",
      { "append-system-prompt-file": "" },
      /The --append-system-prompt-file launch argument has no file path/,
    ],
  ] as const)("refuses to start with %s", ([, launchArgs, message]) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const error = yield* adapter
        .startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          cwd: os.tmpdir(),
          providerOptions: { claudeAgent: { launchArgs } },
        })
        .pipe(Effect.flip);
      assert.ok(Schema.is(ProviderAdapterValidationError)(error));
      assert.match(error.issue, message);
      assert.equal(harness.getLastCreateQueryInput(), undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("puts the workflow host contract last in plan-mode instructions", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        workflowExecutionProfile: "unattended-readonly",
      });

      const options = harness.getLastCreateQueryInput()?.options;
      assert.equal(options?.permissionMode, "plan");
      const plan = options?.planModeInstructions ?? "";
      assert.ok(plan.indexOf("# Workflow Read-Only Host Contract") > plan.indexOf("# Plan Mode"));
      assert.match(plan, /No user reply path exists/);
      // The append keeps the stage policy for any mode.
      const append = (options?.systemPrompt as { readonly append?: string } | undefined)?.append;
      assert.match(append ?? "", /# Workflow Read-Only Host Contract/);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("enforces unattended workflow tools synchronously without approval waits", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        interactionMode: "plan",
        workflowExecutionProfile: "unattended-readonly",
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "plan");
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) return;
      const options = {
        signal: new AbortController().signal,
        toolUseID: "workflow-tool",
        requestId: "workflow-request",
      };
      const read = yield* Effect.promise(() =>
        canUseTool("Read", { file_path: "src/a.ts" }, options),
      );
      const shellReads = yield* Effect.all(
        ["rg -n workflow src", "git show HEAD:README.md | nl -ba"].map((command) =>
          Effect.promise(() => canUseTool("Bash", { command }, options)),
        ),
      );
      const shellProbes = yield* Effect.all(
        [
          "touch pwned",
          "python3 -c 'print(1)'",
          "cat README.md & touch pwned",
          "git status & rm -rf ./src",
          "cat `touch pwned`",
        ].map((command) => Effect.promise(() => canUseTool("Bash", { command }, options))),
      );
      const misleadingMcp = yield* Effect.promise(() =>
        canUseTool("mcp__example__search_and_delete", { path: "src" }, options),
      );
      const webSearch = yield* Effect.promise(() =>
        canUseTool("WebSearch", { query: "secret" }, options),
      );
      const question = yield* Effect.promise(() =>
        canUseTool("AskUserQuestion", { questions: [] }, options),
      );
      assert.equal(read?.behavior, "allow");
      assert.deepEqual(
        shellReads.map((result) => result?.behavior),
        ["allow", "allow"],
      );
      assert.equal(
        shellProbes.every((result) => result?.behavior === "deny"),
        true,
      );
      const refused = shellProbes[0];
      assert.equal(refused?.behavior, "deny");
      if (refused?.behavior === "deny") {
        assert.include(refused.message, "`touch` is not on the read-only allowlist");
        assert.include(refused.message, "Do not retry it");
      }
      assert.equal(misleadingMcp?.behavior, "deny");
      assert.equal(webSearch?.behavior, "deny");
      assert.equal(question?.behavior, "deny");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits instruction profile metadata on the adapter session.configured event", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const configured = runtimeEvents.find((event) => event.type === "session.configured");
      assert.equal(configured?.type, "session.configured");
      if (configured?.type !== "session.configured") {
        return;
      }

      assert.deepEqual(
        (configured.payload.config as Record<string, unknown>).instructionProfile,
        buildInstructionProfile({
          provider: "claudeAgent",
        }),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("refreshes context window metadata from Claude supported-model results", () => {
    const harness = makeHarness();
    harness.query.setSupportedModelsResult([
      {
        value: "claude-opus-4-5",
        capabilities: {
          max_input_tokens: 1_234_567,
        },
      },
    ]);

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 4).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        model: "claude-opus-4-5",
      });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const configuredEvents = runtimeEvents.filter(
        (event): event is Extract<ProviderRuntimeEvent, { type: "session.configured" }> =>
          event.type === "session.configured",
      );

      assert.equal(configuredEvents.length, 2);
      assert.equal(
        (configuredEvents[0]!.payload.config as Record<string, unknown>).modelContextWindowTokens,
        1_000_000,
      );
      assert.equal(
        (configuredEvents[1]!.payload.config as Record<string, unknown>).modelContextWindowTokens,
        1_234_567,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "refreshes context window metadata from the Anthropic models API when credentials are available",
    () => {
      const harness = makeHarness({
        processEnvironment: {
          ...process.env,
          ANTHROPIC_API_KEY: "instance-api-key",
          ANTHROPIC_AUTH_TOKEN: "",
          ANTHROPIC_BASE_URL: "https://instance.example",
        },
      });
      const originalApiKey = process.env.ANTHROPIC_API_KEY;
      const originalBaseUrl = process.env.ANTHROPIC_BASE_URL;
      const originalFetch = globalThis.fetch;
      clearAnthropicModelContextWindowCatalogCacheForTest();
      process.env.ANTHROPIC_API_KEY = "test-api-key";
      process.env.ANTHROPIC_BASE_URL = "https://anthropic.example";
      globalThis.fetch = (async (url, init) => {
        assert.equal(String(url).startsWith("https://instance.example/"), true);
        assert.equal(new Headers(init?.headers).get("x-api-key"), "instance-api-key");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "claude-opus-4-5",
                max_input_tokens: 1_111_000,
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
            },
          },
        );
      }) as typeof fetch;

      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 4).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        try {
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
            model: "claude-opus-4-5",
          });

          const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
          const configuredEvents = runtimeEvents.filter(
            (event): event is Extract<ProviderRuntimeEvent, { type: "session.configured" }> =>
              event.type === "session.configured",
          );

          assert.equal(configuredEvents.length, 2);
          assert.equal(
            (configuredEvents[0]!.payload.config as Record<string, unknown>)
              .modelContextWindowTokens,
            1_000_000,
          );
          assert.equal(
            (configuredEvents[1]!.payload.config as Record<string, unknown>)
              .modelContextWindowTokens,
            1_111_000,
          );
        } finally {
          runtimeEventsFiber.interruptUnsafe();
          clearAnthropicModelContextWindowCatalogCacheForTest();
          globalThis.fetch = originalFetch;
          if (originalApiKey === undefined) {
            delete process.env.ANTHROPIC_API_KEY;
          } else {
            process.env.ANTHROPIC_API_KEY = originalApiKey;
          }
          if (originalBaseUrl === undefined) {
            delete process.env.ANTHROPIC_BASE_URL;
          } else {
            process.env.ANTHROPIC_BASE_URL = originalBaseUrl;
          }
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("replaces the slash command catalog from commands_changed", () => {
    const harness = makeHarness();
    harness.query.setSupportedCommandsResult([
      { name: "review", description: "Review the current diff", argumentHint: "<target>" },
    ]);
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const configuredFiber = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "session.configured"),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: session.threadId, input: "hello", attachments: [] });
      harness.query.emit({
        type: "system",
        subtype: "commands_changed",
        commands: [{ name: "deploy", description: "Deploy the app", argumentHint: "" }],
        session_id: "sdk-session-commands",
        uuid: "commands-changed-1",
      } as unknown as SDKMessage);

      const configured = Array.from(yield* Fiber.join(configuredFiber));
      const last = configured.at(-1) as Extract<
        ProviderRuntimeEvent,
        { type: "session.configured" }
      >;
      assert.deepEqual(
        (
          (last.payload.config as Record<string, unknown>).slashCommands as ReadonlyArray<{
            name: string;
          }>
        ).map((command) => command.name),
        ["deploy"],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("omits slashCommands until supportedCommands has been loaded", () => {
    const harness = makeHarness();
    harness.query.setSupportedCommandsResult([
      {
        name: "review",
        description: "Review the current diff",
        argumentHint: "<target>",
      },
    ]);
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 4).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const configuredEvents = runtimeEvents.filter(
        (event): event is Extract<ProviderRuntimeEvent, { type: "session.configured" }> =>
          event.type === "session.configured",
      );

      assert.equal(configuredEvents.length, 2);
      assert.deepEqual(
        (configuredEvents[0]!.payload.config as Record<string, unknown>).slashCommands,
        undefined,
      );
      assert.deepEqual(
        (configuredEvents[1]!.payload.config as Record<string, unknown>).slashCommands,
        [
          {
            name: "review",
            description: "Review the current diff",
            argumentHint: "<target>",
          },
        ],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores unsupported max effort for Sonnet 4.6", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            effort: "max",
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores unsupported xhigh effort for Claude Opus 4.6", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            effort: "xhigh",
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores adaptive effort for Haiku 4.5", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-haiku-4-5",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            effort: "high",
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards Claude thinking toggle into SDK settings for Haiku 4.5", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-haiku-4-5",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            thinking: false,
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(withoutFlagPermissions(createInput?.options.settings), {
        cleanupPeriodDays: 3650,
        alwaysThinkingEnabled: false,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores Claude thinking toggle for non-Haiku models", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            thinking: false,
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(withoutFlagPermissions(createInput?.options.settings), {
        cleanupPeriodDays: 3650,
        showThinkingSummaries: true,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("no longer forwards the deprecated built-in Opus 4.8 Fast Mode", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-4-8",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            fastMode: true,
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(withoutFlagPermissions(createInput?.options.settings), {
        cleanupPeriodDays: 3650,
        showThinkingSummaries: true,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores claude fast mode for Claude Opus 4.7", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-4-7",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            fastMode: true,
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(withoutFlagPermissions(createInput?.options.settings), {
        cleanupPeriodDays: 3650,
        showThinkingSummaries: true,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores claude fast mode for Claude Opus 4.6", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            fastMode: true,
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(withoutFlagPermissions(createInput?.options.settings), {
        cleanupPeriodDays: 3650,
        showThinkingSummaries: true,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores claude fast mode for non-opus models", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            fastMode: true,
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(withoutFlagPermissions(createInput?.options.settings), {
        cleanupPeriodDays: 3650,
        showThinkingSummaries: true,
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("treats ultrathink as a prompt keyword instead of a session effort", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        runtimeMode: "full-access",
        modelOptions: {
          claudeAgent: {
            effort: "ultrathink",
          },
        },
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Investigate the edge cases",
        attachments: [],
        model: "claude-sonnet-4-6",
        modelOptions: {
          claudeAgent: {
            effort: "ultrathink",
          },
        },
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, undefined);
      const promptText = yield* Effect.promise(() => readFirstPromptText(createInput));
      assert.equal(
        promptText,
        [
          "<f5-runtime-context>",
          'Active model: "claude-sonnet-4-6"',
          "This host-reported value is authoritative for model identity.",
          "File edits: when you change workspace files, use Edit or Write rather than shell writes (sed -i, heredocs, inline scripts) so F5 can show reviewable diffs. Exceptions: codemods across many files, generated output, formatters or code generators, and /tmp scratch files.",
          "</f5-runtime-context>",
          "",
          "Ultrathink:",
          "Investigate the edge cases",
        ].join("\n"),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("omits the file-editing reminder while plan mode is active", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-5",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan the rename",
        interactionMode: "plan",
        attachments: [],
        model: "claude-opus-5",
      });

      const turnCompletedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-plan-reminder",
        uuid: "result-plan-reminder",
      } as unknown as SDKMessage);
      yield* Fiber.join(turnCompletedFiber);

      // No interactionMode: the SDK stays in plan mode from the previous turn.
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "refine the plan",
        attachments: [],
        model: "claude-opus-5",
      });

      const iterator = harness.getLastCreateQueryInput()?.prompt[Symbol.asyncIterator]();
      assert.ok(iterator);
      const promptTexts: Array<string | undefined> = [];
      for (let index = 0; index < 2; index += 1) {
        const next = yield* Effect.promise(() => iterator.next());
        const content = next.done ? undefined : next.value.message.content[0];
        promptTexts.push(
          content && typeof content !== "string" && content.type === "text"
            ? content.text
            : undefined,
        );
      }

      assert.equal(promptTexts.length, 2);
      for (const promptText of promptTexts) {
        assert.ok(promptText?.includes("<f5-runtime-context>"));
        assert.equal(promptText?.includes("File edits:"), false);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("omits the file-editing reminder for read-only workflow stages", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-5",
        interactionMode: "plan",
        workflowExecutionProfile: "unattended-readonly",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "review the plan",
        attachments: [],
        model: "claude-opus-5",
        workflowExecutionProfile: "unattended-readonly",
      });

      const promptText = yield* Effect.promise(() =>
        readFirstPromptText(harness.getLastCreateQueryInput()),
      );
      assert.ok(promptText?.includes("<f5-runtime-context>"));
      assert.equal(promptText?.includes("File edits:"), false);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps Claude slash commands at the start of the prompt", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-5",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "/compact",
        attachments: [],
        model: "claude-opus-5",
      });

      const promptText = yield* Effect.promise(() =>
        readFirstPromptText(harness.getLastCreateQueryInput()),
      );
      assert.equal(promptText, "/compact");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("supplies authorized PDF files as native document blocks", () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "claude-pdf-"));
    const harness = makeHarness({ cwd: "/tmp/project-claude-pdf", stateDir });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(stateDir, { recursive: true, force: true })),
      );
      const adapter = yield* ClaudeAdapter;
      const bytes = Buffer.from(
        "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF",
      );
      const file = path.join(stateDir, "scan.pdf");
      writeFileSync(file, bytes);
      const attachment = {
        type: "file" as const,
        id: "scan-12345678-1234-1234-1234-123456789abc",
        name: "scan.pdf",
        mimeType: "application/pdf",
        sizeBytes: bytes.length,
        localPath: file,
      };
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Read the scan",
        attachments: [],
        resolvedAttachments: [attachment],
      });
      const message = yield* Effect.promise(() =>
        readFirstPromptMessage(harness.getLastCreateQueryInput()),
      );
      assert.isDefined(message);
      assert.isTrue(JSON.stringify(message?.message.content).includes('"type":"document"'));
      assert.isTrue(JSON.stringify(message?.message.content).includes(bytes.toString("base64")));
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const prompt of ["What's in this image?", "/review Describe this image"]) {
    it.effect(`places images before the final text block: ${prompt}`, () => {
      const stateDir = mkdtempSync(path.join(os.tmpdir(), "claude-attachments-"));
      const harness = makeHarness({
        cwd: "/tmp/project-claude-attachments",
        stateDir,
      });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() =>
            rmSync(stateDir, {
              recursive: true,
              force: true,
            }),
          ),
        );

        const adapter = yield* ClaudeAdapter;

        const attachment = {
          type: "image" as const,
          id: "thread-claude-attachment-12345678-1234-1234-1234-123456789abc",
          name: "diagram.png",
          mimeType: "image/png",
          sizeBytes: 4,
        };
        const attachmentPath = path.join(
          stateDir,
          "attachments",
          attachmentRelativePath(attachment),
        );
        mkdirSync(path.dirname(attachmentPath), { recursive: true });
        writeFileSync(attachmentPath, Uint8Array.from([1, 2, 3, 4]));

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: prompt,
          attachments: [attachment],
        });

        const createInput = harness.getLastCreateQueryInput();
        const promptMessage = yield* Effect.promise(() => readFirstPromptMessage(createInput));
        assert.isDefined(promptMessage);
        assert.deepEqual(promptMessage?.message.content, [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "AQIDBA==",
            },
          },
          {
            type: "text",
            text: prompt,
          },
        ]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  it.effect("maps Claude stream/runtime messages to canonical provider runtime events", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-sonnet-4-5",
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-0",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "Hi",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-3",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-1",
            name: "Bash",
            input: {
              command: "ls",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-4",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-1",
        uuid: "assistant-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-1",
          content: [{ type: "text", text: "Hi" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-1",
        uuid: "result-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "item.started",
          "item.completed",
          "turn.completed",
        ],
      );

      const turnStarted = runtimeEvents[3];
      assert.equal(turnStarted?.type, "turn.started");
      if (turnStarted?.type === "turn.started") {
        assert.equal(String(turnStarted.turnId), String(turn.turnId));
      }

      const deltaEvent = runtimeEvents.find((event) => event.type === "content.delta");
      assert.equal(deltaEvent?.type, "content.delta");
      if (deltaEvent?.type === "content.delta") {
        assert.equal(deltaEvent.payload.delta, "Hi");
        assert.equal(String(deltaEvent.turnId), String(turn.turnId));
      }

      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "command_execution");
      }

      const assistantCompletedIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      const toolStartedIndex = runtimeEvents.findIndex((event) => event.type === "item.started");
      assert.equal(
        assistantCompletedIndex >= 0 &&
          toolStartedIndex >= 0 &&
          assistantCompletedIndex < toolStartedIndex,
        true,
      );

      const turnCompleted = runtimeEvents[runtimeEvents.length - 1];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "completed");
        const resumeCursor = turnCompleted.resumeCursor as {
          threadId?: string;
          resume?: string;
          resumeSessionAt?: string;
          turnCount?: number;
          approximateConversationChars?: number;
          compactionRecommendationEmitted?: boolean;
        };
        assert.equal(resumeCursor.threadId, session.threadId);
        assert.equal(resumeCursor.resume, "sdk-session-1");
        assert.equal(resumeCursor.resumeSessionAt, "assistant-1");
        assert.equal(resumeCursor.turnCount, 1);
        assert.equal((resumeCursor.approximateConversationChars ?? 0) > 0, true);
        assert.equal(resumeCursor.compactionRecommendationEmitted, false);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("maps Claude reasoning deltas, streamed tool inputs, and tool results", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 11).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-thinking",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "thinking_delta",
            thinking: "Let",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-grep-1",
            name: "Grep",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-input-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "input_json_delta",
            partial_json: '{"pattern":"foo","path":"src"}',
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-tool-streams",
        uuid: "user-tool-result",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-grep-1",
              content: "src/example.ts:1:foo",
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-tool-streams",
        uuid: "result-tool-streams",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.started",
          "item.updated",
          "item.updated",
          "item.completed",
          "turn.completed",
        ],
      );

      const reasoningDelta = runtimeEvents.find(
        (event) => event.type === "content.delta" && event.payload.streamKind === "reasoning_text",
      );
      assert.equal(reasoningDelta?.type, "content.delta");
      if (reasoningDelta?.type === "content.delta") {
        assert.equal(reasoningDelta.payload.delta, "Let");
        assert.equal(String(reasoningDelta.turnId), String(turn.turnId));
      }

      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "dynamic_tool_call");
      }

      const toolInputUpdated = runtimeEvents.find(
        (event) =>
          event.type === "item.updated" &&
          (event.payload.data as { input?: { pattern?: string; path?: string } } | undefined)?.input
            ?.pattern === "foo",
      );
      assert.equal(toolInputUpdated?.type, "item.updated");
      if (toolInputUpdated?.type === "item.updated") {
        assert.deepEqual(toolInputUpdated.payload.data, {
          toolName: "Grep",
          input: {
            pattern: "foo",
            path: "src",
          },
        });
      }

      const toolResultUpdated = runtimeEvents.find(
        (event) =>
          event.type === "item.updated" &&
          (event.payload.data as { result?: { tool_use_id?: string } } | undefined)?.result
            ?.tool_use_id === "tool-grep-1",
      );
      assert.equal(toolResultUpdated?.type, "item.updated");
      if (toolResultUpdated?.type === "item.updated") {
        assert.equal(
          (
            toolResultUpdated.payload.data as {
              result?: { content?: string };
            }
          ).result?.content,
          "src/example.ts:1:foo",
        );
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits reasoning lifecycle events for Claude thinking blocks", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const eventsFiber = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "think",
        attachments: [],
      });
      const emit = (message: Record<string, unknown>) =>
        harness.query.emit({
          uuid: crypto.randomUUID(),
          session_id: "sdk-session-thinking",
          ...message,
        } as unknown as SDKMessage);
      const stream = (event: Record<string, unknown>) =>
        emit({ type: "stream_event", parent_tool_use_id: null, event });

      // Session signals make the first result a segment boundary, not the end.
      emit({ type: "system", subtype: "session_state_changed", state: "running" });
      stream({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      stream({
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Plan" },
      });
      stream({ type: "content_block_stop", index: 0 });
      stream({
        type: "content_block_start",
        index: 1,
        content_block: { type: "redacted_thinking", data: "redacted-secret-blob" },
      });
      stream({ type: "content_block_stop", index: 1 });
      // A new message reuses index 0 and is still open at the segment boundary.
      stream({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      emit({ type: "result", subtype: "success", is_error: false, errors: [] });
      // Still open when the turn completes.
      stream({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      emit({ type: "system", subtype: "session_state_changed", state: "idle" });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      const id = (count: number) => `${turn.turnId}:thinking:${count}`;
      assert.deepEqual(
        events.flatMap((event) =>
          (event.type === "item.started" || event.type === "item.completed") &&
          event.payload.itemType === "reasoning"
            ? [`${event.type} ${event.itemId}`]
            : [],
        ),
        [
          `item.started ${id(1)}`,
          `item.completed ${id(1)}`,
          `item.started ${id(2)}`,
          `item.completed ${id(2)}`,
          `item.started ${id(3)}`,
          `item.completed ${id(3)}`,
          `item.started ${id(4)}`,
          `item.completed ${id(4)}`,
        ],
      );
      const thinkingDelta = events.find(
        (event) => event.type === "content.delta" && event.payload.streamKind === "reasoning_text",
      );
      assert.equal(thinkingDelta?.itemId, id(1));
      // Redacted thinking never becomes readable payload text.
      assert.equal(
        events.some((event) =>
          JSON.stringify(event.payload ?? {}).includes("redacted-secret-blob"),
        ),
        false,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("reports estimated thinking tokens when each thinking block closes", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const eventsFiber = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "think",
        attachments: [],
      });
      const emit = (message: Record<string, unknown>) =>
        harness.query.emit({
          uuid: crypto.randomUUID(),
          session_id: "sdk-session-thinking-tokens",
          ...message,
        } as unknown as SDKMessage);
      const stream = (event: Record<string, unknown>) =>
        emit({ type: "stream_event", parent_tool_use_id: null, event });
      const estimate = (tokens: number) =>
        emit({ type: "system", subtype: "thinking_tokens", estimated_tokens: tokens });

      stream({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      estimate(300);
      estimate(700);
      stream({ type: "content_block_stop", index: 0 });
      stream({
        type: "content_block_start",
        index: 1,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      // The estimate restarts for a new block, even when its first frame
      // is above the previous block's final estimate.
      estimate(900);
      estimate(1_000);
      stream({ type: "content_block_stop", index: 1 });
      // A late frame for the closed block is reported when the turn ends.
      estimate(1_150);
      emit({ type: "result", subtype: "success", is_error: false, errors: [] });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      const reports = events.flatMap((event) =>
        event.type === "turn.reasoning-tokens.reported"
          ? [{ itemId: event.itemId, turnId: String(event.turnId), ...event.payload }]
          : [],
      );
      const turnId = String(turn.turnId);
      assert.deepEqual(reports, [
        { itemId: `${turnId}:thinking:1`, turnId, tokens: 700, estimated: true },
        { itemId: `${turnId}:thinking:2`, turnId, tokens: 1_000, estimated: true },
        { itemId: undefined, turnId, tokens: 150, estimated: true },
      ]);
      const completedIndex = events.findIndex((event) => event.type === "turn.completed");
      const lastReportIndex = events.findLastIndex(
        (event) => event.type === "turn.reasoning-tokens.reported",
      );
      assert.isTrue(lastReportIndex < completedIndex);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("closes a stale thinking block and ignores thinking after an interrupt", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const lifecycle = (events: Iterable<ProviderRuntimeEvent>) =>
        Array.from(events).flatMap((event) =>
          event.type === "item.started" || event.type === "item.completed"
            ? [`${event.type} ${event.payload.itemType}`]
            : [],
        );
      const firstPhase = yield* adapter.streamEvents.pipe(
        Stream.takeUntil(
          (event) =>
            event.type === "item.completed" && event.payload.itemType === "assistant_message",
        ),
        Stream.runCollect,
        Effect.forkChild,
      );
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "think",
        attachments: [],
      });
      const stream = (event: Record<string, unknown>) =>
        harness.query.emit({
          uuid: crypto.randomUUID(),
          session_id: "sdk-session-thinking-stale",
          type: "stream_event",
          parent_tool_use_id: null,
          event,
        } as unknown as SDKMessage);

      // The thinking block's stop never arrives before a text block reuses index 0.
      stream({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      stream({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "\nAnswer \t" },
      });
      stream({ type: "content_block_stop", index: 0 });
      // The text block's own stop still completes the text block.
      const firstEvents = Array.from(yield* Fiber.join(firstPhase));
      const completed = firstEvents.find(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      assert.deepEqual(completed?.type === "item.completed" ? completed.payload.data : undefined, {
        text: "\nAnswer \t",
      });
      assert.deepEqual(lifecycle(firstEvents), [
        "item.started reasoning",
        "item.completed reasoning",
        "item.completed assistant_message",
      ]);

      // After an interrupt request, new thinking blocks are not announced.
      const secondPhase = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.interruptTurn(session.threadId, turn.turnId);
      stream({
        type: "content_block_start",
        index: 1,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-thinking-stale",
        uuid: "result-thinking-stale",
      } as unknown as SDKMessage);
      assert.deepEqual(lifecycle(yield* Fiber.join(secondPhase)), []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("requests thinking summaries unless a typed display omits them", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const summaries = () =>
        (
          harness.getLastCreateQueryInput()?.options.settings as
            | { showThinkingSummaries?: boolean }
            | undefined
        )?.showThinkingSummaries;

      // No requested model: the install default still gets overridden.
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      assert.equal(summaries(), true);
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "switch",
        model: "claude-opus-4-6",
        attachments: [],
      });
      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-4-6"]);
      assert.equal(
        harness.query.applyFlagSettingsCalls.some((settings) =>
          Object.hasOwn(settings, "showThinkingSummaries"),
        ),
        false,
      );
      assert.equal(summaries(), true);
      yield* adapter.stopSession(session.threadId);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-5",
        providerOptions: { claudeAgent: { thinking: { type: "adaptive", display: "omitted" } } },
        runtimeMode: "full-access",
      });
      assert.equal(summaries(), false);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it("accumulates Claude thinking estimates from deltas, falling back to the running total", () => {
    // The SDK's per-frame delta wins, even across blocks whose totals are equal.
    let account = accumulateClaudeThinkingTokens(undefined, 200, 200);
    account = accumulateClaudeThinkingTokens({ ...account, lastEstimate: 0 }, 200, 200);
    assert.equal(account.pending, 400);
    // Without a delta the running total is diffed; a block reset makes an
    // equal or higher first estimate count in full.
    let fallback = accumulateClaudeThinkingTokens(undefined, 300);
    fallback = accumulateClaudeThinkingTokens({ ...fallback, lastEstimate: 0 }, 300);
    assert.equal(fallback.pending, 600);
    // A drop without a reset is still read as a new block.
    assert.equal(accumulateClaudeThinkingTokens(fallback, 50).pending, 650);
  });

  it("derives showThinkingSummaries from the typed thinking display", () => {
    assert.equal(claudeShowThinkingSummaries(undefined), true);
    assert.equal(claudeShowThinkingSummaries({ type: "adaptive" }), true);
    assert.equal(claudeShowThinkingSummaries({ type: "disabled" }), undefined);
    assert.equal(claudeShowThinkingSummaries({ type: "adaptive", display: "summarized" }), true);
    assert.equal(claudeShowThinkingSummaries({ type: "enabled", display: "omitted" }), false);
    // The user's own Claude setting applies untouched...
    assert.equal(claudeShowThinkingSummaries(undefined, false), undefined);
    assert.equal(claudeShowThinkingSummaries({ type: "adaptive" }, true), undefined);
    // ...but a typed display in F5 still wins.
    assert.equal(
      claudeShowThinkingSummaries({ type: "adaptive", display: "summarized" }, false),
      true,
    );
  });

  it.effect("classifies Claude Task tool invocations as collaboration agent work", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate this",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-task",
        uuid: "stream-task-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-task-1",
            name: "Task",
            input: {
              description: "Review the database layer",
              prompt: "Audit the SQL changes",
              subagent_type: "code-reviewer",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-task",
        uuid: "assistant-task-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-task-1",
          content: [{ type: "text", text: "Delegated" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-task",
        uuid: "result-task-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "collab_agent_tool_call");
        assert.equal(toolStarted.payload.title, "Code Reviewer agent");
        assert.deepEqual(toolStarted.payload.data, {
          toolName: "Task",
          input: {
            description: "Review the database layer",
            prompt: "Audit the SQL changes",
            subagent_type: "code-reviewer",
          },
          subagentType: "code-reviewer",
          subagentDescription: "Review the database layer",
          subagentPrompt: "Audit the SQL changes",
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("includes subagent results in completed lifecycle payloads", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = Effect.runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate this",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-task-result",
        uuid: "stream-task-result-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-task-result-1",
            name: "Task",
            input: {
              description: "Review the migration",
              prompt: "Check locking risks and report back.",
              subagent_type: "code-reviewer",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-task-result",
        uuid: "user-task-result-1",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-task-result-1",
              content: "Found one lock-escalation risk in the backfill.",
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-task-result",
        uuid: "result-task-result-1",
      } as unknown as SDKMessage);

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.sync(() => {
        runtimeEventsFiber.interruptUnsafe();
      });
      const completed = runtimeEvents.find(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "collab_agent_tool_call",
      );

      assert.equal(completed?.type, "item.completed");
      if (completed?.type === "item.completed") {
        assert.deepEqual(completed.payload.data, {
          toolName: "Task",
          input: {
            description: "Review the migration",
            prompt: "Check locking risks and report back.",
            subagent_type: "code-reviewer",
          },
          result: {
            type: "tool_result",
            tool_use_id: "tool-task-result-1",
            content: "Found one lock-escalation risk in the backfill.",
          },
          subagentType: "code-reviewer",
          subagentDescription: "Review the migration",
          subagentPrompt: "Check locking risks and report back.",
          subagentResult: "Found one lock-escalation risk in the backfill.",
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("classifies TodoWrite as a dynamic tool call instead of a file change", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "track progress",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todowrite",
        uuid: "stream-todowrite-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-todo-1",
            name: "TodoWrite",
            input: {
              todos: [
                {
                  content: "Run tests",
                  activeForm: "Running tests",
                  status: "in_progress",
                },
              ],
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-todowrite",
        uuid: "result-todowrite",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "dynamic_tool_call");
        assert.equal(toolStarted.payload.detail, "TodoWrite: 1 task");
        assert.equal(
          (toolStarted.payload.data as { toolName?: string } | undefined)?.toolName,
          "TodoWrite",
        );
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("attaches a typed completion envelope to native Task tool results", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const completedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "item.completed" || event.type === "item.updated",
      ).pipe(
        Stream.takeUntil(
          (event) => event.type === "item.completed" && event.itemId === "tool-task-update-1",
        ),
        Stream.runCollect,
        Effect.forkChild,
      );
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: session.threadId, input: "plan", attachments: [] });

      const toolUse = (index: number, id: string, name: string, input: unknown) =>
        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-tasks",
          uuid: `stream-${id}`,
          parent_tool_use_id: null,
          event: {
            type: "content_block_start",
            index,
            content_block: { type: "tool_use", id, name, input },
          },
        } as unknown as SDKMessage);
      const toolResult = (id: string, structured: unknown) =>
        harness.query.emit({
          type: "user",
          session_id: "sdk-session-tasks",
          uuid: `user-${id}`,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
          },
          tool_use_result: structured,
        } as unknown as SDKMessage);

      // Child stream events never start parent tool items.
      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tasks",
        uuid: "stream-child-task",
        parent_tool_use_id: "agent-tool",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "child-task-create",
            name: "TaskCreate",
            input: { subject: "Child work" },
          },
        },
      } as unknown as SDKMessage);
      toolUse(0, "tool-task-create-1", "TaskCreate", {
        subject: "Run tests",
        description: "Run the suite",
        activeForm: "Running tests",
      });
      toolResult("tool-task-create-1", { task: { id: "1", subject: "Run tests" } });
      toolUse(1, "tool-task-update-1", "TaskUpdate", { taskId: "9", status: "completed" });
      toolResult("tool-task-update-1", {
        success: false,
        taskId: "9",
        updatedFields: [],
        error: "Task not found",
      });

      const events = Array.from(yield* Fiber.join(completedFiber));
      const completions = events.filter(
        (event): event is Extract<ProviderRuntimeEvent, { type: "item.completed" }> =>
          event.type === "item.completed",
      );
      assert.equal(
        events.some((event) => event.itemId === "child-task-create"),
        false,
      );
      const created = completions.find((event) => event.itemId === "tool-task-create-1");
      assert.equal(created?.payload.itemType, "dynamic_tool_call");
      assert.equal(created?.payload.status, "completed");
      assert.deepEqual(created?.payload.completion, {
        version: 1,
        nativeCallId: "tool-task-create-1",
        nativeSessionId: "sdk-session-tasks",
        toolName: "TaskCreate",
        input: { subject: "Run tests", description: "Run the suite", activeForm: "Running tests" },
        structuredOutput: { task: { id: "1", subject: "Run tests" } },
        transportError: false,
        semanticSuccess: true,
      });
      const updated = completions.find((event) => event.itemId === "tool-task-update-1");
      // Semantic failure without is_error is still a failed call.
      assert.equal(updated?.payload.status, "failed");
      assert.equal(updated?.payload.completion?.transportError, false);
      assert.equal(updated?.payload.completion?.semanticSuccess, false);
      assert.equal(updated?.payload.completion?.semanticError, "Task not found");
      // The envelope is attached once, never to updates.
      for (const event of events) {
        if (event.type === "item.updated") {
          assert.equal("completion" in event.payload, false);
        }
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("feeds subagent TaskCreate and TaskUpdate results to the parent task list", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const eventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "item.started" || event.type === "item.completed",
      ).pipe(
        Stream.takeUntil(
          (event) => event.type === "item.completed" && event.itemId === "child-update-error",
        ),
        Stream.runCollect,
        Effect.forkChild,
      );
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: session.threadId, input: "delegate", attachments: [] });

      const childToolUse = (id: string, name: string, input: unknown) =>
        harness.query.emit({
          type: "assistant",
          session_id: "sdk-session-tasks",
          uuid: `assistant-${id}`,
          parent_tool_use_id: "agent-tool",
          message: {
            id: `message-${id}`,
            role: "assistant",
            content: [{ type: "tool_use", id, name, input }],
          },
        } as unknown as SDKMessage);
      // Older releases sent only text for a child tool result.
      const childToolResult = (id: string, text: string, isError = false, structured?: unknown) =>
        harness.query.emit({
          type: "user",
          session_id: "sdk-session-tasks",
          uuid: `user-${id}`,
          parent_tool_use_id: "agent-tool",
          ...(structured ? { tool_use_result: structured } : {}),
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }],
          },
        } as unknown as SDKMessage);

      childToolUse("child-list", "TaskList", {});
      childToolResult("child-list", "#1 [pending] Child work");
      childToolUse("child-create", "TaskCreate", { subject: "Child work" });
      childToolResult("child-create", "Task #1 created successfully: Child work");
      childToolUse("child-update", "TaskUpdate", { taskId: "1", status: "completed" });
      childToolResult("child-update", "Updated task #1 status", false, {
        success: true,
        taskId: "1",
        openBlockers: ["2", "3"],
      });
      for (const id of ["child-update-parallel-a", "child-update-parallel-b"]) {
        childToolUse(id, "TaskUpdate", { taskId: "1", status: "completed" });
      }
      harness.query.emit({
        type: "user",
        session_id: "sdk-session-tasks",
        uuid: "user-parallel-updates",
        parent_tool_use_id: "agent-tool",
        tool_use_result: { success: true, taskId: "1", openBlockers: ["2", "3"] },
        message: {
          role: "user",
          content: ["child-update-parallel-a", "child-update-parallel-b"].map((id) => ({
            type: "tool_result",
            tool_use_id: id,
            content: "Updated task #1 status",
          })),
        },
      } as unknown as SDKMessage);
      childToolUse("child-update-missing", "TaskUpdate", { taskId: "9", status: "completed" });
      childToolResult("child-update-missing", "Task #9 not found");
      // A cancelled call never ran, even when its text reads like a success.
      childToolUse("child-update-cancelled", "TaskUpdate", { taskId: "1", status: "pending" });
      harness.query.emit({
        type: "user",
        session_id: "sdk-session-tasks",
        uuid: "user-child-update-cancelled",
        parent_tool_use_id: "agent-tool",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "child-update-cancelled",
              content: "Updated task #1 status",
            },
          ],
        },
        tool_result_meta: [{ id: "child-update-cancelled", non_execution_kind: "cancelled" }],
      } as unknown as SDKMessage);
      childToolUse("child-update-error", "TaskUpdate", { taskId: "1", status: "pending" });
      childToolResult("child-update-error", "<tool_use_error>Denied</tool_use_error>", true);

      const events = Array.from(yield* Fiber.join(eventsFiber));
      // Child reads stay with the child.
      assert.equal(
        events.some((event) => event.itemId === "child-list"),
        false,
      );
      const started = events.filter((event) => event.type === "item.started");
      assert.deepEqual(
        started.map((event) => String(event.itemId)),
        [
          "child-create",
          "child-update",
          "child-update-parallel-a",
          "child-update-parallel-b",
          "child-update-missing",
          "child-update-cancelled",
          "child-update-error",
        ],
      );
      const completedItem = (itemId: string) =>
        events.find(
          (candidate): candidate is Extract<ProviderRuntimeEvent, { type: "item.completed" }> =>
            candidate.type === "item.completed" && candidate.itemId === itemId,
        )?.payload;
      const completion = (itemId: string) => completedItem(itemId)?.completion;
      assert.deepEqual(completion("child-create"), {
        version: 1,
        nativeCallId: "child-create",
        nativeSessionId: "sdk-session-tasks",
        toolName: "TaskCreate",
        input: { subject: "Child work" },
        structuredOutput: { task: { id: "1", subject: "Child work" } },
        transportError: false,
        semanticSuccess: true,
      });
      assert.equal(completion("child-update")?.semanticSuccess, true);
      assert.deepEqual(completion("child-update")?.input, { taskId: "1", status: "completed" });
      assert.include(completedItem("child-update")?.detail ?? "", "2 unfinished prerequisites");
      for (const id of ["child-update-parallel-a", "child-update-parallel-b"]) {
        assert.equal(completion(id)?.semanticSuccess, true);
        assert.notInclude(completedItem(id)?.detail ?? "", "unfinished prerequisites");
      }
      // Failed calls changed nothing.
      assert.equal(completion("child-update-missing")?.semanticSuccess, false);
      assert.equal(completion("child-update-missing")?.semanticError, "Task #9 not found");
      assert.equal(completion("child-update-cancelled")?.semanticSuccess, false);
      assert.equal(completion("child-update-cancelled")?.transportError, false);
      assert.match(completion("child-update-cancelled")?.semanticError ?? "", /cancelled/);
      assert.equal(completion("child-update-error")?.semanticSuccess, false);
      assert.equal(completion("child-update-error")?.transportError, true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("closes foreground subagent Task calls at turn end and keeps background ones", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const eventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "item.started" || event.type === "item.completed",
      ).pipe(
        Stream.takeUntil(
          (event) => event.type === "item.completed" && event.itemId === "bg-late-create",
        ),
        Stream.runCollect,
        Effect.forkChild,
      );
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate",
        attachments: [],
      });

      const childToolUse = (parent: string, id: string) =>
        harness.query.emit({
          type: "assistant",
          session_id: BACKGROUND_SESSION_ID,
          uuid: `assistant-${id}`,
          parent_tool_use_id: parent,
          message: {
            id: `message-${id}`,
            role: "assistant",
            content: [{ type: "tool_use", id, name: "TaskCreate", input: { subject: id } }],
          },
        } as unknown as SDKMessage);
      const childToolResult = (parent: string, id: string) =>
        harness.query.emit({
          type: "user",
          session_id: BACKGROUND_SESSION_ID,
          uuid: `user-${id}`,
          parent_tool_use_id: parent,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                content: `Task #7 created successfully: ${id}`,
              },
            ],
          },
        } as unknown as SDKMessage);

      emitClaudeTaskStarted(harness.query, { taskId: "bg-task", toolUseId: "bg-agent" });
      emitClaudeTaskUpdated(harness.query, {
        taskId: "bg-task",
        patch: { is_backgrounded: true },
      });
      childToolUse("fg-agent", "fg-create");
      childToolUse("bg-agent", "bg-create");
      emitClaudeSuccessResult(harness.query);
      // After the turn ended, the background subagent keeps working.
      childToolResult("bg-agent", "bg-create");
      childToolUse("bg-agent", "bg-late-create");
      childToolResult("bg-agent", "bg-late-create");

      const events = Array.from(yield* Fiber.join(eventsFiber));
      const completed = (itemId: string) =>
        events.find(
          (event): event is Extract<ProviderRuntimeEvent, { type: "item.completed" }> =>
            event.type === "item.completed" && event.itemId === itemId,
        );
      // The foreground subagent's call is closed without a result.
      assert.equal(completed("fg-create")?.payload.status, "failed");
      assert.equal(completed("fg-create")?.payload.completion, undefined);
      // The background subagent's calls still complete, attributed to the launch turn.
      assert.equal(completed("bg-create")?.payload.completion?.semanticSuccess, true);
      assert.equal(completed("bg-create")?.turnId, turn.turnId);
      const lateStarted = events.find(
        (event) => event.type === "item.started" && event.itemId === "bg-late-create",
      );
      assert.equal(lateStarted?.turnId, turn.turnId);
      assert.equal(completed("bg-late-create")?.turnId, turn.turnId);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits TodoWrite task input updates while Claude streams tool JSON", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "track progress",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todowrite-stream",
        uuid: "stream-todowrite-json-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-todo-stream-1",
            name: "TodoWrite",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todowrite-stream",
        uuid: "stream-todowrite-json-delta",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "input_json_delta",
            partial_json:
              '{"todos":[{"content":"Run tests","activeForm":"Running tests","status":"in_progress"}]}',
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-todowrite-stream",
        uuid: "result-todowrite-stream",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const todoUpdated = runtimeEvents.find(
        (event) =>
          event.type === "item.updated" &&
          (event.payload.data as { toolName?: string } | undefined)?.toolName === "TodoWrite",
      );
      assert.equal(todoUpdated?.type, "item.updated");
      if (todoUpdated?.type === "item.updated") {
        assert.deepEqual(todoUpdated.payload.data, {
          toolName: "TodoWrite",
          input: {
            todos: [
              {
                content: "Run tests",
                activeForm: "Running tests",
                status: "in_progress",
              },
            ],
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits file-read requestKind and bare file path detail for Claude Read", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "read the file",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-read",
        uuid: "stream-read-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-read-1",
            name: "Read",
            input: {
              file_path: "apps/server/package.json",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-read",
        uuid: "result-read",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "dynamic_tool_call");
        assert.equal(toolStarted.payload.requestKind, "file-read");
        assert.equal(toolStarted.payload.detail, "apps/server/package.json");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("classifies Claude Read of an image as image_view, including streamed input", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.takeUntil(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runCollect, Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "look at the screenshots",
        attachments: [],
      });

      const emitStream = (uuid: string, event: Record<string, unknown>) =>
        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-image-read",
          uuid,
          parent_tool_use_id: null,
          event,
        } as unknown as SDKMessage);

      emitStream("image-read-start", {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "tool-image-read-1",
          name: "Read",
          input: { file_path: "/repo/docs/Screenshot.PNG" },
        },
      });
      emitStream("image-read-streamed-start", {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "tool-image-read-2", name: "Read", input: {} },
      });
      emitStream("image-read-streamed-delta", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"file_path":"/repo/out/chart.webp"}' },
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-image-read",
        uuid: "result-image-read",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const started = runtimeEvents.find(
        (event) => event.type === "item.started" && event.itemId === "tool-image-read-1",
      );
      assert.equal(started?.type === "item.started" && started.payload.itemType, "image_view");
      assert.equal(
        started?.type === "item.started" && started.payload.detail,
        "/repo/docs/Screenshot.PNG",
      );

      const streamedStart = runtimeEvents.find(
        (event) => event.type === "item.started" && event.itemId === "tool-image-read-2",
      );
      assert.equal(
        streamedStart?.type === "item.started" && streamedStart.payload.itemType,
        "dynamic_tool_call",
      );
      const streamedUpdate = runtimeEvents.find(
        (event) => event.type === "item.updated" && event.itemId === "tool-image-read-2",
      );
      assert.equal(
        streamedUpdate?.type === "item.updated" && streamedUpdate.payload.itemType,
        "image_view",
      );
      assert.deepEqual(streamedUpdate?.type === "item.updated" && streamedUpdate.payload.data, {
        toolName: "Read",
        input: { file_path: "/repo/out/chart.webp" },
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "emits file-change requestKind and bare file path detail for Claude Edit/Write/MultiEdit/NotebookEdit",
    () => {
      const cases: ReadonlyArray<{
        readonly name: string;
        readonly input: Record<string, unknown>;
        readonly expectedDetail: string;
      }> = [
        {
          name: "Edit",
          input: {
            file_path: "apps/server/README.md",
            replace_all: false,
          },
          expectedDetail: "apps/server/README.md",
        },
        {
          name: "Write",
          input: {
            file_path: "apps/server/notes.txt",
            content: "hi",
          },
          expectedDetail: "apps/server/notes.txt",
        },
        {
          name: "MultiEdit",
          input: {
            file_path: "apps/server/a.ts",
            edits: [],
          },
          expectedDetail: "apps/server/a.ts",
        },
        {
          name: "NotebookEdit",
          input: {
            notebook_path: "/tmp/notebook.ipynb",
            new_source: "print('hi')",
          },
          expectedDetail: "/tmp/notebook.ipynb",
        },
      ];

      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 5 + cases.length).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "edit the files",
          attachments: [],
        });

        for (let i = 0; i < cases.length; i++) {
          const c = cases[i]!;
          harness.query.emit({
            type: "stream_event",
            session_id: "sdk-session-filechange",
            uuid: `stream-${c.name}-start`,
            parent_tool_use_id: null,
            event: {
              type: "content_block_start",
              index: i,
              content_block: {
                type: "tool_use",
                id: `tool-${c.name}-1`,
                name: c.name,
                input: c.input,
              },
            },
          } as unknown as SDKMessage);
        }

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-filechange",
          uuid: "result-filechange",
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        const started = runtimeEvents.filter((event) => event.type === "item.started");
        assert.equal(started.length, cases.length);
        for (let i = 0; i < cases.length; i++) {
          const c = cases[i]!;
          const ev = started[i]!;
          if (ev.type === "item.started") {
            assert.equal(ev.payload.itemType, "file_change");
            assert.equal(ev.payload.requestKind, "file-change");
            assert.equal(ev.payload.detail, c.expectedDetail);
          }
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("emits turn.diff.updated after a Claude file-change completes", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "write the file",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-filechange-diff",
        uuid: "stream-write-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-write-1",
            name: "Write",
            input: {
              file_path: "apps/server/notes.txt",
              content: "hello\n",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-filechange-diff",
        uuid: "user-write-result",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-write-1",
              content: "Wrote apps/server/notes.txt",
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-filechange-diff",
        uuid: "result-filechange-diff",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "item.started",
          "item.updated",
          "content.delta",
          "item.completed",
          "turn.diff.updated",
        ],
      );

      const turnStarted = runtimeEvents.find((event) => event.type === "turn.started");
      const diffUpdated = runtimeEvents.find((event) => event.type === "turn.diff.updated");
      assert.equal(turnStarted?.type, "turn.started");
      assert.equal(diffUpdated?.type, "turn.diff.updated");
      if (turnStarted?.type === "turn.started" && diffUpdated?.type === "turn.diff.updated") {
        assert.equal(diffUpdated.turnId, turnStarted.turnId);
        assert.equal(diffUpdated.payload.unifiedDiff, "");
      }

      // The tool result's item.updated and item.completed are emitted back to
      // back; under the frozen test clock they must still get strictly
      // increasing timestamps so their activities never tie on createdAt.
      const toolResultEvents = [
        ...runtimeEvents.filter(
          (event) =>
            (event.type === "item.updated" || event.type === "item.completed") &&
            event.itemId === "tool-write-1",
        ),
        ...runtimeEvents.filter((event) => event.type === "turn.diff.updated"),
      ];
      assert.deepEqual(
        toolResultEvents.map((event) => event.type),
        ["item.updated", "item.completed", "turn.diff.updated"],
      );
      const toolResultTimestamps = toolResultEvents.map((event) => event.createdAt);
      assert.deepEqual(
        [...toolResultTimestamps].toSorted(),
        toolResultTimestamps,
        "tool-result events must be stamped in emission order",
      );
      assert.equal(new Set(toolResultTimestamps).size, toolResultTimestamps.length);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits command requestKind and preserves Bash detail shape", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "run ls",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-bash",
        uuid: "stream-bash-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-bash-1",
            name: "Bash",
            input: {
              command: "ls",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-bash",
        uuid: "result-bash",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "command_execution");
        assert.equal(toolStarted.payload.requestKind, "command");
        assert.equal(toolStarted.payload.detail, "Bash: ls");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not emit requestKind for Grep/Glob/WebSearch/TodoWrite/MCP tool calls", () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly blockType?: "tool_use" | "mcp_tool_use" | "server_tool_use";
      readonly input: Record<string, unknown>;
      readonly expectedDetailContains: string;
    }> = [
      {
        name: "Grep",
        input: { pattern: "foo", path: "src" },
        expectedDetailContains: "Grep",
      },
      {
        name: "Glob",
        input: { pattern: "**/*.ts" },
        expectedDetailContains: "Glob",
      },
      {
        name: "WebSearch",
        blockType: "server_tool_use",
        input: { query: "hello world" },
        expectedDetailContains: "WebSearch",
      },
      {
        name: "TodoWrite",
        input: {
          todos: [{ content: "x", activeForm: "Xing", status: "pending" }],
        },
        expectedDetailContains: "TodoWrite",
      },
      {
        name: "mcp__filesystem__read_text_file",
        blockType: "mcp_tool_use",
        input: { path: "/repo/README.md" },
        expectedDetailContains: "mcp__filesystem__read_text_file",
      },
    ];

    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 5 + cases.length).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "run things",
        attachments: [],
      });

      for (let i = 0; i < cases.length; i++) {
        const c = cases[i]!;
        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-nokind",
          uuid: `stream-${c.name}-start`,
          parent_tool_use_id: null,
          event: {
            type: "content_block_start",
            index: i,
            content_block: {
              type: c.blockType ?? "tool_use",
              id: `tool-${c.name}-1`,
              name: c.name,
              input: c.input,
            },
          },
        } as unknown as SDKMessage);
      }

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-nokind",
        uuid: "result-nokind",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const started = runtimeEvents.filter((event) => event.type === "item.started");
      assert.equal(started.length, cases.length);
      for (let i = 0; i < cases.length; i++) {
        const c = cases[i]!;
        const ev = started[i]!;
        if (ev.type === "item.started") {
          assert.equal(ev.payload.requestKind, undefined);
          assert.equal(
            typeof ev.payload.detail === "string" &&
              ev.payload.detail.includes(c.expectedDetailContains),
            true,
          );
        }
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("preserves filesystem MCP calls as MCP tool calls", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "list available MCP servers",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-mcp-filesystem",
        uuid: "stream-mcp-filesystem-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "mcp_tool_use",
            id: "tool-mcp-filesystem-1",
            name: "mcp__filesystem__list_allowed_directories",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-mcp-filesystem",
        uuid: "result-mcp-filesystem",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "mcp_tool_call");
        assert.equal(toolStarted.payload.title, "MCP tool call");
        assert.equal(toolStarted.payload.detail, "mcp__filesystem__list_allowed_directories: {}");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const state of ["completed", "failed", "interrupted"] as const)
    it.effect(`keeps an aborted partial reply independent of a ${state} result`, () => {
      const h = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        const events = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work", attachments: [] });
        h.query.emit({
          type: "assistant",
          uuid: "partial",
          parent_tool_use_id: null,
          session_id: BACKGROUND_SESSION_ID,
          aborted: true,
          message: {
            id: "partial",
            role: "assistant",
            content: [{ type: "text", text: "Partial reply" }],
          },
        } as unknown as SDKMessage);
        if (state === "completed") emitClaudeSuccessResult(h.query);
        else
          h.query.emit({
            type: "result",
            subtype: "error_during_execution",
            session_id: BACKGROUND_SESSION_ID,
            uuid: "terminal",
            is_error: state === "failed",
            errors:
              state === "failed"
                ? ["[auto_mode_unchecked] no verdict", "API connection failed"]
                : ["Error: Request was aborted."],
            ...(state === "failed"
              ? {
                  terminal_reason: "api_error",
                  permission_denials: [{ auto_mode_unchecked: "no_verdict" }],
                }
              : {}),
          } as unknown as SDKMessage);
        const received = Array.from(yield* Fiber.join(events));
        const last = received.at(-1);
        assert.equal(last?.type === "turn.completed" && last.payload.state, state);
        if (state === "failed" && last?.type === "turn.completed") {
          assert.match(last.payload.errorMessage ?? "", /API connection failed/);
          assert.equal(
            received.filter(
              (e) =>
                e.type === "runtime.warning" &&
                e.payload.message.includes("Auto mode could not check 1 action"),
            ).length,
            1,
          );
        }
        assert.equal(
          received.filter(
            (e) => e.type === "item.completed" && e.payload.title === "Interrupted reply",
          ).length,
          1,
        );
        assert.equal(
          received.filter((e) => e.type === "content.delta" && e.payload.delta === "Partial reply")
            .length,
          1,
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(h.layer),
      );
    });

  it.effect(
    "keeps task progress links and closes unfinished resumed tasks with their metadata",
    () => {
      const h = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        const events = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "task.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "inspect", attachments: [] });
        for (const task_id of [undefined, "old"])
          h.query.emit({
            type: "tool_progress",
            tool_use_id: "tool",
            tool_name: "Bash",
            elapsed_time_seconds: 1,
            description: "Reading output",
            task_id,
            uuid: crypto.randomUUID(),
            session_id: BACKGROUND_SESSION_ID,
          } as unknown as SDKMessage);
        h.query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: "old",
          task_type: "local_bash",
          duration_ms: 4200.3,
          output_file: " task.txt ",
          reason: "unfinished_at_resume",
          status: "failed",
          uuid: crypto.randomUUID(),
          session_id: BACKGROUND_SESSION_ID,
        } as unknown as SDKMessage);
        const received = Array.from(yield* Fiber.join(events));
        assert.deepEqual(
          received.flatMap((event) =>
            event.type === "tool.progress" ? [event.payload.summary] : [],
          ),
          ["Reading output", "task:old"],
        );
        const last = received.at(-1);
        assert.equal(last?.type, "task.completed");
        if (last?.type === "task.completed")
          assert.deepInclude(last.payload, {
            durationMs: 4200,
            taskType: "local_bash",
            reason: "unfinished_at_resume",
            outputFile: "task.txt",
            status: "stopped",
            summary: "Stopped (previous session ended)",
          });
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(h.layer),
      );
    },
  );

  it.effect("treats user-aborted Claude results as interrupted without a runtime error", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: false,
        errors: ["Error: Request was aborted."],
        stop_reason: "tool_use",
        session_id: "sdk-session-abort",
        uuid: "result-abort",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "turn.completed",
        ],
      );

      const turnCompleted = runtimeEvents[runtimeEvents.length - 1];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "interrupted");
        assert.equal(turnCompleted.payload.errorMessage, "Error: Request was aborted.");
        assert.equal(turnCompleted.payload.stopReason, "tool_use");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const windowStatus of ["allowed", "rejected", "absent", "assistant", "http"] as const) {
    it.effect(
      "classifies Claude blocking_limit with " + windowStatus + " rate-limit evidence",
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          });
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Continue.", attachments: [] });
          if (windowStatus === "allowed" || windowStatus === "rejected")
            harness.query.emit({
              type: "rate_limit_event",
              rate_limit_info: {
                status: windowStatus,
                rateLimitType: "five_hour",
                resetsAt: 1790607600,
              },
              uuid: "context-window-limit",
              session_id: "context-window",
            } as unknown as SDKMessage);
          if (windowStatus === "assistant")
            harness.query.emit({
              type: "assistant",
              error: "rate_limit",
              uuid: "context-rate-error",
              session_id: "context-window",
              parent_tool_use_id: null,
              message: { id: "context-rate-error", role: "assistant", content: [], usage: {} },
            } as unknown as SDKMessage);
          harness.query.emit({
            type: "result",
            subtype: "success",
            is_error: windowStatus !== "absent",
            terminal_reason: "blocking_limit",
            ...(windowStatus === "http" ? { api_error_status: 429 } : {}),
            result: "Prompt is too long",
            session_id: "context-window",
            uuid: "context-window-result",
            usage: {},
            modelUsage: {},
          } as unknown as SDKMessage);
          const completed = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "turn.completed"),
            Stream.runHead,
          );
          assert.equal(completed._tag, "Some");
          if (completed._tag !== "Some" || completed.value.type !== "turn.completed") return;
          assert.equal(completed.value.payload.state, "failed");
          if (
            windowStatus === "rejected" ||
            windowStatus === "assistant" ||
            windowStatus === "http"
          ) {
            assert.equal(completed.value.payload.usageLimit?.evidence, "typed");
            assert.match(completed.value.payload.errorMessage ?? "", /usage limit reached/);
          } else {
            assert.equal(completed.value.payload.usageLimit, undefined);
            assert.match(
              completed.value.payload.errorMessage ?? "",
              /context window.*\/compact.*new thread/,
            );
          }
        }).pipe(Effect.provide(harness.layer));
      },
    );
  }

  for (const scenario of [
    "blocked",
    "recovered",
    "login",
    "interrupted",
    "unrelated",
    "multiple",
    "unknown",
    "overage",
  ] as const) {
    it.effect(`reports Claude ${scenario} evidence at turn completion`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        if (scenario === "login") {
          harness.query.emit({
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              rateLimitType: "five_hour",
              resetsAt: 1790607600,
            },
            uuid: "auth-limit",
            session_id: "limits-session",
          } as unknown as SDKMessage);
          harness.query.emit({
            type: "assistant",
            error: "authentication_failed",
            uuid: "login-error",
            session_id: "limits-session",
            parent_tool_use_id: null,
            message: { id: "login-error", role: "assistant", content: [], usage: {} },
          } as unknown as SDKMessage);
        } else {
          harness.query.emit({
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              rateLimitType: scenario === "overage" ? "overage" : "five_hour",
              resetsAt: 1790607600,
            },
            uuid: "limit",
            session_id: "limits-session",
          } as unknown as SDKMessage);
          if (scenario === "multiple" || scenario === "unknown")
            harness.query.emit({
              type: "rate_limit_event",
              rate_limit_info: {
                status: "rejected",
                rateLimitType: "seven_day",
                ...(scenario === "multiple" ? { resetsAt: 1790694000 } : {}),
              },
              uuid: "weekly-limit",
              session_id: "limits-session",
            } as unknown as SDKMessage);
          if (scenario === "recovered")
            harness.query.emit({
              type: "rate_limit_event",
              rate_limit_info: { status: "allowed", rateLimitType: "five_hour" },
              uuid: "recovered",
              session_id: "limits-session",
            } as unknown as SDKMessage);
        }
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: scenario !== "recovered",
          result: "",
          session_id: "limits-session",
          uuid: "limit-result",
          ...(scenario === "interrupted" || scenario === "unrelated"
            ? {
                subtype: "error_during_execution",
                errors: [scenario === "interrupted" ? "interrupted by user" : "disk is full"],
              }
            : {}),
          usage: {},
          modelUsage: {},
        } as unknown as SDKMessage);
        const events = Array.from(
          yield* adapter.streamEvents.pipe(
            Stream.takeUntil((event) => event.type === "turn.completed"),
            Stream.runCollect,
          ),
        );
        const completedEvent = events.find(
          (event): event is Extract<(typeof events)[number], { type: "turn.completed" }> =>
            event.type === "turn.completed",
        );
        const completed = completedEvent
          ? { _tag: "Some" as const, value: completedEvent }
          : { _tag: "None" as const };
        assert.equal(completed._tag, "Some");
        if (completed._tag === "Some") {
          assert.equal(
            completed.value.payload.state,
            scenario === "recovered"
              ? "completed"
              : scenario === "interrupted"
                ? "interrupted"
                : "failed",
          );
          if (scenario === "unrelated")
            assert.equal(completed.value.payload.errorMessage, "disk is full");
          if (scenario === "login") {
            assert.match(completed.value.payload.errorMessage ?? "", /\/login/);
            const runtimeError = events.find((event) => event.type === "runtime.error");
            assert.equal(
              runtimeError?.type === "runtime.error" ? runtimeError.payload.class : undefined,
              "auth_error",
            );
          }
          if (scenario === "blocked") {
            const warning = events.find((event) => event.type === "runtime.warning");
            assert.deepEqual(
              warning?.type === "runtime.warning" ? warning.payload.detail : undefined,
              {
                rateLimitType: "five_hour",
                windowLabel: "5-hour",
                resetsAt: new Date(1790607600 * 1000).toISOString(),
              },
            );
            assert.match(completed.value.payload.errorMessage ?? "", /5-hour.*Resets at/);
            assert.equal(completed.value.payload.usageLimit?.evidence, "typed");
            assert.equal(completed.value.payload.usageLimit?.windows[0]?.id, "five_hour");
            assert.equal(
              completed.value.payload.usageLimit?.resetsAt,
              new Date(1790607600 * 1000).toISOString(),
            );
          } else if (scenario === "multiple" || scenario === "unknown") {
            assert.equal(completed.value.payload.usageLimit?.windows.length, 2);
            assert.equal(
              completed.value.payload.usageLimit?.resetsAt,
              scenario === "multiple" ? new Date(1790694000 * 1000).toISOString() : null,
            );
          } else assert.equal(completed.value.payload.usageLimit, undefined);
          if (scenario === "recovered")
            assert.equal(completed.value.payload.errorMessage, undefined);
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  it.effect("shows Claude's own text for a 403 instead of asking to log in again", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
      harness.query.emit({
        type: "assistant",
        error: "authentication_failed",
        uuid: "forbidden-error",
        session_id: "forbidden-session",
        parent_tool_use_id: null,
        message: { id: "forbidden-error", role: "assistant", content: [], usage: {} },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: 403,
        result: "API Error: 403 Your organization does not allow this model.",
        session_id: "forbidden-session",
        uuid: "forbidden-result",
        usage: {},
        modelUsage: {},
      } as unknown as SDKMessage);
      const events = Array.from(
        yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
        ),
      );
      const completed = events.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type === "turn.completed" && completed.payload.state, "failed");
      const errorMessage =
        completed?.type === "turn.completed" ? (completed.payload.errorMessage ?? "") : "";
      assert.match(errorMessage, /organization does not allow this model/);
      assert.notMatch(errorMessage, /\/login/);
      const runtimeError = events.find((event) => event.type === "runtime.error");
      assert.notEqual(
        runtimeError?.type === "runtime.error" ? runtimeError.payload.class : undefined,
        "auth_error",
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const scenario of ["direct", "structured", "permission", "authentication"] as const) {
    it.effect("handles direct gateway cooldown with " + scenario + " evidence", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        if (scenario === "structured")
          harness.query.emit({
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              rateLimitType: "five_hour",
              resetsAt: 1790607600,
            },
            uuid: "structured-gateway-limit",
            session_id: "gateway",
          } as unknown as SDKMessage);
        if (scenario === "authentication")
          harness.query.emit({
            type: "assistant",
            error: "authentication_failed",
            uuid: "gateway-auth",
            session_id: "gateway",
            parent_tool_use_id: null,
            message: { id: "gateway-auth", role: "assistant", content: [], usage: {} },
          } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: true,
          terminal_reason: "api_error",
          api_error_status: scenario === "permission" ? 403 : 429,
          result: "API Error: Request rejected (429) (reset after 4m 6s)",
          session_id: "gateway",
          uuid: "direct-gateway-result",
          usage: {},
          modelUsage: {},
        } as unknown as SDKMessage);
        const events = Array.from(
          yield* adapter.streamEvents.pipe(
            Stream.takeUntil((event) => event.type === "turn.completed"),
            Stream.runCollect,
          ),
        );
        const completed = events.find((event) => event.type === "turn.completed");
        const limit =
          completed?.type === "turn.completed" ? completed.payload.usageLimit : undefined;
        if (scenario === "structured") {
          assert.equal(limit?.resetSource, "provider");
          assert.equal(limit?.resetsAt, new Date(1790607600 * 1000).toISOString());
          assert.equal(limit?.windows[0]?.id, "five_hour");
        } else if (scenario === "direct") {
          assert.equal(limit?.resetSource, "message");
          assert.closeTo(
            Date.parse(limit?.resetsAt ?? "") - Date.parse(completed?.createdAt ?? ""),
            246000,
            1000,
          );
        } else assert.isUndefined(limit);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  for (const assistantRateLimit of [false, true]) {
    it.effect(
      "schedules a resume from a gateway's wrapped cooldown (assistant rate limit: " +
        assistantRateLimit +
        ")",
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          });
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
          if (assistantRateLimit)
            harness.query.emit({
              type: "assistant",
              error: "rate_limit",
              uuid: "gateway-assistant",
              session_id: "gateway-session",
              parent_tool_use_id: null,
              message: { id: "gateway-assistant", role: "assistant", content: [], usage: {} },
            } as unknown as SDKMessage);
          harness.query.emit({
            type: "result",
            subtype: "success",
            is_error: true,
            terminal_reason: "api_error",
            api_error_status: 503,
            result:
              'API Error: 503 [claude/claude-opus-5-5] [429]: {"type":"error","error":{"type":"rate_limit_error","message":"Please try again later."}} (reset after 4m 6s).',
            session_id: "gateway-session",
            uuid: "gateway-result",
            usage: {},
            modelUsage: {},
          } as unknown as SDKMessage);
          const events = Array.from(
            yield* adapter.streamEvents.pipe(
              Stream.takeUntil((event) => event.type === "turn.completed"),
              Stream.runCollect,
            ),
          );
          const completed = events.find((event) => event.type === "turn.completed");
          assert.equal(completed?.type === "turn.completed" && completed.payload.state, "failed");
          const usageLimit =
            completed?.type === "turn.completed" ? completed.payload.usageLimit : undefined;
          assert.equal(usageLimit?.resetSource, "message");
          assert.notMatch(
            completed?.type === "turn.completed" ? (completed.payload.errorMessage ?? "") : "",
            /Claude usage limit reached/,
          );
          assert.closeTo(
            Date.parse(usageLimit?.resetsAt ?? "") - Date.parse(completed?.createdAt ?? ""),
            246_000,
            1_000,
          );
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      },
    );
  }

  for (const overage of [false, true]) {
    it.effect(
      `reads the reset time from a blocked assistant when Claude suppresses rate_limit_event (overage: ${overage})`,
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          });
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
          harness.query.emit({
            type: "assistant",
            error: "rate_limit",
            uuid: "quick-retry-assistant",
            session_id: "quick-retry-session",
            parent_tool_use_id: null,
            api_error_params: {
              rate_limit_info: {
                status: "rejected",
                rateLimitType: "five_hour",
                resetsAt: 1790607600,
                ...(overage ? { overageStatus: "allowed" } : {}),
              },
            },
            message: { id: "quick-retry-assistant", role: "assistant", content: [], usage: {} },
          } as unknown as SDKMessage);
          harness.query.emit({
            type: "result",
            subtype: "success",
            is_error: true,
            api_error_status: 429,
            result: "Claude AI usage limit reached",
            session_id: "quick-retry-session",
            uuid: "quick-retry-result",
            usage: {},
            modelUsage: {},
          } as unknown as SDKMessage);
          const completed = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "turn.completed"),
            Stream.runHead,
          );
          assert.equal(completed._tag, "Some");
          if (completed._tag !== "Some" || completed.value.type !== "turn.completed") return;
          assert.equal(completed.value.payload.state, "failed");
          const usageLimit = completed.value.payload.usageLimit;
          assert.equal(usageLimit?.evidence, "typed");
          if (overage) {
            assert.deepEqual(usageLimit?.windows, []);
            assert.equal(usageLimit?.resetsAt, null);
          } else {
            assert.deepEqual(
              usageLimit?.windows.map((window) => window.id),
              ["five_hour"],
            );
            assert.equal(usageLimit?.resetsAt, new Date(1790607600 * 1000).toISOString());
          }
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      },
    );
  }

  it.effect("shows the final result's API error text when Claude gives up on API errors", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: true,
        terminal_reason: "api_error",
        api_error_status: 500,
        result: `  API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}} Bearer sk-ant-abcdefghijklmnopqrstuvwxyz ${"x".repeat(600)}`,
        session_id: "api-error-session",
        uuid: "api-error-result",
        usage: {},
        modelUsage: {},
      } as unknown as SDKMessage);
      const completed = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "turn.completed"),
        Stream.runHead,
      );
      assert.equal(completed._tag, "Some");
      if (completed._tag !== "Some" || completed.value.type !== "turn.completed") return;
      assert.equal(completed.value.payload.state, "failed");
      const errorMessage = completed.value.payload.errorMessage ?? "";
      assert.match(errorMessage, /^API Error: 500 .*Internal server error/);
      assert.include(errorMessage, "Bearer [REDACTED]");
      assert.notInclude(errorMessage, "sk-ant-");
      assert.equal(errorMessage.length, 500);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const scenario of [
    { name: "an unflagged result with surrounding whitespace", isError: false, prefixed: true },
    { name: "a result without API error text", isError: true, prefixed: false },
  ] as const) {
    it.effect(`fails an api_error turn from ${scenario.name}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: scenario.isError,
          terminal_reason: "api_error",
          api_error_status: 400,
          result: scenario.prefixed ? "\n  API Error: 400 invalid_request_error  \n" : "",
          session_id: "api-error-session",
          uuid: "api-error-result",
          usage: {},
          modelUsage: {},
        } as unknown as SDKMessage);
        const completed = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "turn.completed"),
          Stream.runHead,
        );
        assert.equal(completed._tag, "Some");
        if (completed._tag !== "Some" || completed.value.type !== "turn.completed") return;
        assert.equal(completed.value.payload.state, "failed");
        assert.equal(
          completed.value.payload.errorMessage,
          scenario.prefixed
            ? "API Error: 400 invalid_request_error"
            : "Claude gave up after repeated API errors.",
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  it.effect("drops a blocked response's reset time once a later root response recovers", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
      harness.query.emit({
        type: "assistant",
        error: "rate_limit",
        uuid: "blocked-assistant",
        session_id: "recovered-session",
        parent_tool_use_id: null,
        api_error_params: {
          rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1790607600 },
        },
        message: { id: "blocked-assistant", role: "assistant", content: [], usage: {} },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "assistant",
        uuid: "recovered-assistant",
        session_id: "recovered-session",
        parent_tool_use_id: null,
        message: {
          id: "recovered-assistant",
          role: "assistant",
          content: [{ type: "text", text: "Working on it." }],
          usage: {},
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["Internal server error"],
        session_id: "recovered-session",
        uuid: "recovered-result",
        usage: {},
        modelUsage: {},
      } as unknown as SDKMessage);
      const completed = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "turn.completed"),
        Stream.runHead,
      );
      assert.equal(completed._tag, "Some");
      if (completed._tag !== "Some" || completed.value.type !== "turn.completed") return;
      assert.equal(completed.value.payload.state, "failed");
      assert.equal(completed.value.payload.usageLimit, undefined);
      assert.equal(completed.value.payload.errorMessage, "Internal server error");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const originalError of [undefined, "usage limit reached"] as const) {
    it.effect(
      `requires positive usage evidence outside a turn (${originalError ?? "no error text"})`,
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          });
          harness.query.emit({
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              rateLimitType: "five_hour",
              resetsAt: 1790607600,
            },
            uuid: "outside-limit",
            session_id: "limits-session",
          } as unknown as SDKMessage);
          harness.query.emit({
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            errors: originalError ? [originalError] : [],
            session_id: "limits-session",
            uuid: "outside-failure",
            usage: {},
            modelUsage: {},
          } as unknown as SDKMessage);
          const event = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "runtime.error"),
            Stream.runHead,
          );
          assert.equal(event._tag, "Some");
          if (event._tag === "Some") {
            assert.equal(
              event.value.payload.usageLimit?.evidence,
              originalError ? "typed" : undefined,
            );
          }
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      },
    );
  }

  it.effect("surfaces in-band Fable alias rejection and completes a supported-model retry", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "fable",
        runtimeMode: "full-access",
        providerOptions: { claudeAgent: { subagentModel: "inherit" } },
      });
      assert.equal(harness.getLastCreateQueryInput()?.options.model, "claude-fable-5-2");
      assert.equal(
        harness.getLastCreateQueryInput()?.options.env?.CLAUDE_CODE_SUBAGENT_MODEL,
        undefined,
      );
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["Model claude-fable-5-2 is not supported by this executable"],
        session_id: "sdk-fable-rejected",
        uuid: "fable-rejection",
      } as unknown as SDKMessage);
      const failureEvents = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "session.exited"),
        Stream.runCollect,
      );
      const completed = failureEvents.find((event) => event.type === "turn.completed");
      assert.equal(completed?.payload.state, "failed");
      assert.match(completed?.payload.errorMessage ?? "", /claude-fable-5-2/);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        model: "fable-5",
      });
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        model: "fable-5",
        input: "retry with supported model",
        attachments: [],
      });
      assert.equal(harness.query.closeCalls, 1);
      assert.equal(harness.getLastCreateQueryInput()?.options.model, "claude-fable-5");
      harness.queries[1]!.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Retry succeeded",
        session_id: "sdk-fable-rejected",
        uuid: "retry-success",
        usage: {},
        modelUsage: {},
      } as unknown as SDKMessage);
      const retry = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead);
      assert.equal(retry._tag, "Some");
      if (retry._tag === "Some") {
        assert.equal(retry.value.payload.state, "completed");
        assert.equal(retry.value.payload.errorMessage, undefined);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("treats aborted_tools results as interrupted and hides ede_diagnostic errors", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["[ede_diagnostic] result_type=user stop_reason=tool_use"],
        stop_reason: "tool_use",
        terminal_reason: "aborted_tools",
        session_id: "sdk-session-abort-tools",
        uuid: "result-abort-tools",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.error"),
        false,
      );
      const completed = runtimeEvents.at(-1);
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal(String(completed.turnId), String(turn.turnId));
        assert.equal(completed.payload.state, "interrupted");
        assert.equal(completed.payload.errorMessage, undefined);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "consumes informational notices and represents API retries without warning spam",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        for (const subtype of [
          "background_tasks_changed",
          "vcs_state_changed",
          "code_change_published",
          "commands_changed",
          "model_refusal_fallback",
          "local_command_output",
          "plugin_install",
          "memory_recall",
          "elicitation_complete",
        ]) {
          harness.query.emit({
            type: "system",
            subtype,
            content: "Claude switched to a fallback model",
            session_id: "sdk-session-notices",
            uuid: `notice-${subtype}`,
          } as unknown as SDKMessage);
        }
        harness.query.emit({
          type: "prompt_suggestion",
          suggestion: "Try this next",
          session_id: "sdk-session-notices",
          uuid: "notice-prompt-suggestion",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "api_retry",
          attempt: 2,
          max_retries: 5,
          session_id: "sdk-session-notices",
          usage_limit: { rate_limit_type: "five_hour", resets_at: 1800000000 },
          uuid: "notice-api-retry",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "future_notice",
          session_id: "sdk-session-notices",
          uuid: "notice-future",
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        assert.equal(runtimeEvents.length, 7);
        const retryState = runtimeEvents.find(
          (event) =>
            event.type === "session.state.changed" && event.payload.reason === "api_retry:2/5",
        );
        assert.equal(retryState?.type, "session.state.changed");
        assert.match(
          retryState?.providerRetry?.status === "running" ? retryState.providerRetry.message : "",
          /Claude 5-hour usage limit reached\. Resets at 2027-01-15T08:00:00\.000Z/,
        );
        const warnings = runtimeEvents.filter((event) => event.type === "runtime.warning");
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0]?.payload.message, "Claude switched to a fallback model");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("closes the session when the Claude stream aborts after a turn starts", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = Effect.runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.fail(new Error("All fibers interrupted without error"));

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEventsFiber.interruptUnsafe();
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "turn.completed",
          "session.exited",
        ],
      );

      const turnCompleted = runtimeEvents[4];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "interrupted");
        assert.equal(turnCompleted.payload.errorMessage, "Claude runtime interrupted.");
      }

      const sessionExited = runtimeEvents[5];
      assert.equal(sessionExited?.type, "session.exited");

      assert.equal(yield* adapter.hasSession(THREAD_ID), false);
      const sessions = yield* adapter.listSessions();
      assert.equal(sessions.length, 0);
      assert.equal(harness.query.closeCalls, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("handles Claude stream exits that happen before observer registration", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = Effect.runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      harness.query.finish();

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEventsFiber.interruptUnsafe();

      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        ["session.started", "session.configured", "session.state.changed", "session.exited"],
      );
      assert.equal(runtimeEvents.filter((event) => event.type === "session.exited").length, 1);
      assert.equal(yield* adapter.hasSession(THREAD_ID), false);
      const sessions = yield* adapter.listSessions();
      assert.equal(sessions.length, 0);
      assert.equal(harness.query.closeCalls, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores late Claude stream exits after stopSession", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = Effect.runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      (harness.query as { close: () => void }).close = () => {
        harness.query.closeCalls += 1;
      };

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      yield* adapter.stopSession(THREAD_ID);
      harness.query.fail(new Error("late stream failure after stop"));

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEventsFiber.interruptUnsafe();

      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "turn.completed",
          "session.exited",
        ],
      );
      assert.equal(runtimeEvents.filter((event) => event.type === "turn.completed").length, 1);
      assert.equal(runtimeEvents.filter((event) => event.type === "session.exited").length, 1);
      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.error"),
        false,
      );

      const turnCompleted = runtimeEvents.find((event) => event.type === "turn.completed");
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "interrupted");
        assert.equal(turnCompleted.payload.errorMessage, "Session stopped.");
      }

      assert.equal(yield* adapter.hasSession(THREAD_ID), false);
      const sessions = yield* adapter.listSessions();
      assert.equal(sessions.length, 0);
      assert.equal(harness.query.closeCalls, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "stops a real SDK-backed Claude session without unhandled rejections while prompt input is idle",
    () => {
      const harness = makeRealSdkHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const unhandledRejections: unknown[] = [];
        const onUnhandledRejection = (reason: unknown) => {
          unhandledRejections.push(reason);
        };

        process.on("unhandledRejection", onUnhandledRejection);

        const runtimeEventsFiber = Effect.runFork(
          Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              runtimeEvents.push(event);
            }),
          ),
        );

        try {
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          });
          yield* Effect.promise(() => harness.awaitInitialization());

          const turn = yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "hello",
            attachments: [],
          });

          yield* Effect.promise(() => harness.awaitFirstPromptWritten());
          yield* adapter.stopSession(THREAD_ID);
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));

          assert.equal(unhandledRejections.length, 0);
          const runtimeEventTypes = runtimeEvents.map((event) => event.type);
          assert.equal(runtimeEventTypes[0], "session.started");
          assert.equal(runtimeEventTypes[1], "session.configured");
          assert.equal(runtimeEventTypes[2], "session.state.changed");
          assert.equal(runtimeEventTypes.at(-2), "turn.completed");
          assert.equal(runtimeEventTypes.at(-1), "session.exited");
          assert.ok(
            runtimeEventTypes.every(
              (type, index) =>
                index <= 2 ||
                type !== "session.configured" ||
                runtimeEventTypes[index - 1] === "session.state.changed",
            ),
          );

          const turnCompleted = runtimeEvents.findLast((event) => event.type === "turn.completed");
          assert.equal(turnCompleted?.type, "turn.completed");
          if (turnCompleted?.type === "turn.completed") {
            assert.equal(String(turnCompleted.turnId), String(turn.turnId));
            assert.equal(turnCompleted.payload.state, "interrupted");
            assert.equal(turnCompleted.payload.errorMessage, "Session stopped.");
          }

          const sessionExited = runtimeEvents.findLast((event) => event.type === "session.exited");
          assert.equal(sessionExited?.type, "session.exited");

          assert.equal(yield* adapter.hasSession(THREAD_ID), false);
          const sessions = yield* adapter.listSessions();
          assert.equal(sessions.length, 0);
        } finally {
          process.off("unhandledRejection", onUnhandledRejection);
          runtimeEventsFiber.interruptUnsafe();
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "keeps an early subagent snapshot model without leaking child text into the parent",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const progress = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "task.progress"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          model: "claude-opus-5-5",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "review", attachments: [] });
        harness.query.emit({
          type: "assistant",
          parent_tool_use_id: "agent-tool",
          message: {
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "private child response" }],
          },
          uuid: "child-snapshot",
          session_id: BACKGROUND_SESSION_ID,
        } as unknown as SDKMessage);
        emitClaudeTaskStarted(harness.query, {
          taskId: "agent-task",
          toolUseId: "agent-tool",
          description: "Review",
        });
        harness.query.emit({
          type: "system",
          subtype: "task_progress",
          task_id: "agent-task",
          description: "Review",
          session_id: BACKGROUND_SESSION_ID,
          uuid: "agent-progress",
        } as unknown as SDKMessage);
        const collected = Array.from(yield* Fiber.join(progress));
        const events = collected.filter((event) => event.type === "task.progress");
        assert.equal(events[0]?.type, "task.progress");
        if (events[0]?.type === "task.progress")
          assert.equal(events[0].payload.model, "claude-sonnet-4-6");
        const started = collected.find((event) => event.type === "task.started");
        if (started?.type === "task.started")
          assert.equal(started.payload.model, "claude-sonnet-4-6");
        else assert.fail("Missing task start");
        assert.ok(
          !collected.some(
            (event) =>
              event.type === "content.delta" &&
              event.payload.delta.includes("private child response"),
          ),
        );
        yield* adapter.stopSession(THREAD_ID);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("reports a subagent's effective effort with its own model", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const collected = yield* adapter.streamEvents.pipe(
        Stream.takeUntil(
          (event) => event.type === "task.started" && event.payload.taskId === "nested-effort",
        ),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        model: "claude-opus-5-5",
        modelOptions: { claudeAgent: { effort: "high" } },
      });
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "Review with a subagent",
        attachments: [],
      });
      harness.query.emit({
        type: "assistant",
        parent_tool_use_id: null,
        session_id: BACKGROUND_SESSION_ID,
        uuid: "agent-launch",
        message: {
          model: "claude-opus-5-5",
          content: [
            {
              type: "tool_use",
              id: "agent-effort-tool",
              name: "Agent",
              input: {
                description: "Review",
                prompt: "Review the patch",
                model: "claude-opus-5-5",
                effort: "low",
              },
            },
          ],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "assistant",
        parent_tool_use_id: "agent-effort-tool",
        session_id: BACKGROUND_SESSION_ID,
        uuid: "agent-snapshot",
        message: {
          model: "claude-sonnet-4-6",
          content: [
            { type: "text", text: "Private child output" },
            {
              type: "tool_use",
              id: "nested-effort-tool",
              name: "Agent",
              input: { description: "Nested", prompt: "Check the result", model: "inherit" },
            },
          ],
        },
      } as unknown as SDKMessage);
      emitClaudeTaskStarted(harness.query, {
        taskId: "agent-effort",
        toolUseId: "agent-effort-tool",
        description: "Review",
      });
      emitClaudeTaskStarted(harness.query, {
        taskId: "nested-effort",
        toolUseId: "nested-effort-tool",
        description: "Nested",
      });
      const events = Array.from(yield* Fiber.join(collected));
      const started = events.find((event) => event.type === "task.started");
      assert.equal(started?.type, "task.started");
      if (started?.type === "task.started") {
        assert.equal(started.payload.model, "claude-sonnet-4-6");
        assert.equal(started.payload.effort, "low");
      }
      const nested = events.find(
        (event) => event.type === "task.started" && event.payload.taskId === "nested-effort",
      );
      assert.equal(nested?.type, "task.started");
      if (nested?.type === "task.started") {
        assert.equal(nested.payload.model, "claude-sonnet-4-6");
        assert.equal(nested.payload.effort, "low");
      }
      assert.ok(
        !events.some(
          (event) =>
            event.type === "content.delta" && event.payload.delta.includes("Private child output"),
        ),
      );
      yield* adapter.stopSession(THREAD_ID);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards Claude task progress summaries for subagent updates", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 5).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-subagent-1",
        description: "Running background teammate",
        summary: "Code reviewer checked the migration edge cases.",
        usage: {
          total_tokens: 123,
          tool_uses: 4,
          duration_ms: 987,
        },
        session_id: "sdk-session-task-summary",
        uuid: "task-progress-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const progressEvent = runtimeEvents.find((event) => event.type === "task.progress");
      assert.equal(progressEvent?.type, "task.progress");
      if (progressEvent?.type === "task.progress") {
        assert.equal(progressEvent.payload.description, "Running background teammate");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("maps Claude task_updated background patches to in-progress tool rows", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "run a background command",
        attachments: [],
      });

      emitBashToolStart(harness.query, {
        toolUseId: "tool-bg-running",
      });
      emitClaudeTaskStarted(harness.query, {
        taskId: "task-bg-running",
        toolUseId: "tool-bg-running",
      });
      emitClaudeTaskUpdated(harness.query, {
        taskId: "task-bg-running",
        patch: {
          is_backgrounded: true,
        },
      });
      emitBackgroundToolResult(harness.query, {
        taskId: "task-bg-running",
        toolUseId: "tool-bg-running",
      });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.warning"),
        false,
      );

      const backgroundUpdates = runtimeEvents.filter(
        (event): event is Extract<ProviderRuntimeEvent, { type: "item.updated" }> =>
          event.type === "item.updated" &&
          String(event.itemId) === "tool-bg-running" &&
          event.payload.title === "Command run — running",
      );
      assert.equal(backgroundUpdates.length, 2);
      for (const event of backgroundUpdates) {
        assert.equal(event.payload.status, "inProgress");
      }

      const latestUpdate = backgroundUpdates.at(-1);
      assert.equal(latestUpdate?.type, "item.updated");
      if (latestUpdate?.type === "item.updated") {
        const data = latestUpdate.payload.data as { result?: Record<string, unknown> } | undefined;
        assert.equal(data?.result?.backgroundTaskId, "task-bg-running");
        assert.equal(data?.result?.backgroundStatus, "running");
      }

      assert.equal(
        runtimeEvents.some(
          (event) => event.type === "item.completed" && String(event.itemId) === "tool-bg-running",
        ),
        false,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("preserves the subagent descriptor in background work-log titles", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => runtimeEvents.push(event)),
      ).pipe(Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate an exploration",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: BACKGROUND_SESSION_ID,
        uuid: "stream-tool-bg-agent-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-bg-agent",
            name: "Task",
            input: {
              description: "Explore the provider runtime",
              prompt: "Inspect the adapter",
              subagent_type: "explore",
            },
          },
        },
      } as unknown as SDKMessage);
      emitClaudeTaskStarted(harness.query, {
        taskId: "task-bg-agent",
        toolUseId: "tool-bg-agent",
      });
      emitClaudeTaskUpdated(harness.query, {
        taskId: "task-bg-agent",
        patch: { is_backgrounded: true },
      });
      emitBackgroundToolResult(harness.query, {
        taskId: "task-bg-agent",
        toolUseId: "tool-bg-agent",
      });

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const updates = runtimeEvents.filter(
        (event) => event.type === "item.updated" && String(event.itemId) === "tool-bg-agent",
      );
      assert.equal(updates.length, 2);
      assert.equal(
        updates.every(
          (event) =>
            event.type === "item.updated" && event.payload.title === "Explore agent — running",
        ),
        true,
      );
      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("completes background tools from terminal Claude task_updated patches", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 11).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "run a background command",
        attachments: [],
      });

      emitBashToolStart(harness.query, {
        toolUseId: "tool-bg-complete",
      });
      emitClaudeTaskStarted(harness.query, {
        taskId: "task-bg-complete",
        toolUseId: "tool-bg-complete",
      });
      emitBackgroundToolResult(harness.query, {
        taskId: "task-bg-complete",
        toolUseId: "tool-bg-complete",
      });
      emitClaudeSuccessResult(harness.query);
      emitClaudeTaskUpdated(harness.query, {
        taskId: "task-bg-complete",
        patch: {
          status: "completed",
          end_time: 1_785_000_000,
        },
      });
      emitClaudeSuccessResult(harness.query, { uuid: "result-after-background-complete" });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.warning"),
        false,
      );

      const completions = runtimeEvents.filter(
        (event) => event.type === "item.completed" && String(event.itemId) === "tool-bg-complete",
      );
      assert.equal(completions.length, 1);

      const completion = completions[0];
      assert.equal(completion?.type, "item.completed");
      if (completion?.type === "item.completed") {
        assert.equal(String(completion.turnId), String(turn.turnId));
        assert.equal(completion.payload.status, "completed");
        assert.equal(completion.payload.title, "Command run — completed");
        const data = completion.payload.data as { result?: Record<string, unknown> } | undefined;
        assert.equal(data?.result?.backgroundTaskId, "task-bg-complete");
        assert.equal(data?.result?.backgroundStatus, "completed");
        assert.equal(data?.result?.backgroundEndedAt, "2026-07-25T17:20:00.000Z");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "fails background tools from terminal Claude task_updated patches before the turn ends",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEventsFiber = yield* adapter.streamEvents.pipe(
          Stream.takeUntil(
            (e) => e.type === "task.completed" && e.payload.taskId === "task-bg-failed",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "run a background command",
          attachments: [],
        });

        emitBashToolStart(harness.query, {
          toolUseId: "tool-bg-failed",
        });
        emitBackgroundToolResult(harness.query, {
          taskId: "task-bg-failed",
          toolUseId: "tool-bg-failed",
        });
        emitClaudeSuccessResult(harness.query);
        emitClaudeTaskUpdated(harness.query, {
          taskId: "task-bg-failed",
          patch: {
            status: "failed",
          },
        });
        emitClaudeSuccessResult(harness.query, { uuid: "result-after-background-failed" });

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        assert.equal(
          runtimeEvents.some((event) => event.type === "runtime.warning"),
          false,
        );

        const completion = runtimeEvents.find(
          (event) => event.type === "item.completed" && String(event.itemId) === "tool-bg-failed",
        );
        assert.equal(
          runtimeEvents.find((e) => e.type === "task.completed")?.payload.status,
          "failed",
        );
        assert.equal(completion?.type, "item.completed");
        if (completion?.type === "item.completed") {
          assert.equal(String(completion.turnId), String(turn.turnId));
          assert.equal(completion.payload.status, "failed");
          assert.equal(completion.payload.title, "Command run — failed");
          const data = completion.payload.data as { result?: Record<string, unknown> } | undefined;
          assert.equal(data?.result?.backgroundTaskId, "task-bg-failed");
          assert.equal(data?.result?.backgroundStatus, "failed");
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("maps unassociated terminal Claude task_updated patches to task completion", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 5).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      emitClaudeTaskUpdated(harness.query, {
        taskId: "task-unassociated",
        patch: {
          status: "completed",
        },
        sessionId: "sdk-session-unassociated-task",
      });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.warning"),
        false,
      );

      const completion = runtimeEvents.find((event) => event.type === "task.completed");
      assert.equal(completion?.type, "task.completed");
      if (completion?.type === "task.completed") {
        assert.equal(String(completion.payload.taskId), "task-unassociated");
        assert.equal(completion.payload.status, "completed");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "emits completion only after turn result when assistant frames arrive before deltas",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        harness.query.emit({
          type: "assistant",
          session_id: "sdk-session-early-assistant",
          uuid: "assistant-early",
          parent_tool_use_id: null,
          message: {
            id: "assistant-message-early",
            content: [
              { type: "tool_use", id: "tool-early", name: "Read", input: { path: "a.ts" } },
            ],
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-early-assistant",
          uuid: "stream-early",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "text_delta",
              text: "Late text",
            },
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-early-assistant",
          uuid: "result-early",
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        assert.deepEqual(
          runtimeEvents.map((event) => event.type),
          [
            "session.started",
            "session.configured",
            "session.state.changed",
            "turn.started",
            "thread.started",
            "content.delta",
            "item.completed",
            "turn.completed",
          ],
        );

        const deltaIndex = runtimeEvents.findIndex((event) => event.type === "content.delta");
        const completedIndex = runtimeEvents.findIndex((event) => event.type === "item.completed");
        assert.equal(deltaIndex >= 0 && completedIndex >= 0 && deltaIndex < completedIndex, true);

        const deltaEvent = runtimeEvents[deltaIndex];
        assert.equal(deltaEvent?.type, "content.delta");
        if (deltaEvent?.type === "content.delta") {
          assert.equal(deltaEvent.payload.delta, "Late text");
          assert.equal(String(deltaEvent.turnId), String(turn.turnId));
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("recovers a retry on message start and reconciles streamed text by block", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const streamed = yield* Deferred.make<void>();
      const observed = yield* adapter.streamEvents.pipe(
        Stream.tap((event) =>
          event.type === "content.delta" && event.payload.delta === "Draft"
            ? Deferred.succeed(streamed, undefined)
            : Effect.void,
        ),
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
      });
      const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work" });
      const frame = (body: object) =>
        ({ session_id: "sdk-stream-retry", parent_tool_use_id: null, ...body }) as SDKMessage;
      const stream = (uuid: string, event: object) =>
        harness.query.emit(frame({ type: "stream_event", uuid, event }));
      harness.query.emit(
        frame({
          type: "system",
          subtype: "api_retry",
          uuid: "retry",
          error: "overloaded_error",
          retry_delay_ms: 1500,
        }),
      );
      harness.query.emit(
        frame({
          type: "assistant",
          uuid: "retry-placeholder",
          message: { id: "retry-placeholder", model: "<synthetic>", content: [] },
        }),
      );
      harness.query.emit(
        frame({
          type: "system",
          subtype: "api_retry",
          uuid: "retry-again",
          error: "overloaded_error",
          retry_delay_ms: 2000,
        }),
      );
      stream("message-start", { type: "message_start", message: { id: "msg-1" } });
      stream("block-start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      stream("block-delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Draft" },
      });
      yield* Deferred.await(streamed);

      stream("block-stop", { type: "content_block_stop", index: 0 });
      const snapshot = frame({
        type: "assistant",
        uuid: "snapshot",
        message: { id: "msg-1", content: [{ type: "text", text: "Final reply" }] },
      });
      harness.query.emit(snapshot);
      harness.query.emit(snapshot);
      harness.query.emit(
        frame({ type: "result", subtype: "success", uuid: "settled", is_error: false }),
      );
      const events = Array.from(yield* Fiber.join(observed));
      const retry = events.filter((event) => event.providerRetry);
      assert.deepEqual(
        retry.map((event) => event.providerRetry),
        [
          { status: "running", message: "Claude API overloaded error.", delayMs: 1500 },
          { status: "running", message: "Claude API overloaded error.", delayMs: 2000 },
          { status: "settled" },
        ],
      );
      assert.equal(retry[2]?.turnId, turn.turnId);
      assert.isBelow(
        events.indexOf(retry[2]!),
        events.findIndex((event) => event.type === "content.delta"),
      );
      const completions = events.flatMap((event) =>
        event.type === "item.completed" && event.payload.itemType === "assistant_message"
          ? [event]
          : [],
      );
      assert.deepEqual(
        completions.map((event) => event.payload.data),
        [{ text: "Draft" }, { text: "Final reply", authoritativeSnapshot: true }],
      );
      assert.equal(completions[0]?.itemId, completions[1]?.itemId);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("creates a fresh assistant message when Claude reuses a text block index", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 9).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-start-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-delta-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "First",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-stop-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-start-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-delta-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "Second",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-stop-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-reused-text-index",
        uuid: "result-reused-text-index",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "content.delta",
          "item.completed",
        ],
      );

      const assistantDeltas = runtimeEvents.filter(
        (event) => event.type === "content.delta" && event.payload.streamKind === "assistant_text",
      );
      assert.equal(assistantDeltas.length, 2);
      if (assistantDeltas.length !== 2) {
        return;
      }
      const [firstAssistantDelta, secondAssistantDelta] = assistantDeltas;
      assert.equal(firstAssistantDelta?.type, "content.delta");
      assert.equal(secondAssistantDelta?.type, "content.delta");
      if (
        firstAssistantDelta?.type !== "content.delta" ||
        secondAssistantDelta?.type !== "content.delta"
      ) {
        return;
      }
      assert.equal(firstAssistantDelta.payload.delta, "First");
      assert.equal(secondAssistantDelta.payload.delta, "Second");
      assert.notEqual(firstAssistantDelta.itemId, secondAssistantDelta.itemId);

      const assistantCompletions = runtimeEvents.filter(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      assert.equal(assistantCompletions.length, 2);
      assert.equal(String(assistantCompletions[0]?.itemId), String(firstAssistantDelta.itemId));
      assert.equal(String(assistantCompletions[1]?.itemId), String(secondAssistantDelta.itemId));
      assert.notEqual(
        String(assistantCompletions[0]?.itemId),
        String(assistantCompletions[1]?.itemId),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("falls back to assistant payload text when stream deltas are absent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-fallback-text",
        uuid: "assistant-fallback",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-fallback",
          content: [{ type: "text", text: "Fallback hello" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-fallback-text",
        uuid: "result-fallback",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "turn.completed",
        ],
      );

      const deltaEvent = runtimeEvents.find((event) => event.type === "content.delta");
      assert.equal(deltaEvent?.type, "content.delta");
      if (deltaEvent?.type === "content.delta") {
        assert.equal(deltaEvent.payload.delta, "Fallback hello");
        assert.equal(String(deltaEvent.turnId), String(turn.turnId));
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("segments Claude assistant text blocks around tool calls", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 13).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-delta",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "First message.",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-tool-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-interleaved-1",
            name: "Grep",
            input: {
              pattern: "assistant",
              path: "src",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-tool-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-interleaved",
        uuid: "user-tool-result-interleaved",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-interleaved-1",
              content: "src/example.ts:1:assistant",
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 2,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-delta",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 2,
          delta: {
            type: "text_delta",
            text: "Second message.",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 2,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-interleaved",
        uuid: "result-interleaved",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "item.started",
          "item.updated",
          "item.completed",
          "content.delta",
          "item.completed",
          "turn.completed",
        ],
      );

      const assistantTextDeltas = runtimeEvents.filter(
        (event) => event.type === "content.delta" && event.payload.streamKind === "assistant_text",
      );
      assert.equal(assistantTextDeltas.length, 2);
      if (assistantTextDeltas.length !== 2) {
        return;
      }
      const [firstAssistantDelta, secondAssistantDelta] = assistantTextDeltas;
      if (!firstAssistantDelta || !secondAssistantDelta) {
        return;
      }
      assert.notEqual(String(firstAssistantDelta.itemId), String(secondAssistantDelta.itemId));

      const firstAssistantCompletedIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "item.completed" &&
          event.payload.itemType === "assistant_message" &&
          String(event.itemId) === String(firstAssistantDelta.itemId),
      );
      const toolStartedIndex = runtimeEvents.findIndex((event) => event.type === "item.started");
      const secondAssistantDeltaIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "content.delta" &&
          event.payload.streamKind === "assistant_text" &&
          String(event.itemId) === String(secondAssistantDelta.itemId),
      );

      assert.equal(
        firstAssistantCompletedIndex >= 0 &&
          toolStartedIndex >= 0 &&
          secondAssistantDeltaIndex >= 0 &&
          firstAssistantCompletedIndex < toolStartedIndex &&
          toolStartedIndex < secondAssistantDeltaIndex,
        true,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not fabricate provider thread ids before first SDK session_id", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 5).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      assert.equal(session.threadId, THREAD_ID);

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(turn.threadId, THREAD_ID);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-thread-real",
        uuid: "stream-thread-real",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-thread-real",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-thread-real",
        uuid: "result-thread-real",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
        ],
      );

      const sessionStarted = runtimeEvents[0];
      assert.equal(sessionStarted?.type, "session.started");
      if (sessionStarted?.type === "session.started") {
        assert.equal(sessionStarted.threadId, THREAD_ID);
      }

      const threadStarted = runtimeEvents[4];
      assert.equal(threadStarted?.type, "thread.started");
      if (threadStarted?.type === "thread.started") {
        assert.equal(threadStarted.threadId, THREAD_ID);
        assert.deepEqual(threadStarted.payload, {
          providerThreadId: "sdk-thread-real",
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits thread token usage snapshots from Claude message usage events", () => {
    const harness = makeHarness({
      processEnvironment: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "180000" },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        providerOptions: { claudeAgent: { autoCompactWindow: 150_000 } },
      });
      assert.equal(session.threadId, THREAD_ID);
      assert.deepInclude(harness.getLastCreateQueryInput()?.options.settings, {
        autoCompactWindow: 150_000,
        env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "150000" },
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(turn.threadId, THREAD_ID);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-thread-token-usage",
        uuid: "stream-thread-token-usage",
        parent_tool_use_id: null,
        event: {
          type: "message_delta",
          delta: {
            stop_reason: "end_turn",
            stop_sequence: null,
          },
          usage: {
            input_tokens: 500,
            cache_creation_input_tokens: 30,
            cache_read_input_tokens: 20,
            output_tokens: 40,
          },
        },
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "thread.token-usage.updated",
        ],
      );

      const tokenUsageUpdated = runtimeEvents[5];
      assert.equal(tokenUsageUpdated?.type, "thread.token-usage.updated");
      if (tokenUsageUpdated?.type === "thread.token-usage.updated") {
        assert.equal(String(tokenUsageUpdated.turnId), String(turn.turnId));
        assert.deepEqual(tokenUsageUpdated.payload, {
          autoCompactThreshold: 117_000,
          usage: {
            input_tokens: 500,
            cache_creation_input_tokens: 30,
            cache_read_input_tokens: 20,
            output_tokens: 40,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "merges root stream usage and ignores zero placeholders, child usage and stale compacted deltas",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collector = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "thread.token-usage.updated"),
          Stream.take(5),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        let serial = 0;
        const emit = (
          type: "message_start" | "message_delta",
          usage: unknown,
          parent: string | null = null,
        ) => {
          serial += 1;
          harness.query.emit({
            type: "stream_event",
            session_id: "sdk-stream-usage",
            uuid: "usage-" + serial,
            parent_tool_use_id: parent,
            event:
              type === "message_start"
                ? { type, message: { id: "msg-" + serial, usage } }
                : { type, delta: { stop_reason: null, stop_sequence: null }, usage },
          } as unknown as SDKMessage);
        };
        emit("message_start", {
          input_tokens: 100,
          output_tokens: 1,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 300,
        });
        emit("message_delta", {
          input_tokens: 25,
          output_tokens: 10,
          cache_creation_input_tokens: null,
        });
        emit("message_start", {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        });
        emit("message_delta", { input_tokens: null, output_tokens: 12 });
        emit("message_delta", { input_tokens: 200, output_tokens: 20 });
        emit("message_delta", { input_tokens: 999999, output_tokens: 100 }, "child-tool");
        emit("message_delta", { input_tokens: null, output_tokens: 30 });
        harness.query.emit({
          type: "system",
          subtype: "compact_boundary",
          uuid: "compact-usage",
          session_id: "sdk-stream-usage",
          compact_metadata: { trigger: "auto", pre_tokens: 230 },
        } as unknown as SDKMessage);
        emit("message_delta", { input_tokens: 999, output_tokens: 50 });
        emit("message_start", { input_tokens: 50, output_tokens: 1 });
        const events = Array.from(yield* Fiber.join(collector));
        const usages = events.flatMap((event) =>
          event.type === "thread.token-usage.updated"
            ? [event.payload.usage as Record<string, number>]
            : [],
        );
        assert.deepEqual(
          usages.map(
            (usage) =>
              (usage.input_tokens ?? 0) +
              (usage.output_tokens ?? 0) +
              (usage.cache_creation_input_tokens ?? 0) +
              (usage.cache_read_input_tokens ?? 0),
          ),
          [601, 535, 220, 230, 51],
        );
        assert.equal(usages[1]?.cache_creation_input_tokens, 200);
        assert.equal(usages[1]?.cache_read_input_tokens, 300);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "uses the character estimate for compaction when a proxy reports no input usage",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const recommendation = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "compaction.recommended"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          model: "claude-haiku-4-5",
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "x".repeat(900_000),
          attachments: [],
        });
        // Conversation estimates count the CLI's transcript echo, not queued prompts.
        harness.query.emit({
          type: "user",
          session_id: "sdk-proxy-compaction",
          uuid: "proxy-prompt",
          parent_tool_use_id: null,
          message: { role: "user", content: "x".repeat(900_000) },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-proxy-compaction",
          uuid: "proxy-start",
          parent_tool_use_id: null,
          event: {
            type: "message_start",
            message: {
              id: "proxy-message",
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-proxy-compaction",
          uuid: "proxy-delta",
          parent_tool_use_id: null,
          event: {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 10 },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-proxy-compaction",
          uuid: "proxy-result",
        } as unknown as SDKMessage);
        const event = yield* Fiber.join(recommendation);
        assert.equal(event._tag, "Some");
        if (event._tag === "Some" && event.value.type === "compaction.recommended")
          assert.isAtLeast(
            event.value.payload.estimatedTokens,
            event.value.payload.thresholdTokens,
          );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("emits a thinking-tokens update for Claude thinking_tokens system messages", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      assert.equal(session.threadId, THREAD_ID);

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(turn.threadId, THREAD_ID);

      harness.query.emit({
        type: "system",
        subtype: "thinking_tokens",
        estimated_tokens: 1_280,
        estimated_tokens_delta: 64,
        uuid: "thinking-tokens-1",
        session_id: "sdk-thinking-tokens",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "thread.thinking-tokens.updated",
        ],
      );

      // Regression: the new subtype must not fall through to the default branch
      // and emit a runtime warning.
      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.warning"),
        false,
      );

      const thinkingTokensUpdated = runtimeEvents[5];
      assert.equal(thinkingTokensUpdated?.type, "thread.thinking-tokens.updated");
      if (thinkingTokensUpdated?.type === "thread.thinking-tokens.updated") {
        assert.equal(String(thinkingTokensUpdated.turnId), String(turn.turnId));
        assert.deepEqual(thinkingTokensUpdated.payload, {
          estimatedTokens: 1_280,
          estimatedTokensDelta: 64,
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("uses Claude settings and result usage for a custom model's context meter", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const cwd = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(path.join(os.tmpdir(), "f5-claude-context-"))),
        (cwd) => Effect.sync(() => rmSync(cwd, { recursive: true, force: true })),
      );
      mkdirSync(path.join(cwd, ".claude"));
      writeFileSync(
        path.join(cwd, ".claude", "settings.json"),
        JSON.stringify({
          autoCompactWindow: 160_000,
          modelSettings: {
            "gateway-model": { autoCompactWindow: 150_000 },
            "other-gateway": { autoCompactWindow: 180_000 },
          },
        }),
      );
      const adapter = yield* ClaudeAdapter;
      const model = "gateway-model";
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        model,
        cwd,
      });
      const turn = yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });
      const sessionId = "sdk-thread-custom-context";
      harness.query.emit({
        type: "system",
        subtype: "init",
        session_id: sessionId,
        uuid: "custom-init",
        model: model + "[1m]",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "stream_event",
        session_id: sessionId,
        uuid: "custom-stream",
        parent_tool_use_id: null,
        event: { type: "message_delta", delta: {}, usage: { input_tokens: 500, output_tokens: 4 } },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: sessionId,
        uuid: "custom-result",
        total_cost_usd: 0,
        modelUsage: {
          [model]: { contextWindow: 500_000 },
          "child-model": { contextWindow: 800_000 },
        },
      } as unknown as SDKMessage);
      const events = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
      );
      const usage = events.filter((event) => event.type === "thread.token-usage.updated");
      assert.deepEqual(
        usage.map((event) => [event.turnId, event.payload]),
        [200_000, 500_000].map((modelContextWindowTokens) => [
          turn.turnId,
          {
            usage: { input_tokens: 500, output_tokens: 4 },
            autoCompactThreshold: 117_000,
            modelContextWindowTokens,
          },
        ]),
      );

      const nextTurn = yield* adapter.sendTurn({
        threadId: THREAD_ID,
        model: "other-gateway",
        input: "switch models",
        attachments: [],
      });
      harness.query.emit({
        type: "stream_event",
        session_id: sessionId,
        uuid: "other-stream",
        parent_tool_use_id: null,
        event: { type: "message_delta", delta: {}, usage: { input_tokens: 600, output_tokens: 5 } },
      } as unknown as SDKMessage);
      const nextUsage = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "thread.token-usage.updated"),
        Stream.runHead,
      );
      assert.deepEqual(Option.getOrUndefined(nextUsage)?.payload, {
        usage: { input_tokens: 600, output_tokens: 5 },
        autoCompactThreshold: 147_000,
        modelContextWindowTokens: 200_000,
      });
      assert.equal(Option.getOrUndefined(nextUsage)?.turnId, nextTurn.turnId);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: sessionId,
        uuid: "other-result",
        total_cost_usd: 0,
        modelUsage: {},
      } as unknown as SDKMessage);
      yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runDrain,
      );
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        model,
        input: "switch back",
        attachments: [],
      });
      harness.query.emit({
        type: "stream_event",
        session_id: sessionId,
        uuid: "return-stream",
        parent_tool_use_id: null,
        event: { type: "message_delta", delta: {}, usage: { input_tokens: 700, output_tokens: 6 } },
      } as unknown as SDKMessage);
      const returnedUsage = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "thread.token-usage.updated"),
        Stream.runHead,
      );
      assert.deepEqual(Option.getOrUndefined(returnedUsage)?.payload, {
        usage: { input_tokens: 700, output_tokens: 6 },
        autoCompactThreshold: 117_000,
        modelContextWindowTokens: 500_000,
      });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("includes refreshed Claude context-window metadata on token usage snapshots", () => {
    const harness = makeHarness();
    harness.query.setSupportedModelsResult([
      {
        value: "claude-opus-4-5",
        capabilities: {
          max_input_tokens: 1_234_567,
        },
      },
    ]);

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        model: "claude-opus-4-5",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-thread-token-usage-refreshed",
        uuid: "stream-thread-token-usage-refreshed",
        parent_tool_use_id: null,
        event: {
          type: "message_delta",
          delta: {
            stop_reason: "end_turn",
            stop_sequence: null,
          },
          usage: {
            input_tokens: 500,
            output_tokens: 40,
          },
        },
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(
        yield* Stream.take(adapter.streamEvents, 2).pipe(Stream.runCollect),
      );
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        ["thread.started", "thread.token-usage.updated"],
      );

      const tokenUsageUpdated = runtimeEvents[1];
      assert.equal(tokenUsageUpdated?.type, "thread.token-usage.updated");
      if (tokenUsageUpdated?.type === "thread.token-usage.updated") {
        assert.equal(String(tokenUsageUpdated.turnId), String(turn.turnId));
        assert.equal(tokenUsageUpdated.payload.modelContextWindowTokens, 1_234_567);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("uses Claude init model metadata when no model was requested explicitly", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      harness.query.emit({
        type: "system",
        subtype: "init",
        session_id: "sdk-thread-init-model",
        uuid: "system-init-model",
        model: "claude-opus-4-7",
      } as unknown as SDKMessage);

      const configured = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(configured._tag, "Some");
      if (configured._tag !== "Some" || configured.value.type !== "session.configured") {
        return;
      }
      assert.equal(
        (configured.value.payload.config as Record<string, unknown>).modelContextWindowTokens,
        1_000_000,
      );

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-thread-init-model",
        uuid: "stream-thread-init-model-usage",
        parent_tool_use_id: null,
        event: {
          type: "message_delta",
          delta: {
            stop_reason: "end_turn",
            stop_sequence: null,
          },
          usage: {
            input_tokens: 500,
            output_tokens: 40,
          },
        },
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(
        yield* Stream.take(adapter.streamEvents, 2).pipe(Stream.runCollect),
      );
      const tokenUsageUpdated = runtimeEvents[1];
      assert.equal(tokenUsageUpdated?.type, "thread.token-usage.updated");
      if (tokenUsageUpdated?.type === "thread.token-usage.updated") {
        assert.equal(tokenUsageUpdated.payload.modelContextWindowTokens, 1_000_000);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const approvalCase of [
    "accept",
    "session-suggestions",
    "session-empty",
    "session-absent",
  ] as const) {
    it.effect(`bridges approval lifecycle: ${approvalCase}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });

        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "approve this",
          attachments: [],
        });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-approval-1",
          uuid: "stream-approval-thread",
          parent_tool_use_id: null,
          event: {
            type: "message_start",
            message: {
              id: "msg-approval-thread",
            },
          },
        } as unknown as SDKMessage);

        const threadStarted = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(threadStarted._tag, "Some");
        if (threadStarted._tag !== "Some" || threadStarted.value.type !== "thread.started") {
          return;
        }

        const createInput = harness.getLastCreateQueryInput();
        const canUseTool = createInput?.options.canUseTool;
        assert.equal(typeof canUseTool, "function");
        if (!canUseTool) {
          return;
        }

        const permissionPromise = canUseTool(
          "Bash",
          { command: "pwd" },
          {
            signal: new AbortController().signal,
            ...(approvalCase === "session-absent"
              ? {}
              : {
                  suggestions:
                    approvalCase === "session-empty"
                      ? []
                      : [
                          {
                            type: "setMode" as const,
                            mode: "default" as const,
                            destination: "localSettings" as const,
                          },
                        ],
                }),
            toolUseID: "tool-use-1",
            requestId: "request-tool-use-1",
          },
        );

        const requested = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(requested._tag, "Some");
        if (requested._tag !== "Some") {
          return;
        }
        assert.equal(requested.value.type, "request.opened");
        if (requested.value.type !== "request.opened") {
          return;
        }
        assert.deepEqual(requested.value.providerRefs, {
          providerItemId: ProviderItemId.makeUnsafe("tool-use-1"),
        });
        // Without suggestions a session accept would save nothing, so it is not offered.
        const noSessionGrant =
          approvalCase === "session-empty" || approvalCase === "session-absent";
        assert.equal(
          requested.value.payload.presentation?.suppressAlwaysAllowRule,
          noSessionGrant ? true : undefined,
        );
        const runtimeRequestId = requested.value.requestId;
        assert.equal(typeof runtimeRequestId, "string");
        if (runtimeRequestId === undefined) {
          return;
        }

        yield* adapter.respondToRequest(
          session.threadId,
          ApprovalRequestId.makeUnsafe(runtimeRequestId),
          approvalCase === "accept" ? "accept" : "acceptForSession",
        );

        const resolved = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(resolved._tag, "Some");
        if (resolved._tag !== "Some") {
          return;
        }
        assert.equal(resolved.value.type, "request.resolved");
        if (resolved.value.type !== "request.resolved") {
          return;
        }
        assert.equal(resolved.value.requestId, requested.value.requestId);
        assert.equal(
          resolved.value.payload.decision,
          approvalCase === "session-suggestions" ? "acceptForSession" : "accept",
        );
        assert.deepEqual(resolved.value.providerRefs, {
          providerItemId: ProviderItemId.makeUnsafe("tool-use-1"),
        });

        const permissionResult = yield* Effect.promise(() => permissionPromise);
        assert.deepEqual(permissionResult, {
          behavior: "allow",
          updatedInput: { command: "pwd" },
          ...(approvalCase === "session-suggestions"
            ? { updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }] }
            : {}),
        });
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  it.effect("classifies Agent tools and read-only Claude tools correctly for approvals", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const agentPermissionPromise = canUseTool(
        "Agent",
        {},
        {
          signal: new AbortController().signal,
          toolUseID: "tool-agent-1",
          requestId: "request-tool-agent-1",
        },
      );

      const agentRequested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(agentRequested._tag, "Some");
      if (agentRequested._tag !== "Some" || agentRequested.value.type !== "request.opened") {
        return;
      }
      assert.equal(agentRequested.value.payload.requestType, "dynamic_tool_call");

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.makeUnsafe(String(agentRequested.value.requestId)),
        "accept",
      );
      yield* Stream.runHead(adapter.streamEvents);
      yield* Effect.promise(() => agentPermissionPromise);

      const grepPermissionPromise = canUseTool(
        "Grep",
        { pattern: "foo", path: "src" },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-grep-approval-1",
          requestId: "request-tool-grep-approval-1",
        },
      );

      const grepRequested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(grepRequested._tag, "Some");
      if (grepRequested._tag !== "Some" || grepRequested.value.type !== "request.opened") {
        return;
      }
      assert.equal(grepRequested.value.payload.requestType, "file_read_approval");

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.makeUnsafe(String(grepRequested.value.requestId)),
        "accept",
      );
      yield* Stream.runHead(adapter.streamEvents);
      yield* Effect.promise(() => grepPermissionPromise);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("passes Claude resume ids without pinning a stale assistant checkpoint", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: {
          threadId: "resume-thread-1",
          resume: "550e8400-e29b-41d4-a716-446655440000",
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      assert.equal(session.threadId, RESUME_THREAD_ID);
      assert.deepEqual(session.resumeCursor, {
        threadId: RESUME_THREAD_ID,
        resume: "550e8400-e29b-41d4-a716-446655440000",
        resumeSessionAt: "assistant-99",
        turnCount: 3,
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.resume, "550e8400-e29b-41d4-a716-446655440000");
      assert.equal(createInput?.options.sessionId, undefined);
      assert.equal(createInput?.options.resumeSessionAt, undefined);
      const resumeAppendSystemPrompt = createInput
        ? (
            createInput.options as ClaudeQueryOptions & {
              readonly systemPrompt?: unknown;
            }
          ).systemPrompt
        : undefined;
      assert.ok(resumeAppendSystemPrompt);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("updates the workflow profile while resuming the same Claude conversation", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const resume = "550e8400-e29b-41d4-a716-446655440000";

      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume,
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.resume, resume);
      const append = (
        createInput?.options as ClaudeQueryOptionsForTest & {
          readonly systemPrompt?: { readonly append?: string };
        }
      )?.systemPrompt?.append;
      assert.equal(append?.includes("F5 switches between Default and Plan mode"), true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("starts fresh with instructions when the resume preflight reports absence", () => {
    const harness = makeHarness({
      probeResumableClaudeSession: () => Effect.succeed("absent"),
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const attempted = "550e8400-e29b-41d4-a716-446655440000";
      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: attempted,
          turnCount: 4,
          baseContextChars: 1_000,
          approximateConversationChars: 2_000,
          compactionRecommendationEmitted: true,
        },
        threadTitle: "Resume recovery",
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.resume, undefined);
      assert.notEqual(createInput?.options.sessionId, attempted);
      assert.equal(
        typeof (
          createInput?.options as
            | (ClaudeQueryOptionsForTest & {
                systemPrompt?: { append: string };
              })
            | undefined
        )?.systemPrompt?.append,
        "string",
      );
      const cursor = session.resumeCursor as Record<string, unknown>;
      assert.notEqual(cursor.resume, attempted);
      assert.equal(cursor.turnCount, 0);
      assert.equal("sessionId" in cursor, false);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  describe("persisted Claude resume points", () => {
    const sessionId = "550e8400-e29b-41d4-a716-446655440000";
    const saved = "123e4567-e89b-42d3-a456-426614174001";
    const missing = "123e4567-e89b-42d3-a456-426614174002";
    const cursor = {
      resume: sessionId,
      resumeSessionAt: missing,
      turnBoundaries: [
        { turnId: "old", assistantUuid: saved },
        { turnId: "new", assistantUuid: missing },
      ],
    };
    it.effect("falls back from a missing or broken checkpoint without resetting context", () => {
      const harness = makeHarness({
        readResumeTranscript: async () =>
          new Map([
            [saved, { uuid: saved, parentUuid: null }],
            [missing, { uuid: missing, parentUuid: "lost-parent" }],
          ]),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: { ...cursor, missingResumePoint: "obsolete-target" },
        });
        assert.equal(harness.getLastCreateQueryInput()?.options.resume, sessionId);
        assert.equal(harness.getLastCreateQueryInput()?.options.resumeSessionAt, saved);
        assert.equal((session.resumeCursor as Record<string, unknown>).missingResumePoint, missing);
        assert.equal((yield* adapter.readThread(THREAD_ID)).turns.length, 2);
      }).pipe(Effect.provide(harness.layer));
    });
    for (const checkpoint of ["mid-turn", "boundary-only", "unavailable"] as const) {
      it.effect(`preserves the full saved conversation for ${checkpoint} resumes`, () => {
        const harness = makeHarness({
          readResumeTranscript: async () => {
            if (checkpoint === "unavailable") throw new Error("storage unavailable");
            return new Map([[saved, { uuid: saved, parentUuid: null }]]);
          },
        });
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
            resumeCursor: {
              resume: sessionId,
              ...(checkpoint === "boundary-only" ? {} : { resumeSessionAt: saved }),
              turnBoundaries:
                checkpoint === "mid-turn" ? [] : [{ turnId: "old", assistantUuid: saved }],
            },
          });
          assert.equal(harness.getLastCreateQueryInput()?.options.resume, sessionId);
          assert.isUndefined(harness.getLastCreateQueryInput()?.options.resumeSessionAt);
        }).pipe(Effect.provide(harness.layer));
      });
    }
    it.effect("retries a missing checkpoint during startup before any prompt has been sent", () => {
      const harness = makeHarness({
        readResumeTranscript: async () =>
          new Map([
            [saved, { uuid: saved, parentUuid: null }],
            [missing, { uuid: missing, parentUuid: saved }],
          ]),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed: ProviderRuntimeEvent[] = [];
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              observed.push(event);
            }),
          ),
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: cursor,
        });
        harness.queries[0]!.emit({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: [`No message found with message.uuid of: ${missing}`],
          session_id: sessionId,
          uuid: "startup-error",
        } as unknown as SDKMessage);
        while (
          !observed.some(
            (event) =>
              event.type === "runtime.warning" && event.payload.message.includes("Retrying once"),
          )
        )
          yield* Effect.yieldNow;
        yield* TestClock.adjust("500 millis");
        while (harness.getCreateQueryInputs().length < 2) yield* Effect.yieldNow;
        assert.equal(harness.getLastCreateQueryInput()?.options.resumeSessionAt, saved);
        assert.equal(harness.getLastCreateQueryInput()?.options.resume, sessionId);
      }).pipe(Effect.provide(harness.layer));
    });
    it.effect("retries a missing resume point once, isolates stdin and caps total launches", () => {
      const harness = makeHarness({
        readResumeTranscript: async () =>
          new Map([
            [saved, { uuid: saved, parentUuid: null }],
            [missing, { uuid: missing, parentUuid: saved }],
          ]),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed: ProviderRuntimeEvent[] = [];
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              observed.push(event);
            }),
          ),
          Effect.forkChild,
        );
        const start = () =>
          adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
            resumeCursor: cursor,
          });
        const reject = (index: number, uuid: string) =>
          harness.queries[index]!.emit({
            type: "result",
            subtype: "error_during_execution",
            errors: [`No message found with message.uuid of: ${uuid}`],
            is_error: true,
            session_id: sessionId,
            uuid: `resume-error-${index}`,
          } as unknown as SDKMessage);
        yield* start();
        const oldPrompt = harness.getLastCreateQueryInput()!.prompt[Symbol.asyncIterator]();
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "continue", attachments: [] });
        const originalPrompt = yield* Effect.promise(() => oldPrompt.next());
        const abandonedTake = oldPrompt.next();
        reject(0, missing);
        while (
          !observed.some(
            (event) =>
              event.type === "runtime.warning" && event.payload.message.includes("Retrying once"),
          )
        )
          yield* Effect.yieldNow;
        yield* TestClock.adjust("500 millis");
        while (harness.getCreateQueryInputs().length < 2) yield* Effect.yieldNow;
        assert.equal(harness.getLastCreateQueryInput()?.options.resumeSessionAt, saved);
        assert.equal(harness.getLastCreateQueryInput()?.options.resume, sessionId);
        assert.equal((yield* Effect.promise(() => abandonedTake)).done, true);
        const replay = yield* Effect.promise(() =>
          harness.getLastCreateQueryInput()!.prompt[Symbol.asyncIterator]().next(),
        );
        assert.deepEqual(replay.value, originalPrompt.value);
        reject(1, saved);
        while (!observed.some((event) => event.type === "session.exited")) yield* Effect.yieldNow;
        assert.equal(harness.getCreateQueryInputs().length, 2);
        const failure = observed.find((event) => event.type === "runtime.error");
        assert.isDefined(failure);
        if (failure?.type === "runtime.error")
          assert.include(failure.payload.message, "Repair transcript");
        const thirdStart = yield* start().pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(thirdStart);
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "continue", attachments: [] });
        reject(2, missing);
        while (observed.filter((event) => event.type === "session.exited").length < 2)
          yield* Effect.yieldNow;
        assert.equal(harness.getCreateQueryInputs().length, 3);
        assert.equal((yield* Effect.exit(start()))._tag, "Failure");
        assert.equal(harness.getCreateQueryInputs().length, 3);
        assert.equal(observed.filter((event) => event.type === "runtime.error").length, 2);
      }).pipe(Effect.provide(harness.layer));
    });
    it.effect("does not replay a completed result-only prompt during recovery", () => {
      const harness = makeHarness({
        readResumeTranscript: async () =>
          new Map([
            [saved, { uuid: saved, parentUuid: null }],
            [missing, { uuid: missing, parentUuid: saved }],
          ]),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            observed.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: cursor,
        });
        const firstIterator = harness.getLastCreateQueryInput()!.prompt[Symbol.asyncIterator]();
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "/status" });
        yield* Effect.promise(() => firstIterator.next());
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          uuid: "local-command-result",
          session_id: sessionId,
          total_cost_usd: 0,
          usage: {},
        } as unknown as SDKMessage);
        while (!observed.some((event) => event.type === "turn.completed")) yield* Effect.yieldNow;
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "current prompt" });
        const current = yield* Effect.promise(() => firstIterator.next());
        harness.query.emit({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: [`No message found with message.uuid of: ${missing}`],
          session_id: sessionId,
          uuid: "recovery-error",
        } as unknown as SDKMessage);
        while (
          !observed.some(
            (event) =>
              event.type === "runtime.warning" && event.payload.message.includes("Retrying once"),
          )
        )
          yield* Effect.yieldNow;
        yield* TestClock.adjust("500 millis");
        while (harness.getCreateQueryInputs().length < 2) yield* Effect.yieldNow;
        const replay = yield* Effect.promise(() =>
          harness.getLastCreateQueryInput()!.prompt[Symbol.asyncIterator]().next(),
        );
        assert.deepEqual(replay.value, current.value);
      }).pipe(Effect.provide(harness.layer));
    });
    it.effect("reports repair cancellation during the recovery delay without relaunching", () => {
      const harness = makeHarness({
        readResumeTranscript: async () =>
          new Map([
            [saved, { uuid: saved, parentUuid: null }],
            [missing, { uuid: missing, parentUuid: saved }],
          ]),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            observed.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: cursor,
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "current prompt" });
        harness.query.emit({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: [`No message found with message.uuid of: ${missing}`],
          session_id: sessionId,
          uuid: "recovery-error",
        } as unknown as SDKMessage);
        while (
          !observed.some(
            (event) =>
              event.type === "runtime.warning" && event.payload.message.includes("Retrying once"),
          )
        )
          yield* Effect.yieldNow;
        const release = beginClaudeTranscriptMaintenance(sessionId);
        yield* Effect.addFinalizer(() => Effect.sync(release));
        yield* TestClock.adjust("500 millis");
        while (!observed.some((event) => event.type === "session.exited")) yield* Effect.yieldNow;
        assert.equal(harness.getCreateQueryInputs().length, 1);
        const failure = observed.find((event) => event.type === "runtime.error");
        assert.isDefined(failure);
        if (failure?.type === "runtime.error")
          assert.include(failure.payload.message, "repair started during resume recovery");
      }).pipe(Effect.provide(harness.layer));
    });
    // `missing` is saved but sits on a branch that forks off the chain the CLI
    // loads, because a stray entry under `saved` is the newest leaf.
    const stray = "123e4567-e89b-42d3-a456-426614174003";
    const linearEntries = () =>
      new Map<string, Record<string, unknown>>([
        [saved, { uuid: saved, parentUuid: null, type: "assistant" }],
        [missing, { uuid: missing, parentUuid: saved, type: "assistant" }],
      ]);
    const forkedEntries = () =>
      linearEntries().set(stray, { uuid: stray, parentUuid: saved, type: "assistant" });
    // Only dequeued task notifications have forked a transcript.
    const notify = (harness: ReturnType<typeof makeHarness>) =>
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "task-fork-check",
        status: "completed",
        session_id: sessionId,
        uuid: "task-fork-check-notification",
      } as unknown as SDKMessage);
    it.effect("lets the CLI decide when the resume point looks forked at startup", () => {
      const harness = makeHarness({ readResumeTranscript: async () => forkedEntries() });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: cursor,
        });
        // The loader model can disagree with the CLI, so it never blocks the start.
        assert.equal(harness.getCreateQueryInputs().length, 1);
        assert.equal(harness.getLastCreateQueryInput()?.options.resumeSessionAt, missing);
      }).pipe(Effect.provide(harness.layer));
    });
    it.effect("stops resume recovery at a fork and reports the send as not sent", () => {
      let reads = 0;
      const harness = makeHarness({
        resumeConfirmationTimeoutMs: 5_000,
        // The fork appears after startup validation, as when Claude writes it
        // while the thread is idle.
        readResumeTranscript: async () => (reads++ === 0 ? linearEntries() : forkedEntries()),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            observed.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: cursor,
        });
        const send = yield* adapter
          .sendTurn({ threadId: THREAD_ID, input: "continue", attachments: [] })
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
        harness.query.emit({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: [`No message found with message.uuid of: ${missing}`],
          session_id: sessionId,
          uuid: "forked-resume-error",
        } as unknown as SDKMessage);
        const exit = yield* Fiber.join(send);
        assert.equal(exit._tag, "Failure");
        if (exit._tag !== "Failure") return;
        const error = Cause.squash(exit.cause);
        assert.isTrue(Schema.is(ProviderAdapterRequestError)(error));
        if (!Schema.is(ProviderAdapterRequestError)(error)) return;
        assert.include(error.detail, "transcript forked");
        assert.equal(error.deliveryCertainty, "not_sent");
        assert.equal(error.deliveryRetryable, false);
        while (!observed.some((event) => event.type === "session.exited")) yield* Effect.yieldNow;
        yield* TestClock.adjust("1 second");
        assert.equal(harness.getCreateQueryInputs().length, 1);
        assert.isFalse(
          observed.some(
            (event) =>
              event.type === "runtime.warning" && event.payload.message.includes("Retrying once"),
          ),
        );
        const failure = observed.find((event) => event.type === "runtime.error");
        if (failure?.type === "runtime.error")
          assert.include(failure.payload.message, "transcript forked");
        else assert.fail("Expected a runtime error naming the fork");
        const exited = observed.findLast((event) => event.type === "session.exited");
        const exitedCursor = exited?.resumeCursor as Record<string, unknown> | undefined;
        assert.deepEqual(exitedCursor?.transcriptFork, { target: missing, activeLeaf: stray });
      }).pipe(Effect.provide(harness.layer));
    });
    it.effect("warns once when Claude forks the transcript while the thread is idle", () => {
      let reads = 0;
      const harness = makeHarness({
        readResumeTranscript: async () => (reads++ === 0 ? linearEntries() : forkedEntries()),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            observed.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: cursor,
        });
        const forkWarnings = () =>
          observed.filter(
            (event) =>
              event.type === "runtime.warning" &&
              event.payload.message.includes("Claude forked this transcript"),
          );
        const idle = (uuid: string) =>
          harness.query.emit({
            type: "system",
            subtype: "session_state_changed",
            state: "idle",
            session_id: sessionId,
            uuid,
          } as unknown as SDKMessage);
        notify(harness);
        idle("idle-1");
        while (forkWarnings().length === 0)
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
        const [warning] = forkWarnings();
        if (warning?.type === "runtime.warning")
          assert.deepEqual(warning.payload.detail, { target: missing, activeLeaf: stray });
        notify(harness);
        idle("idle-2");
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
        assert.equal(forkWarnings().length, 1);
        const liveCursor = (yield* adapter.listSessions())[0]?.resumeCursor as
          | Record<string, unknown>
          | undefined;
        assert.deepEqual(liveCursor?.transcriptFork, { target: missing, activeLeaf: stray });
      }).pipe(Effect.provide(harness.layer));
    });
    it.effect("does not read the transcript when idle without task notifications", () => {
      let reads = 0;
      const harness = makeHarness({
        readResumeTranscript: async () => (reads++, forkedEntries()),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: cursor,
        });
        harness.query.emit({
          type: "system",
          subtype: "session_state_changed",
          state: "idle",
          session_id: sessionId,
          uuid: "idle-without-notification",
        } as unknown as SDKMessage);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
        assert.equal(reads, 1);
      }).pipe(Effect.provide(harness.layer));
    });
    // History before a compaction is a separate root, not a fork.
    const compactedEntries = () =>
      new Map<string, Record<string, unknown>>([
        [stray, { uuid: stray, parentUuid: null, type: "assistant" }],
        [
          "compact",
          { uuid: "compact", parentUuid: null, type: "system", subtype: "compact_boundary" },
        ],
        [saved, { uuid: saved, parentUuid: "compact", type: "assistant" }],
        [missing, { uuid: missing, parentUuid: saved, type: "assistant" }],
      ]);
    for (const [name, entries] of [
      ["a transcript without branches", linearEntries],
      ["history detached before a compaction", compactedEntries],
    ] as const)
      it.effect(`does not warn about a fork for ${name}`, () => {
        let reads = 0;
        const harness = makeHarness({ readResumeTranscript: async () => (reads++, entries()) });
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const observed: ProviderRuntimeEvent[] = [];
          yield* Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              observed.push(event);
            }),
          ).pipe(Effect.forkChild);
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
            resumeCursor: cursor,
          });
          notify(harness);
          harness.query.emit({
            type: "system",
            subtype: "session_state_changed",
            state: "idle",
            session_id: sessionId,
            uuid: `idle-${name}`,
          } as unknown as SDKMessage);
          while (reads < 2)
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
          assert.isFalse(
            observed.some(
              (event) =>
                event.type === "runtime.warning" &&
                event.payload.message.includes("Claude forked this transcript"),
            ),
          );
        }).pipe(Effect.provide(harness.layer));
      });
    const controlRequests = [
      {
        method: "setModel",
        turn: { model: "claude-opus-4-6" },
        hold: (query: FakeClaudeQuery, wait: Promise<void>) => {
          query.setModelWait = wait;
        },
      },
      {
        method: "applyFlagSettings",
        turn: { model: "claude-opus-4-6" },
        hold: (query: FakeClaudeQuery, wait: Promise<void>) => {
          query.applyFlagSettingsWait = wait;
        },
      },
      {
        method: "setPermissionMode",
        turn: { interactionMode: "plan" as const },
        hold: (query: FakeClaudeQuery, wait: Promise<void>) => {
          query.setPermissionModeWait = wait;
        },
      },
    ];
    for (const control of controlRequests)
      it.effect(`reports a send as not sent when Claude exits during ${control.method}`, () => {
        const harness = makeHarness({
          resumeConfirmationTimeoutMs: 5_000,
          readResumeTranscript: async () => linearEntries(),
        });
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
            resumeCursor: { resume: sessionId },
          });
          let closeQuery!: (cause: unknown) => void;
          control.hold(
            harness.query,
            new Promise((_, reject) => {
              closeQuery = reject;
            }),
          );
          const send = yield* adapter
            .sendTurn({
              threadId: THREAD_ID,
              input: "continue",
              ...control.turn,
              attachments: [],
            })
            .pipe(Effect.exit, Effect.forkChild);
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
          // The SDK rejects pending control requests when the CLI exits, which can
          // happen before the stream delivers the resume error.
          closeQuery(new Error("Query closed before response received"));
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
          harness.query.emit({
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            errors: [`No message found with message.uuid of: ${missing}`],
            session_id: sessionId,
            uuid: "control-request-resume-error",
          } as unknown as SDKMessage);
          const exit = yield* Fiber.join(send);
          assert.equal(exit._tag, "Failure");
          if (exit._tag !== "Failure") return;
          const error = Cause.squash(exit.cause);
          assert.isTrue(Schema.is(ProviderAdapterRequestError)(error));
          if (!Schema.is(ProviderAdapterRequestError)(error)) return;
          assert.equal(error.method, "turn/start");
          assert.equal(error.deliveryCertainty, "not_sent");
          assert.equal(error.deliveryRetryable, false);
          assert.include(error.detail, "could not load the saved conversation");
        }).pipe(Effect.provide(harness.layer));
      });
    it.effect("keeps a control request failure while Claude is still running", () => {
      const harness = makeHarness({ readResumeTranscript: async () => linearEntries() });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: { resume: sessionId },
        });
        const failure = Promise.reject(new Error("model claude-x not found"));
        failure.catch(() => {});
        harness.query.setModelWait = failure;
        const exit = yield* Effect.exit(
          adapter.sendTurn({
            threadId: THREAD_ID,
            input: "continue",
            model: "claude-opus-4-6",
            attachments: [],
          }),
        );
        assert.equal(exit._tag, "Failure");
        if (exit._tag !== "Failure") return;
        // A deterministic failure must not become a retryable "not sent".
        const error = Cause.squash(exit.cause);
        assert.isFalse(
          Schema.is(ProviderAdapterRequestError)(error) && error.deliveryCertainty === "not_sent",
        );
      }).pipe(Effect.provide(harness.layer));
    });
    it.effect("does not block Stop while a send waits for the resume outcome", () => {
      const harness = makeHarness({
        resumeConfirmationTimeoutMs: 5_000,
        readResumeTranscript: async () => linearEntries(),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: { resume: sessionId },
        });
        let closeQuery!: (cause: unknown) => void;
        harness.query.setModelWait = new Promise((_, reject) => {
          closeQuery = reject;
        });
        const send = yield* adapter
          .sendTurn({
            threadId: THREAD_ID,
            input: "continue",
            model: "claude-opus-4-6",
            attachments: [],
          })
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
        closeQuery(new Error("Query closed before response received"));
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
        // The send now waits up to 3 seconds of test time for the resume
        // outcome. Stop must not queue behind that wait.
        const stopped = yield* Effect.raceFirst(
          adapter.stopSession(THREAD_ID).pipe(Effect.as("stopped")),
          Effect.promise(
            () => new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 1_000)),
          ),
        );
        assert.equal(stopped, "stopped");
        yield* TestClock.adjust("5 seconds");
        const exit = yield* Fiber.join(send);
        assert.equal(exit._tag, "Failure");
      }).pipe(Effect.provide(harness.layer));
    });
    describe("when another tool moved the transcript's beginning", () => {
      const row = (uuid: string, parentUuid: string | null, type: "user" | "assistant") =>
        JSON.stringify({
          uuid,
          parentUuid,
          type,
          sessionId,
          isSidechain: false,
          message: { role: type, content: [{ type: "text", text: uuid }] },
        });
      const head = `${row("root-row", null, "user")}\n${row(saved, "root-row", "assistant")}\n`;
      const tail = `${row("user-row", saved, "user")}\n${row(missing, "user-row", "assistant")}\n`;
      const withMovedHead = <A, E, R>(
        moved: boolean,
        use: (file: string, configDir: string) => Effect.Effect<A, E, R>,
      ) =>
        Effect.suspend(() => {
          const configDir = mkdtempSync(path.join(os.tmpdir(), "f5-claude-rejoin-"));
          const dir = path.join(configDir, "projects", "-project");
          mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `${sessionId}.jsonl`);
          if (moved) writeFileSync(`${file}.bak`, head);
          writeFileSync(file, tail);
          return use(file, configDir).pipe(
            Effect.ensuring(Effect.sync(() => rmSync(configDir, { recursive: true, force: true }))),
          );
        });

      it.effect("rejoins the moved copy and resumes at the saved turn", () =>
        withMovedHead(true, (file, configDir) => {
          const harness = makeHarness({
            readResumeTranscriptFromDisk: true,
            processEnvironment: { HOME: configDir, CLAUDE_CONFIG_DIR: configDir },
          });
          return Effect.gen(function* () {
            const adapter = yield* ClaudeAdapter;
            const observed: ProviderRuntimeEvent[] = [];
            yield* Stream.runForEach(adapter.streamEvents, (event) =>
              Effect.sync(() => {
                observed.push(event);
              }),
            ).pipe(Effect.forkChild);
            const session = yield* adapter.startSession({
              threadId: THREAD_ID,
              provider: "claudeAgent",
              runtimeMode: "full-access",
              resumeCursor: cursor,
            });
            assert.equal(readFileSync(file, "utf8"), head + tail);
            assert.equal(readFileSync(`${file}.bak`, "utf8"), head);
            assert.equal(harness.getLastCreateQueryInput()?.options.resume, sessionId);
            assert.equal(harness.getLastCreateQueryInput()?.options.resumeSessionAt, missing);
            assert.isString(
              (session.resumeCursor as Record<string, unknown>).transcriptRepairBackupId,
            );
            while (
              !observed.some(
                (event) =>
                  event.type === "runtime.warning" &&
                  event.payload.message.includes("Rejoined Claude transcript"),
              )
            )
              yield* Effect.yieldNow;
            yield* adapter.stopSession(THREAD_ID);
          }).pipe(Effect.provide(harness.layer));
        }),
      );

      it.effect("still fails without starting the CLI when no moved copy exists", () =>
        withMovedHead(false, (file, configDir) => {
          const harness = makeHarness({
            readResumeTranscriptFromDisk: true,
            processEnvironment: { HOME: configDir, CLAUDE_CONFIG_DIR: configDir },
          });
          return Effect.gen(function* () {
            const adapter = yield* ClaudeAdapter;
            const exit = yield* Effect.exit(
              adapter.startSession({
                threadId: THREAD_ID,
                provider: "claudeAgent",
                runtimeMode: "full-access",
                resumeCursor: cursor,
              }),
            );
            assert.equal(exit._tag, "Failure");
            assert.include(String(exit), "complete parent chain");
            assert.equal(readFileSync(file, "utf8"), tail);
            assert.equal(harness.getCreateQueryInputs().length, 0);
          }).pipe(Effect.provide(harness.layer));
        }),
      );

      it.effect("leaves the transcript alone while a live session may still write it", () =>
        withMovedHead(true, (file, configDir) => {
          const harness = makeHarness({
            readResumeTranscriptFromDisk: true,
            processEnvironment: { HOME: configDir, CLAUDE_CONFIG_DIR: configDir },
          });
          return Effect.gen(function* () {
            const adapter = yield* ClaudeAdapter;
            yield* adapter.startSession({
              threadId: THREAD_ID,
              provider: "claudeAgent",
              runtimeMode: "full-access",
            });
            const exit = yield* Effect.exit(
              adapter.startSession({
                threadId: THREAD_ID,
                provider: "claudeAgent",
                runtimeMode: "full-access",
                resumeCursor: cursor,
              }),
            );
            assert.equal(exit._tag, "Failure");
            assert.equal(readFileSync(file, "utf8"), tail);
            yield* adapter.stopSession(THREAD_ID).pipe(Effect.ignore);
          }).pipe(Effect.provide(harness.layer));
        }),
      );

      it.effect("does not rejoin or start the CLI while another repair holds the lock", () =>
        withMovedHead(true, (file, configDir) => {
          const harness = makeHarness({
            readResumeTranscriptFromDisk: true,
            processEnvironment: { HOME: configDir, CLAUDE_CONFIG_DIR: configDir },
          });
          return Effect.gen(function* () {
            const adapter = yield* ClaudeAdapter;
            const release = beginClaudeTranscriptMaintenance(sessionId);
            const exit = yield* Effect.exit(
              adapter.startSession({
                threadId: THREAD_ID,
                provider: "claudeAgent",
                runtimeMode: "full-access",
                resumeCursor: cursor,
              }),
            ).pipe(Effect.ensuring(Effect.sync(release)));
            assert.equal(exit._tag, "Failure");
            assert.include(String(exit), "Claude transcript repair is in progress");
            assert.equal(readFileSync(file, "utf8"), tail);
            assert.equal(harness.getCreateQueryInputs().length, 0);
          }).pipe(Effect.provide(harness.layer));
        }),
      );
    });

    it.effect("caps repeated failed preflights and permits retry after transcript repair", () => {
      const harness = makeHarness({ readResumeTranscript: async () => new Map() });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const start = (resumeCursor: unknown = cursor) =>
          adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
            resumeCursor,
          });
        assert.equal((yield* Effect.exit(start()))._tag, "Failure");
        const second = yield* start().pipe(Effect.exit, Effect.forkChild);
        yield* TestClock.adjust("500 millis");
        assert.equal((yield* Fiber.join(second))._tag, "Failure");
        const third = yield* start().pipe(Effect.exit, Effect.forkChild);
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Fiber.join(third))._tag, "Failure");
        const capped = yield* Effect.exit(start());
        assert.equal(capped._tag, "Failure");
        assert.equal(harness.getCreateQueryInputs().length, 0);
        // A completed repair changes this durable generation and lifts the cap.
        const reset = yield* Effect.exit(
          start({ resume: sessionId, resumeRecoveryGeneration: "repaired" }),
        );
        assert.equal(reset._tag, "Success");
        assert.equal(harness.getCreateQueryInputs().length, 1);
        yield* adapter.stopSession(THREAD_ID);
        assert.equal((yield* Effect.exit(start(undefined)))._tag, "Failure");
        // A fresh launch does not consume or inherit the broken resume cap.
        const fresh = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        assert.equal(fresh.status, "ready");
        assert.isUndefined(harness.getLastCreateQueryInput()?.options.resume);
      }).pipe(Effect.provide(harness.layer));
    });
  });

  describe("resume preflight transcript probe", () => {
    const probeSessionId = "550e8400-e29b-41d4-a716-446655440000";

    const withClaudeConfigDir = <A, E, R>(
      use: (configDir: string) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const configDir = mkdtempSync(path.join(os.tmpdir(), "f5-claude-config-"));
        return use(configDir).pipe(
          Effect.ensuring(Effect.sync(() => rmSync(configDir, { recursive: true, force: true }))),
        );
      });

    const writeTranscript = (
      configDir: string,
      projectDir: string,
      sessionId: string,
      contents = '{"type":"user","message":{"role":"user","content":"hello"}}\n',
    ) => {
      const dir = path.join(configDir, "projects", projectDir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, `${sessionId}.jsonl`), contents);
    };

    const probeInput = (claudeConfigDir: string): ClaudeSessionProbeInput => ({
      sessionId: probeSessionId,
      claudeConfigDir,
    });

    const noLines = (): AsyncIterable<string> => (async function* () {})();

    it.effect("reports present when any project dir holds the transcript", () =>
      withClaudeConfigDir((configDir) =>
        Effect.gen(function* () {
          writeTranscript(configDir, "-unrelated-project", "some-other-session");
          writeTranscript(configDir, "-a-different-cwd", probeSessionId);

          assert.equal(yield* probeClaudeSessionAvailability(probeInput(configDir)), "present");
        }),
      ),
    );

    it.effect("reports present for a conversation record containing U+2028", () =>
      withClaudeConfigDir((configDir) =>
        Effect.gen(function* () {
          writeTranscript(
            configDir,
            "-Users-me-project",
            probeSessionId,
            `${JSON.stringify({ type: "assistant", text: `a${String.fromCharCode(0x2028)}b` })}\n`,
          );

          assert.equal(yield* probeClaudeSessionAvailability(probeInput(configDir)), "present");
        }),
      ),
    );

    it.effect("reports absent only when the readable store lacks the transcript", () =>
      withClaudeConfigDir((configDir) =>
        Effect.gen(function* () {
          writeTranscript(configDir, "-Users-me-project", "some-other-session");

          assert.equal(yield* probeClaudeSessionAvailability(probeInput(configDir)), "absent");
        }),
      ),
    );

    it.effect("does not treat an empty transcript as resumable", () =>
      withClaudeConfigDir((configDir) =>
        Effect.gen(function* () {
          writeTranscript(configDir, "-Users-me-project", probeSessionId, "");

          assert.equal(yield* probeClaudeSessionAvailability(probeInput(configDir)), "absent");
        }),
      ),
    );

    it.effect("does not treat a metadata-only transcript as resumable", () =>
      withClaudeConfigDir((configDir) =>
        Effect.gen(function* () {
          writeTranscript(
            configDir,
            "-Users-me-project",
            probeSessionId,
            [
              '{"type":"last-prompt","lastPrompt":"hello"}',
              '{"type":"atis-latch","atis":""}',
              '{"type":"cost-state","totalCostUSD":0}',
              '{"type":"system","subtype":"init"}',
              '{"type":"queue-operation","operation":"enqueue"}',
              '{"type":"summary","summary":"x"}',
              '{"type":"file-history-snapshot","snapshot":{}}',
              "",
            ].join("\n"),
          );

          assert.equal(yield* probeClaudeSessionAvailability(probeInput(configDir)), "absent");
        }),
      ),
    );

    it.effect("finds a conversation entry after leading metadata lines", () =>
      withClaudeConfigDir((configDir) =>
        Effect.gen(function* () {
          writeTranscript(
            configDir,
            "-Users-me-project",
            probeSessionId,
            '{"type":"summary","summary":"x"}\r\n{"type":"user","message":{}}\r\n{"type":"assis',
          );

          assert.equal(yield* probeClaudeSessionAvailability(probeInput(configDir)), "present");
        }),
      ),
    );

    it.effect("reports unknown when only an unparseable line could hold the conversation", () =>
      withClaudeConfigDir((configDir) =>
        Effect.gen(function* () {
          writeTranscript(
            configDir,
            "-Users-me-project",
            probeSessionId,
            '{"type":"summary","summary":"x"}\n{"type":"user","mess',
          );

          assert.equal(yield* probeClaudeSessionAvailability(probeInput(configDir)), "unknown");
        }),
      ),
    );

    it.effect("ignores stray regular files in the projects store", () =>
      withClaudeConfigDir((configDir) =>
        Effect.gen(function* () {
          writeTranscript(configDir, "-Users-me-project", "some-other-session");
          writeFileSync(path.join(configDir, "projects", ".DS_Store"), "junk");

          assert.equal(yield* probeClaudeSessionAvailability(probeInput(configDir)), "absent");

          writeTranscript(configDir, "-a-different-cwd", probeSessionId);

          assert.equal(yield* probeClaudeSessionAvailability(probeInput(configDir)), "present");
        }),
      ),
    );

    it.effect("reports unknown when the config dir has no projects store", () =>
      withClaudeConfigDir((configDir) =>
        Effect.gen(function* () {
          // Regression guard: probing the wrong config dir used to report
          // "absent" and silently discard the conversation.
          assert.equal(yield* probeClaudeSessionAvailability(probeInput(configDir)), "unknown");
        }),
      ),
    );

    it.effect("treats unreadable stores, stat failures, and timeouts as unknown", () =>
      Effect.gen(function* () {
        const accessDenied = Object.assign(new Error("permission denied"), { code: "EACCES" });
        const unreadableStore: ClaudeSessionStoreFs = {
          readdir: () => Promise.reject(accessDenied),
          stat: () => Promise.reject(new Error("unreachable")),
          readLines: noLines,
        };
        const unreadableProject: ClaudeSessionStoreFs = {
          readdir: () => Promise.resolve(["-a", "-b"]),
          stat: (target) =>
            target.includes(`${path.sep}-a${path.sep}`)
              ? Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }))
              : Promise.reject(accessDenied),
          readLines: noLines,
        };
        const hangingStore: ClaudeSessionStoreFs = {
          readdir: () => new Promise<never>(() => {}),
          stat: () => new Promise<never>(() => {}),
          readLines: noLines,
        };

        const unreadable = yield* probeClaudeSessionAvailability(
          probeInput("/claude"),
          unreadableStore,
        );
        const statFailed = yield* probeClaudeSessionAvailability(
          probeInput("/claude"),
          unreadableProject,
        );
        const timeoutFiber = yield* probeClaudeSessionAvailability(
          probeInput("/claude"),
          hangingStore,
          5,
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("5 millis");
        const timedOut = yield* Fiber.join(timeoutFiber);

        assert.equal(unreadable, "unknown");
        assert.equal(statFailed, "unknown");
        assert.equal(timedOut, "unknown");
      }),
    );

    it("resolves the config dir with the CLI's precedence", () => {
      assert.equal(
        resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: "/isolated/.claude", HOME: "/home/me" }),
        path.resolve("/isolated/.claude"),
      );
      assert.equal(
        resolveClaudeConfigDir({ HOME: "/home/me" }, undefined, "linux"),
        path.resolve("/home/me", ".claude"),
      );
      assert.equal(
        resolveClaudeConfigDir({ HOME: "" }, undefined, "linux"),
        path.join(os.homedir(), ".claude"),
      );
      assert.equal(resolveClaudeConfigDir({}), path.join(os.homedir(), ".claude"));
    });

    it("reads USERPROFILE instead of HOME for the default dir on Windows", () => {
      // Git Bash and MSYS set HOME, but the CLI's os.homedir() reads USERPROFILE.
      assert.equal(
        resolveClaudeConfigDir(
          { HOME: "/msys/home/me", USERPROFILE: "/users/me" },
          undefined,
          "win32",
        ),
        path.resolve("/users/me", ".claude"),
      );
      assert.equal(
        resolveClaudeConfigDir(
          { CLAUDE_CONFIG_DIR: "/isolated/.claude", USERPROFILE: "/users/me" },
          undefined,
          "win32",
        ),
        path.resolve("/isolated/.claude"),
      );
    });

    it("keeps CLAUDE_CONFIG_DIR as the CLI does, NFC-normalized and untrimmed", () => {
      const childCwd = path.resolve("/work/project");
      const decomposed = "/profiles/café/.claude";
      assert.equal(
        resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: decomposed }, childCwd),
        path.resolve(decomposed.normalize("NFC")),
      );
      assert.equal(
        resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: " spaced " }, childCwd),
        path.join(childCwd, " spaced "),
      );
    });

    it("resolves a relative config dir against the CLI child's cwd", () => {
      const childCwd = path.resolve("/work/project");
      assert.equal(
        resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: ".claude-profile" }, childCwd),
        path.join(childCwd, ".claude-profile"),
      );
      assert.equal(
        resolveClaudeConfigDir({ HOME: "relative-home", USERPROFILE: "relative-home" }, childCwd),
        path.join(childCwd, "relative-home", ".claude"),
      );
      assert.equal(
        resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: ".claude-profile" }),
        path.resolve(".claude-profile"),
      );
      assert.equal(
        resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: "/isolated/.claude" }, childCwd),
        path.resolve("/isolated/.claude"),
      );
    });

    it.effect("probes the provider environment's config dir, not the server's", () => {
      const probeCalls: Array<ClaudeSessionProbeInput> = [];
      const harness = makeHarness({
        processEnvironment: { CLAUDE_CONFIG_DIR: "/profiles/abc/provider-homes/claude/.claude" },
        probeResumableClaudeSession: (input) => {
          probeCalls.push(input);
          return Effect.succeed("present" as const);
        },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: RESUME_THREAD_ID,
          provider: "claudeAgent",
          resumeCursor: { threadId: RESUME_THREAD_ID, resume: probeSessionId, turnCount: 2 },
          runtimeMode: "full-access",
        });

        assert.equal(probeCalls.length, 1);
        assert.equal(probeCalls[0]?.sessionId, probeSessionId);
        assert.equal(
          probeCalls[0]?.claudeConfigDir,
          path.resolve("/profiles/abc/provider-homes/claude/.claude"),
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("probes a relative config dir under the session cwd, not the server cwd", () => {
      const probeCalls: Array<ClaudeSessionProbeInput> = [];
      const sessionCwd = path.resolve("/work/project");
      const harness = makeHarness({
        processEnvironment: { CLAUDE_CONFIG_DIR: ".claude-local" },
        probeResumableClaudeSession: (input) => {
          probeCalls.push(input);
          return Effect.succeed("present" as const);
        },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: RESUME_THREAD_ID,
          provider: "claudeAgent",
          cwd: sessionCwd,
          resumeCursor: { threadId: RESUME_THREAD_ID, resume: probeSessionId, turnCount: 2 },
          runtimeMode: "full-access",
        });

        assert.notEqual(process.cwd(), sessionCwd);
        assert.equal(probeCalls[0]?.claudeConfigDir, path.join(sessionCwd, ".claude-local"));
        const createInput = harness.getLastCreateQueryInput();
        assert.equal(createInput?.options.cwd, sessionCwd);
        assert.equal(createInput?.options.env?.CLAUDE_CONFIG_DIR, ".claude-local");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("resumes a transcript stored under an isolated CLAUDE_CONFIG_DIR", () =>
      withClaudeConfigDir((configDir) => {
        writeTranscript(configDir, "-Users-me-project", probeSessionId);
        const harness = makeHarness({
          processEnvironment: { CLAUDE_CONFIG_DIR: configDir },
          probeResumableClaudeSession: (input) => probeClaudeSessionAvailability(input),
        });
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const session = yield* adapter.startSession({
            threadId: RESUME_THREAD_ID,
            provider: "claudeAgent",
            resumeCursor: { threadId: RESUME_THREAD_ID, resume: probeSessionId, turnCount: 3 },
            runtimeMode: "full-access",
          });

          const createInput = harness.getLastCreateQueryInput();
          assert.equal(createInput?.options.resume, probeSessionId);
          assert.equal(createInput?.options.sessionId, undefined);
          assert.equal((session.resumeCursor as Record<string, unknown>).turnCount, 3);
          const firstEvent = yield* Stream.runHead(adapter.streamEvents);
          assert.equal(firstEvent._tag, "Some");
          if (firstEvent._tag !== "Some" || firstEvent.value.type !== "session.started") {
            assert.fail("Expected session.started without a context reset warning.");
          }
          assert.deepEqual(firstEvent.value.payload, { resume: probeSessionId });
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      }),
    );
  });

  it.effect("surfaces a non-UUID resume cursor and starts fresh", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: "not-a-uuid",
          turnCount: 7,
        },
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.resume, undefined);
      assert.equal(typeof createInput?.options.sessionId, "string");
      const warning = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(warning._tag, "Some");
      if (warning._tag === "Some" && warning.value.type === "runtime.warning") {
        assert.equal(warning.value.payload.category, "provider");
        assert.equal(warning.value.payload.actionable, true);
      } else {
        assert.fail("Expected the context reset warning before session startup events.");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("invalidates a rejected resume so the next start is fresh", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const attempted = "550e8400-e29b-41d4-a716-446655440000";
      const events: Array<ProviderRuntimeEvent> = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: attempted,
          resumeRecoveryGeneration: "repair-generation",
          missingResumePoint: "obsolete",
          transcriptRepairBackupId: "obsolete-backup",
          turnCount: 5,
          baseContextChars: 1_000,
          approximateConversationChars: 2_000,
          compactionRecommendationEmitted: true,
        },
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "continue",
        attachments: [],
      });
      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [`No conversation found with session ID: ${attempted}`],
        session_id: attempted,
        uuid: "resume-error-result",
      } as unknown as SDKMessage);
      harness.query.fail(new Error(`No conversation found with session ID: ${attempted}`));
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));

      const completed = events.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type !== "turn.completed") return;
      const cursor = completed.resumeCursor as Record<string, unknown>;
      assert.equal(cursor.resumeRecoveryGeneration, "repair-generation");
      assert.equal("missingResumePoint" in cursor, false);
      assert.equal("transcriptRepairBackupId" in cursor, false);
      assert.equal("resume" in cursor, false);
      assert.equal("sessionId" in cursor, false);
      assert.equal(cursor.turnCount, 0);
      assert.equal(cursor.baseContextChars, 0);
      assert.equal(cursor.approximateConversationChars, 0);
      assert.equal(cursor.compactionRecommendationEmitted, false);

      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: cursor,
        threadTitle: "Recovered thread",
        runtimeMode: "full-access",
      });
      const secondCreate = harness.getCreateQueryInputs()[1];
      assert.equal(secondCreate?.options.resume, undefined);
      assert.equal(typeof secondCreate?.options.sessionId, "string");
      assert.equal(
        typeof (
          secondCreate?.options as
            | (ClaudeQueryOptionsForTest & {
                systemPrompt?: { append: string };
              })
            | undefined
        )?.systemPrompt?.append,
        "string",
      );
      yield* Fiber.interrupt(eventFiber);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps a resume token after the resumed session is confirmed", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const attempted = "550e8400-e29b-41d4-a716-446655440000";
      const events: Array<ProviderRuntimeEvent> = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);
      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: { threadId: RESUME_THREAD_ID, resume: attempted },
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: RESUME_THREAD_ID,
        input: "continue",
        attachments: [],
      });
      harness.query.emit({
        type: "assistant",
        session_id: attempted,
        uuid: "confirmed-assistant",
        parent_tool_use_id: null,
        message: { id: "confirmed-message", content: [{ type: "text", text: "ready" }] },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [`No conversation found with session ID: ${attempted}`],
        session_id: attempted,
        uuid: "confirmed-error-result",
      } as unknown as SDKMessage);
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

      const completed = events.findLast((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") {
        assert.equal((completed.resumeCursor as { resume?: string }).resume, attempted);
      }
      yield* Fiber.interrupt(eventFiber);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "writes the CLI exit code and stderr tail to the provider log when a session ends",
    () => {
      const nativeEvents: Array<{
        readonly event: { readonly method: string; readonly payload: Record<string, unknown> };
      }> = [];
      const harness = makeHarness({
        nativeEventLogger: {
          filePath: "memory://claude-native-events",
          write: (event) => {
            nativeEvents.push(event as (typeof nativeEvents)[number]);
            return Effect.void;
          },
          close: () => Effect.void,
        },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        const options = harness.getLastCreateQueryInput()?.options as
          | { stderr?: (data: string) => void }
          | undefined;
        const stderr = options?.stderr;
        assert.equal(typeof stderr, "function");
        stderr?.("ENOSPC: no space left on device\n");
        harness.query.fail(
          new Error("Claude Code process exited with code 137\nENOSPC: no space left on device"),
        );
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));

        const exitRecord = nativeEvents.find(
          (entry) => entry.event.method === "claude/session-exit",
        );
        assert.ok(exitRecord);
        assert.equal(exitRecord?.event.payload.outcome, "failed");
        assert.equal(exitRecord?.event.payload.exitCode, 137);
        assert.equal(exitRecord?.event.payload.signal, null);
        assert.match(String(exitRecord?.event.payload.stderrTail), /no space left on device/u);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect.each(["legacy", "typed"] as const)(
    "reports the first turn after a %s rejected resume point as not sent",
    (kind) => {
      const harness = makeHarness({ resumeConfirmationTimeoutMs: 5_000 });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const attempted = "550e8400-e29b-41d4-a716-446655440000";
        yield* adapter.startSession({
          threadId: RESUME_THREAD_ID,
          provider: "claudeAgent",
          resumeCursor: { threadId: RESUME_THREAD_ID, resume: attempted },
          runtimeMode: "full-access",
        });
        const send = yield* adapter
          .sendTurn({ threadId: RESUME_THREAD_ID, input: "continue", attachments: [] })
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
        const missing =
          kind === "typed"
            ? "Startup failed"
            : "No message found with message.uuid of: ee6d2082-0000-4000-8000-000000000000";
        harness.query.emit({
          type: "result",
          subtype: "error_during_execution",
          ...(kind === "typed" ? { startup_failure_reason: "resume_target_not_found" } : {}),
          is_error: true,
          errors: [missing],
          session_id: attempted,
          uuid: "missing-resume-point-result",
        } as unknown as SDKMessage);
        harness.query.fail(new Error(missing));

        const exit = yield* Fiber.join(send);
        assert.equal(exit._tag, "Failure");
        if (exit._tag !== "Failure") return;
        const error = Cause.squash(exit.cause);
        assert.isTrue(Schema.is(ProviderAdapterRequestError)(error));
        if (!Schema.is(ProviderAdapterRequestError)(error)) return;
        assert.equal(error.deliveryCertainty, "not_sent");
        assert.equal(error.deliveryRetryable, false);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "lets Interrupt stop a resumed session while the first turn awaits confirmation",
    () => {
      const harness = makeHarness({ resumeConfirmationTimeoutMs: 5_000 });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const attempted = "550e8400-e29b-41d4-a716-446655440000";
        yield* adapter.startSession({
          threadId: RESUME_THREAD_ID,
          provider: "claudeAgent",
          resumeCursor: { threadId: RESUME_THREAD_ID, resume: attempted },
          runtimeMode: "full-access",
        });
        const send = yield* adapter
          .sendTurn({ threadId: RESUME_THREAD_ID, input: "continue", attachments: [] })
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
        assert.equal(send.pollUnsafe(), undefined);

        // The confirmation wait must not hold the thread lock, or this blocks
        // until the wait times out.
        yield* adapter.interruptTurn(RESUME_THREAD_ID);

        // A user cancel keeps the turn accepted; it is interrupted, not resent.
        const exit = yield* Fiber.join(send);
        assert.equal(exit._tag, "Success");
        assert.equal(harness.query.closeCalls, 1);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("returns the first turn after the CLI confirms the resumed conversation", () => {
    const harness = makeHarness({ resumeConfirmationTimeoutMs: 5_000 });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const attempted = "550e8400-e29b-41d4-a716-446655440000";
      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: { threadId: RESUME_THREAD_ID, resume: attempted },
        runtimeMode: "full-access",
      });
      const send = yield* adapter
        .sendTurn({ threadId: RESUME_THREAD_ID, input: "continue", attachments: [] })
        .pipe(Effect.exit, Effect.forkChild);
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
      assert.equal(send.pollUnsafe(), undefined);
      harness.query.emit({
        type: "system",
        subtype: "init",
        session_id: attempted,
        uuid: "confirmed-init",
        model: "claude-opus-4-6",
      } as unknown as SDKMessage);

      const exit = yield* Fiber.join(send);
      assert.equal(exit._tag, "Success");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("closes a mismatched resume and restarts next time with host instructions", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const attempted = "550e8400-e29b-41d4-a716-446655440000";
      const reported = "550e8400-e29b-41d4-a716-446655440001";
      const events: Array<ProviderRuntimeEvent> = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);
      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: { threadId: RESUME_THREAD_ID, resume: attempted },
        runtimeMode: "full-access",
      });
      harness.query.emit({
        type: "system",
        subtype: "init",
        session_id: reported,
        uuid: "mismatched-init",
        model: "claude-opus-4-6",
      } as unknown as SDKMessage);
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

      const sessions = yield* adapter.listSessions();
      assert.equal(sessions.length, 0);
      assert.equal(harness.query.closeCalls, 1);
      const warning = events.find(
        (event) => event.type === "runtime.warning" && event.payload.category === "provider",
      );
      assert.equal(warning?.type, "runtime.warning");
      if (warning?.type === "runtime.warning") {
        assert.equal(warning.payload.actionable, true);
      }
      const exited = events.findLast((event) => event.type === "session.exited");
      assert.equal(exited?.type, "session.exited");
      if (exited?.type !== "session.exited") return;
      const cleanedCursor = exited.resumeCursor as Record<string, unknown>;
      assert.equal("resume" in cleanedCursor, false);

      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: cleanedCursor,
        threadTitle: "Recovered mismatch",
        runtimeMode: "full-access",
      });
      const replacementInput = harness.getCreateQueryInputs()[1];
      assert.equal(replacementInput?.options.resume, undefined);
      assert.equal(
        typeof (
          replacementInput?.options as
            | (ClaudeQueryOptionsForTest & { systemPrompt?: { append: string } })
            | undefined
        )?.systemPrompt?.append,
        "string",
      );
      yield* Fiber.interrupt(eventFiber);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("replaces a same-thread query atomically", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: Array<ProviderRuntimeEvent> = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);
      const first = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        resumeCursor: first.resumeCursor,
        runtimeMode: "full-access",
      });

      assert.equal(harness.query.closeCalls, 1);
      assert.equal(harness.queries.length, 2);
      assert.equal((yield* adapter.listSessions()).length, 1);

      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "replacement", attachments: [] });
      assert.equal(
        (yield* Effect.promise(() =>
          readFirstPromptText(harness.getCreateQueryInputs()[1]),
        ))?.endsWith("replacement"),
        true,
      );
      harness.query.fail(new Error("late old stream failure"));
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
      assert.equal((yield* adapter.listSessions()).length, 1);
      assert.equal(
        events.some((event) => event.type === "session.exited"),
        false,
      );
      yield* Fiber.interrupt(eventFiber);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores detached model metadata from a replaced session generation", () => {
    const harness = makeHarness();
    const oldCatalog = Promise.withResolvers<ReadonlyArray<unknown>>();
    harness.query.setSupportedModelsPromise(oldCatalog.promise);
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: Array<ProviderRuntimeEvent> = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        runtimeMode: "full-access",
      });
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        runtimeMode: "full-access",
      });
      oldCatalog.resolve([
        {
          value: "claude-opus-4-6",
          capabilities: { max_input_tokens: 987_654 },
        },
      ]);
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

      const staleConfigured = events.some(
        (event) =>
          event.type === "session.configured" &&
          event.payload.config.modelContextWindowTokens === 987_654,
      );
      assert.equal(staleConfigured, false);
      assert.equal((yield* adapter.listSessions()).length, 1);
      yield* Fiber.interrupt(eventFiber);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("serializes concurrent starts for the same thread", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* Effect.all(
        [
          adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          }),
          adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            runtimeMode: "full-access",
          }),
        ],
        { concurrency: "unbounded" },
      );

      assert.equal(harness.queries.length, 2);
      assert.equal(
        harness.queries.reduce((sum, query) => sum + query.closeCalls, 0),
        1,
      );
      assert.equal((yield* adapter.listSessions()).length, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("uses an app-generated Claude session id for fresh sessions", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      const sessionResumeCursor = session.resumeCursor as {
        threadId?: string;
        resume?: string;
        turnCount?: number;
      };
      assert.equal(sessionResumeCursor.threadId, THREAD_ID);
      assert.equal(typeof sessionResumeCursor.resume, "string");
      assert.equal(sessionResumeCursor.turnCount, 0);
      assert.match(
        sessionResumeCursor.resume ?? "",
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      assert.equal(createInput?.options.resume, undefined);
      assert.equal(createInput?.options.sessionId, sessionResumeCursor.resume);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("steers a live Claude prompt without replacing or completing its turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const first = yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "first",
        submissionSource: "human",
        attachments: [],
      });
      const rejected = yield* Effect.exit(
        adapter.sendTurn({ threadId: THREAD_ID, input: "another start", attachments: [] }),
      );
      assert.equal(rejected._tag, "Failure");
      const steered = yield* adapter.steerTurn!({
        threadId: THREAD_ID,
        input: "follow up",
        submissionSource: "human",
        attachments: [],
        expectedTurnId: first.turnId,
      });
      assert.equal(steered.turnId, first.turnId);
      assert.equal(harness.getCreateQueryInputs().length, 1);
      const prompts = harness.getLastCreateQueryInput()!.prompt[Symbol.asyncIterator]();
      const firstPrompt = (yield* Effect.promise(() => prompts.next())).value!;
      assert.deepEqual(firstPrompt.origin, { kind: "human" });
      assert.deepEqual(firstPrompt.message.content, [{ type: "text", text: "first" }]);
      const steerPrompt = (yield* Effect.promise(() => prompts.next())).value!;
      assert.deepEqual(steerPrompt.origin, { kind: "human" });
      assert.notEqual(firstPrompt.uuid, steerPrompt.uuid);
      assert.deepEqual(steerPrompt.message.content, [{ type: "text", text: "follow up" }]);
      const session = (yield* adapter.listSessions())[0]!;
      assert.equal(session.activeTurnId, first.turnId);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("preserves history when a retained Claude turn has no assistant boundary", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      for (const input of ["silent first", "second"]) {
        yield* adapter.sendTurn({ threadId: session.threadId, input, attachments: [] });
        const completed = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "123e4567-e89b-42d3-a456-426614174000",
          uuid: `result-${input}`,
        } as unknown as SDKMessage);
        yield* Fiber.join(completed);
      }
      const queryInput = harness.getLastCreateQueryInput();
      const error = yield* adapter.rollbackThread(session.threadId, 1).pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterRequestError");
      assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 2);
      assert.equal(harness.getLastCreateQueryInput(), queryInput);
      for (const count of [0, -1, 1.5]) {
        const invalid = yield* adapter.rollbackThread(session.threadId, count).pipe(Effect.flip);
        assert.equal(invalid._tag, "ProviderAdapterRequestError");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "supports rollbackThread by trimming in-memory turns and preserving earlier turns",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        const firstTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "first",
          attachments: [],
        });

        const firstCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "assistant",
          session_id: "123e4567-e89b-42d3-a456-426614174000",
          uuid: "123e4567-e89b-42d3-a456-426614174001",
          parent_tool_use_id: null,
          message: { id: "first-message", content: [{ type: "text", text: "first" }] },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "123e4567-e89b-42d3-a456-426614174000",
          uuid: "result-first",
        } as unknown as SDKMessage);

        const firstCompleted = yield* Fiber.join(firstCompletedFiber);
        assert.equal(firstCompleted._tag, "Some");
        if (firstCompleted._tag === "Some" && firstCompleted.value.type === "turn.completed") {
          assert.equal(String(firstCompleted.value.turnId), String(firstTurn.turnId));
        }

        const secondTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "second",
          attachments: [],
        });

        const secondCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "assistant",
          session_id: "123e4567-e89b-42d3-a456-426614174000",
          uuid: "123e4567-e89b-42d3-a456-426614174002",
          parent_tool_use_id: null,
          message: { id: "second-message", content: [{ type: "text", text: "second" }] },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "123e4567-e89b-42d3-a456-426614174000",
          uuid: "result-second",
        } as unknown as SDKMessage);

        const secondCompleted = yield* Fiber.join(secondCompletedFiber);
        assert.equal(secondCompleted._tag, "Some");
        if (secondCompleted._tag === "Some" && secondCompleted.value.type === "turn.completed") {
          assert.equal(String(secondCompleted.value.turnId), String(secondTurn.turnId));
        }

        const threadBeforeRollback = yield* adapter.readThread(session.threadId);
        assert.equal(threadBeforeRollback.turns.length, 2);

        const rolledBack = yield* adapter.rollbackThread(session.threadId, 1);
        assert.equal(rolledBack.turns.length, 1);
        assert.equal(rolledBack.turns[0]?.id, firstTurn.turnId);

        assert.equal(
          harness.getLastCreateQueryInput()?.options.resumeSessionAt,
          "123e4567-e89b-42d3-a456-426614174001",
        );
        const threadAfterRollback = yield* adapter.readThread(session.threadId);
        assert.equal(threadAfterRollback.turns.length, 1);
        assert.equal(threadAfterRollback.turns[0]?.id, firstTurn.turnId);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("updates model on sendTurn when model override is provided", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        model: "claude-opus-4-6",
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-4-6"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("canonicalizes Opus 5 aliases on follow-up setModel calls", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        model: "opus-5[1m]",
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-5"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("warns once per active 5.6 model when init omits the executable version", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-5-6",
        runtimeMode: "full-access",
      });
      const end = "Processed model version warnings";
      const messages = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "runtime.warning"),
        Stream.takeUntil((event) => event.payload.message === end),
        Stream.runCollect,
        Effect.forkChild,
      );
      for (const [index, model] of [
        "claude-opus-5-6",
        "claude-opus-5-6",
        "claude-sonnet-5-6",
      ].entries()) {
        harness.query.emit({
          type: "system",
          subtype: "init",
          model,
          session_id: "sdk-session-version",
          uuid: `check-version-${index}`,
        } as unknown as SDKMessage);
      }
      harness.query.emit({
        type: "system",
        subtype: "informational",
        level: "notice",
        content: end,
        session_id: "sdk-session-version",
        uuid: "check-version-barrier",
      } as unknown as SDKMessage);
      const warnings = Array.from(
        yield* Fiber.join(messages),
        (event) => event.payload.message,
      ).filter((message) => message.includes("could not verify the Claude Code version"));
      assert.lengthOf(warnings, 2);
      assert.include(warnings[0], "Claude Opus 5.6");
      assert.include(warnings[1], "Claude Sonnet 5.6");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("warns when switching to 5.6 in a session launched with thinking disabled", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-fable-5",
        runtimeMode: "full-access",
        providerOptions: { claudeAgent: { thinking: { type: "disabled" } } },
      });
      const warning = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "runtime.warning"),
        Stream.filter((event) => event.payload.message.includes("Restart the Claude session")),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "switch",
        model: "claude-opus-5-6",
        attachments: [],
      });
      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-5-6"]);
      const [notice] = Array.from(yield* Fiber.join(warning));
      assert.include(notice!.payload.message, "claude-opus-5-6 requires adaptive thinking");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("applies Opus 5 effort and Fast Mode when switching an active session", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-fable-5",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "switch",
        modelSelection: createModelSelection(ProviderInstanceId.make("claudeAgent"), "opus-5[1m]", [
          { id: "effort", value: "high" },
          { id: "fastMode", value: true },
        ]),
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-5"]);
      assert.deepEqual(harness.query.applyFlagSettingsCalls, [
        {
          effortLevel: "high",
          fastMode: true,
          alwaysThinkingEnabled: null,
        },
      ]);
      const promptText = yield* Effect.promise(() =>
        readFirstPromptText(harness.getLastCreateQueryInput()),
      );
      assert.match(promptText ?? "", /Active model: "claude-opus-5"/);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  function completeCostTurn(
    harness: ReturnType<typeof makeHarness>,
    total: number | undefined,
    failed = false,
  ) {
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "next", attachments: [] });
      harness.queries.at(-1)!.emit({
        type: "result",
        subtype: failed ? "error_during_execution" : "success",
        is_error: failed,
        errors: failed ? ["runtime crashed"] : [],
        session_id: "550e8400-e29b-41d4-a716-446655440000",
        uuid: crypto.randomUUID(),
        ...(total !== undefined ? { total_cost_usd: total } : {}),
        modelUsage: {},
      } as unknown as SDKMessage);
      const events = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === (failed ? "session.exited" : "turn.completed")),
        Stream.runCollect,
      );
      const completed = events.find((event) => event.type === "turn.completed");
      if (!completed || completed.type !== "turn.completed") throw new Error("Missing completion");
      assert.equal(completed.raw, undefined);
      assert.deepEqual(completed.payload.modelUsage, {});
      if (failed) {
        // Failed processes are retired before another user turn is admitted.
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: completed.resumeCursor,
        });
      }
      return completed.payload.totalCostUsd;
    });
  }

  it.effect("resets explicit clear costs even when the new total exceeds the old total", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      assert.equal(yield* completeCostTurn(harness, 1), 1);
      harness.query.emit({
        type: "conversation_reset",
        trigger: "clear",
        session_id: "550e8400-e29b-41d4-a716-446655440000",
        uuid: "clear-cost",
        new_conversation_id: "cleared",
      } as unknown as SDKMessage);
      yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "thread.state.changed"),
        Stream.take(1),
        Stream.runCollect,
      );
      assert.equal(yield* completeCostTurn(harness, 1.5), 1.5);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const scenario of [
    { name: "free successful turns", totals: [0, 0.1], deltas: [0, 0.1] },
    {
      name: "startup crash placeholders",
      totals: [0, 0.1],
      deltas: [undefined, 0.1],
      failedIndex: 0,
    },
    { name: "rising and duplicated totals", totals: [0.1, 0.3, 0.3], deltas: [0.1, 0.2, 0] },
    { name: "positive resets after clear", totals: [0.3, 0.05, 0.1], deltas: [0.3, 0.05, 0.05] },
    {
      name: "zeroed error results",
      totals: [0.3, 0, 0.35],
      deltas: [0.3, undefined, 0.05],
      failedIndex: 1,
    },
    {
      name: "zeroed success-shaped crash results",
      totals: [0.3, 0, 0.35],
      deltas: [0.3, undefined, 0.05],
    },
    {
      name: "invalid or absent totals",
      totals: [0.3, undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, 0.35],
      deltas: [0.3, undefined, undefined, undefined, undefined, 0.05],
    },
    {
      name: "positive costs on failed turns",
      totals: [0.3, 0.35, 0.4],
      deltas: [0.3, 0.05, 0.05],
      failedIndex: 1,
    },
  ]) {
    it.effect(`normalizes Claude costs for ${scenario.name}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          model: "claude-opus-5-5",
        });
        for (const [index, total] of scenario.totals.entries()) {
          const cost = yield* completeCostTurn(harness, total, scenario.failedIndex === index);
          assert.equal(cost, scenario.deltas[index], `result ${index}: cumulative ${total}`);
        }
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect("ignores orphaned duplicate results without emitting another completion", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      assert.equal(yield* completeCostTurn(harness, 0.3), 0.3);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        total_cost_usd: 0.3,
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "status",
        status: "requesting",
        session_id: "550e8400-e29b-41d4-a716-446655440000",
        uuid: "after-duplicate",
      } as unknown as SDKMessage);
      const afterDuplicate = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "session.state.changed"),
        Stream.runCollect,
      );
      assert.equal(
        afterDuplicate.some((event) => event.type === "turn.completed"),
        false,
      );
    }).pipe(Effect.provide(harness.layer));
  });

  for (const rpc of ["absent", "unsupported", "rejected", "pending", "invalid"] as const) {
    it.effect(`resumes without depending on a ${rpc} usage RPC`, () => {
      const harness = makeHarness();
      let calls = 0;
      if (rpc !== "absent")
        Object.assign(harness.query, {
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
            calls++;
            if (rpc === "pending") return new Promise(() => {});
            if (rpc === "invalid") return { session: { total_cost_usd: Number.NaN } };
            throw new Error(
              rpc === "unsupported"
                ? "Unsupported control request subtype: get_usage"
                : "Network unavailable",
            );
          },
        });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          model: "claude-opus-4-8",
          resumeCursor: { resume: "550e8400-e29b-41d4-a716-446655440000" },
        });
        assert.equal(harness.query.closeCalls, 0);
        assert.equal(calls, 0);
        // Error zeros cannot establish a restored-session baseline either.
        assert.equal(yield* completeCostTurn(harness, 0, true), undefined);
        assert.equal(yield* completeCostTurn(harness, 4.85), undefined);
        assert.equal(yield* completeCostTurn(harness, 4.9), 0.05);
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect("handles legacy resumed queries whose cost total starts fresh", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        resumeCursor: { resume: "550e8400-e29b-41d4-a716-446655440000" },
      });
      assert.equal(yield* completeCostTurn(harness, 0.1), undefined);
      assert.equal(yield* completeCostTurn(harness, 0.3), 0.2);
    }).pipe(Effect.provide(harness.layer));
  });

  for (const resumedTotal of [0.35, 0.05]) {
    it.effect(`preserves cost on an effort-change restart with SDK total ${resumedTotal}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const selection = (effort: string) =>
          createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-5-5", [
            { id: "effort", value: effort },
          ]);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          modelSelection: selection("medium"),
        });
        assert.equal(yield* completeCostTurn(harness, 0.3), 0.3);
        const sessions = yield* adapter.listSessions();
        const cursor = sessions[0]!.resumeCursor as Record<string, unknown>;
        assert.equal(cursor.lastTotalCostUsd, 0.3);
        // Match the reactor's restart path, including durable JSON serialization.
        const resumeCursor = JSON.parse(
          JSON.stringify({ ...cursor, resume: "550e8400-e29b-41d4-a716-446655440000" }),
        );
        yield* adapter.stopSession(THREAD_ID);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          modelSelection: selection("high"),
          resumeCursor,
        });
        assert.equal(harness.getLastCreateQueryInput()?.options.effort, "high");
        assert.equal(yield* completeCostTurn(harness, resumedTotal), 0.05);
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect("carries the cost baseline through a stopped session and ignores late results", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      assert.equal(yield* completeCostTurn(harness, 0.3), 0.3);
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "interrupt", attachments: [] });
      yield* adapter.interruptTurn(THREAD_ID);
      yield* TestClock.adjust("3 seconds");
      const interrupted = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead);
      assert.equal(interrupted._tag, "Some");
      if (interrupted._tag === "Some") {
        assert.equal(interrupted.value.payload.state, "interrupted");
        assert.equal(interrupted.value.payload.totalCostUsd, undefined);
      }
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        total_cost_usd: 0.35,
      } as unknown as SDKMessage);
      for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
      assert.equal(interrupted._tag, "Some");
      if (interrupted._tag !== "Some") return;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        resumeCursor: {
          ...(interrupted.value.resumeCursor as Record<string, unknown>),
          resume: "550e8400-e29b-41d4-a716-446655440000",
        },
      });
      assert.equal(harness.queries.length, 2);
      // The replacement process resumes the cumulative baseline, while a late
      // result from the closed process cannot be counted a second time.
      assert.equal(yield* completeCostTurn(harness, 0.4), 0.1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("starts a replacement fresh query with a zero cost baseline", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const input = {
        threadId: THREAD_ID,
        provider: "claudeAgent" as const,
        runtimeMode: "full-access" as const,
      };
      yield* adapter.startSession(input);
      assert.equal(yield* completeCostTurn(harness, 0.3), 0.3);
      yield* adapter.stopSession(THREAD_ID);
      yield* adapter.startSession(input);
      assert.equal(yield* completeCostTurn(harness, 0.4), 0.4);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("switches Haiku with thinking disabled to native Opus 5.5 and resumes", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const instance = ProviderInstanceId.make("claudeAgent");
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        modelSelection: createModelSelection(instance, "claude-haiku-4-5", [
          { id: "thinking", value: false },
        ]),
      });
      const initial = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "session.configured",
      ).pipe(Stream.take(1), Stream.runCollect);
      assert.deepEqual(
        withoutFlagPermissions(harness.getLastCreateQueryInput()?.options.settings),
        {
          cleanupPeriodDays: 3650,
          alwaysThinkingEnabled: false,
        },
      );
      assert.equal(
        initial.find((event) => event.type === "session.configured")?.payload.config
          .modelContextWindowTokens,
        200_000,
      );
      const selection = createModelSelection(instance, "opus[1m]", [
        { id: "contextWindow", value: "1m" },
        { id: "fastMode", value: true },
        { id: "thinking", value: false },
      ]);
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "switch",
        modelSelection: selection,
        attachments: [],
      });
      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-5-5"]);
      assert.deepEqual(harness.query.applyFlagSettingsCalls, [
        { effortLevel: "medium", fastMode: true, alwaysThinkingEnabled: null },
      ]);
      const promptText = yield* Effect.promise(() =>
        readFirstPromptText(harness.getLastCreateQueryInput()),
      );
      assert.match(promptText ?? "", /Active model: "claude-opus-5-5"/);
      yield* adapter.stopSession(THREAD_ID);
      const resumed = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        modelSelection: selection,
        resumeCursor: {
          threadId: THREAD_ID,
          resume: "550e8400-e29b-41d4-a716-446655440000",
          turnCount: 1,
        },
      });
      assert.equal(resumed.model, "claude-opus-5-5");
      assert.equal(harness.getLastCreateQueryInput()?.options.model, "claude-opus-5-5");
      const resumedConfig = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "session.configured",
      ).pipe(Stream.runHead);
      if (resumedConfig._tag === "Some") {
        assert.equal(resumedConfig.value.payload.config.context_window, undefined);
        assert.equal(resumedConfig.value.payload.config.effort, "medium");
        assert.equal(resumedConfig.value.payload.config.alwaysThinkingEnabled, undefined);
        assert.equal(resumedConfig.value.payload.config.modelContextWindowTokens, 1_000_000);
      }
      assert.equal(harness.getLastCreateQueryInput()?.options.effort, "medium");
      assert.equal(
        harness.getLastCreateQueryInput()?.options.resume,
        "550e8400-e29b-41d4-a716-446655440000",
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("switches Fable 5 at 200k to native 1M Fable 5.2, resumes, and switches back", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const instance = ProviderInstanceId.make("claudeAgent");
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        modelSelection: createModelSelection(instance, "claude-fable-5", [
          { id: "contextWindow", value: "200k" },
        ]),
      });
      const initial = yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runCollect);
      assert.equal(
        initial.find((event) => event.type === "session.configured")?.payload.config
          .modelContextWindowTokens,
        200_000,
      );
      const selection = createModelSelection(instance, "fable[200k]", [
        { id: "contextWindow", value: "200k" },
        { id: "fastMode", value: true },
        { id: "thinking", value: false },
      ]);
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "switch",
        modelSelection: selection,
        attachments: [],
      });
      assert.deepEqual(harness.query.setModelCalls, ["claude-fable-5-2"]);
      assert.deepEqual(harness.query.applyFlagSettingsCalls, [
        { effortLevel: "high", fastMode: false, alwaysThinkingEnabled: null },
      ]);
      const configured = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "session.configured",
      ).pipe(Stream.runHead);
      assert.equal(configured._tag, "Some");
      if (configured._tag === "Some") {
        assert.equal(configured.value.payload.config.model, "claude-fable-5-2");
        assert.equal(configured.value.payload.config.context_window, undefined);
        assert.equal(configured.value.payload.config.modelContextWindowTokens, 1_000_000);
      }
      yield* adapter.stopSession(THREAD_ID);
      const resumed = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        modelSelection: selection,
        resumeCursor: {
          threadId: THREAD_ID,
          resume: "550e8400-e29b-41d4-a716-446655440000",
          turnCount: 1,
        },
      });
      assert.equal(resumed.model, "claude-fable-5-2");
      assert.equal(harness.getLastCreateQueryInput()?.options.model, "claude-fable-5-2");
      const resumedConfig = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "session.configured",
      ).pipe(Stream.runHead);
      if (resumedConfig._tag === "Some") {
        assert.equal(resumedConfig.value.payload.config.context_window, undefined);
        assert.equal(resumedConfig.value.payload.config.modelContextWindowTokens, 1_000_000);
      }
      yield* adapter.sendTurn({
        threadId: RESUME_THREAD_ID,
        input: "switch back",
        attachments: [],
        modelSelection: createModelSelection(instance, "fable-5", [
          { id: "contextWindow", value: "200k" },
        ]),
      });
      const back = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "session.configured",
      ).pipe(Stream.runHead);
      assert.equal(back._tag, "Some");
      if (back._tag === "Some") {
        assert.equal(back.value.payload.config.model, "claude-fable-5");
        assert.equal(back.value.payload.config.context_window, "200k");
        assert.equal(back.value.payload.config.modelContextWindowTokens, 200_000);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("applies trait-only changes without restarting or resetting the model", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5",
          [
            { id: "effort", value: "high" },
            { id: "fastMode", value: true },
          ],
        ),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "change traits",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5",
          [
            { id: "effort", value: "low" },
            { id: "fastMode", value: false },
          ],
        ),
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, []);
      assert.deepEqual(harness.query.applyFlagSettingsCalls, [
        {
          effortLevel: "low",
          fastMode: false,
          alwaysThinkingEnabled: null,
        },
      ]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("toggles Ultracode without forcing xhigh or restarting", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ).pipe(Effect.forkChild);
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-5",
        runtimeMode: "full-access",
      });
      for (const enabled of [true, false]) {
        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "Continue",
          attachments: [],
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-opus-5",
            [
              { id: "effort", value: "low" },
              { id: "ultracode", value: enabled },
            ],
          ),
        });
        emitClaudeSuccessResult(harness.query, { uuid: "ultracode-" + enabled });
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.ok(
              events.some(
                (event) => event.type === "turn.completed" && event.turnId === turn.turnId,
              ),
            ),
          ),
        );
      }
      assert.deepEqual(
        harness.query.applyFlagSettingsCalls.map(({ effortLevel, ultracode }) => ({
          effortLevel,
          ultracode,
        })),
        [
          { effortLevel: "low", ultracode: true },
          { effortLevel: "low", ultracode: false },
        ],
      );
      assert.deepEqual(harness.query.setModelCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("restores the model after a partially applied live selection fails", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-opus-5",
        runtimeMode: "full-access",
      });
      const failure = vi
        .spyOn(harness.query, "applyFlagSettings")
        .mockRejectedValueOnce(new Error("control request failed"));
      try {
        const result = yield* adapter
          .sendTurn({
            threadId: THREAD_ID,
            model: "claude-haiku-4-5",
            input: "switch",
            attachments: [],
          })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          model: "claude-opus-5",
          input: "restore",
          attachments: [],
        });
        assert.deepEqual(harness.query.setModelCalls, ["claude-haiku-4-5", "claude-opus-5"]);
      } finally {
        failure.mockRestore();
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("sets Claude Code 1M model id on follow-up turns", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-fable-5",
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        model: "claude-fable-5",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "contextWindow", value: "1m" }],
        ),
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-fable-5[1m]"]);
      const configured = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(configured._tag, "Some");
      if (configured._tag === "Some" && configured.value.type === "session.configured") {
        assert.equal(configured.value.payload.config.context_window, "1m");
        assert.equal(configured.value.payload.config.modelContextWindowTokens, 1_000_000);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("preserves 1M context on model-only follow-up turns", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-fable-5",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "contextWindow", value: "1m" }],
        ),
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        model: "claude-fable-5",
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, []);
      const nextEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(nextEvent._tag, "Some");
      if (nextEvent._tag === "Some") {
        assert.notEqual(nextEvent.value.type, "session.configured");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("honors follow-up model selections for non-default Claude instances", () => {
    const harness = makeHarness();
    const instanceId = ProviderInstanceId.make("claude_work");
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        providerInstanceId: instanceId,
        model: "claude-fable-5",
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        model: "claude-fable-5",
        modelSelection: createModelSelection(instanceId, "claude-fable-5", [
          { id: "contextWindow", value: "1m" },
        ]),
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-fable-5[1m]"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not apply 1M suffix to models without context-window support", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-fable-5",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "contextWindow", value: "1m" }],
        ),
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        model: "claude-haiku-4-5",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-haiku-4-5",
          [{ id: "contextWindow", value: "1m" }],
        ),
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-haiku-4-5"]);
      const configured = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(configured._tag, "Some");
      if (configured._tag === "Some" && configured.value.type === "session.configured") {
        assert.equal(configured.value.payload.config.context_window, undefined);
        assert.equal(configured.value.payload.config.modelContextWindowTokens, 200_000);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("resets Claude Code model id to plain base model for follow-up 200k selection", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        model: "claude-fable-5",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "contextWindow", value: "1m" }],
        ),
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        model: "claude-fable-5",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "contextWindow", value: "200k" }],
        ),
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-fable-5"]);
      const configured = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(configured._tag, "Some");
      if (configured._tag === "Some" && configured.value.type === "session.configured") {
        assert.equal(configured.value.payload.config.context_window, "200k");
        assert.equal(configured.value.payload.config.modelContextWindowTokens, 200_000);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("sets plan permission mode on sendTurn when interactionMode is plan", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this for me",
        interactionMode: "plan",
        attachments: [],
      });

      assert.deepEqual(harness.query.setPermissionModeCalls, ["plan"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("accepts an empty permission-mode acknowledgement", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      harness.query.permissionModeResponse = {};
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "plan",
        interactionMode: "plan",
        attachments: [],
      });
      assert.deepEqual(harness.query.setPermissionModeCalls, ["plan"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("rejects a refused Plan mode before sending the prompt", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      harness.query.permissionModeResponse = { mode: "default" };
      const failure = yield* Effect.flip(
        adapter.sendTurn({
          threadId: session.threadId,
          input: "must not run",
          interactionMode: "plan",
          attachments: [],
        }),
      );
      assert.equal("deliveryCertainty" in failure && failure.deliveryCertainty, "not_sent");
      assert.deepEqual(harness.query.setPermissionModeCalls, ["plan"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("restores base permission mode on sendTurn when interactionMode is default", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      // First turn in plan mode
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this",
        interactionMode: "plan",
        attachments: [],
      });

      // Complete the turn so we can send another
      const turnCompletedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-plan-restore",
        uuid: "result-plan",
      } as unknown as SDKMessage);

      yield* Fiber.join(turnCompletedFiber);

      // Second turn back to default
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "now do it",
        interactionMode: "default",
        attachments: [],
      });

      // First call sets "plan", second call restores "bypassPermissions" (the base for full-access)
      assert.deepEqual(harness.query.setPermissionModeCalls, ["plan", "bypassPermissions"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not call setPermissionMode when interactionMode is absent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      assert.deepEqual(harness.query.setPermissionModeCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  describe("Claude auto permission mode", () => {
    const AUTO_MODEL = "claude-haiku-4-5";
    const NO_AUTO_MODEL = "claude-auto-unsupported";
    const makeAutoHarness = () =>
      makeHarness({
        reportedModelCapabilities: (model) =>
          Effect.succeed(
            model === AUTO_MODEL || model === NO_AUTO_MODEL
              ? createReportedClaudeModelCapabilities({
                  value: model,
                  supportsAutoMode: model === AUTO_MODEL,
                })
              : undefined,
          ),
      });
    // The adapter stream has one consumer per test: this collector owns it.
    const collectEvents = (adapter: ClaudeAdapterShape) =>
      Effect.gen(function* () {
        const events: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        return events;
      });
    const warningsIn = (events: ReadonlyArray<ProviderRuntimeEvent>) =>
      events.flatMap((event) => (event.type === "runtime.warning" ? [event.payload.message] : []));
    const settle = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    const completeTurn = (
      harness: ReturnType<typeof makeHarness>,
      events: ReadonlyArray<ProviderRuntimeEvent>,
    ) =>
      Effect.gen(function* () {
        const count = () => events.filter((event) => event.type === "turn.completed").length;
        const before = count();
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-auto",
          uuid: `result-${before}`,
        } as unknown as SDKMessage);
        for (let attempt = 0; attempt < 100 && count() === before; attempt += 1) yield* settle;
        assert.equal(count(), before + 1);
      });

    it.effect("launches in auto only when the model reports support", () => {
      const harness = makeAutoHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          model: AUTO_MODEL,
          runtimeMode: "auto",
        });
        assert.equal(harness.getLastCreateQueryInput()?.options.permissionMode, "auto");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("falls back to default with a visible warning for an unsupported model", () => {
      const harness = makeAutoHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events = yield* collectEvents(adapter);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          model: NO_AUTO_MODEL,
          runtimeMode: "auto",
        });
        yield* settle;
        assert.equal(harness.getLastCreateQueryInput()?.options.permissionMode, "default");
        assert.deepEqual(warningsIn(events), [CLAUDE_AUTO_UNAVAILABLE_WARNING]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("keeps an unsupported model in a workflow in plan", () => {
      const harness = makeAutoHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          model: AUTO_MODEL,
          runtimeMode: "auto",
          workflowExecutionProfile: "unattended-readonly",
        });
        assert.equal(harness.getLastCreateQueryInput()?.options.permissionMode, "plan");
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "continue",
          model: NO_AUTO_MODEL,
          attachments: [],
        });
        assert.deepEqual(harness.query.setPermissionModeCalls, []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("lands on default after plan when auto is unavailable", () => {
      const harness = makeAutoHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events = yield* collectEvents(adapter);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          model: NO_AUTO_MODEL,
          runtimeMode: "auto",
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "plan",
          interactionMode: "plan",
          attachments: [],
        });
        yield* completeTurn(harness, events);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "do it",
          interactionMode: "default",
          attachments: [],
        });
        assert.deepEqual(harness.query.setPermissionModeCalls, ["plan", "default"]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    for (const mode of ["plan", "acceptEdits", "dontAsk"] as const)
      it.effect("does not send when Auto or its fallback stays in " + mode, () => {
        const h = makeAutoHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            model: AUTO_MODEL,
            runtimeMode: "auto",
            interactionMode: "plan",
          });
          h.query.permissionModeResponse = { mode };
          const error = yield* Effect.flip(
            adapter.sendTurn({
              threadId: THREAD_ID,
              input: "leave plan",
              attachments: [],
              interactionMode: "default",
            }),
          );
          assert.equal("deliveryCertainty" in error && error.deliveryCertainty, "not_sent");
          assert.deepEqual(
            h.query.setPermissionModeCalls,
            mode === "plan" ? ["auto"] : ["auto", "default"],
          );
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(h.layer),
        );
      });

    for (const failure of ["refused", "threw"] as const)
      it.effect("requires a confirmed default after the Auto fallback " + failure, () => {
        const h = makeAutoHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const events = yield* collectEvents(adapter);
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            model: AUTO_MODEL,
            runtimeMode: "auto",
            interactionMode: "plan",
          });
          const setMode = vi
            .spyOn(h.query, "setPermissionMode")
            .mockResolvedValueOnce({ mode: "acceptEdits" });
          if (failure === "threw") setMode.mockRejectedValueOnce(new Error("reset refused"));
          else setMode.mockResolvedValueOnce({ mode: "dontAsk" });
          setMode.mockResolvedValueOnce({ mode: "acceptEdits" });
          const turn = { threadId: THREAD_ID, input: "continue", attachments: [] };
          try {
            const first = yield* Effect.flip(
              adapter.sendTurn({ ...turn, interactionMode: "default" }),
            );
            assert.equal("deliveryCertainty" in first && first.deliveryCertainty, "not_sent");
            const implicit = yield* Effect.flip(adapter.sendTurn(turn));
            assert.equal("deliveryCertainty" in implicit && implicit.deliveryCertainty, "not_sent");
            yield* adapter.sendTurn({ ...turn, model: AUTO_MODEL, interactionMode: "default" });
            yield* completeTurn(h, events);
            yield* adapter.sendTurn(turn);
            assert.deepEqual(
              setMode.mock.calls.map(([mode]) => mode),
              ["auto", "default", "default", "default"],
            );
            assert.deepEqual(warningsIn(events), [CLAUDE_AUTO_UNAVAILABLE_WARNING]);
          } finally {
            setMode.mockRestore();
          }
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(h.layer),
        );
      });

    it.effect("does not reset a resolved default or retry rejected Auto on the same model", () => {
      const h = makeAutoHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events = yield* collectEvents(adapter);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          model: AUTO_MODEL,
          runtimeMode: "auto",
          interactionMode: "plan",
        });
        h.query.permissionModeResponse = { mode: "default" };
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "run",
          attachments: [],
          interactionMode: "default",
        });
        yield* completeTurn(h, events);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "continue",
          attachments: [],
          model: AUTO_MODEL,
        });
        yield* completeTurn(h, events);
        assert.deepEqual(h.query.setPermissionModeCalls, ["auto"]);
        assert.deepEqual(warningsIn(events), [CLAUDE_AUTO_UNAVAILABLE_WARNING]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(h.layer),
      );
    });

    it.effect("re-checks auto support on a live model change", () => {
      const harness = makeAutoHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events = yield* collectEvents(adapter);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          model: AUTO_MODEL,
          runtimeMode: "auto",
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "switch down",
          model: NO_AUTO_MODEL,
          attachments: [],
        });
        yield* completeTurn(harness, events);
        assert.deepEqual(harness.query.setPermissionModeCalls, ["default"]);
        assert.deepEqual(warningsIn(events), [CLAUDE_AUTO_UNAVAILABLE_WARNING]);

        // Changing model during a plan turn only moves the base mode.
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "plan on the supported model",
          model: AUTO_MODEL,
          interactionMode: "plan",
          attachments: [],
        });
        yield* completeTurn(harness, events);
        assert.deepEqual(harness.query.setPermissionModeCalls, ["default", "plan"]);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "go",
          interactionMode: "default",
          attachments: [],
        });
        assert.deepEqual(harness.query.setPermissionModeCalls, ["default", "plan", "auto"]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect.each([AUTO_MODEL, AUTO_MODEL + "-20251001", AUTO_MODEL + "[1m]"])(
      "keeps the CLI fallback with init model %s and retries after a model change",
      (reportedModel) => {
        const harness = makeAutoHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const events = yield* collectEvents(adapter);
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            model: AUTO_MODEL,
            runtimeMode: "auto",
          });
          harness.query.emit({
            type: "system",
            subtype: "init",
            session_id: "sdk-session-auto",
            uuid: "init-auto-fallback",
            model: reportedModel,
            permissionMode: "default",
          } as unknown as SDKMessage);
          for (let attempt = 0; attempt < 100 && warningsIn(events).length === 0; attempt += 1)
            yield* settle;
          assert.deepEqual(warningsIn(events), [CLAUDE_AUTO_UNAVAILABLE_WARNING]);
          harness.query.setPermissionModeCalls.length = 0;

          for (const interactionMode of ["default", undefined] as const) {
            yield* adapter.sendTurn({
              threadId: THREAD_ID,
              input: "continue",
              model: AUTO_MODEL,
              ...(interactionMode ? { interactionMode } : {}),
              attachments: [],
            });
            yield* completeTurn(harness, events);
          }
          assert.deepEqual(harness.query.setPermissionModeCalls, ["default"]);
          assert.deepEqual(warningsIn(events), [CLAUDE_AUTO_UNAVAILABLE_WARNING]);

          yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "switch model",
            model: NO_AUTO_MODEL,
            attachments: [],
          });
          yield* completeTurn(harness, events);
          yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "retry auto on a supported model",
            model: AUTO_MODEL,
            attachments: [],
          });
          assert.deepEqual(harness.query.setPermissionModeCalls, ["default", "auto"]);
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      },
    );

    it.effect.each(["init", "status"] as const)(
      "retains the %s Auto rejection if a model switch fails",
      (subtype) => {
        const harness = makeAutoHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const events = yield* collectEvents(adapter);
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            model: AUTO_MODEL,
            runtimeMode: "auto",
          });
          harness.query.emit({
            type: "system",
            subtype,
            session_id: "sdk-session-auto",
            uuid: "rejected-mode-" + subtype,
            model: AUTO_MODEL,
            permissionMode: "default",
          } as unknown as SDKMessage);
          for (let attempt = 0; attempt < 100 && warningsIn(events).length === 0; attempt += 1)
            yield* settle;
          assert.deepEqual(warningsIn(events), [CLAUDE_AUTO_UNAVAILABLE_WARNING]);
          const rejectSwitch = vi
            .spyOn(harness.query, "setModel")
            .mockRejectedValueOnce(new Error("model switch rejected"));
          try {
            const result = yield* adapter
              .sendTurn({
                threadId: THREAD_ID,
                model: NO_AUTO_MODEL,
                input: "switch",
                attachments: [],
              })
              .pipe(Effect.result);
            assert.equal(result._tag, "Failure");
            harness.query.setPermissionModeCalls.length = 0;
            yield* adapter.sendTurn({
              threadId: THREAD_ID,
              model: AUTO_MODEL,
              input: "continue",
              attachments: [],
            });
            assert.deepEqual(harness.query.setPermissionModeCalls, []);
            assert.deepEqual(warningsIn(events), [CLAUDE_AUTO_UNAVAILABLE_WARNING]);
          } finally {
            rejectSwitch.mockRestore();
          }
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      },
    );

    it.effect(
      "upgrades on the same model when capabilities arrive after launch without a rejection",
      () => {
        let supported = false;
        const harness = makeHarness({
          reportedModelCapabilities: (model) =>
            Effect.succeed(
              supported
                ? createReportedClaudeModelCapabilities({ value: model, supportsAutoMode: true })
                : undefined,
            ),
        });
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: "claudeAgent",
            model: "custom-late-capabilities",
            runtimeMode: "auto",
          });
          assert.equal(harness.getLastCreateQueryInput()?.options.permissionMode, "default");
          supported = true;
          yield* adapter.sendTurn({
            threadId: THREAD_ID,
            model: "custom-late-capabilities",
            input: "continue",
            attachments: [],
          });
          assert.deepEqual(harness.query.setPermissionModeCalls, ["auto"]);
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      },
    );

    it.effect("fails closed when the CLI reports a mode other than auto", () => {
      const harness = makeAutoHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events = yield* collectEvents(adapter);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          model: AUTO_MODEL,
          runtimeMode: "auto",
        });
        harness.query.emit({
          type: "system",
          subtype: "init",
          session_id: "sdk-session-auto",
          uuid: "init-escalated",
          model: AUTO_MODEL,
          permissionMode: "bypassPermissions",
        } as unknown as SDKMessage);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
        assert.deepEqual(harness.query.setPermissionModeCalls, ["default"]);
        assert.deepEqual(warningsIn(events), [CLAUDE_AUTO_UNAVAILABLE_WARNING]);

        // Escalations from Claude's reviewer still ask the user.
        const canUseTool = harness.getLastCreateQueryInput()?.options.canUseTool;
        assert.equal(typeof canUseTool, "function");
        if (!canUseTool) return;
        const abort = new AbortController();
        let resolved = false;
        const permission = canUseTool(
          "Bash",
          { command: "rm -rf build" },
          { signal: abort.signal, toolUseID: "tool-auto-1", requestId: "request-auto-1" },
        ).then((result) => {
          resolved = true;
          return result;
        });
        yield* settle;
        assert.equal(resolved, false);
        abort.abort();
        assert.equal((yield* Effect.promise(() => permission))?.behavior, "deny");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  });

  it.effect("captures ExitPlanMode as a proposed plan and denies auto-exit", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this",
        interactionMode: "plan",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "ExitPlanMode",
        {
          plan: "# Ship it\n\n- one\n- two",
          allowedPrompts: [{ tool: "Bash", prompt: "run tests" }],
        },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-exit-1",
          requestId: "request-tool-exit-1",
        },
      );

      const proposedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(proposedEvent._tag, "Some");
      if (proposedEvent._tag !== "Some") {
        return;
      }
      assert.equal(proposedEvent.value.type, "turn.proposed.completed");
      if (proposedEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      assert.equal(proposedEvent.value.payload.planMarkdown, "# Ship it\n\n- one\n- two");
      assert.deepEqual(proposedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.makeUnsafe("tool-exit-1"),
      });

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "deny");
      const deniedResult = permissionResult as PermissionResult & {
        message?: string;
      };
      assert.equal(deniedResult.message?.includes("captured your proposed plan"), true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("extracts proposed plans from assistant ExitPlanMode snapshots", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this",
        interactionMode: "plan",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const proposedEventFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.proposed.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-exit-plan",
        uuid: "assistant-exit-plan",
        parent_tool_use_id: null,
        message: {
          model: "claude-opus-4-6",
          id: "msg-exit-plan",
          type: "message",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tool-exit-2",
              name: "ExitPlanMode",
              input: {
                plan: "# Final plan\n\n- capture it",
              },
            },
          ],
          stop_reason: null,
          stop_sequence: null,
          usage: {},
        },
      } as unknown as SDKMessage);

      const proposedEvent = yield* Fiber.join(proposedEventFiber);
      assert.equal(proposedEvent._tag, "Some");
      if (proposedEvent._tag !== "Some") {
        return;
      }
      assert.equal(proposedEvent.value.type, "turn.proposed.completed");
      if (proposedEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      assert.equal(proposedEvent.value.payload.planMarkdown, "# Final plan\n\n- capture it");
      assert.deepEqual(proposedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.makeUnsafe("tool-exit-2"),
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "turns a resume compaction dialog into blocking input and handles an already-aborted signal",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          providerOptions: {
            claudeAgent: { resumeCompactionPrompt: true, autoCompactWindow: 120000 },
          },
        });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        const options = harness.getLastCreateQueryInput()?.options as ClaudeQueryOptions;
        assert.deepEqual(options.supportedDialogKinds, ["resume_return"]);
        assert.equal(
          (options.settings as { autoCompactWindow?: number }).autoCompactWindow,
          120000,
        );
        const dialog = options.onUserDialog;
        assert.ok(dialog);
        const controller = new AbortController();
        controller.abort();
        const resultPromise = dialog(
          { dialogKind: "resume_return", payload: {} },
          { signal: controller.signal, requestId: "resume-dialog" },
        );
        const requested = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(requested._tag, "Some");
        if (requested._tag === "Some") assert.equal(requested.value.type, "user-input.requested");
        assert.deepEqual(yield* Effect.promise(() => resultPromise), { behavior: "cancelled" });
        assert.deepEqual(
          yield* Effect.promise(() =>
            dialog(
              { dialogKind: "unknown", payload: {} },
              { signal: new AbortController().signal, requestId: "unknown-dialog" },
            ),
          ),
          { behavior: "cancelled" },
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("handles AskUserQuestion via user-input.requested/resolved lifecycle", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      // Start session in approval-required mode so canUseTool fires.
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
      });

      // Drain the session startup events (started, configured, state.changed).
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "question turn",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-user-input-1",
        uuid: "stream-user-input-thread",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-user-input-thread",
          },
        },
      } as unknown as SDKMessage);

      const threadStarted = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(threadStarted._tag, "Some");
      if (threadStarted._tag !== "Some" || threadStarted.value.type !== "thread.started") {
        return;
      }

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      // Simulate Claude calling AskUserQuestion with structured questions.
      const askInput = {
        questions: [
          {
            question: "Which framework?",
            header: "Framework",
            options: [{ label: "React", description: " \t " }, { label: "Vue" }],
            multiSelect: false,
          },
        ],
      };

      const permissionPromise = canUseTool("AskUserQuestion", askInput, {
        signal: new AbortController().signal,
        toolUseID: "tool-ask-1",
        requestId: "request-tool-ask-1",
      });

      // The adapter should emit a user-input.requested event.
      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some") {
        return;
      }
      assert.equal(requestedEvent.value.type, "user-input.requested");
      if (requestedEvent.value.type !== "user-input.requested") {
        return;
      }
      const requestId = requestedEvent.value.requestId;
      assert.equal(typeof requestId, "string");
      assert.equal(requestedEvent.value.payload.questions.length, 1);
      assert.equal(requestedEvent.value.payload.questions[0]?.question, "Which framework?");
      // Regression for #2388: the UI's draft-answer key must match the
      // question text that Claude uses when rendering AskUserQuestion output.
      assert.equal(requestedEvent.value.payload.questions[0]?.id, "Which framework?");
      assert.deepEqual(requestedEvent.value.payload.questions[0]?.options, [
        { label: "React", description: "React" },
        { label: "Vue", description: "Vue" },
      ]);
      assert.deepEqual(requestedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.makeUnsafe("tool-ask-1"),
      });

      // Respond with the user's answers.
      yield* adapter.respondToUserInput(
        session.threadId,
        ApprovalRequestId.makeUnsafe(requestId!),
        { "Which framework?": "React" },
      );

      // The adapter should emit a user-input.resolved event.
      const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolvedEvent._tag, "Some");
      if (resolvedEvent._tag !== "Some") {
        return;
      }
      assert.equal(resolvedEvent.value.type, "user-input.resolved");
      if (resolvedEvent.value.type !== "user-input.resolved") {
        return;
      }
      assert.deepEqual(resolvedEvent.value.payload.answers, {
        "Which framework?": "React",
      });
      assert.deepEqual(resolvedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.makeUnsafe("tool-ask-1"),
      });

      // The canUseTool promise should resolve with the answers in SDK format.
      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
      const updatedInput = (permissionResult as { updatedInput: Record<string, unknown> })
        .updatedInput;
      assert.deepEqual(updatedInput.answers, { "Which framework?": "React" });
      // Original questions should be passed through.
      assert.deepEqual(updatedInput.questions, askInput.questions);

      const sdkAnswers = updatedInput.answers as Record<string, unknown>;
      const sdkQuestions = updatedInput.questions as ReadonlyArray<{
        readonly question: string;
      }>;

      // Older Claude CLIs iterated over answer entries directly.
      const keyAgnosticRendered = Object.entries(sdkAnswers)
        .map(([key, value]) => `"${key}"="${String(value)}"`)
        .join(", ");
      assert.equal(keyAgnosticRendered, '"Which framework?"="React"');

      // Newer Claude CLIs look answers up by the full question text.
      const questionLookupRendered = sdkQuestions
        .map(({ question }) => {
          const answer = sdkAnswers[question];
          return answer === undefined ? null : `"${question}"="${String(answer)}"`;
        })
        .filter((entry): entry is string => entry !== null)
        .join(", ");
      assert.notEqual(questionLookupRendered, "", "Expected non-empty AskUserQuestion result");
      assert.equal(questionLookupRendered, '"Which framework?"="React"');

      for (const [id, text, expectedStatus] of [
        [
          "skipped",
          "[Tool call skipped: the turn paused before this call ran. Nothing refused it and it had no effects; re-run it if still needed.]",
          "completed",
        ],
        ["failure", "Tool execution failed.", "failed"],
      ] as const) {
        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-user-input-1",
          uuid: `start-${id}`,
          parent_tool_use_id: null,
          event: {
            type: "content_block_start",
            index: 1,
            content_block: {
              type: "tool_use",
              id,
              name: "Write",
              input: { file_path: "/tmp/test", content: "test" },
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "user",
          session_id: "sdk-session-user-input-1",
          uuid: `user-${id}`,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: true }],
          },
          tool_result_meta: [{ id, non_execution_kind: "cancelled" }],
        } as unknown as SDKMessage);
        const event = yield* Stream.runHead(
          Stream.filter(
            adapter.streamEvents,
            (e) => e.type === "item.completed" && e.itemId === id,
          ),
        );
        assert.ok(event._tag === "Some" && event.value.type === "item.completed");
        assert.equal(event.value.payload.status, expectedStatus);
        if (id === "skipped") {
          assert.equal(event.value.payload.title, "Skipped: question answered");
          assert.equal(event.value.payload.completion?.semanticSuccess, false);
          assert.deepEqual(event.value.payload.data, {
            toolName: "Write",
            skippedAfterQuestion: true,
          });
        }
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect.each([
    ["full-access", "Bash", { command: "bun run test" }, "allow"],
    ["full-access", "mcp__preview__navigate", { url: "http://localhost:3000" }, "allow"],
    [
      "full-access",
      "Write",
      { file_path: "/isolated/.claude/plans/x.md", content: "plan" },
      "allow",
    ],
    ["full-access", "Write", { file_path: "/repo/a.ts", content: "work" }, "deny"],
    ["full-access", "Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" }, "deny"],
    [
      "full-access",
      "MultiEdit",
      { file_path: "/repo/a.ts", edits: [{ old_string: "a", new_string: "b" }] },
      "deny",
    ],
    [
      "full-access",
      "MultiEdit",
      { file_path: "/isolated/.claude/plans/x.md", edits: [{ old_string: "a", new_string: "b" }] },
      "allow",
    ],
    ["full-access", "NotebookEdit", { notebook_path: "/repo/a.ipynb", new_source: "x" }, "deny"],
    ["full-access/never", "Bash", { command: "bun run test" }, "allow"],
    ["full-access/never", "Write", { file_path: "/repo/a.ts", content: "work" }, "deny"],
  ] as const)(
    "decides a plan-mode callback in %s mode for %s without asking",
    ([mode, toolName, toolInput, behavior]) => {
      const harness = makeHarness({
        processEnvironment: { CLAUDE_CONFIG_DIR: "/isolated/.claude" },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const observer = yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          ),
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          cwd: "/repo",
          ...(mode === "full-access/never" ? { approvalPolicy: "never" as const } : {}),
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "plan",
          attachments: [],
          interactionMode: "plan",
        });
        const result = yield* Effect.promise(() =>
          harness.getLastCreateQueryInput()!.options.canUseTool!(toolName, toolInput, {
            signal: new AbortController().signal,
            toolUseID: "plan-call",
            requestId: "plan-call",
          }),
        );
        assert.equal(result?.behavior, behavior);
        if (result?.behavior === "deny") assert.include(result.message, "Plan mode is read-only");
        assert.isFalse(events.some((event) => event.type === "request.opened"));
        yield* Fiber.interrupt(observer);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect.each([
    ["approval-required", "default"],
    ["auto-accept-edits", "default"],
    ["full-access", "default"],
    ["approval-required", "plan"],
  ] as const)("allows Claude's mid-turn send in %s / %s", ([runtimeMode, interactionMode]) => {
    const harness = makeHarness({ threadMcpBroker: Effect.runSync(makeThreadMcpBroker) });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode,
        interactionMode,
        approvalPolicy: "never",
      });
      const callback = harness.getLastCreateQueryInput()!.options.canUseTool!;
      const result = yield* Effect.promise(() =>
        callback("mcp__f5_thread__send_to_user", { message: "Draft" }, {
          signal: new AbortController().signal,
          toolUseID: "send-draft",
          requestId: "send-draft",
          mcpServer: { source: "sdk", name: "f5_thread" },
        } as Parameters<typeof callback>[2]),
      );
      assert.equal(result?.behavior, "allow");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("lets a read-only workflow stage call only F5's own thread_read", () => {
    const harness = makeHarness({ threadMcpBroker: Effect.runSync(makeThreadMcpBroker) });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
      });
      const options = harness.getLastCreateQueryInput()!.options;
      assert.ok(options.mcpServers?.["f5_thread"]);
      const decide = (mcpServer: { source: "sdk" | "stdio"; name: string }) =>
        Effect.promise(() =>
          options.canUseTool!("mcp__f5_thread__thread_read", { threadId: "source-thread" }, {
            signal: new AbortController().signal,
            toolUseID: `thread-read-${mcpServer.source}`,
            requestId: `thread-read-${mcpServer.source}`,
            mcpServer,
          } as Parameters<NonNullable<typeof options.canUseTool>>[2]),
        );
      assert.equal((yield* decide({ source: "sdk", name: "f5_thread" }))?.behavior, "allow");
      assert.notEqual((yield* decide({ source: "stdio", name: "f5_thread" }))?.behavior, "allow");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps F5's in-process thread server through an MCP reload", () => {
    const harness = makeHarness({ threadMcpBroker: Effect.runSync(makeThreadMcpBroker) });
    const setMcpServers = vi.fn(async (servers: Record<string, unknown>) => ({
      added: Object.keys(servers).filter((name) => name !== "f5_thread"),
      removed: [],
      errors: {},
    }));
    Object.assign(harness.query, { setMcpServers });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const threadServer = harness.getLastCreateQueryInput()!.options.mcpServers?.["f5_thread"];
      assert.ok(threadServer);
      harness.query.mcpServerStatusValue = [
        { name: "f5_thread", status: "connected", source: "sdk" },
      ];
      yield* adapter.reloadMcpConfig!({
        threadId: THREAD_ID,
        mcpServers: { team__docs: { type: "stdio", command: "node" } },
      });
      assert.equal(setMcpServers.mock.calls.length, 1);
      const payload = setMcpServers.mock.calls[0]![0];
      assert.deepEqual(Object.keys(payload).toSorted(), ["f5_thread", "team__docs"]);
      assert.equal(payload["f5_thread"], threadServer);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("retains CLI-forwarded approvals after leaving full-access plan mode", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        runtimeMode: "full-access",
        cwd: "/repo",
      });
      const decide = () =>
        Effect.promise(() =>
          harness.getLastCreateQueryInput()!.options.canUseTool!(
            "Write",
            { file_path: "/repo/a.ts", content: "work" },
            {
              signal: new AbortController().signal,
              toolUseID: "plan-exit",
              requestId: "plan-exit",
            },
          ),
        );
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "plan",
        attachments: [],
        interactionMode: "plan",
      });
      assert.equal((yield* decide())?.behavior, "deny");
      const turnCompletedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-plan-exit",
        uuid: "result-plan-exit",
      } as unknown as SDKMessage);
      yield* Fiber.join(turnCompletedFiber);
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "implement",
        attachments: [],
        interactionMode: "default",
      });
      const request = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "request.opened"),
        Stream.runHead,
        Effect.forkChild,
      );
      const permission = yield* decide().pipe(Effect.forkChild);
      const opened = yield* Fiber.join(request);
      assert.ok(Option.isSome(opened));
      if (Option.isSome(opened) && opened.value.requestId)
        yield* adapter.respondToRequest(
          THREAD_ID,
          ApprovalRequestId.makeUnsafe(opened.value.requestId),
          "accept",
        );
      assert.equal((yield* Fiber.join(permission))?.behavior, "allow");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("retries a failed bypass resolution on a later turn and caches only success", () => {
    const resolve = vi
      .fn()
      .mockResolvedValueOnce({
        bypassDisabled: true,
        autoDisabled: false,
        failureReason: "temporary read failure",
      })
      .mockResolvedValue({ bypassDisabled: false, autoDisabled: false });
    const harness = makeHarness({ resolveBypassAvailability: resolve });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
      assert.equal(harness.getLastCreateQueryInput()?.options.permissionMode, "default");
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "retry", attachments: [] });
      assert.equal(resolve.mock.calls.length, 2);
      assert.deepEqual(harness.query.setPermissionModeCalls, ["bypassPermissions"]);
      const completed = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "turn.completed"),
        Stream.runHead,
        Effect.forkChild,
      );
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-bypass-retry",
        uuid: "bypass-retry-result",
      } as unknown as SDKMessage);
      yield* Fiber.join(completed);
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "cached", attachments: [] });
      assert.equal(resolve.mock.calls.length, 2);
      yield* adapter.stopSession(THREAD_ID);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not resolve bypass policy for a workflow plan session", () => {
    const resolve = vi.fn(async () => ({ bypassDisabled: true, autoDisabled: true }));
    const harness = makeHarness({ resolveBypassAvailability: resolve });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
      });
      assert.equal(harness.getLastCreateQueryInput()?.options.permissionMode, "plan");
      assert.equal(resolve.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("installs approval handling when resolved policy disables bypass and Auto", () => {
    const harness = makeHarness({
      resolveBypassAvailability: async () => ({ bypassDisabled: true, autoDisabled: true }),
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
      const options = harness.getLastCreateQueryInput()!.options;
      assert.equal(options.permissionMode, "default");
      const request = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "request.opened"),
        Stream.runHead,
        Effect.forkChild,
      );
      const permission = yield* Effect.promise(() =>
        options.canUseTool!(
          "Bash",
          { command: "pwd" },
          {
            signal: new AbortController().signal,
            toolUseID: "restricted-bypass",
            requestId: "restricted-bypass",
          },
        ),
      ).pipe(Effect.forkChild);
      const opened = yield* Fiber.join(request);
      assert.ok(Option.isSome(opened));
      if (Option.isSome(opened) && opened.value.requestId)
        yield* adapter.respondToRequest(
          THREAD_ID,
          ApprovalRequestId.makeUnsafe(opened.value.requestId),
          "decline",
        );
      assert.equal((yield* Fiber.join(permission))?.behavior, "deny");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("preserves an effective CLI bypass downgrade on the next turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
      const status = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "session.state.changed"),
        Stream.runHead,
        Effect.forkChild,
      );
      harness.query.emit({
        type: "system",
        subtype: "status",
        permissionMode: "default",
        session_id: "sdk-bypass-downgrade",
        uuid: "bypass-downgrade",
      } as unknown as SDKMessage);
      yield* Fiber.join(status);
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "continue",
        attachments: [],
        interactionMode: "default",
      });
      assert.deepEqual(harness.query.setPermissionModeCalls, ["default"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("falls back to default when restoring bypass is refused", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
      const restore = vi
        .spyOn(harness.query, "setPermissionMode")
        .mockRejectedValueOnce(new Error("bypass disabled"));
      try {
        const warning = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "runtime.warning"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "continue",
          attachments: [],
          interactionMode: "default",
        });
        assert.deepEqual(
          restore.mock.calls.map(([mode]) => mode),
          ["bypassPermissions", "default"],
        );
        const event = yield* Fiber.join(warning);
        assert.equal(
          event._tag === "Some" &&
            event.value.type === "runtime.warning" &&
            event.value.payload.message,
          "Full access is running with approval checks. Claude refused to restore bypass permissions.",
        );
        assert.equal(harness.getLastCreateQueryInput()?.options.canUseTool !== undefined, true);
      } finally {
        restore.mockRestore();
      }
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each([
    ["auto", "Write"],
    ["auto-accept-edits", "Write"],
    ["approval-required", "Write"],
    ["approval-required", "Bash"],
  ] as const)("asks before a plan-mode callback in %s mode for %s", ([runtimeMode, toolName]) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const observer = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ),
        Effect.forkChild,
      );
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode });
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "plan",
        attachments: [],
        interactionMode: "plan",
      });
      const canUseTool = harness.getLastCreateQueryInput()!.options.canUseTool!;
      const result = canUseTool(
        toolName,
        toolName === "Bash"
          ? { command: "bun run test" }
          : toolName.startsWith("mcp__")
            ? { url: "http://localhost:3000" }
            : { file_path: "/repo/a.ts", content: "work" },
        {
          signal: new AbortController().signal,
          toolUseID: "plan-write",
          requestId: "plan-write",
        },
      );
      while (!events.some((event) => event.type === "request.opened")) yield* Effect.yieldNow;
      const opened = events.find((event) => event.type === "request.opened")!;
      if (opened.type !== "request.opened") return;
      yield* adapter.respondToRequest(
        THREAD_ID,
        ApprovalRequestId.makeUnsafe(opened.requestId!),
        "decline",
      );
      assert.equal((yield* Effect.promise(() => result))?.behavior, "deny");
      yield* Fiber.interrupt(observer);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["Write", "Bash", "mcp__preview__navigate"])(
    "denies plan-mode %s immediately when approvals are disabled",
    (toolName) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          approvalPolicy: "never",
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "plan",
          attachments: [],
          interactionMode: "plan",
        });
        const result = yield* Effect.promise(() =>
          harness.getLastCreateQueryInput()!.options.canUseTool!(
            toolName,
            toolName === "Bash"
              ? { command: "bun run test" }
              : toolName.startsWith("mcp__")
                ? { url: "http://localhost:3000" }
                : { file_path: "/repo/a.ts" },
            {
              signal: new AbortController().signal,
              toolUseID: "plan-write",
              requestId: "plan-write",
            },
          ),
        );
        assert.equal(result?.behavior, "deny");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("passes auto tool search as flag settings rather than only process env", () => {
    const harness = makeHarness({ processEnvironment: { ENABLE_TOOL_SEARCH: "auto" } });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
      assert.deepEqual(
        (harness.getLastCreateQueryInput()!.options.settings as { env: unknown }).env,
        {
          ENABLE_TOOL_SEARCH: "true",
        },
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("routes AskUserQuestion through user-input flow even in full-access mode", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      // In full-access mode, regular tools are auto-approved.
      // AskUserQuestion should still go through the user-input flow.
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const askInput = {
        questions: [
          {
            question: "Deploy to which env?",
            header: "Env",
            options: [
              { label: "Staging", description: "Staging environment" },
              { label: "Production", description: "Production environment" },
            ],
            multiSelect: false,
          },
        ],
      };

      const permissionPromise = canUseTool("AskUserQuestion", askInput, {
        signal: new AbortController().signal,
        toolUseID: "tool-ask-2",
        requestId: "request-tool-ask-2",
      });

      // Should still get user-input.requested even in full-access mode.
      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "user-input.requested") {
        assert.fail("Expected user-input.requested event");
        return;
      }
      const requestId = requestedEvent.value.requestId;

      yield* adapter.respondToUserInput(
        session.threadId,
        ApprovalRequestId.makeUnsafe(requestId!),
        { "Deploy to which env?": "Staging" },
      );

      // Drain the resolved event.
      yield* Stream.runHead(adapter.streamEvents);

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
      const updatedInput = (permissionResult as { updatedInput: Record<string, unknown> })
        .updatedInput;
      assert.deepEqual(updatedInput.answers, { "Deploy to which env?": "Staging" });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps AskUserQuestion answerable in an attended workflow stage", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      // `merge` and `revision` stages run attended-readonly: the user is
      // watching and the workflow blocks on the answer, so the question must
      // reach a real reply path rather than being auto-declined.
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        interactionMode: "plan",
        workflowExecutionProfile: "attended-readonly",
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const askInput = {
        questions: [
          {
            question: "Which plan wins?",
            header: "Merge",
            options: [
              { label: "Plan A", description: "Take plan A" },
              { label: "Plan B", description: "Take plan B" },
            ],
            multiSelect: false,
          },
        ],
      };

      const permissionPromise = canUseTool("AskUserQuestion", askInput, {
        signal: new AbortController().signal,
        toolUseID: "tool-ask-attended",
        requestId: "request-tool-ask-attended",
      });

      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "user-input.requested") {
        assert.fail("Expected user-input.requested event");
        return;
      }
      const requestId = requestedEvent.value.requestId;

      // The request must be pending (answerable), not pre-resolved.
      yield* adapter.respondToUserInput(
        session.threadId,
        ApprovalRequestId.makeUnsafe(requestId!),
        { "Which plan wins?": "Plan A" },
      );
      yield* Stream.runHead(adapter.streamEvents);

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
      const updatedInput = (permissionResult as { updatedInput: Record<string, unknown> })
        .updatedInput;
      assert.deepEqual(updatedInput.answers, { "Which plan wins?": "Plan A" });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("pairs requested/resolved when auto-declining in an unattended stage", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        interactionMode: "plan",
        workflowExecutionProfile: "unattended-readonly",
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const result = yield* Effect.promise(() =>
        canUseTool(
          "AskUserQuestion",
          {
            questions: [
              {
                question: "Which plan wins?",
                header: "Merge",
                options: [{ label: "Plan A", description: "Take plan A" }],
                multiSelect: false,
              },
            ],
          },
          {
            signal: new AbortController().signal,
            toolUseID: "tool-ask-unattended",
            requestId: "request-tool-ask-unattended",
          },
        ),
      );

      // The deny message is the recovery path the model is expected to follow.
      assert.equal((result as PermissionResult).behavior, "deny");

      // Both events must be emitted so the timeline records what was asked and
      // the UI does not leave an unanswerable question card open.
      const events = yield* Stream.take(adapter.streamEvents, 2).pipe(Stream.runCollect);
      const emitted = Array.from(events);
      assert.equal(emitted[0]?.type, "user-input.requested");
      assert.equal(emitted[1]?.type, "user-input.resolved");
      assert.equal(emitted[0]?.requestId, emitted[1]?.requestId);
      assert.deepEqual((emitted[1] as { payload: { answers: unknown } }).payload.answers, {});
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("denies AskUserQuestion when the waiting turn is aborted", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const controller = new AbortController();
      const permissionPromise = canUseTool(
        "AskUserQuestion",
        {
          questions: [
            {
              question: "Continue?",
              header: "Continue",
              options: [{ label: "Yes", description: "Proceed" }],
              multiSelect: false,
            },
          ],
        },
        {
          signal: controller.signal,
          toolUseID: "tool-ask-abort",
          requestId: "request-tool-ask-abort",
        },
      );

      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "user-input.requested") {
        assert.fail("Expected user-input.requested event");
        return;
      }
      assert.equal(requestedEvent.value.threadId, session.threadId);

      controller.abort();

      const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolvedEvent._tag, "Some");
      if (resolvedEvent._tag !== "Some" || resolvedEvent.value.type !== "user-input.resolved") {
        assert.fail("Expected user-input.resolved event");
        return;
      }
      assert.deepEqual(resolvedEvent.value.payload.answers, {});

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.deepEqual(permissionResult, {
        behavior: "deny",
        message: "User cancelled tool execution.",
      } satisfies PermissionResult);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("writes provider-native observability records when enabled", () => {
    const nativeEvents: Array<{
      event?: {
        provider?: string;
        method?: string;
        threadId?: string;
        turnId?: string;
      };
    }> = [];
    const nativeThreadIds: Array<string | null> = [];
    const harness = makeHarness({
      nativeEventLogger: {
        filePath: "memory://claude-native-events",
        write: (event, threadId) => {
          nativeEvents.push(event as (typeof nativeEvents)[number]);
          nativeThreadIds.push(threadId ?? null);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const turnCompletedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-native-log",
        uuid: "stream-native-log",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "hi",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-native-log",
        uuid: "result-native-log",
      } as unknown as SDKMessage);

      const turnCompleted = yield* Fiber.join(turnCompletedFiber);
      assert.equal(turnCompleted._tag, "Some");

      assert.equal(nativeEvents.length > 0, true);
      assert.equal(
        nativeEvents.some((record) => record.event?.provider === "claudeAgent"),
        true,
      );
      assert.equal(
        nativeEvents.some(
          (record) =>
            String(
              (record.event as { readonly providerThreadId?: string } | undefined)
                ?.providerThreadId,
            ) === "sdk-session-native-log",
        ),
        true,
      );
      assert.equal(
        nativeEvents.some((record) => String(record.event?.turnId) === String(turn.turnId)),
        true,
      );
      assert.equal(
        nativeEvents.some(
          (record) => record.event?.method === "claude/stream_event/content_block_delta/text_delta",
        ),
        true,
      );
      assert.equal(
        nativeThreadIds.every((threadId) => threadId === String(THREAD_ID)),
        true,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  describe("interruptTurn", () => {
    it.effect("stops an idle Claude session with a projected turn id", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });
        yield* adapter.interruptTurn(THREAD_ID, TurnId.make("projected-turn"));
        assert.isFalse(yield* adapter.hasSession(THREAD_ID));
        assert.equal(harness.query.closeCalls, 1);
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect("settles a background turn that starts while preparing the user turn", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const backgroundStarted = yield* Deferred.make<void>();
        const observed = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) => event.type === "turn.started" || event.type === "turn.completed",
          ),
          Stream.tap((event) =>
            event.type === "turn.started"
              ? Deferred.succeed(backgroundStarted, undefined)
              : Effect.void,
          ),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });
        let release!: () => void;
        harness.query.setModelWait = new Promise<void>((resolve) => {
          release = resolve;
        });
        const sending = yield* adapter
          .sendTurn({ threadId: THREAD_ID, input: "work", model: "claude-opus-5" })
          .pipe(Effect.forkChild);
        while (!harness.query.setModelCalls.length) yield* Effect.yieldNow;
        harness.query.emit({
          type: "assistant",
          uuid: "background-reply",
          session_id: "sdk-background",
          parent_tool_use_id: null,
          message: {
            id: "background-message",
            content: [{ type: "text", text: "Background reply" }],
          },
        } as unknown as SDKMessage);
        yield* Deferred.await(backgroundStarted);
        release();
        const turn = yield* Fiber.join(sending);
        const events = Array.from(yield* Fiber.join(observed));
        assert.deepEqual(
          events.map((event) => event.type),
          ["turn.started", "turn.completed", "turn.started"],
        );
        assert.equal(events[0]?.turnId, events[1]?.turnId);
        assert.equal(events[2]?.turnId, turn.turnId);
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect("rejects an unclaimed turn when the query exits during model setup", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "session.exited"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });
        let release!: () => void;
        harness.query.setModelWait = new Promise<void>((resolve) => {
          release = resolve;
        });
        const sending = yield* adapter
          .sendTurn({ threadId: THREAD_ID, input: "work", model: "claude-opus-5" })
          .pipe(Effect.flip, Effect.forkChild);
        while (!harness.query.setModelCalls.length) yield* Effect.yieldNow;
        harness.query.finish();
        const events = Array.from(yield* Fiber.join(observed));
        release();
        const error = yield* Fiber.join(sending);
        assert.isTrue(Schema.is(ProviderAdapterRequestError)(error));
        if (Schema.is(ProviderAdapterRequestError)(error))
          assert.equal(error.deliveryCertainty, "not_sent");
        assert.isFalse(events.some((event) => event.type === "turn.started"));
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect("fails a claimed turn when the query ends without a frame", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "session.exited"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });
        const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work" });
        harness.query.finish();
        const events = Array.from(yield* Fiber.join(observed));
        const completed = events.filter((event) => event.type === "turn.completed");
        assert.lengthOf(completed, 1);
        assert.equal(completed[0]?.turnId, turn.turnId);
        assert.equal(completed[0]?.payload.state, "failed");
        yield* adapter.interruptTurn(THREAD_ID, turn.turnId);
        assert.isFalse(yield* adapter.hasSession(THREAD_ID));
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect("serializes Stop behind a send waiting for model setup", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const observer = yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          ),
          Effect.forkChild,
        );
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });
        let release!: () => void;
        harness.query.setModelWait = new Promise<void>((resolve) => {
          release = resolve;
        });
        const sending = yield* adapter
          .sendTurn({
            threadId: session.threadId,
            input: "work",
            attachments: [],
            model: "claude-opus-5",
          })
          .pipe(Effect.forkChild);
        while (!harness.query.setModelCalls.length) yield* Effect.yieldNow;
        const stopping = yield* adapter.interruptTurn(session.threadId).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.equal(harness.query.closeCalls, 0);
        release();
        yield* Fiber.join(sending);
        yield* Fiber.join(stopping);
        yield* Effect.yieldNow;
        assert.equal(harness.query.closeCalls, 1);
        const started = events.findIndex((event) => event.type === "turn.started");
        const exited = events.findIndex((event) => event.type === "session.exited");
        assert.ok(started >= 0 && exited > started);
        yield* Fiber.interrupt(observer);
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect("completes the turn as interrupted when the SDK emits a result", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const runtimeEventsFiber = Effect.runFork(
          Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              runtimeEvents.push(event);
            }),
          ),
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "write an essay",
          attachments: [],
        });

        yield* adapter.interruptTurn(session.threadId, turn.turnId);

        harness.query.emit({
          type: "result",
          subtype: "error_during_execution",
          is_error: false,
          errors: ["Error: Request was aborted."],
          stop_reason: "tool_use",
          session_id: "sdk-session-interrupt-1",
          uuid: "result-interrupt-1",
        } as unknown as SDKMessage);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        runtimeEventsFiber.interruptUnsafe();

        const turnCompleted = runtimeEvents.filter((event) => event.type === "turn.completed");
        assert.equal(turnCompleted.length, 1);
        const firstTurnCompleted = turnCompleted[0];
        if (firstTurnCompleted?.type === "turn.completed") {
          assert.equal(firstTurnCompleted.payload.state, "interrupted");
        }
        assert.equal(harness.query.interruptCalls.length, 0);
        assert.equal(harness.query.closeCalls, 1);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("cancels pending canUseTool approvals and returns deny when interrupted", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });

        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "run this",
          attachments: [],
        });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

        const createInput = harness.getLastCreateQueryInput();
        const canUseTool = createInput?.options.canUseTool;
        assert.equal(typeof canUseTool, "function");
        if (!canUseTool) {
          return;
        }

        const controller = new AbortController();
        const permissionPromise = canUseTool(
          "Bash",
          { command: "pwd" },
          {
            signal: controller.signal,
            toolUseID: "tool-interrupt-approval",
            requestId: "request-tool-interrupt-approval",
          },
        );

        const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(requestedEvent._tag, "Some");
        if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "request.opened") {
          assert.fail("Expected request.opened event");
          return;
        }
        const requestId = requestedEvent.value.requestId;

        yield* adapter.interruptTurn(session.threadId, turn.turnId);

        const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(resolvedEvent._tag, "Some");
        if (resolvedEvent._tag !== "Some" || resolvedEvent.value.type !== "request.resolved") {
          assert.fail("Expected request.resolved event");
          return;
        }
        assert.equal(resolvedEvent.value.requestId, requestId);
        assert.equal(resolvedEvent.value.payload.decision, "cancel");

        const permissionResult = yield* Effect.promise(() => permissionPromise);
        assert.equal((permissionResult as PermissionResult).behavior, "deny");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("cancels pending AskUserQuestion interactions when interrupted", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "need clarification",
          attachments: [],
        });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

        const createInput = harness.getLastCreateQueryInput();
        const canUseTool = createInput?.options.canUseTool;
        assert.equal(typeof canUseTool, "function");
        if (!canUseTool) {
          return;
        }

        const askInput = {
          questions: [
            {
              question: "Which environment?",
              header: "Env",
              options: [
                { label: "Staging", description: "Staging" },
                { label: "Production", description: "Production" },
              ],
              multiSelect: false,
            },
          ],
        };

        const permissionPromise = canUseTool("AskUserQuestion", askInput, {
          signal: new AbortController().signal,
          toolUseID: "tool-interrupt-ask",
          requestId: "request-tool-interrupt-ask",
        });

        const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(requestedEvent._tag, "Some");
        if (
          requestedEvent._tag !== "Some" ||
          requestedEvent.value.type !== "user-input.requested"
        ) {
          assert.fail("Expected user-input.requested event");
          return;
        }

        yield* adapter.interruptTurn(session.threadId, turn.turnId);

        const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
        assert.equal(resolvedEvent._tag, "Some");
        if (resolvedEvent._tag !== "Some" || resolvedEvent.value.type !== "user-input.resolved") {
          assert.fail("Expected user-input.resolved event");
          return;
        }
        assert.deepEqual(resolvedEvent.value.payload.answers, {});

        const permissionResult = yield* Effect.promise(() => permissionPromise);
        assert.equal((permissionResult as PermissionResult).behavior, "deny");
        assert.equal(
          (permissionResult as { message?: string }).message,
          "User cancelled tool execution.",
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("closes the runtime and completes the turn even when no result arrives", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const runtimeEventsFiber = Effect.runFork(
          Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              runtimeEvents.push(event);
            }),
          ),
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hi",
          attachments: [],
        });

        yield* adapter.interruptTurn(session.threadId);

        // SDK never emits a result. Advance the TestClock past the watchdog.
        yield* TestClock.adjust("3 seconds");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        runtimeEventsFiber.interruptUnsafe();

        const turnCompleted = runtimeEvents.filter((event) => event.type === "turn.completed");
        assert.equal(turnCompleted.length, 1);
        const firstTurnCompleted = turnCompleted[0];
        if (firstTurnCompleted?.type === "turn.completed") {
          assert.equal(firstTurnCompleted.payload.state, "interrupted");
          assert.equal(firstTurnCompleted.payload.errorMessage, "Session stopped.");
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("is idempotent for back-to-back interrupt calls", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const runtimeEventsFiber = Effect.runFork(
          Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              runtimeEvents.push(event);
            }),
          ),
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hi",
          attachments: [],
        });

        yield* adapter.interruptTurn(session.threadId);
        yield* adapter.interruptTurn(session.threadId);

        harness.query.emit({
          type: "result",
          subtype: "error_during_execution",
          is_error: false,
          errors: ["Error: Request was aborted."],
          stop_reason: "tool_use",
          session_id: "sdk-session-idempotent",
          uuid: "result-idempotent",
        } as unknown as SDKMessage);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        runtimeEventsFiber.interruptUnsafe();

        assert.equal(harness.query.interruptCalls.length, 0);
        assert.equal(harness.query.closeCalls, 1);
        const turnCompleted = runtimeEvents.filter((event) => event.type === "turn.completed");
        assert.equal(turnCompleted.length, 1);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("lets Claude abort the turn before closing the session", () => {
      const harness = makeHarness({ interruptGraceMs: 3_000 });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const turnCompleted = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "turn.completed"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: session.threadId, input: "hello", attachments: [] });
        let closeCallsAtInterrupt: number | undefined;
        harness.query.onInterrupt = async () => {
          closeCallsAtInterrupt = harness.query.closeCalls;
          harness.query.emit({
            type: "result",
            subtype: "error_during_execution",
            is_error: false,
            errors: ["Error: Request was aborted."],
            session_id: "sdk-session-abort",
            uuid: "result-abort",
          } as unknown as SDKMessage);
        };

        yield* adapter.interruptTurn(session.threadId);

        assert.equal(closeCallsAtInterrupt, 0);
        assert.equal(harness.query.closeCalls, 1);
        const [completed] = Array.from(yield* Fiber.join(turnCompleted));
        assert.equal(
          completed?.type === "turn.completed" && completed.payload.state,
          "interrupted",
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("closes the session when Claude never aborts the turn", () => {
      const harness = makeHarness({ interruptGraceMs: 3_000 });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: session.threadId, input: "hello", attachments: [] });
        harness.query.onInterrupt = () => new Promise(() => {});

        const interrupting = yield* adapter.interruptTurn(session.threadId).pipe(Effect.forkChild);
        yield* TestClock.adjust("3 seconds");
        yield* Fiber.join(interrupting);

        assert.equal(harness.query.interruptCalls.length, 1);
        assert.equal(harness.query.closeCalls, 1);
        assert.equal(yield* adapter.hasSession(session.threadId), false);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("closes an interrupted session and permits a follow-up in a new runtime", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEventsFiber = Effect.runFork(
          Stream.runForEach(adapter.streamEvents, () => Effect.void),
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "first",
          attachments: [],
        });
        yield* adapter.interruptTurn(session.threadId);
        harness.query.emit({
          type: "result",
          subtype: "error_during_execution",
          is_error: false,
          errors: ["Error: Request was aborted."],
          stop_reason: "tool_use",
          session_id: "sdk-session-reuse",
          uuid: "result-reuse",
        } as unknown as SDKMessage);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assert.equal(yield* adapter.hasSession(session.threadId), false);
        assert.equal(harness.query.closeCalls, 1);
        yield* adapter.startSession({
          threadId: session.threadId,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        // A follow-up turn should succeed.
        const followUp = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "second",
          attachments: [],
        });
        assert.equal(followUp.threadId, session.threadId);

        runtimeEventsFiber.interruptUnsafe();
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });

    it.effect("suppresses buffered stream-event deltas after an interrupt request", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const runtimeEventsFiber = Effect.runFork(
          Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              runtimeEvents.push(event);
            }),
          ),
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hi",
          attachments: [],
        });

        yield* adapter.interruptTurn(session.threadId);

        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-interrupt-delta",
          uuid: "stream-interrupt-delta",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "text_delta",
              text: "late-text",
            },
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "result",
          subtype: "error_during_execution",
          is_error: false,
          errors: ["Error: Request was aborted."],
          stop_reason: "tool_use",
          session_id: "sdk-session-interrupt-delta",
          uuid: "result-interrupt-delta",
        } as unknown as SDKMessage);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        runtimeEventsFiber.interruptUnsafe();

        const contentDeltaEvents = runtimeEvents.filter((event) => event.type === "content.delta");
        assert.equal(contentDeltaEvents.length, 0);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  });
});

describe("Claude Release 4 launch and file checkpoint controls", () => {
  for (const boundary of [false, true]) {
    it.effect(`requires both compact boundary and successful result (boundary=${boundary})`, () => {
      const h = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });
        const sessionId = (session.resumeCursor as { resume: string }).resume;
        let settled = false;
        const operation = yield* adapter.executeNativeOperation!({
          threadId: THREAD_ID,
          generation: 1,
          operationId: "compact-correlation",
          command: { kind: "compact" },
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              settled = true;
            }),
          ),
          Effect.result,
          Effect.forkChild,
        );
        assert.equal(
          yield* Effect.promise(() => readFirstPromptText(h.getLastCreateQueryInput())),
          "/compact",
        );
        if (boundary) {
          h.query.emit({
            type: "system",
            subtype: "compact_boundary",
            session_id: sessionId,
            uuid: "123e4567-e89b-42d3-a456-426614174015",
            compact_metadata: { trigger: "manual", pre_tokens: 1000 },
          } as SDKMessage);
          yield* Effect.promise(() =>
            vi.waitFor(async () => {
              const sessions = await Effect.runPromise(adapter.listSessions());
              assert.equal(
                (sessions[0]!.resumeCursor as { resumeLatest?: boolean }).resumeLatest,
                true,
              );
            }),
          );
          assert.equal(settled, false);
        }
        emitClaudeSuccessResult(h.query, { sessionId });
        const result = yield* Fiber.join(operation);
        assert.equal(result._tag, boundary ? "Success" : "Failure");
        yield* adapter.stopSession(THREAD_ID);
      }).pipe(Effect.provide(h.layer));
    });
  }
  it.effect("enables native compaction by default and honors the session opt-out", () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      for (const enabled of [undefined, false, true]) {
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
          ...(enabled !== undefined
            ? { providerOptions: { claudeAgent: { nativeCompaction: enabled } } }
            : {}),
        });
        assert.equal(
          (yield* adapter.getSessionDiscovery!(THREAD_ID))?.nativeCompaction,
          enabled !== false,
        );
        yield* adapter.stopSession(THREAD_ID);
      }
    }).pipe(Effect.provide(h.layer));
  });
  it.effect("defaults suggestions off, enables checkpoints, and names only new sessions", () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        threadTitle: "F5 title",
      });
      assert.equal(h.getLastCreateQueryInput()?.options.promptSuggestions, false);
      assert.equal(h.getLastCreateQueryInput()?.options.enableFileCheckpointing, true);
      assert.equal(h.getLastCreateQueryInput()?.options.title, "F5 title");
      yield* adapter.stopSession(THREAD_ID);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        threadTitle: "Resume title",
        resumeCursor: { resume: "123e4567-e89b-42d3-a456-426614174000" },
        providerOptions: {
          claudeAgent: { promptSuggestions: true, enableFileCheckpointing: false },
        },
      });
      assert.equal(h.getLastCreateQueryInput()?.options.promptSuggestions, true);
      assert.equal(h.getLastCreateQueryInput()?.options.enableFileCheckpointing, false);
      assert.equal(h.getLastCreateQueryInput()?.options.title, undefined);
      yield* adapter.stopSession(THREAD_ID);
    }).pipe(Effect.provide(h.layer));
  });
  it.effect("uses the recorded user UUID for dry-run preview and real native file rewind", () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        resumeCursor: {
          resume: "123e4567-e89b-42d3-a456-426614174000",
          resumeSessionAt: "123e4567-e89b-42d3-a456-426614174001",
          turnBoundaries: [
            {
              turnId: "turn",
              assistantUuid: "123e4567-e89b-42d3-a456-426614174001",
              userMessageUuid: "123e4567-e89b-42d3-a456-426614174002",
              fileCheckpointing: true,
            },
          ],
        },
      });
      const preview = yield* adapter.previewClaudeFileRewind!(THREAD_ID, "turn");
      assert.deepEqual(preview.filesChanged, ["sample.txt"]);
      const available = h.query.rewindFilesResult;
      const error = "File checkpointing is disabled by managed policy.";
      h.query.rewindFilesResult = { canRewind: false, error };
      assert.deepEqual(yield* adapter.previewClaudeFileRewind!(THREAD_ID, "turn"), {
        canRewind: false,
        error,
      });
      h.query.rewindFilesResult = available;
      yield* adapter.revertClaudeFiles!(THREAD_ID, "turn");
      assert.deepEqual(h.query.rewindFilesCalls, [
        { uuid: "123e4567-e89b-42d3-a456-426614174002", dryRun: true },
        { uuid: "123e4567-e89b-42d3-a456-426614174002", dryRun: true },
        { uuid: "123e4567-e89b-42d3-a456-426614174002", dryRun: false },
      ]);
      yield* adapter.stopSession(THREAD_ID);
    }).pipe(Effect.provide(h.layer));
  });
  it.effect("leaves pre-checkpointing turns unavailable", () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        resumeCursor: {
          resume: "123e4567-e89b-42d3-a456-426614174000",
          turnBoundaries: [
            { turnId: "old", assistantUuid: "123e4567-e89b-42d3-a456-426614174001" },
          ],
        },
      });
      const result = yield* Effect.result(adapter.previewClaudeFileRewind!(THREAD_ID, "old"));
      assert.equal(result._tag, "Failure");
      assert.equal(h.query.rewindFilesCalls.length, 0);
      yield* adapter.stopSession(THREAD_ID);
    }).pipe(Effect.provide(h.layer));
  });
});

it.effect("inspects an owned native task when transcript lookup is ambiguous", () => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), "claude-inspect-ambiguous-"));
  const sessionId = "123e4567-e89b-42d3-a456-426614174000";
  for (const project of ["first", "second"]) {
    const directory = path.join(configDir, "projects", project);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, sessionId + ".jsonl"), "");
  }
  const h = makeHarness({ processEnvironment: { CLAUDE_CONFIG_DIR: configDir } });
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({
      threadId: THREAD_ID,
      provider: "claudeAgent",
      runtimeMode: "approval-required",
      resumeCursor: { resume: sessionId, nativeTaskIds: ["agent-task"] },
    });
    const output = yield* adapter.inspectNativeOperation!({
      threadId: THREAD_ID,
      generation: 1,
      kind: "task",
      nativeId: "agent-task",
    });
    assert.deepEqual(output, {
      entries: [{ output: "isolated shell output", totalBytes: 30, omitted: true }],
      nextCursor: null,
    });
    assert.deepEqual(h.query.getTaskOutputCalls, ["agent-task"]);
    yield* adapter.stopSession(THREAD_ID);
  }).pipe(
    Effect.provide(h.layer),
    Effect.ensuring(Effect.sync(() => rmSync(configDir, { recursive: true, force: true }))),
  );
});

it.effect("reads a persisted native shell task and refuses an older run", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({
      threadId: THREAD_ID,
      provider: "claudeAgent",
      runtimeMode: "approval-required",
      resumeCursor: {
        resume: "123e4567-e89b-42d3-a456-426614174000",
        nativeTaskIds: ["shell-task"],
        nativeTaskRuns: [["shell-task", "run-2"]],
        backgroundTasks: [{ taskId: "shell-task", taskType: "local_bash" }],
      },
    });
    const output = yield* adapter.inspectNativeOperation!({
      threadId: THREAD_ID,
      generation: 1,
      kind: "task",
      nativeId: "shell-task",
      runId: "run-2",
    });
    assert.deepEqual(output, {
      entries: [{ output: "isolated shell output", totalBytes: 30, omitted: true }],
      nextCursor: null,
    });
    const stale = yield* Effect.result(
      adapter.inspectNativeOperation!({
        threadId: THREAD_ID,
        generation: 1,
        kind: "task",
        nativeId: "shell-task",
        runId: "run-1",
      }),
    );
    assert.equal(stale._tag, "Failure");
    const stop = yield* Effect.result(
      adapter.executeNativeOperation!({
        threadId: THREAD_ID,
        generation: 1,
        operationId: "old-stop",
        command: { kind: "stopTask", taskId: "shell-task", runId: "run-1" },
      }),
    );
    assert.equal(stop._tag, "Failure");
    assert.deepEqual(h.query.stopTaskCalls, []);
    assert.deepEqual(h.query.getTaskOutputCalls, ["shell-task"]);
    yield* adapter.stopSession(THREAD_ID);
  }).pipe(Effect.provide(h.layer));
});

it.effect("publishes suggestions only for explicitly enabled sessions", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    const events: ProviderRuntimeEvent[] = [];
    const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.sync(() => events.push(event)),
    ).pipe(Effect.forkChild);
    yield* adapter.startSession({
      threadId: THREAD_ID,
      provider: "claudeAgent",
      runtimeMode: "approval-required",
      providerOptions: { claudeAgent: { promptSuggestions: true } },
    });
    h.query.emit({
      type: "prompt_suggestion",
      suggestion: "Inspect the next failing test",
      uuid: "123e4567-e89b-42d3-a456-426614174010",
      session_id: "123e4567-e89b-42d3-a456-426614174000",
    } as SDKMessage);
    yield* Effect.promise(() =>
      vi.waitFor(() =>
        assert.ok(
          events.some(
            (event) =>
              event.type === "thread.metadata.updated" && event.payload.metadata?.promptSuggestion,
          ),
        ),
      ),
    );
    yield* adapter.stopSession(THREAD_ID);
    yield* Fiber.interrupt(listener);
  }).pipe(Effect.provide(h.layer));
});

it.effect("waits for the native task notification after the stop acknowledgement", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({
      threadId: THREAD_ID,
      provider: "claudeAgent",
      runtimeMode: "approval-required",
      resumeCursor: {
        resume: "123e4567-e89b-42d3-a456-426614174000",
        nativeTaskIds: ["shell-task"],
        backgroundTasks: [
          { taskId: "shell-task", toolUseId: "tool-alias", taskType: "local_bash" },
        ],
      },
    });
    let completed = false;
    const fiber = yield* adapter.executeNativeOperation!({
      threadId: THREAD_ID,
      operationId: "stop-operation",
      generation: 1,
      command: { kind: "stopTask", taskId: "tool-alias" },
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          completed = true;
        }),
      ),
      Effect.forkChild,
    );
    yield* Effect.promise(() =>
      vi.waitFor(() => assert.deepEqual(h.query.stopTaskCalls, ["shell-task"])),
    );
    assert.equal(completed, false);
    h.query.emit({
      type: "system",
      subtype: "task_notification",
      task_id: "shell-task",
      status: "stopped",
      output_file: "native-owned-output",
      summary: "Stopped",
      uuid: "123e4567-e89b-42d3-a456-426614174011",
      session_id: "123e4567-e89b-42d3-a456-426614174000",
    } as SDKMessage);
    const result = yield* Fiber.join(fiber);
    assert.deepEqual(result, { taskId: "shell-task", status: "stopped" });
    assert.equal(completed, true);
    yield* adapter.stopSession(THREAD_ID);
  }).pipe(Effect.provide(h.layer));
});

it.effect("renames through the isolated child and persists the provider title loop guard", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({
      threadId: THREAD_ID,
      provider: "claudeAgent",
      runtimeMode: "approval-required",
      threadTitle: "New F5 title",
      resumeCursor: {
        resume: "123e4567-e89b-42d3-a456-426614174000",
        nativeProviderTitle: "Old native title",
      },
    });
    assert.deepEqual(h.query.renameSessionCalls, [
      { title: "New F5 title", sessionId: "123e4567-e89b-42d3-a456-426614174000" },
    ]);
    yield* adapter.renameThread!(THREAD_ID, "New F5 title");
    assert.equal(h.query.renameSessionCalls.length, 1);
    yield* adapter.renameThread!(THREAD_ID, "Later title");
    assert.equal(h.query.renameSessionCalls.length, 2);
    const sessions = yield* adapter.listSessions();
    assert.equal(
      (sessions[0]?.resumeCursor as { nativeProviderTitle?: string }).nativeProviderTitle,
      "Later title",
    );
    yield* adapter.stopSession(THREAD_ID);
  }).pipe(Effect.provide(h.layer));
});

it.effect(
  "tracks opaque task run IDs by accepted starts and persists superseded identities",
  () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        resumeCursor: {
          resume: "123e4567-e89b-42d3-a456-426614174000",
          nativeTaskRuns: [["shell-task", "run-9"]],
        },
      });
      h.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "shell-task",
        run_id: "run-10",
        task_type: "local_bash",
        description: "new run",
        session_id: "123e4567-e89b-42d3-a456-426614174000",
        uuid: "123e4567-e89b-42d3-a456-426614174011",
      } as unknown as SDKMessage);
      yield* Effect.promise(() =>
        vi.waitFor(async () => {
          const sessions = await Effect.runPromise(adapter.listSessions());
          assert.deepEqual(
            (sessions[0]!.resumeCursor as { nativeTaskRuns: unknown }).nativeTaskRuns,
            [["shell-task", "run-10"]],
          );
        }),
      );
      h.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "shell-task",
        run_id: "run-9",
        task_type: "local_bash",
        description: "late old run",
        session_id: "123e4567-e89b-42d3-a456-426614174000",
        uuid: "123e4567-e89b-42d3-a456-426614174012",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const cursor = (yield* adapter.listSessions())[0]!.resumeCursor as {
        nativeTaskRuns: unknown;
        supersededTaskRuns: unknown;
      };
      assert.deepEqual(cursor.nativeTaskRuns, [["shell-task", "run-10"]]);
      assert.deepEqual(cursor.supersededTaskRuns, [["shell-task", ["run-9"]]]);
      yield* adapter.stopSession(THREAD_ID);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        resumeCursor: cursor,
      });
      yield* adapter.stopSession(THREAD_ID);
    }).pipe(Effect.provide(h.layer));
  },
);

it.effect(
  "resumes the compacted transcript tip without reusing a pre-compaction assistant pin",
  () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        resumeCursor: {
          resume: "123e4567-e89b-42d3-a456-426614174000",
          resumeSessionAt: "123e4567-e89b-42d3-a456-426614174001",
          turnBoundaries: [
            {
              turnId: "old-turn",
              assistantUuid: "123e4567-e89b-42d3-a456-426614174001",
              userMessageUuid: "123e4567-e89b-42d3-a456-426614174002",
              fileCheckpointing: true,
            },
          ],
        },
      });
      h.query.emit({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "manual", pre_tokens: 1000 },
        session_id: "123e4567-e89b-42d3-a456-426614174000",
        uuid: "123e4567-e89b-42d3-a456-426614174013",
      } as SDKMessage);
      yield* Effect.promise(() =>
        vi.waitFor(async () => {
          const sessions = await Effect.runPromise(adapter.listSessions());
          assert.equal(
            (sessions[0]!.resumeCursor as { resumeLatest?: boolean }).resumeLatest,
            true,
          );
        }),
      );
      const cursor = (yield* adapter.listSessions())[0]!.resumeCursor as {
        resumeSessionAt?: string;
        turnBoundaries: unknown[];
      };
      assert.equal(cursor.resumeSessionAt, undefined);
      assert.equal(cursor.turnBoundaries.length, 1);
      assert.equal(
        h.getCreateQueryInputs()[0]?.options.resumeSessionAt,
        "123e4567-e89b-42d3-a456-426614174001",
      );
      yield* adapter.stopSession(THREAD_ID);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        resumeCursor: cursor,
      });
      assert.equal(h.getLastCreateQueryInput()?.options.resumeSessionAt, undefined);
      const resumedCursor = (yield* adapter.listSessions())[0]!.resumeCursor;
      yield* adapter.stopSession(THREAD_ID);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: "claudeAgent",
        runtimeMode: "approval-required",
        resumeCursor: resumedCursor,
      });
      assert.equal(h.getLastCreateQueryInput()?.options.resumeSessionAt, undefined);
      yield* adapter.stopSession(THREAD_ID);
    }).pipe(Effect.provide(h.layer));
  },
);

it.effect("cleans up the temporary fork query and fork flag when receipt persistence fails", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({
      threadId: THREAD_ID,
      provider: "claudeAgent",
      runtimeMode: "approval-required",
      resumeCursor: {
        resume: "123e4567-e89b-42d3-a456-426614174000",
        turnBoundaries: [
          { turnId: "source-turn", assistantUuid: "123e4567-e89b-42d3-a456-426614174001" },
        ],
      },
    });
    const target = ThreadId.makeUnsafe("failed-native-fork-target");
    const result = yield* Effect.result(
      adapter.executeNativeOperation!(
        {
          threadId: THREAD_ID,
          generation: 1,
          operationId: "failed-fork",
          command: { kind: "fork", targetThreadId: target, cwd: "/tmp/failed-native-fork-target" },
        },
        async () => {
          throw new Error("Receipt persistence failed");
        },
      ),
    );
    assert.equal(result._tag, "Failure");
    assert.equal(yield* adapter.hasSession(target), false);
    assert.equal(h.queries[1]?.closeCalls, 1);
    yield* adapter.startSession({
      threadId: target,
      provider: "claudeAgent",
      runtimeMode: "approval-required",
      resumeCursor: { resume: "123e4567-e89b-42d3-a456-426614174000" },
    });
    assert.equal(h.getLastCreateQueryInput()?.options.forkSession, undefined);
    yield* adapter.stopSession(target);
    yield* adapter.stopSession(THREAD_ID);
  }).pipe(Effect.provide(h.layer));
});

it.effect("rejects excessive MCP start and reload inputs before creating a query", () => {
  const harness = makeHarness();
  const mcpServers = Object.fromEntries(
    Array.from({ length: 33 }, (_, i) => [`s${i}`, { type: "stdio" as const, command: "node" }]),
  );
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    const threadId = ThreadId.makeUnsafe("mcp-overflow");
    const started = yield* adapter
      .startSession({ threadId, runtimeMode: "approval-required", providerOptions: { mcpServers } })
      .pipe(Effect.result);
    assert.equal(started._tag, "Failure");
    assert.equal(harness.getCreateQueryInputs().length, 0);
    const reloaded = yield* adapter.reloadMcpConfig!({ threadId, mcpServers }).pipe(Effect.result);
    assert.equal(reloaded._tag, "Failure");
    assert.equal(harness.getCreateQueryInputs().length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("launches legacy case-variant MCP servers for Claude", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({
      threadId: ThreadId.makeUnsafe("legacy-aliases"),
      runtimeMode: "approval-required",
      providerOptions: {
        mcpServers: {
          GitHub: { type: "stdio", command: "node" },
          github: { type: "stdio", command: "node" },
        },
      },
    });
    assert.deepEqual(Object.keys(harness.getLastCreateQueryInput()?.options.mcpServers ?? {}), [
      "GitHub",
      "github",
    ]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("emits owned Claude MCP status and tool-count changes from one singleton watcher", () => {
  const harness = makeHarness();
  harness.query.mcpServerStatusValue = [
    { name: "docs", status: "pending", source: "dynamic", tools: [{ name: "one" }] },
    { name: "external", status: "pending", source: "plugin" },
  ];
  Object.assign(harness.query, {
    setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
  });
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    const events: ProviderRuntimeEvent[] = [];
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.sync(() => {
        if (event.type === "mcp.status.updated") events.push(event);
      }),
    ).pipe(Effect.forkChild);
    yield* adapter.startSession({
      threadId: THREAD_ID,
      mcpEventIdentity: {
        providerInstanceId: ProviderInstanceId.make("claude-review"),
        sessionGeneration: 7,
      },
      runtimeMode: "full-access",
      providerOptions: { mcpServers: { docs: { type: "stdio", command: "node" } } },
    });
    yield* Effect.promise(() => vi.waitFor(() => assert.equal(events.length, 1)));
    assert.ok(
      events.every(
        (event) =>
          event.type === "mcp.status.updated" &&
          event.payload.status.providerInstanceId === "claude-review" &&
          event.payload.status.sessionGeneration === 7,
      ),
    );
    harness.query.mcpServerStatusValue[0]!.tools = [{ name: "one" }, { name: "two" }];
    yield* TestClock.adjust("1 second");
    yield* Effect.promise(() => vi.waitFor(() => assert.equal(events.length, 2)));
    assert.deepEqual(
      events.map((event) => event.type === "mcp.status.updated" && event.payload.status.toolCount),
      [1, 2],
    );
    yield* adapter.reloadMcpConfig!({
      threadId: THREAD_ID,
      mcpServers: { docs: { type: "stdio", command: "node" } },
    });
    yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
    const before = harness.query.mcpServerStatusCalls;
    yield* TestClock.adjust("1 second");
    yield* Effect.promise(() =>
      vi.waitFor(() => assert.equal(harness.query.mcpServerStatusCalls, before + 1)),
    );
    assert.equal(events.length, 2);
    yield* adapter.stopSession(THREAD_ID);
    const stopped = harness.query.mcpServerStatusCalls;
    yield* TestClock.adjust("2 seconds");
    assert.equal(harness.query.mcpServerStatusCalls, stopped);
  }).pipe(Effect.provide(harness.layer));
});
it.effect(
  "reads Claude tool metadata without exposing config and skips reconnect for non-owned servers",
  () => {
    const harness = makeHarness();
    const reconnect = vi.fn(async () => {});
    Object.assign(harness.query, { reconnectMcpServer: reconnect });
    harness.query.mcpServerStatusValue = [
      {
        name: "docs",
        status: "needs-auth",
        source: "dynamic",
        tools: [{ name: "read", description: "Read docs", annotations: { readOnly: true } }],
      },
      { name: "external", status: "connected", source: "plugin" },
    ];
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        runtimeMode: "full-access",
        providerOptions: { mcpServers: { docs: { type: "stdio", command: "node" } } },
      });
      const observed = yield* adapter.getMcpServerStatuses!(THREAD_ID);
      assert.deepEqual(observed.capabilities, {
        tools: true,
        inputSchemas: false,
        resources: false,
      });
      assert.equal(observed.servers[0]?.status, "needs-auth");
      assert.equal(observed.servers[1]?.ownership, "external");
      assert.equal(
        yield* adapter.reconnectMcpServer!({ threadId: THREAD_ID, serverName: "external" }),
        false,
      );
      assert.equal(reconnect.mock.calls.length, 0);
      assert.equal(
        yield* adapter.reconnectMcpServer!({ threadId: THREAD_ID, serverName: "docs" }),
        true,
      );
      assert.deepEqual(reconnect.mock.calls, [["docs"]]);
    }).pipe(Effect.provide(harness.layer));
  },
);
it.effect("reconnects external servers only when explicitly allowed", () => {
  const harness = makeHarness();
  const reconnect = vi.fn(async () => {});
  Object.assign(harness.query, { reconnectMcpServer: reconnect });
  harness.query.mcpServerStatusValue = [
    { name: "external", status: "needs-auth", source: "claudeai" },
  ];
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
    assert.equal(
      yield* adapter.reconnectMcpServer!({ threadId: THREAD_ID, serverName: "external" }),
      false,
    );
    assert.equal(
      yield* adapter.reconnectMcpServer!({
        threadId: THREAD_ID,
        serverName: "external",
        allowExternal: true,
      }),
      true,
    );
    assert.equal(
      yield* adapter.reconnectMcpServer!({
        threadId: THREAD_ID,
        serverName: "missing",
        allowExternal: true,
      }),
      false,
    );
    assert.deepEqual(reconnect.mock.calls, [["external"]]);
  }).pipe(Effect.provide(harness.layer));
});
it.effect("starts MCP sign-in for managed and external servers through the CLI", () => {
  const harness = makeHarness();
  const authenticate = vi.fn(async (serverName: string) =>
    serverName === "connector"
      ? { authUrl: "https://claude.ai/connect", requiresUserAction: true, callbackExpected: false }
      : serverName === "ready"
        ? { requiresUserAction: false, callbackExpected: false }
        : {
            authUrl: "https://auth.example.com/authorize?state=s",
            requiresUserAction: true,
            callbackExpected: true,
            callbackPort: 4567,
          },
  );
  Object.assign(harness.query, { mcpAuthenticate: authenticate });
  harness.query.mcpServerStatusValue = [
    { name: "docs", status: "needs-auth", source: "dynamic" },
    { name: "connector", status: "needs-auth", source: "claudeai" },
    { name: "ready", status: "needs-auth", source: "user" },
  ];
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({
      threadId: THREAD_ID,
      runtimeMode: "full-access",
      providerOptions: { mcpServers: { docs: { type: "stdio", command: "node" } } },
    });
    assert.deepEqual(
      yield* adapter.authenticateMcpServer!({ threadId: THREAD_ID, serverName: "docs" }),
      {
        authUrl: "https://auth.example.com/authorize?state=s",
        callbackExpected: true,
        ownership: "managed",
      },
    );
    assert.deepEqual(
      yield* adapter.authenticateMcpServer!({ threadId: THREAD_ID, serverName: "connector" }),
      { authUrl: "https://claude.ai/connect", callbackExpected: false, ownership: "external" },
    );
    assert.deepEqual(
      yield* adapter.authenticateMcpServer!({ threadId: THREAD_ID, serverName: "ready" }),
      { callbackExpected: false, ownership: "external" },
    );
    const missing = yield* adapter.authenticateMcpServer!({
      threadId: THREAD_ID,
      serverName: "missing",
    }).pipe(Effect.flip);
    assert.include(missing.message, "not available in this conversation");
    // No redirect URI: the CLI keeps its own localhost callback.
    assert.deepEqual(authenticate.mock.calls, [["docs"], ["connector"], ["ready"]]);
  }).pipe(Effect.provide(harness.layer));
});
it.effect("fails MCP sign-in cleanly when the Claude runtime lacks mcpAuthenticate", () => {
  const harness = makeHarness();
  harness.query.mcpServerStatusValue = [{ name: "docs", status: "needs-auth", source: "user" }];
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
    const error = yield* adapter.authenticateMcpServer!({
      threadId: THREAD_ID,
      serverName: "docs",
    }).pipe(Effect.flip);
    assert.include(error.message, "does not support MCP sign-in");
  }).pipe(Effect.provide(harness.layer));
});

for (const terminalFirst of [false, true]) {
  it.effect(
    `keeps background launch result correlation across turns (terminalFirst=${terminalFirst})`,
    () => {
      const h = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Run" });
        emitBashToolStart(h.query, { toolUseId: "late-shell" });
        emitClaudeTaskStarted(h.query, {
          taskId: "late-task",
          toolUseId: "late-shell",
          backgrounded: true,
        });
        emitBackgroundToolResult(h.query, { taskId: "late-task", toolUseId: "late-shell" });
        emitClaudeSuccessResult(h.query);
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.ok(
              events.some(
                (event) => event.type === "turn.completed" && event.turnId === turn.turnId,
              ),
            ),
          ),
        );
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Next" });
        const notify = () =>
          emitClaudeTaskUpdated(h.query, {
            taskId: "late-task",
            patch: { status: "completed" },
            uuid: crypto.randomUUID(),
          });
        const result = () =>
          h.query.emit({
            type: "user",
            session_id: BACKGROUND_SESSION_ID,
            parent_tool_use_id: null,
            uuid: crypto.randomUUID(),
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "late-shell",
                  content: "actual output\n",
                },
              ],
            },
          } as unknown as SDKMessage);
        if (terminalFirst) notify();
        result();
        if (!terminalFirst) notify();
        notify();
        result();
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.ok(
              events.some(
                (event) =>
                  event.type === "content.delta" && event.payload.delta === "actual output\n",
              ),
            ),
          ),
        );
        yield* adapter.stopSession(THREAD_ID);
        yield* Fiber.interrupt(listener);
        const output = events.filter(
          (event) => event.type === "content.delta" && event.payload.delta === "actual output\n",
        );
        assert.equal(output.length, 1);
        assert.equal(output[0]?.turnId, turn.turnId);
        const completed = events.filter(
          (event) => event.type === "item.completed" && event.itemId === "late-shell",
        );
        assert.equal(completed.length, 1);
        assert.equal(completed[0]?.turnId, turn.turnId);
      }).pipe(Effect.provide(h.layer));
    },
  );
}

it.effect("returns bypass removal warnings directly without opening an approval", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    const events: ProviderRuntimeEvent[] = [];
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.sync(() => {
        events.push(event);
      }),
    ).pipe(Effect.forkChild);
    yield* adapter.startSession({
      threadId: THREAD_ID,
      provider: "claudeAgent",
      runtimeMode: "full-access",
    });
    const result = yield* Effect.promise(() =>
      Promise.resolve(
        h.getLastCreateQueryInput()!.options.canUseTool!(
          "Bash",
          { command: "rm -r target" },
          {
            signal: new AbortController().signal,
            toolUseID: "removal-check",
            requestId: "removal-check",
            decisionReason: "Dangerous rm command. Use a safer path.",
          },
        ),
      ),
    );
    assert.equal(result?.behavior, "deny");
    if (result?.behavior === "deny") assert.include(result.message, "safe rewrite");
    assert.equal(events.filter((event) => event.type === "request.opened").length, 0);
  }).pipe(Effect.provide(h.layer));
});

it.effect("passes bypass permission mode and managed rule source to approval presentation", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({
      threadId: THREAD_ID,
      provider: "claudeAgent",
      runtimeMode: "full-access",
    });
    const pending = h.getLastCreateQueryInput()!.options.canUseTool!(
      "Bash",
      { command: "pwd" },
      {
        signal: new AbortController().signal,
        toolUseID: "managed-ask",
        requestId: "managed-ask",
        decisionReason: "Managed policy",
        matchedAskRule: { source: "policySettings", toolName: "Bash", ruleContent: "*" },
      },
    );
    const requested = yield* Stream.runHead(
      adapter.streamEvents.pipe(Stream.filter((event) => event.type === "request.opened")),
    );
    assert.equal(requested._tag, "Some");
    if (requested._tag !== "Some") return;
    const payload = JSON.stringify(requested.value.payload);
    assert.include(payload, '"fullAccessOverride":"ask_rule"');
    assert.include(payload, '"askRuleSource":"policySettings"');
    yield* adapter.respondToRequest(
      THREAD_ID,
      ApprovalRequestId.makeUnsafe(requested.value.requestId!),
      "accept",
    );
    assert.equal((yield* Effect.promise(() => Promise.resolve(pending)))?.behavior, "allow");
  }).pipe(Effect.provide(h.layer));
});

it.effect("surfaces a native child's approval in the parent and answers only that child", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    yield* adapter.startSession({
      threadId: THREAD_ID,
      provider: "claudeAgent",
      runtimeMode: "approval-required",
    });
    const pending = h.getLastCreateQueryInput()!.options.canUseTool!(
      "Bash",
      { command: "pwd" },
      {
        signal: new AbortController().signal,
        toolUseID: "child-tool",
        requestId: "child-request",
        agentID: "native-child",
      },
    );
    const requested = yield* Stream.runHead(
      adapter.streamEvents.pipe(Stream.filter((event) => event.type === "request.opened")),
    );
    assert.equal(requested._tag, "Some");
    if (requested._tag !== "Some") return;
    assert.equal(requested.value.threadId, THREAD_ID);
    assert.include(JSON.stringify(requested.value.payload), "native-child");
    yield* adapter.respondToRequest(
      THREAD_ID,
      ApprovalRequestId.makeUnsafe(requested.value.requestId!),
      "accept",
    );
    const result = yield* Effect.promise(() => Promise.resolve(pending));
    assert.equal(result?.behavior, "allow");
  }).pipe(Effect.provide(h.layer));
});

for (const terminal of ["task_notification", "task_updated"] as const) {
  for (const backgrounded of [false, true]) {
    for (const resultFirst of [false, true]) {
      for (const failed of [false, true]) {
        it.effect(
          `preserves ${failed ? "failed" : "successful"} Bash output (${terminal}, background=${backgrounded}, resultFirst=${resultFirst})`,
          () => {
            const h = makeHarness();
            return Effect.gen(function* () {
              const adapter = yield* ClaudeAdapter;
              const events: ProviderRuntimeEvent[] = [];
              const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
                Effect.sync(() => {
                  events.push(event);
                }),
              ).pipe(Effect.forkChild);
              yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
              const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Run command" });
              emitBashToolStart(h.query, { toolUseId: "output-call" });
              emitClaudeTaskStarted(h.query, {
                taskId: "output-task",
                toolUseId: "output-call",
                backgrounded,
              });
              const output = "stdout line\nstderr line\n";
              const result = () =>
                h.query.emit({
                  type: "user",
                  session_id: BACKGROUND_SESSION_ID,
                  uuid: crypto.randomUUID(),
                  parent_tool_use_id: null,
                  message: {
                    role: "user",
                    content: [
                      {
                        type: "tool_result",
                        tool_use_id: "output-call",
                        content: output,
                        is_error: failed,
                      },
                    ],
                  },
                } as unknown as SDKMessage);
              const notify = () => {
                if (terminal === "task_updated")
                  emitClaudeTaskUpdated(h.query, {
                    taskId: "output-task",
                    patch: { status: failed ? "failed" : "completed" },
                    uuid: crypto.randomUUID(),
                  });
                else
                  h.query.emit({
                    type: "system",
                    subtype: "task_notification",
                    task_id: "output-task",
                    status: failed ? "failed" : "completed",
                    output_file: "",
                    summary: "Finished",
                    session_id: BACKGROUND_SESSION_ID,
                    uuid: crypto.randomUUID(),
                  } as unknown as SDKMessage);
              };
              if (resultFirst) result();
              notify();
              notify();
              if (!backgrounded) {
                // Exercise both terminal forms, including the updated-first ordering.
                if (terminal === "task_updated")
                  h.query.emit({
                    type: "system",
                    subtype: "task_notification",
                    task_id: "output-task",
                    status: failed ? "failed" : "completed",
                    output_file: "",
                    summary: "Finished",
                    session_id: BACKGROUND_SESSION_ID,
                    uuid: crypto.randomUUID(),
                  } as unknown as SDKMessage);
                else
                  emitClaudeTaskUpdated(h.query, {
                    taskId: "output-task",
                    patch: { status: failed ? "failed" : "completed" },
                    uuid: crypto.randomUUID(),
                  });
              }
              if (backgrounded && !resultFirst) {
                // The output may arrive after the launching turn has ended.
                emitClaudeSuccessResult(h.query);
                yield* Effect.promise(() =>
                  vi.waitFor(() =>
                    assert.ok(
                      events.some(
                        (event) => event.type === "turn.completed" && event.turnId === turn.turnId,
                      ),
                    ),
                  ),
                );
              }
              if (!resultFirst) result();
              yield* Effect.promise(() =>
                vi.waitFor(() =>
                  assert.ok(
                    events.some(
                      (event) => event.type === "content.delta" && event.payload.delta === output,
                    ),
                    JSON.stringify(
                      events.map((event) => ({
                        type: event.type,
                        itemId: event.itemId,
                        payload: event.payload,
                      })),
                    ),
                  ),
                ),
              );
              result(); // Replayed results must not append twice.
              yield* adapter.stopSession(THREAD_ID);
              yield* Fiber.interrupt(listener);
              const completions = events.filter(
                (event) => event.type === "item.completed" && event.itemId === "output-call",
              );
              assert.equal(completions.length, 1);
              if (!backgrounded)
                assert.equal(
                  events.filter(
                    (event) =>
                      event.type === "task.completed" && event.payload.taskId === "output-task",
                  ).length,
                  1,
                );
              assert.equal(completions[0]?.turnId, turn.turnId);
              if (completions[0]?.type === "item.completed") {
                assert.equal(completions[0].payload.status, failed ? "failed" : "completed");
                if (!backgrounded)
                  assert.notInclude(
                    JSON.stringify(completions[0].payload.data),
                    "backgroundTaskId",
                  );
              }
              const outputs = events.filter(
                (event) => event.type === "content.delta" && event.payload.delta === output,
              );
              assert.equal(outputs.length, 1);
              assert.equal(outputs[0]?.turnId, turn.turnId);
            }).pipe(Effect.provide(h.layer));
          },
        );
      }
    }
  }
}

for (const terminal of ["task_notification", "task_updated"] as const) {
  for (const toolName of ["AskUserQuestion", "Bash"] as const) {
    it.effect(`clears only the finished native agent's pending ${toolName} on ${terminal}`, () => {
      const h = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: "claudeAgent",
          runtimeMode: "approval-required",
        });
        const canUseTool = h.getLastCreateQueryInput()!.options.canUseTool!;
        const input =
          toolName === "AskUserQuestion"
            ? {
                questions: [
                  { question: "Continue?", header: "Next", options: [], multiSelect: false },
                ],
              }
            : { command: "pwd" };
        let childResult: PermissionResult | null | undefined;
        const child = Promise.resolve(
          canUseTool(toolName, input, {
            signal: new AbortController().signal,
            toolUseID: "child-question",
            requestId: "child-question",
            agentID: "native-child",
          }),
        ).then((result) => {
          childResult = result;
          return result;
        });
        let parentResult: PermissionResult | null | undefined;
        const parent = Promise.resolve(
          canUseTool(toolName, input, {
            signal: new AbortController().signal,
            toolUseID: "parent-question",
            requestId: "parent-question",
          }),
        ).then((result) => {
          parentResult = result;
          return result;
        });
        const requestedType =
          toolName === "AskUserQuestion" ? "user-input.requested" : "request.opened";
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.equal(events.filter((event) => event.type === requestedType).length, 2),
          ),
        );
        if (terminal === "task_updated")
          emitClaudeTaskUpdated(h.query, {
            taskId: "native-child",
            patch: { status: "completed" },
          });
        else
          h.query.emit({
            type: "system",
            subtype: "task_notification",
            task_id: "native-child",
            status: "completed",
            output_file: "native-output",
            summary: "Finished",
            uuid: "123e4567-e89b-42d3-a456-426614174011",
            session_id: "123e4567-e89b-42d3-a456-426614174000",
          } as SDKMessage);
        yield* Effect.promise(() => vi.waitFor(() => assert.equal(childResult?.behavior, "deny")));
        assert.equal(parentResult, undefined);
        const resolvedType =
          toolName === "AskUserQuestion" ? "user-input.resolved" : "request.resolved";
        assert.equal(events.filter((event) => event.type === resolvedType).length, 1);
        yield* adapter.stopSession(THREAD_ID);
        yield* Effect.promise(() => Promise.all([child, parent]));
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.equal(events.filter((event) => event.type === resolvedType).length, 2),
          ),
        );
        assert.equal(parentResult?.behavior, "deny");
        yield* Fiber.interrupt(listener);
      }).pipe(Effect.provide(h.layer));
    });
  }
}

for (const streamed of [false, true]) {
  it.effect(
    `shows the skill name from ${streamed ? "streamed" : "complete"} Claude tool input`,
    () => {
      const h = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Review", attachments: [] });
        const emit = (event: Extract<SDKMessage, { type: "stream_event" }>["event"]) =>
          h.query.emit({
            type: "stream_event",
            session_id: "sdk-session-skill",
            uuid: crypto.randomUUID(),
            parent_tool_use_id: null,
            event,
          });
        emit({
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "skill-call",
            name: "Skill",
            input: streamed ? {} : { skill: "team:review" },
          },
        });
        if (streamed) {
          emit({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"skill":"team:' },
          });
          emit({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: 'review"}' },
          });
        }
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            assert.ok(
              events.some(
                (event) =>
                  (event.type === "item.started" || event.type === "item.updated") &&
                  event.payload.title === "Skill: team:review",
              ),
            ),
          ),
        );
        yield* adapter.stopSession(THREAD_ID);
        yield* Fiber.interrupt(listener);
      }).pipe(Effect.provide(h.layer));
    },
  );
}

it.effect("keeps older background task ownership through parent model changes and steering", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    const events: ProviderRuntimeEvent[] = [];
    const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.sync(() => {
        events.push(event);
      }),
    ).pipe(Effect.forkChild);
    yield* adapter.startSession({
      threadId: THREAD_ID,
      runtimeMode: "full-access",
      model: "claude-opus-5-5",
    });
    const first = yield* adapter.sendTurn({
      threadId: THREAD_ID,
      input: "Explore",
      attachments: [],
    });
    h.query.emit({
      type: "assistant",
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      session_id: BACKGROUND_SESSION_ID,
      message: {
        role: "assistant",
        model: "claude-opus-5-5",
        content: [
          {
            type: "tool_use",
            id: "older-agent-call",
            name: "Agent",
            input: { model: "claude-sonnet-4-6", effort: "low" },
          },
        ],
      },
    } as SDKMessage);
    h.query.emit({
      type: "system",
      subtype: "task_started",
      task_id: "older-agent",
      run_id: "run-original",
      tool_use_id: "older-agent-call",
      task_type: "local_agent",
      description: "Explore in background",
      uuid: crypto.randomUUID(),
      session_id: BACKGROUND_SESSION_ID,
    } as SDKMessage);
    h.query.emit({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "older-agent", task_type: "local_agent", ambient: true }],
      uuid: crypto.randomUUID(),
      session_id: BACKGROUND_SESSION_ID,
    } as unknown as SDKMessage);
    emitClaudeSuccessResult(h.query);
    yield* Effect.promise(() =>
      vi.waitFor(() =>
        assert.ok(
          events.some((event) => event.type === "turn.completed" && event.turnId === first.turnId),
        ),
      ),
    );
    const second = yield* adapter.sendTurn({
      threadId: THREAD_ID,
      input: "Next",
      attachments: [],
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-6",
        [{ id: "effort", value: "high" }],
      ),
    });
    yield* adapter.steerTurn!({
      threadId: THREAD_ID,
      input: "Keep exploring",
      attachments: [],
      expectedTurnId: second.turnId,
    });
    h.query.emit({
      type: "system",
      subtype: "task_progress",
      task_id: "older-agent",
      description: "Still exploring",
      uuid: crypto.randomUUID(),
      session_id: BACKGROUND_SESSION_ID,
    } as SDKMessage);
    yield* Effect.promise(() =>
      vi.waitFor(() =>
        assert.ok(
          events.some(
            (event) =>
              event.type === "task.progress" && event.payload.description === "Still exploring",
          ),
        ),
      ),
    );
    const progress = events.find(
      (event) => event.type === "task.progress" && event.payload.description === "Still exploring",
    )!;
    assert.equal(progress.turnId, first.turnId);
    assert.equal(progress.type, "task.progress");
    if (progress.type === "task.progress") {
      assert.equal(progress.payload.model, "claude-sonnet-4-6");
      assert.equal(progress.payload.effort, "low");
      assert.equal(progress.payload.runId, "run-original");
    }
    const cursor = (yield* adapter.listSessions())[0]!.resumeCursor as {
      backgroundTasks: { taskId: string; turnId?: string }[];
    };
    assert.equal(
      cursor.backgroundTasks.find((task) => task.taskId === "older-agent")?.turnId,
      first.turnId,
    );
    assert.equal(h.getCreateQueryInputs().length, 1);
    assert.deepEqual(h.query.setModelCalls, ["claude-opus-4-6"]);
    assert.deepEqual(h.query.interruptCalls, []);
    assert.deepEqual(h.query.stopTaskCalls, []);
    assert.equal(
      events.some((event) => event.type === "task.completed"),
      false,
    );
    h.query.emit({
      type: "system",
      subtype: "task_notification",
      task_id: "older-agent",
      status: "completed",
      output_file: "native-output",
      summary: "Explored",
      uuid: crypto.randomUUID(),
      session_id: BACKGROUND_SESSION_ID,
    } as SDKMessage);
    yield* Effect.promise(() =>
      vi.waitFor(() => assert.ok(events.some((event) => event.type === "task.completed"))),
    );
    assert.equal(events.find((event) => event.type === "task.completed")?.turnId, first.turnId);
    const completed = events.find((event) => event.type === "task.completed");
    if (completed?.type === "task.completed") assert.equal(completed.payload.runId, "run-original");
    yield* adapter.stopSession(THREAD_ID);
    yield* Fiber.interrupt(listener);
  }).pipe(Effect.provide(h.layer));
});

it.effect("settles the exact persisted native task run when its session stops", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    const events: ProviderRuntimeEvent[] = [];
    const listener = yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.sync(() => {
        events.push(event);
      }),
    ).pipe(Effect.forkChild);
    yield* adapter.startSession({
      threadId: THREAD_ID,
      runtimeMode: "full-access",
      resumeCursor: {
        nativeTaskIds: ["native-agent"],
        nativeTaskRuns: [["native-agent", "run-2"]],
        backgroundTasks: [
          { taskId: "native-agent", turnId: "original-turn", taskType: "local_agent" },
        ],
      },
    });
    yield* adapter.stopSession(THREAD_ID);
    yield* Effect.promise(() =>
      vi.waitFor(() => assert.ok(events.some((event) => event.type === "task.completed"))),
    );
    const completed = events.find((event) => event.type === "task.completed")!;
    assert.equal(completed.turnId, "original-turn");
    if (completed.type === "task.completed") assert.equal(completed.payload.runId, "run-2");
    yield* Fiber.interrupt(listener);
  }).pipe(Effect.provide(h.layer));
});

describe("F5 MCP hub", () => {
  const hubServers = {
    docs: {
      type: "stdio" as const,
      command: "node",
      args: ["docs.js"],
      env: { DOCS_TOKEN: "secret-value" },
      toolTimeoutSec: 120,
    },
  };

  it.effect("hands Claude loopback hub endpoints instead of the servers themselves", () => {
    const fakeHub = makeFakeMcpHub();
    const harness = makeHarness({ mcpHub: fakeHub.hub, cwd: "/tmp/claude-hub-cwd" });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const threadId = ThreadId.makeUnsafe("claude-hub");
      yield* adapter.startSession({
        threadId,
        runtimeMode: "approval-required",
        cwd: "/tmp/claude-hub-cwd",
        providerOptions: { mcpServers: hubServers },
      });
      const attach = fakeHub.attaches.at(-1)!;
      assert.equal(attach.provider, "claudeAgent");
      assert.equal(attach.cwd, "/tmp/claude-hub-cwd");
      assert.deepEqual(Object.keys(attach.servers ?? {}), ["docs"]);
      const launched = harness.getLastCreateQueryInput()!.options.mcpServers ?? {};
      assert.deepEqual(launched["docs"], {
        type: "http",
        url: "http://127.0.0.1:9/mcp/user/docs",
        headers: { Authorization: "Bearer token-docs" },
        // The provider waits for the hub's own tool timeout plus F5's approval wait.
        timeout: 1_205_000,
      });
      assert.notInclude(JSON.stringify(launched), "secret-value");
      yield* adapter.stopSession(threadId);
      assert.equal(fakeHub.disposed, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("applies edits, removals and new servers through the hub without a restart", () => {
    const fakeHub = makeFakeMcpHub();
    const harness = makeHarness({ mcpHub: fakeHub.hub });
    const setMcpServers = vi.fn(async (servers: Record<string, unknown>) => ({
      added: Object.keys(servers),
      removed: [],
      errors: {},
    }));
    Object.assign(harness.query, { setMcpServers });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const threadId = ThreadId.makeUnsafe("claude-hub-reload");
      yield* adapter.startSession({
        threadId,
        runtimeMode: "approval-required",
        providerOptions: { mcpServers: hubServers },
      });
      harness.query.mcpServerStatusValue = [
        { name: "docs", status: "connected", source: "dynamic" },
      ];
      yield* adapter.reloadMcpConfig!({
        threadId,
        mcpServers: {
          docs: { ...hubServers.docs, args: ["docs.js", "--v2"] },
          search: { type: "http", url: "https://search.example/mcp" },
        },
      });
      assert.equal(fakeHub.updates.length, 1);
      const payload = setMcpServers.mock.calls.at(-1)![0] as Record<string, { url?: string }>;
      assert.deepEqual(Object.keys(payload).toSorted(), ["docs", "search"]);
      assert.equal(payload["docs"]?.url, "http://127.0.0.1:9/mcp/user/docs");
      assert.equal(payload["search"]?.url, "http://127.0.0.1:9/mcp/user/search");

      harness.query.mcpServerStatusValue = [
        { name: "docs", status: "connected", source: "dynamic" },
        { name: "search", status: "connected", source: "dynamic" },
      ];
      yield* adapter.reloadMcpConfig!({
        threadId,
        mcpServers: { search: { type: "http", url: "https://search.example/mcp" } },
      });
      const afterRemoval = setMcpServers.mock.calls.at(-1)![0];
      assert.deepEqual(Object.keys(afterRemoval), ["search"]);
      assert.equal(fakeHub.attaches.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("leaves tool filters to the hub and unbinds a server Claude kept for its own", () => {
    const fakeHub = makeFakeMcpHub({
      omitted: [{ serverName: "later", reason: "needs ${env:LATER_TOKEN}, which is not set" }],
    });
    const harness = makeHarness({ mcpHub: fakeHub.hub });
    const setMcpServers = vi.fn(async (servers: Record<string, unknown>) => ({
      added: Object.keys(servers),
      removed: [],
      errors: {},
    }));
    Object.assign(harness.query, { setMcpServers });
    const filtered = { docs: { ...hubServers.docs, disabledTools: ["write"] } };
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const threadId = ThreadId.makeUnsafe("claude-hub-filters");
      yield* adapter.startSession({
        threadId,
        runtimeMode: "approval-required",
        providerOptions: { mcpServers: filtered },
      });
      // The hub hides turned-off tools; a launch deny list would outlive a re-enable.
      const launchedDenied = harness.getLastCreateQueryInput()!.options.disallowedTools ?? [];
      assert.isFalse(launchedDenied.some((name) => name.startsWith("mcp__docs__")));

      harness.query.mcpServerStatusValue = [
        { name: "docs", status: "connected", source: "dynamic" },
      ];
      const reEnabled = yield* adapter.reloadMcpConfig!({
        threadId,
        mcpServers: { docs: hubServers.docs },
      });
      assert.isFalse(reEnabled.restartRequired);
      // Left-out servers are named in the Apply result.
      assert.isTrue(reEnabled.errors.some((error) => error.server === "later"));
      assert.deepEqual(fakeHub.declined, []);

      // A plugin server now holds the name: Claude keeps it, and F5's endpoint is unbound.
      harness.query.mcpServerStatusValue = [
        { name: "docs", status: "connected", source: "plugin" },
      ];
      yield* adapter.reloadMcpConfig!({ threadId, mcpServers: { docs: hubServers.docs } });
      assert.deepEqual(fakeHub.declined, ["docs"]);
    }).pipe(Effect.provide(harness.layer));
  });

  for (const workflowExecutionProfile of ["attended-readonly", "unattended-readonly"] as const)
    it.effect(
      `denies a mutating Ask-policy hub tool in a ${workflowExecutionProfile} stage`,
      () => {
        const fakeHub = makeFakeMcpHub({ asksBeforeCall: () => true });
        const harness = makeHarness({ mcpHub: fakeHub.hub });
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: ThreadId.makeUnsafe(`claude-hub-${workflowExecutionProfile}`),
            runtimeMode: "full-access",
            workflowExecutionProfile,
            providerOptions: { mcpServers: hubServers },
          });
          const canUseTool = harness.getLastCreateQueryInput()!.options.canUseTool!;
          const response = yield* Effect.promise(() =>
            canUseTool("mcp__docs__write", {}, {
              signal: new AbortController().signal,
              toolUseID: "hub-write",
              requestId: "request-hub-write",
              mcpServer: { name: "docs", source: "dynamic" },
            } as Parameters<typeof canUseTool>[2]),
          );
          // F5's own approval card would otherwise stand in for the read-only stage's denial.
          assert.equal(response?.behavior, "deny");
        }).pipe(Effect.provide(harness.layer));
      },
    );

  it.effect("lets F5's hub ask instead of Claude for an Ask-policy tool", () => {
    const fakeHub = makeFakeMcpHub({ asksBeforeCall: (_server, tool) => tool === "write" });
    const harness = makeHarness({ mcpHub: fakeHub.hub });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: ThreadId.makeUnsafe("claude-hub-ask"),
        runtimeMode: "approval-required",
        providerOptions: { mcpServers: hubServers },
      });
      const canUseTool = harness.getLastCreateQueryInput()!.options.canUseTool!;
      const response = yield* Effect.promise(() =>
        canUseTool("mcp__docs__write", {}, {
          signal: new AbortController().signal,
          toolUseID: "hub-ask",
          requestId: "request-hub-ask",
          mcpServer: { name: "docs", source: "dynamic" },
        } as Parameters<typeof canUseTool>[2]),
      );
      assert.equal(response?.behavior, "allow");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("never gives Claude configured servers without F5's hub", () => {
    const harness = makeHarness({ mcpHub: null });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: ThreadId.makeUnsafe("claude-no-hub"),
        runtimeMode: "approval-required",
        providerOptions: { mcpServers: hubServers },
      });
      const launched = harness.getLastCreateQueryInput()!.options.mcpServers ?? {};
      assert.equal(launched["docs"], undefined);
    }).pipe(Effect.provide(harness.layer));
  });
});
