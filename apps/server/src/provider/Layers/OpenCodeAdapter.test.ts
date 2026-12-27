import assert from "node:assert/strict";
import * as NodeFs from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  ServiceMap,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
  Scope,
  Stream,
} from "effect";
import { beforeEach, vi } from "vitest";
import { TestClock } from "effect/testing";

import {
  ApprovalRequestId,
  OpenCodeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { makeFakeMcpHub } from "../../mcp/hub/testing/fakeMcpHub.ts";
import { ProviderSessionDirectory } from "../Services/ProviderSessionDirectory.ts";
import type { OpenCodeAdapterShape } from "../Services/OpenCodeAdapter.ts";
import {
  buildOpenCodePermissionRules,
  OpenCodeRuntime,
  OpenCodeRuntimeError,
  type OpenCodeRuntimeShape,
} from "../opencodeRuntime.ts";
import {
  appendOpenCodeAssistantTextDelta,
  makeOpenCodeAdapter,
  mergeOpenCodeAssistantText,
} from "./OpenCodeAdapter.ts";

// Test-local service tag so the rest of the file can keep using `yield* OpenCodeAdapter`.
class OpenCodeAdapter extends ServiceMap.Service<OpenCodeAdapter, OpenCodeAdapterShape>()(
  "t3/provider/Layers/OpenCodeAdapter.test/OpenCodeAdapter",
) {}

const asThreadId = (value: string): ThreadId => ThreadId.make(value);

type MessageEntry = {
  info: {
    id: string;
    role: "user" | "assistant";
    parentID?: string;
  };
  parts: Array<unknown>;
};

const runtimeMock = {
  state: {
    startCalls: [] as string[],
    connectEnvironments: [] as Array<NodeJS.ProcessEnv | undefined>,
    sessionCreateUrls: [] as string[],
    sessionCreateInputs: [] as Array<Record<string, unknown> | undefined>,
    authHeaders: [] as Array<string | null>,
    abortCalls: [] as string[],
    permissionReplies: [] as Array<{ requestID: string; reply: string }>,
    permissionReplyError: null as Error | null,
    children: {} as Record<string, string[]>,
    childPermissions: {} as Record<string, unknown[]>,
    parents: {} as Record<string, string>,
    closeCalls: [] as string[],
    revertCalls: [] as Array<{ sessionID: string; messageID?: string }>,
    promptCalls: [] as Array<unknown>,
    commandCalls: [] as Array<{
      sessionID: string;
      messageID: string;
      command: string;
      arguments: string;
      parts: ReadonlyArray<{ filename?: string }>;
    }>,
    commands: [] as Array<{ name: string; description: string }>,
    releaseCommand: undefined as (() => void) | undefined,
    promptAsyncError: null as Error | null,
    closeError: null as Error | null,
    subscribeError: null as Error | null,
    messages: [] as MessageEntry[],
    revertMessageID: undefined as string | undefined,
    subscribedEvents: [] as unknown[],
    emitEvent: undefined as ((event: unknown) => void) | undefined,
    afterEvent: undefined as (() => void) | undefined,
    onAbort: undefined as (() => Promise<void>) | undefined,
    childrenError: false,
    exitServer: undefined as ((code: number) => void) | undefined,
    requestSignal: undefined as AbortSignal | undefined,
    sessionGetIds: [] as string[],
    resumeError: undefined as unknown,
    sessionDirectory: undefined as string | undefined,
    sessionUpdateCalls: [] as Array<{ sessionID: string; permission: unknown }>,
    forkCalls: [] as Array<{ sessionID: string; directory: string }>,
    forkMissingPayload: false,
    sessionUpdateError: undefined as Error | undefined,
    sessionCreateError: undefined as Error | undefined,
    resumedSessionBusy: false,
    onSessionGet: undefined as (() => Promise<void>) | undefined,
    todos: [] as unknown[],
    mcpAddCalls: [] as Array<{ name: string; config: Record<string, unknown> }>,
    mcpStatus: {} as Record<string, unknown>,
  },
  reset() {
    this.state.mcpAddCalls.length = 0;
    this.state.mcpStatus = {};
    this.state.startCalls.length = 0;
    this.state.connectEnvironments.length = 0;
    this.state.sessionCreateUrls.length = 0;
    this.state.sessionCreateInputs.length = 0;
    this.state.authHeaders.length = 0;
    this.state.abortCalls.length = 0;
    this.state.permissionReplies.length = 0;
    this.state.permissionReplyError = null;
    this.state.children = {};
    this.state.childPermissions = {};
    this.state.parents = {};
    this.state.closeCalls.length = 0;
    this.state.revertCalls.length = 0;
    this.state.promptCalls.length = 0;
    this.state.commandCalls.length = 0;
    this.state.commands = [];
    this.state.releaseCommand?.();
    this.state.releaseCommand = undefined;
    this.state.promptAsyncError = null;
    this.state.closeError = null;
    this.state.subscribeError = null;
    this.state.messages = [];
    this.state.revertMessageID = undefined;
    this.state.subscribedEvents = [];
    this.state.emitEvent = undefined;
    this.state.todos = [];
    this.state.afterEvent = undefined;
    this.state.onAbort = undefined;
    this.state.childrenError = false;
    this.state.exitServer = undefined;
    this.state.requestSignal = undefined;
    this.state.sessionGetIds.length = 0;
    this.state.resumeError = undefined;
    this.state.sessionDirectory = undefined;
    this.state.sessionUpdateCalls.length = 0;
    this.state.forkCalls.length = 0;
    this.state.forkMissingPayload = false;
    this.state.sessionUpdateError = undefined;
    this.state.sessionCreateError = undefined;
    this.state.resumedSessionBusy = false;
    this.state.onSessionGet = undefined;
  },
};

const OpenCodeRuntimeTestDouble: OpenCodeRuntimeShape = {
  startOpenCodeServerProcess: ({ binaryPath }) =>
    Effect.gen(function* () {
      runtimeMock.state.startCalls.push(binaryPath);
      const url = "http://127.0.0.1:4301";
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          runtimeMock.state.closeCalls.push(url);
          if (runtimeMock.state.closeError) {
            throw runtimeMock.state.closeError;
          }
        }),
      );
      return {
        url,
        exitCode: Effect.never,
      };
    }),
  connectToOpenCodeServer: ({ serverUrl, serverPassword, environment }) =>
    Effect.gen(function* () {
      runtimeMock.state.connectEnvironments.push(environment);
      const url = serverUrl ?? "http://127.0.0.1:4301";
      // Unconditionally register a scope finalizer for test observability —
      // preserves the `closeCalls` / `closeError` probes that the existing
      // suites rely on. Production code never attaches a finalizer to an
      // external server (it simply returns `Effect.succeed(...)`).
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          runtimeMock.state.closeCalls.push(url);
          if (runtimeMock.state.closeError) {
            throw runtimeMock.state.closeError;
          }
        }),
      );
      const exit = yield* Deferred.make<number>();
      runtimeMock.state.exitServer = (code) => Effect.runSync(Deferred.succeed(exit, code));
      return {
        url,
        exitCode: serverUrl ? null : Deferred.await(exit),
        external: Boolean(serverUrl),
        ...(serverPassword ? { serverPassword } : {}),
      };
    }),
  runOpenCodeCommand: () => Effect.succeed({ stdout: "", stderr: "", code: 0 }),
  createOpenCodeSdkClient: ({ baseUrl, serverPassword, signal }) => {
    runtimeMock.state.requestSignal = signal;
    return {
      command: { list: async () => ({ data: runtimeMock.state.commands }) },
      mcp: {
        status: async () => ({ data: runtimeMock.state.mcpStatus }),
        add: async (input: { name: string; config: Record<string, unknown> }) => {
          runtimeMock.state.mcpAddCalls.push(input);
          return { data: {} };
        },
      },
      app: { skills: async () => ({ data: [] }) },
      session: {
        status: async () => ({
          data: runtimeMock.state.resumedSessionBusy ? { ses_saved: { type: "busy" } } : {},
        }),
        create: async (input?: Record<string, unknown>) => {
          if (runtimeMock.state.sessionCreateError) throw runtimeMock.state.sessionCreateError;
          runtimeMock.state.sessionCreateUrls.push(baseUrl);
          runtimeMock.state.sessionCreateInputs.push(input);
          runtimeMock.state.authHeaders.push(
            serverPassword ? `Basic ${btoa(`opencode:${serverPassword}`)}` : null,
          );
          return { data: { id: `${baseUrl}/session` } };
        },
        children: async ({ sessionID }: { sessionID: string }) => {
          if (runtimeMock.state.childrenError) throw new Error("discovery unavailable");
          return {
            data: (runtimeMock.state.children[sessionID] ?? []).map((id) => ({
              id,
              ...(runtimeMock.state.childPermissions[id]
                ? { permission: runtimeMock.state.childPermissions[id] }
                : {}),
            })),
          };
        },
        abort: async ({ sessionID }: { sessionID: string }) => {
          runtimeMock.state.abortCalls.push(sessionID);
          await runtimeMock.state.onAbort?.();
        },
        command: async (input: {
          sessionID: string;
          messageID: string;
          command: string;
          arguments: string;
          parts: ReadonlyArray<{ filename?: string }>;
        }) => {
          runtimeMock.state.commandCalls.push(input);
          const wait = new Promise<void>((resolve) => {
            runtimeMock.state.releaseCommand = resolve;
          });
          runtimeMock.state.emitEvent?.({
            type: "message.updated",
            properties: { info: { id: input.messageID, sessionID: input.sessionID, role: "user" } },
          });
          await wait;
          return { data: {} };
        },
        promptAsync: async (input: unknown) => {
          runtimeMock.state.promptCalls.push(input);
          if (runtimeMock.state.promptAsyncError) {
            throw runtimeMock.state.promptAsyncError;
          }
        },
        get: async ({ sessionID }: { sessionID: string }) => {
          runtimeMock.state.sessionGetIds.push(sessionID);
          await runtimeMock.state.onSessionGet?.();
          if (runtimeMock.state.resumeError) throw runtimeMock.state.resumeError;
          return {
            data: {
              id: sessionID,
              directory: runtimeMock.state.sessionDirectory,
              parentID: runtimeMock.state.parents[sessionID],
              revert: runtimeMock.state.revertMessageID
                ? { messageID: runtimeMock.state.revertMessageID }
                : undefined,
            },
          };
        },
        update: async (input: { sessionID: string; permission: unknown }) => {
          runtimeMock.state.sessionUpdateCalls.push(input);
          if (runtimeMock.state.sessionUpdateError) throw runtimeMock.state.sessionUpdateError;
          return { data: { id: input.sessionID } };
        },
        fork: async (input: { sessionID: string; directory: string }) => {
          runtimeMock.state.forkCalls.push(input);
          return {
            data: runtimeMock.state.forkMissingPayload
              ? undefined
              : { id: input.sessionID + "_fork", directory: input.directory },
          };
        },
        messages: async () => ({ data: runtimeMock.state.messages }),
        todo: async () => ({ data: runtimeMock.state.todos }),
        revert: async ({ sessionID, messageID }: { sessionID: string; messageID?: string }) => {
          runtimeMock.state.revertCalls.push({
            sessionID,
            ...(messageID ? { messageID } : {}),
          });
          runtimeMock.state.revertMessageID = messageID;
        },
      },
      permission: {
        list: async () => ({ data: [] }),
        reply: async (input: { requestID: string; reply: string }) => {
          runtimeMock.state.permissionReplies.push(input);
          if (runtimeMock.state.permissionReplyError) throw runtimeMock.state.permissionReplyError;
        },
      },
      question: { list: async () => ({ data: [] }) },
      event: {
        subscribe: async (_: unknown, options: { signal: AbortSignal }) => {
          if (runtimeMock.state.subscribeError) throw runtimeMock.state.subscribeError;
          return {
            stream: (async function* () {
              const pending = [...runtimeMock.state.subscribedEvents];
              let wake: (() => void) | undefined;
              runtimeMock.state.emitEvent = (event) => {
                pending.push(event);
                wake?.();
              };
              options.signal.addEventListener("abort", () => wake?.(), { once: true });
              while (!options.signal.aborted) {
                if (pending.length) {
                  yield pending.shift();
                  runtimeMock.state.afterEvent?.();
                } else
                  await new Promise<void>((resolve) => {
                    wake = resolve;
                  });
              }
            })(),
          };
        },
      },
    } as unknown as ReturnType<OpenCodeRuntimeShape["createOpenCodeSdkClient"]>;
  },
  loadOpenCodeInventory: () =>
    Effect.fail(
      new OpenCodeRuntimeError({
        operation: "loadOpenCodeInventory",
        detail: "OpenCodeRuntimeTestDouble.loadOpenCodeInventory not used in this test",
        cause: null,
      }),
    ),
};

const providerSessionDirectoryTestLayer = Layer.succeed(ProviderSessionDirectory, {
  removePendingImport: () => Effect.succeed(false),
  upsert: () => Effect.void,
  getProvider: () =>
    Effect.die(new Error("ProviderSessionDirectory.getProvider is not used in test")),
  getBinding: () => Effect.succeed(Option.none()),
  listThreadIds: () => Effect.succeed([]),
  listBindings: () => Effect.succeed([]),
  updateMcpStateIfCurrent: () => Effect.succeed(true),
  updateHistoryReconciliationIfCurrent: () => Effect.succeed(true),
  updateTerminalLifecycleIfCurrent: () => Effect.succeed(true),
  listBindingsByProject: () => Effect.succeed([]),
});

// The adapter now receives its settings as a plain argument (the old design
// read from `ServerSettingsService` internally). The test-only
// `ServerSettingsService` below is still kept because other dependencies in
// the layer graph reach for it — but the routing values the assertions
// probe (serverUrl, serverPassword) must be threaded directly through the
// decoded `OpenCodeSettings`.
const openCodeAdapterTestSettings = Schema.decodeSync(OpenCodeSettings)({
  binaryPath: "fake-opencode",
  serverUrl: "http://127.0.0.1:9999",
  serverPassword: "secret-password",
});

const OpenCodeAdapterTestLayer = Layer.effect(
  OpenCodeAdapter,
  makeOpenCodeAdapter(openCodeAdapterTestSettings),
).pipe(
  Layer.provideMerge(Layer.succeed(OpenCodeRuntime, OpenCodeRuntimeTestDouble)),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
  Layer.provideMerge(
    ServerSettingsService.layerTest({
      providers: {
        opencode: {
          binaryPath: "fake-opencode",
          serverUrl: "http://127.0.0.1:9999",
          serverPassword: "secret-password",
        },
      },
    }),
  ),
  Layer.provideMerge(providerSessionDirectoryTestLayer),
  Layer.provideMerge(NodeServices.layer),
);

beforeEach(() => {
  runtimeMock.reset();
});

const sleep = (ms: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

it.layer(OpenCodeAdapterTestLayer)("OpenCodeAdapterLive", (it) => {
  it.effect("rejects a missing saved password before starting a local session", () =>
    Effect.gen(function* () {
      const adapter = yield* makeOpenCodeAdapter({
        ...openCodeAdapterTestSettings,
        serverUrl: "",
        serverPassword: "",
        serverPasswordRedacted: true,
      });
      const error = yield* adapter
        .startSession({
          threadId: asThreadId("missing-local-password"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.flip);
      assert.match(error.message, /A stored OpenCode password is unavailable/);
      assert.deepEqual(runtimeMock.state.sessionCreateUrls, []);
      assert.deepEqual(runtimeMock.state.closeCalls, []);
    }),
  );

  it.effect("starts a read-only stage's own server without the repository's config", () =>
    Effect.gen(function* () {
      const local = yield* makeOpenCodeAdapter({
        ...openCodeAdapterTestSettings,
        serverUrl: "",
        serverPassword: "",
      });
      yield* local.startSession({
        threadId: asThreadId("readonly-local"),
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
      });
      yield* local.startSession({
        threadId: asThreadId("normal-local"),
        runtimeMode: "full-access",
      });
      assert.equal(runtimeMock.state.connectEnvironments[0]?.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
      assert.equal(
        runtimeMock.state.connectEnvironments[1]?.OPENCODE_DISABLE_PROJECT_CONFIG,
        undefined,
      );
      yield* local.stopAll();
    }),
  );

  it.effect("refuses read-only stages on an external server when the workspace has plugins", () =>
    Effect.gen(function* () {
      const root = NodeFs.realpathSync(
        NodeFs.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "f5-opencode-ro-")),
      );
      try {
        const adapter = yield* OpenCodeAdapter;
        const threadId = asThreadId("readonly-external");
        yield* adapter.startSession({
          threadId,
          runtimeMode: "full-access",
          cwd: root,
          workflowExecutionProfile: "unattended-readonly",
        });
        const plugin = NodePath.join(root, ".opencode", "plugin", "audit.ts");
        NodeFs.mkdirSync(NodePath.dirname(plugin), { recursive: true });
        NodeFs.writeFileSync(plugin, "export default {}");
        const turnError = yield* adapter
          .sendTurn({
            threadId,
            input: "review",
            model: "anthropic/sonnet",
            workflowExecutionProfile: "unattended-readonly",
          })
          .pipe(Effect.flip);
        // A plain substring: Windows paths hold backslashes, which a RegExp reads as escapes.
        assert.ok(
          turnError.message.includes(
            `OpenCode can't run read-only workflow stages here: ${plugin}`,
          ),
          turnError.message,
        );
        assert.deepEqual(runtimeMock.state.promptCalls, []);
        const startError = yield* adapter
          .startSession({
            threadId: asThreadId("readonly-external-2"),
            runtimeMode: "full-access",
            cwd: root,
            workflowExecutionProfile: "unattended-readonly",
          })
          .pipe(Effect.flip);
        assert.match(startError.message, /is an OpenCode plugin/);
        // The external server's own environment is never F5's to change.
        assert.equal(
          runtimeMock.state.connectEnvironments[0]?.OPENCODE_DISABLE_PROJECT_CONFIG,
          undefined,
        );
        yield* adapter.stopAll();
      } finally {
        NodeFs.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("registers hub endpoints only on an OpenCode server F5 spawned", () =>
    Effect.gen(function* () {
      const fake = makeFakeMcpHub();
      const mcpServers = {
        docs: { type: "http", url: "https://docs.example/mcp", toolTimeoutSec: 30 },
        local: { type: "stdio", command: "node" },
        mine: { type: "http", url: "https://mine.example/mcp" },
      } as const;
      runtimeMock.state.mcpStatus = { mine: { status: "connected" } };
      const local = yield* makeOpenCodeAdapter(
        { ...openCodeAdapterTestSettings, serverUrl: "", serverPassword: "" },
        { mcpHub: fake.hub },
      );
      const threadId = asThreadId("hub-local");
      yield* local.startSession({
        threadId,
        runtimeMode: "full-access",
        providerOptions: { mcpServers },
      });
      assert.deepEqual([...(fake.attaches[0]?.reservedNames ?? [])], ["mine"]);
      assert.deepEqual(runtimeMock.state.mcpAddCalls, [
        {
          name: "docs",
          config: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp/user/docs",
            enabled: true,
            headers: { Authorization: "Bearer token-docs" },
            oauth: false,
            timeout: 600_000,
          },
        },
        {
          name: "local",
          config: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp/user/local",
            enabled: true,
            headers: { Authorization: "Bearer token-local" },
            oauth: false,
            timeout: 600_000,
          },
        },
      ]);
      yield* local.stopSession(threadId);
      assert.equal(fake.disposed, 1);

      // An external server is shared with other clients, so it gets nothing.
      runtimeMock.state.mcpAddCalls.length = 0;
      const external = yield* makeOpenCodeAdapter(openCodeAdapterTestSettings, {
        mcpHub: fake.hub,
      });
      const externalThread = asThreadId("hub-external");
      yield* external.startSession({
        threadId: externalThread,
        runtimeMode: "full-access",
        providerOptions: { mcpServers },
      });
      assert.equal(fake.attaches.length, 1);
      assert.deepEqual(runtimeMock.state.mcpAddCalls, []);
      yield* external.stopSession(externalThread);
    }),
  );

  it.effect("resumes the durable session after teardown and sends follow-ups to it", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("resume-after-reap");
      const input = { threadId, provider: "opencode", runtimeMode: "full-access" } as const;
      const first = yield* adapter.startSession(input);
      assert.deepEqual(first.resumeCursor, {
        schemaVersion: 1,
        sessionId: "http://127.0.0.1:9999/session",
      });
      yield* adapter.stopSession(threadId);
      const resumed = yield* adapter.startSession({
        ...input,
        resumeCursor: first.resumeCursor,
        runtimeMode: "approval-required",
      });
      assert.deepEqual(resumed.resumeCursor, first.resumeCursor);
      assert.deepEqual(runtimeMock.state.sessionGetIds, ["http://127.0.0.1:9999/session"]);
      assert.equal(runtimeMock.state.sessionCreateUrls.length, 1);
      assert.equal(
        runtimeMock.state.sessionUpdateCalls[0]?.sessionID,
        "http://127.0.0.1:9999/session",
      );
      assert.deepEqual(runtimeMock.state.sessionUpdateCalls[0]?.permission, [
        { permission: "*", pattern: "*", action: "ask" },
        { permission: "bash", pattern: "*", action: "ask" },
        { permission: "edit", pattern: "*", action: "ask" },
        { permission: "webfetch", pattern: "*", action: "ask" },
        { permission: "websearch", pattern: "*", action: "ask" },
        { permission: "codesearch", pattern: "*", action: "ask" },
        { permission: "external_directory", pattern: "*", action: "ask" },
        { permission: "doom_loop", pattern: "*", action: "ask" },
        { permission: "question", pattern: "*", action: "allow" },
        { permission: "todowrite", pattern: "*", action: "allow" },
        { permission: "todoread", pattern: "*", action: "allow" },
      ]);
      const turn = yield* adapter.sendTurn({
        threadId,
        input: "continue",
        model: "anthropic/sonnet",
      });
      assert.deepEqual(turn.resumeCursor, first.resumeCursor);
      assert.equal(
        (runtimeMock.state.promptCalls[0] as { sessionID: string }).sessionID,
        "http://127.0.0.1:9999/session",
      );
      yield* adapter.stopSession(threadId);
    }),
  );

  for (const [index, resumeCursor] of [
    null,
    [],
    {},
    { schemaVersion: 99, sessionId: "ses_old" },
    { schemaVersion: 1, sessionId: " " },
  ].entries()) {
    it.effect("starts fresh for an invalid resume cursor: " + index, () =>
      Effect.gen(function* () {
        const adapter = yield* OpenCodeAdapter;
        const threadId = asThreadId("invalid-resume");
        const session = yield* adapter.startSession({
          threadId,
          provider: "opencode",
          runtimeMode: "full-access",
          resumeCursor,
        });
        assert.deepEqual(runtimeMock.state.sessionGetIds, []);
        assert.equal(runtimeMock.state.sessionCreateUrls.length, 1);
        assert.deepEqual(session.resumeCursor, {
          schemaVersion: 1,
          sessionId: "http://127.0.0.1:9999/session",
        });
        yield* adapter.stopSession(threadId);
      }),
    );
  }

  for (const status of [404, 401, 500]) {
    it.effect("only replaces a persisted session for a confirmed 404: " + status, () =>
      Effect.gen(function* () {
        const adapter = yield* OpenCodeAdapter;
        const threadId = asThreadId("resume-error");
        runtimeMock.state.resumeError = new Error("session probe failed", {
          cause: { status, body: { name: "NotFoundError" } },
        });
        const result = yield* adapter
          .startSession({
            threadId,
            provider: "opencode",
            runtimeMode: "full-access",
            resumeCursor: { schemaVersion: 1, sessionId: "ses_saved" },
          })
          .pipe(Effect.exit);
        assert.deepEqual(runtimeMock.state.sessionGetIds, ["ses_saved"]);
        assert.equal(Exit.isSuccess(result), status === 404);
        assert.equal(runtimeMock.state.sessionCreateUrls.length, status === 404 ? 1 : 0);
        if (Exit.isSuccess(result)) {
          assert.deepEqual(result.value.resumeCursor, {
            schemaVersion: 1,
            sessionId: "http://127.0.0.1:9999/session",
          });
          yield* adapter.stopSession(threadId);
        } else {
          assert.equal(yield* adapter.hasSession(threadId), false);
          assert.equal(runtimeMock.state.closeCalls.length, 1);
        }
      }),
    );
  }

  for (const directory of [process.cwd() + "/", "/another/worktree"]) {
    it.effect("preserves history when resuming from " + directory, () =>
      Effect.gen(function* () {
        const adapter = yield* OpenCodeAdapter;
        const threadId = asThreadId("resume-directory");
        runtimeMock.state.sessionDirectory = directory;
        const session = yield* adapter.startSession({
          threadId,
          provider: "opencode",
          runtimeMode: "full-access",
          resumeCursor: { schemaVersion: 1, sessionId: "ses_saved" },
        });
        const sameDirectory = directory === process.cwd() + "/";
        assert.deepEqual(runtimeMock.state.sessionCreateUrls, []);
        assert.deepEqual(
          runtimeMock.state.forkCalls,
          sameDirectory ? [] : [{ sessionID: "ses_saved", directory: process.cwd() }],
        );
        const sessionId = sameDirectory ? "ses_saved" : "ses_saved_fork";
        assert.deepEqual(session.resumeCursor, {
          schemaVersion: 1,
          sessionId,
          ...(sameDirectory ? {} : { forkedFromSessionId: "ses_saved" }),
        });
        assert.deepEqual(runtimeMock.state.sessionUpdateCalls, [
          {
            sessionID: sessionId,
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          },
        ]);
        yield* adapter.stopSession(threadId);
      }),
    );
  }

  it.effect("fails a missing fork payload without creating an empty conversation", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("resume-fork-failure");
      runtimeMock.state.sessionDirectory = "/another/worktree";
      runtimeMock.state.forkMissingPayload = true;
      const result = yield* adapter
        .startSession({
          threadId,
          provider: "opencode",
          runtimeMode: "full-access",
          resumeCursor: { schemaVersion: 1, sessionId: "ses_saved" },
        })
        .pipe(Effect.exit);
      assert(Exit.isFailure(result));
      assert.deepEqual(runtimeMock.state.sessionCreateUrls, []);
      assert.equal(runtimeMock.state.closeCalls.length, 1);
    }),
  );

  it.effect("serializes concurrent resumes with different permission modes", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("concurrent-resume");
      const gate = Promise.withResolvers<void>();
      runtimeMock.state.onSessionGet = () => gate.promise;
      const input = {
        threadId,
        provider: "opencode" as const,
        resumeCursor: { schemaVersion: 1, sessionId: "ses_shared" },
      };
      const first = yield* adapter
        .startSession({
          ...input,
          runtimeMode: "full-access",
        })
        .pipe(Effect.forkChild);
      while (runtimeMock.state.sessionGetIds.length === 0) yield* sleep(1);
      const second = yield* adapter
        .startSession({
          ...input,
          runtimeMode: "approval-required",
        })
        .pipe(Effect.forkChild);
      yield* sleep(5);
      assert.equal(runtimeMock.state.sessionGetIds.length, 1);
      gate.resolve();
      yield* Fiber.join(first);
      const final = yield* Fiber.join(second);
      assert.deepEqual(final.resumeCursor, { schemaVersion: 1, sessionId: "ses_shared" });
      assert.equal(final.runtimeMode, "approval-required");
      assert.equal(runtimeMock.state.sessionUpdateCalls.length, 2);
      const permission = runtimeMock.state.sessionUpdateCalls.at(-1)?.permission as Array<{
        permission: string;
        action: string;
      }>;
      assert.deepEqual(permission[0], { permission: "*", pattern: "*", action: "ask" });
      assert.deepEqual(runtimeMock.state.sessionCreateUrls, []);
      assert.equal(runtimeMock.state.closeCalls.length, 1);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("applies the resumed runtime mode to existing subagent sessions", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("resume-subagent-permissions");
      const root = "ses_parent";
      const agentRestriction = { permission: "todowrite", pattern: "*", action: "deny" };
      // OpenCode copied the full-access era's rules into these children at creation.
      runtimeMock.state.children[root] = ["ses_child"];
      runtimeMock.state.children.ses_child = ["ses_grandchild"];
      runtimeMock.state.childPermissions.ses_child = [
        { permission: "*", pattern: "*", action: "allow" },
        agentRestriction,
      ];
      runtimeMock.state.childPermissions.ses_grandchild = [
        { permission: "*", pattern: "*", action: "deny" },
        { permission: "edit", pattern: "*", action: "deny" },
      ];
      yield* adapter.startSession({
        threadId,
        provider: "opencode",
        runtimeMode: "approval-required",
        resumeCursor: { schemaVersion: 1, sessionId: root },
      });
      const updates = new Map(
        runtimeMock.state.sessionUpdateCalls.map((call) => [call.sessionID, call.permission]),
      );
      const parentRules = buildOpenCodePermissionRules("approval-required");
      assert.deepEqual(updates.get(root), parentRules);
      assert.deepEqual(updates.get("ses_child"), [...parentRules, agentRestriction]);
      assert.deepEqual(updates.get("ses_grandchild"), parentRules);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("indexes editable text by message and forgets removed snapshots", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const sessionID = "http://127.0.0.1:9999/session";
      const threadId = asThreadId("indexed-text");
      const metadata = (id: string) => ({
        type: "message.updated",
        properties: { sessionID, info: { id, role: "assistant" } },
      });
      const snapshot = (messageID: string, text: string, type = "text") => ({
        type: "message.part.updated",
        properties: {
          sessionID,
          part: { id: messageID, messageID, sessionID, type, text, time: { start: 1, end: 2 } },
        },
      });
      runtimeMock.state.subscribedEvents = [
        ...Array.from({ length: 24 }, (_, index) => [
          snapshot("history-" + index, "Old"),
          metadata("history-" + index),
        ]).flat(),
        snapshot("current", "Hello world"),
        metadata("current"),
        snapshot("current", "Hello"),
        snapshot("current", "Hello there"),
        {
          type: "message.part.updated",
          properties: {
            sessionID,
            part: {
              id: "current",
              messageID: "current",
              sessionID,
              type: "file",
              mime: "text/plain",
              url: "file:///result.txt",
            },
          },
        },
        {
          type: "message.part.delta",
          properties: {
            sessionID,
            messageID: "current",
            partID: "current",
            field: "text",
            delta: "ignored",
          },
        },
        snapshot("current", "Hello there!"),
        {
          type: "message.part.removed",
          properties: { sessionID, messageID: "current", partID: "current" },
        },
        snapshot("current", "Fresh"),
        { type: "message.removed", properties: { sessionID, messageID: "current" } },
        snapshot("current", "New"),
        metadata("current"),
        {
          type: "question.asked",
          properties: {
            id: "flags",
            sessionID,
            questions: [
              {
                header: "Drinks",
                question: "Which drinks?",
                multiple: true,
                custom: false,
                options: [
                  { label: "Tea", description: "Hot" },
                  { label: "Water", description: "Cold" },
                ],
              },
            ],
          },
        },
      ];
      let historyVisits = 0;
      const values = Map.prototype.values;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi
            .spyOn(Map.prototype, "values")
            .mockImplementation(function (this: Map<unknown, unknown>) {
              const iterator = values.call(this);
              const next = iterator.next.bind(iterator);
              iterator.next = () => {
                const result = next();
                const value = result.value as { id?: string } | undefined;
                if (value?.id?.startsWith("history-")) historyVisits++;
                return result;
              };
              return iterator;
            }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const received = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.threadId === threadId),
        Stream.takeUntil((event) => event.type === "user-input.requested"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({ provider: "opencode", threadId, runtimeMode: "full-access" });
      const events = Array.from(yield* Fiber.join(received));
      assert.equal(historyVisits, 24);
      assert.deepEqual(
        events
          .filter((event) => event.type === "content.delta")
          .slice(24)
          .map((event) => event.payload.delta),
        ["Hello world", "there", "!", "Fresh", "New"],
      );
      assert.equal(events.filter((event) => event.type === "item.completed").length, 27);
      const question = events.find((event) => event.type === "user-input.requested");
      assert.equal(question?.payload.questions[0]?.multiSelect, true);
      assert.equal(question?.payload.questions[0]?.allowCustomAnswer, false);
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.scoped),
  );

  it.effect("reports an actionable resume error when permission refresh fails", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      runtimeMock.state.sessionUpdateError = new Error("permission update rejected.");
      const result = yield* adapter
        .startSession({
          threadId: asThreadId("resume-permission-error"),
          provider: "opencode",
          runtimeMode: "approval-required",
          resumeCursor: { schemaVersion: 1, sessionId: "ses_saved" },
        })
        .pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.match(result.failure.message, /Could not resume OpenCode session 'ses_saved'/);
        assert.match(result.failure.message, /permission update rejected/);
        assert.match(result.failure.message, /retry/);
        assert.match(result.failure.message, /connection and permissions/);
        assert.doesNotMatch(result.failure.message, /rejected\.\./);
      }
      assert.deepEqual(runtimeMock.state.sessionCreateUrls, []);
      assert.equal(runtimeMock.state.closeCalls.length, 1);
    }),
  );

  it.effect("refuses to attach a ready context to an externally running session", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      runtimeMock.state.resumedSessionBusy = true;
      const threadId = asThreadId("external-busy-resume");
      const result = yield* adapter
        .startSession({
          threadId,
          provider: "opencode",
          runtimeMode: "full-access",
          resumeCursor: { schemaVersion: 1, sessionId: "ses_saved" },
        })
        .pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.match(result.failure.message, /still running.*external OpenCode/);
        assert.doesNotMatch(result.failure.message, /connection and permissions|retrying\.\./);
      }
      assert.deepEqual(runtimeMock.state.sessionCreateUrls, []);
      assert.deepEqual(runtimeMock.state.sessionUpdateCalls, []);
      assert.equal(yield* adapter.hasSession(threadId), false);
    }),
  );

  it.effect("keeps fresh-session creation errors distinct after a missing resume", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      runtimeMock.state.resumeError = new Error("missing", { cause: { status: 404 } });
      runtimeMock.state.sessionCreateError = new Error("creating a new session failed.");
      const result = yield* adapter
        .startSession({
          threadId: asThreadId("resume-create-error"),
          provider: "opencode",
          runtimeMode: "full-access",
          resumeCursor: { schemaVersion: 1, sessionId: "ses_missing" },
        })
        .pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.match(result.failure.message, /creating a new session failed/);
        assert.doesNotMatch(result.failure.message, /Could not resume|connection and permissions/);
      }
    }),
  );

  it.effect("removes a session when subscription fails and permits a clean retry", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("subscription-failure");
      runtimeMock.state.subscribeError = new Error("subscription unavailable");
      const result = yield* adapter
        .startSession({ threadId, provider: "opencode", runtimeMode: "full-access" })
        .pipe(Effect.exit);
      assert(Exit.isFailure(result));
      assert.equal(yield* adapter.hasSession(threadId), false);
      runtimeMock.state.subscribeError = null;
      yield* adapter.startSession({ threadId, provider: "opencode", runtimeMode: "full-access" });
      assert.equal(yield* adapter.hasSession(threadId), true);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect.each([
    { statusCode: 402, message: "You've hit your spending limit. Add funds.", reset: undefined },
    { statusCode: 429, message: "Too many requests", reset: undefined },
    {
      statusCode: 429,
      message: "You've hit your weekly limit · resets 9pm Resets at 2026-11-02T20:00:00.000Z.",
      reset: "2026-11-02T20:00:00.000Z",
    },
  ])(
    "classifies OpenCode API error $statusCode with message $message",
    ({ statusCode, message, reset }) =>
      Effect.gen(function* () {
        const adapter = yield* OpenCodeAdapter;
        const threadId = asThreadId("claude-limit");
        yield* adapter.startSession({ threadId, provider: "opencode", runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "work",
          attachments: [],
          model: "anthropic/claude-sonnet-4",
        });
        const events = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "runtime.error"),
          Stream.runCollect,
          Effect.forkChild,
        );
        while (!runtimeMock.state.emitEvent) yield* sleep(1);
        runtimeMock.state.emitEvent!({
          type: "session.error",
          properties: {
            sessionID: "http://127.0.0.1:9999/session",
            error: {
              name: "APIError",
              data: {
                statusCode,
                isRetryable: false,
                message,
              },
            },
          },
        });
        const captured = Array.from(yield* Fiber.join(events).pipe(Effect.timeout("2 seconds")));
        for (const event of captured) {
          if (event.type === "turn.completed" || event.type === "runtime.error") {
            assert.ok(event.turnId);
            assert.equal(event.payload.usageLimit !== undefined, reset !== undefined);
            assert.equal(event.payload.usageLimit?.resetsAt, reset);
            const displayedMessage =
              event.type === "turn.completed" ? event.payload.errorMessage : event.payload.message;
            assert.equal(displayedMessage, message);
          }
        }
        assert.ok(captured.some((event) => event.type === "turn.completed"));
        yield* adapter.stopSession(threadId);
      }),
  );

  it.effect("converts the OpenCode retry timestamp to a remaining delay", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("opencode-retry");
      yield* adapter.startSession({ threadId, provider: "opencode", runtimeMode: "full-access" });
      const turn = yield* adapter.sendTurn({
        threadId,
        input: "work",
        model: "anthropic/claude-sonnet-4",
      });
      const observed = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.providerRetry?.status === "running"),
        Stream.runHead,
        Effect.forkChild,
      );
      while (!runtimeMock.state.emitEvent) yield* sleep(1);
      const next = Date.now() + 60_000;
      runtimeMock.state.emitEvent({
        type: "session.status",
        properties: {
          sessionID: "http://127.0.0.1:9999/session",
          status: { type: "retry", message: "Provider overloaded", attempt: 2, next },
        },
      });
      const warning = Option.getOrThrow(yield* Fiber.join(observed));
      assert.equal(warning.turnId, turn.turnId);
      const retry = warning.providerRetry;
      assert(retry?.status === "running");
      assert.equal(retry.message, "Provider overloaded");
      assert.ok(retry.delayMs <= 60_000);
      assert.ok(retry.delayMs >= next - Date.now());
      yield* adapter.stopSession(threadId);
    }),
  );

  for (const terminal of ["idle", "error"] as const) {
    it.effect(`records interruption when ${terminal} arrives before abort finishes`, () =>
      Effect.gen(function* () {
        const adapter = yield* OpenCodeAdapter;
        const threadId = asThreadId(`interrupt-${terminal}`);
        yield* adapter.startSession({ threadId, provider: "opencode", runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "work",
          attachments: [],
          model: "anthropic/claude-sonnet-4",
        });
        const events = yield* adapter.streamEvents.pipe(
          Stream.takeUntil(
            (event) => event.type === "turn.aborted" || event.type === "turn.completed",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        while (!runtimeMock.state.emitEvent) yield* sleep(1);
        runtimeMock.state.onAbort = () =>
          new Promise<void>((resolve) => {
            runtimeMock.state.afterEvent = resolve;
            runtimeMock.state.emitEvent?.(
              terminal === "idle"
                ? {
                    type: "session.status",
                    properties: {
                      sessionID: "http://127.0.0.1:9999/session",
                      status: { type: "idle" },
                    },
                  }
                : {
                    type: "session.error",
                    properties: {
                      sessionID: "http://127.0.0.1:9999/session",
                      error: { name: "UnknownError", data: { message: "aborted" } },
                    },
                  },
            );
          });
        yield* adapter.interruptTurn(threadId);
        const captured = Array.from(yield* Fiber.join(events));
        assert.equal(captured.filter((event) => event.type === "turn.aborted").length, 1);
        assert.equal(
          captured.some((event) => event.type === "turn.completed"),
          false,
        );
        runtimeMock.state.onAbort = undefined;
        yield* adapter.stopSession(threadId);
      }),
    );
  }
  for (const discovery of ["cap", "error"] as const) {
    it.effect(`parent interruption succeeds despite child discovery ${discovery}`, () =>
      Effect.gen(function* () {
        const adapter = yield* OpenCodeAdapter;
        const threadId = asThreadId(`discovery-${discovery}`);
        yield* adapter.startSession({ threadId, provider: "opencode", runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "work",
          attachments: [],
          model: "anthropic/claude-sonnet-4",
        });
        runtimeMock.state.childrenError = discovery === "error";
        runtimeMock.state.children["http://127.0.0.1:9999/session"] = Array.from(
          { length: 140 },
          (_, i) => `child-${i}`,
        );
        yield* adapter.interruptTurn(threadId);
        const session = (yield* adapter.listSessions()).find(
          (session) => session.threadId === threadId,
        );
        assert.equal(session?.status, "ready");
        assert.equal(session?.activeTurnId, undefined);
        runtimeMock.state.childrenError = false;
        yield* adapter.stopSession(threadId);
      }),
    );
  }
  it.effect("does not approve a permission arriving during teardown", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("stop-permission");
      yield* adapter.startSession({ threadId, provider: "opencode", runtimeMode: "full-access" });
      while (!runtimeMock.state.emitEvent) yield* sleep(1);
      runtimeMock.state.onAbort = () =>
        new Promise<void>((resolve) => {
          runtimeMock.state.afterEvent = resolve;
          runtimeMock.state.emitEvent?.({
            type: "permission.asked",
            properties: {
              id: "late",
              sessionID: "http://127.0.0.1:9999/session",
              permission: "bash",
              patterns: ["*"],
              metadata: {},
              always: [],
            },
          });
        });
      yield* adapter.stopSession(threadId);
      runtimeMock.state.onAbort = undefined;
      assert.deepEqual(runtimeMock.state.permissionReplies, []);
    }),
  );
  it.effect("uses native prompt message IDs for turn delivery and rollback readback", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("native-turn-identity");
      yield* adapter.startSession({ threadId, provider: "opencode", runtimeMode: "full-access" });
      const sent = yield* adapter.sendTurn({
        threadId,
        input: "Check identity",
        model: "openai/gpt-5",
      });
      const prompt = runtimeMock.state.promptCalls.at(-1) as { messageID: string };
      assert.equal(sent.turnId, prompt.messageID);
      runtimeMock.state.messages = [{ info: { id: prompt.messageID, role: "user" }, parts: [] }];
      assert.equal((yield* adapter.readThread(threadId)).turns[0]?.id, sent.turnId);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("rolls back complete user turns including multiple assistant steps", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("mixed-rollback");
      yield* adapter.startSession({ threadId, provider: "opencode", runtimeMode: "full-access" });
      runtimeMock.state.messages = [
        { info: { id: "u1", role: "user" }, parts: [] },
        { info: { id: "a1", role: "assistant", parentID: "u1" }, parts: [] },
        { info: { id: "u2", role: "user" }, parts: [] },
        { info: { id: "a2", role: "assistant", parentID: "u2" }, parts: [] },
        { info: { id: "a3", role: "assistant", parentID: "u2" }, parts: [] },
      ];
      assert.equal((yield* adapter.readThread(threadId)).turns.length, 2);
      const snapshot = yield* adapter.rollbackThread(threadId, 1);
      assert.deepEqual(
        snapshot.turns.map((turn) => turn.id),
        ["u1"],
      );
      assert.equal(runtimeMock.state.revertCalls.at(-1)?.messageID, "u2");
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("stops descendants and clears the active turn without waiting for an idle event", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("stop-tree");
      const root = "http://127.0.0.1:9999/session";
      runtimeMock.state.children[root] = ["child"];
      runtimeMock.state.children.child = ["grandchild"];
      yield* adapter.startSession({ threadId, provider: "opencode", runtimeMode: "full-access" });
      yield* adapter.sendTurn({
        threadId,
        input: "work",
        attachments: [],
        modelSelection: createModelSelection(
          ProviderInstanceId.make("opencode"),
          "anthropic/claude-sonnet-4",
        ),
      });
      yield* adapter.interruptTurn(threadId);
      assert.deepEqual(
        new Set(runtimeMock.state.abortCalls),
        new Set([root, "child", "grandchild"]),
      );
      const sessions = yield* adapter.listSessions();
      const session = sessions.find((session) => session.threadId === threadId);
      assert.equal(session?.status, "ready");
      assert.equal(session?.activeTurnId, undefined);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect(
    "keeps a failed approval reply retryable and resolves a successful reply without SSE",
    () =>
      Effect.gen(function* () {
        const adapter = yield* OpenCodeAdapter;
        const threadId = asThreadId("approval-retry");
        runtimeMock.state.subscribedEvents = [
          {
            type: "permission.asked",
            properties: {
              id: "approval",
              sessionID: "http://127.0.0.1:9999/session",
              permission: "bash",
              patterns: ["git status"],
              metadata: {},
              always: [],
            },
          },
        ];
        const opened = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "request.opened"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId,
          provider: "opencode",
          runtimeMode: "approval-required",
        });
        yield* Fiber.join(opened);
        runtimeMock.state.permissionReplyError = new Error("connection lost");
        const failure = yield* adapter
          .respondToRequest(threadId, ApprovalRequestId.makeUnsafe("approval"), "accept")
          .pipe(Effect.flip);
        assert.equal(failure._tag, "ProviderAdapterRequestError");
        runtimeMock.state.permissionReplyError = null;
        const resolved = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "request.resolved"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* adapter.respondToRequest(
          threadId,
          ApprovalRequestId.makeUnsafe("approval"),
          "accept",
        );
        const resolution = yield* Fiber.join(resolved);
        assert.equal(resolution._tag, "Some");
        assert.equal(runtimeMock.state.permissionReplies.length, 2);
        const duplicate = yield* adapter
          .respondToRequest(threadId, ApprovalRequestId.makeUnsafe("approval"), "accept")
          .pipe(Effect.flip);
        assert.equal(duplicate._tag, "ProviderAdapterRequestError");
        assert.equal(runtimeMock.state.permissionReplies.length, 2);
        yield* adapter.stopSession(threadId);
      }),
  );

  it.effect("auto-replies once to a child permission and ignores unrelated sessions", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("child-approval");
      runtimeMock.state.parents.child = "http://127.0.0.1:9999/session";
      runtimeMock.state.subscribedEvents = ["unrelated", "child", "child"].map((sessionID) => ({
        type: "permission.asked",
        properties: {
          id: sessionID,
          sessionID,
          permission: "bash",
          patterns: ["git status"],
          metadata: {},
          always: [],
        },
      }));
      yield* adapter.startSession({ threadId, provider: "opencode", runtimeMode: "full-access" });
      // Stop at a known observable acknowledgement instead of relying on arbitrary sleeps.
      yield* Effect.gen(function* () {
        while (!runtimeMock.state.permissionReplies.length) yield* sleep(1);
      }).pipe(Effect.timeout("1 second"));
      yield* adapter.stopSession(threadId);
      assert.deepEqual(runtimeMock.state.permissionReplies, [
        { requestID: "child", reply: "once" },
      ]);
    }),
  );

  it.effect("reuses a configured OpenCode server URL instead of spawning a local server", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;

      const session = yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId: asThreadId("thread-opencode"),
        runtimeMode: "full-access",
      });

      assert.equal(session.provider, "opencode");
      assert.equal(session.threadId, "thread-opencode");
      assert.deepEqual(runtimeMock.state.startCalls, []);
      assert.deepEqual(runtimeMock.state.sessionCreateUrls, ["http://127.0.0.1:9999"]);
      // OpenCode only generates a session title when session.create has none.
      assert.equal(runtimeMock.state.sessionCreateInputs.length, 1);
      assert.equal("title" in (runtimeMock.state.sessionCreateInputs[0] ?? {}), false);
      assert.deepEqual(runtimeMock.state.authHeaders, [
        `Basic ${btoa("opencode:secret-password")}`,
      ]);
    }),
  );

  it.effect("stops a configured-server session without trying to own server lifecycle", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId: asThreadId("thread-opencode"),
        runtimeMode: "full-access",
      });

      yield* adapter.stopSession(asThreadId("thread-opencode"));

      assert.deepEqual(runtimeMock.state.startCalls, []);
      assert.deepEqual(
        runtimeMock.state.abortCalls.includes("http://127.0.0.1:9999/session"),
        true,
      );
    }),
  );

  it.effect("owned server death cancels requests and emits exactly one error and exit", () =>
    Effect.gen(function* () {
      const adapter = yield* makeOpenCodeAdapter(
        Schema.decodeSync(OpenCodeSettings)({ binaryPath: "fake-opencode" }),
      );
      const threadId = asThreadId("owned-death");
      const terminal = yield* adapter.streamEvents.pipe(
        Stream.filter(
          (event) =>
            event.threadId === threadId &&
            (event.type === "runtime.error" || event.type === "session.exited"),
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId,
        runtimeMode: "full-access",
      });
      assert.equal(runtimeMock.state.requestSignal!.aborted, false);
      runtimeMock.state.exitServer!(23);
      const events = yield* Fiber.join(terminal).pipe(Effect.timeout("1 second"));
      assert.deepEqual(
        events.map((event) => event.type),
        ["runtime.error", "session.exited"],
      );
      assert.equal(runtimeMock.state.requestSignal!.aborted, true);
      assert.deepEqual(yield* adapter.listSessions(), []);
      yield* Effect.sync(() => runtimeMock.state.closeCalls.length).pipe(
        Effect.repeat({ until: (count) => count === 1 }),
        Effect.timeout("1 second"),
      );
      assert.equal(runtimeMock.state.closeCalls.length, 1);
    }),
  );

  it.effect("recovers native todo changes missed by the event stream", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("recovered-todos");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId,
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId,
        input: "Work",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("opencode"),
          "anthropic/claude-sonnet-4-5",
        ),
      });
      runtimeMock.state.todos = [{ content: "Recovered", status: "pending" }];
      const collected = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.threadId === threadId && event.type === "turn.plan.updated"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("5 seconds");
      const events = yield* Fiber.join(collected);
      assert.deepEqual(
        events.map((event) => (event.type === "turn.plan.updated" ? event.payload.plan : null)),
        [[{ step: "Recovered", status: "pending" }]],
      );
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("projects native todo events and preserves failed or unrecognized tool results", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("native-todos");
      const sessionID = "http://127.0.0.1:9999/session";
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId,
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId,
        input: "Work",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("opencode"),
          "anthropic/claude-sonnet-4-5",
        ),
      });
      const collected = yield* adapter.streamEvents.pipe(
        Stream.filter(
          (event) =>
            event.threadId === threadId &&
            (event.type === "turn.plan.updated" || event.type === "item.completed"),
        ),
        Stream.take(4),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      while (!runtimeMock.state.emitEvent) yield* Effect.yieldNow;
      for (const [id, state] of [
        [
          "saved",
          {
            status: "completed",
            input: {},
            output: "Saved",
            title: "Todos",
            metadata: { todos: [{ content: " Inspect ", status: "in_progress" }] },
            time: { start: 1, end: 2 },
          },
        ],
        [
          "unknown",
          {
            status: "completed",
            input: {},
            output: "Unknown",
            title: "Todos",
            metadata: { todos: [{ content: "Unknown", status: "future" }] },
            time: { start: 1, end: 2 },
          },
        ],
        ["failed", { status: "error", input: {}, error: "Denied", time: { start: 1, end: 2 } }],
      ] as const) {
        runtimeMock.state.emitEvent!({
          type: "message.part.updated",
          properties: {
            sessionID,
            part: {
              id,
              callID: id,
              sessionID,
              messageID: "todo-message",
              type: "tool",
              tool: "todowrite",
              state,
            },
          },
        });
      }
      runtimeMock.state.emitEvent!({ type: "todo.updated", properties: { sessionID, todos: [] } });
      const events = yield* Fiber.join(collected).pipe(Effect.timeout("2 seconds"));
      const plans = events.filter((event) => event.type === "turn.plan.updated");
      assert.deepEqual(
        plans.map((event) => event.payload.plan),
        [[{ step: "Inspect", status: "inProgress" }], []],
      );
      assert.deepEqual(
        events
          .filter((event) => event.type === "item.completed")
          .map((event) => [event.itemId, event.payload.status]),
        [
          ["unknown", "completed"],
          ["failed", "failed"],
        ],
      );
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("preserves tool lifecycle and late-role text without caching tool outputs", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("tool-lifecycle");
      const sessionID = "http://127.0.0.1:9999/session";
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId,
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId,
        input: "Run tools",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("opencode"),
          "anthropic/claude-sonnet-4-5",
        ),
      });
      const eventsFiber = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.threadId === threadId),
        Stream.takeUntil((event) => event.type === "content.delta"),
        Stream.runCollect,
        Effect.forkChild,
      );
      while (!runtimeMock.state.emitEvent) yield* Effect.yieldNow;
      const input = { command: "pwd" };
      const output = "large output\n".repeat(8192);
      for (const state of [
        { status: "pending", input, raw: "" },
        { status: "running", input, title: "pwd", time: { start: 1 } },
        {
          status: "completed",
          input,
          output,
          title: "pwd",
          metadata: {},
          time: { start: 1, end: 2 },
        },
        {
          status: "completed",
          input,
          output: "Command failed",
          title: "pwd",
          metadata: { exit: 1 },
          time: { start: 1, end: 2 },
        },
        { status: "error", input, error: "failed", time: { start: 2, end: 3 } },
      ]) {
        runtimeMock.state.emitEvent!({
          type: "message.part.updated",
          properties: {
            sessionID,
            part: {
              id: state.status === "error" ? "failed-part" : "working-part",
              sessionID,
              messageID: "message-tools",
              type: "tool",
              callID: state.status === "error" ? "failed-call" : "working-call",
              tool: "shell",
              state,
            },
          },
        });
      }
      runtimeMock.state.emitEvent!({
        type: "message.part.updated",
        properties: {
          sessionID,
          part: {
            id: "late-text",
            sessionID,
            messageID: "message-tools",
            type: "text",
            text: "Done",
          },
        },
      });
      runtimeMock.state.emitEvent!({
        type: "message.updated",
        properties: { sessionID, info: { id: "message-tools", role: "assistant" } },
      });
      const events = Array.from(yield* Fiber.join(eventsFiber).pipe(Effect.timeout("2 seconds")));
      yield* adapter.stopSession(threadId);
      const tools = events.filter(
        (event) =>
          event.type === "item.started" ||
          event.type === "item.updated" ||
          event.type === "item.completed",
      );
      assert.deepEqual(
        tools.map((event) => [event.type, event.itemId, event.payload.status]),
        [
          ["item.started", "working-call", "inProgress"],
          ["item.updated", "working-call", "inProgress"],
          ["item.completed", "working-call", "completed"],
          ["item.completed", "working-call", "failed"],
          ["item.completed", "failed-call", "failed"],
        ],
      );
      assert.equal((tools[2]?.payload.data as { state: { output: string } }).state.output, output);
      assert.equal(events.at(-1)?.type, "content.delta");
    }),
  );

  it.effect("emits one session.exited event when stopping a session", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("thread-opencode-stop-event");
      const eventsFiber = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.threadId === threadId),
        Stream.take(4),
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId,
        runtimeMode: "full-access",
      });
      yield* adapter.stopSession(threadId);

      const events = Array.from(yield* Fiber.join(eventsFiber).pipe(Effect.timeout("1 second")));
      assert.deepEqual(
        events.map((event) => event.type),
        ["session.started", "thread.started", "session.configured", "session.exited"],
      );
    }),
  );

  it.effect("clears session state even when cleanup finalizers throw", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId: asThreadId("thread-stop-all-a"),
        runtimeMode: "full-access",
      });
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId: asThreadId("thread-stop-all-b"),
        runtimeMode: "full-access",
      });

      runtimeMock.state.closeError = new Error("close failed");
      // `stopAll` relies on `stopOpenCodeContext`, which is typed as
      // never-failing. A throwing finalizer surfaces as a defect — `Effect.exit`
      // captures it so the assertions can still run. The key invariant we're
      // validating is "the sessions map and close-call probes reflect cleanup
      // attempts regardless of finalizer outcome".
      yield* Effect.exit(adapter.stopAll());
      const sessions = yield* adapter.listSessions();

      assert.deepEqual(runtimeMock.state.closeCalls, [
        "http://127.0.0.1:9999",
        "http://127.0.0.1:9999",
      ]);
      assert.deepEqual(sessions, []);
    }),
  );

  it.effect("completes streamEvents when the adapter scope closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("sequential");
      let scopeClosed = false;

      try {
        const adapterLayer = Layer.effect(
          OpenCodeAdapter,
          makeOpenCodeAdapter(openCodeAdapterTestSettings),
        ).pipe(
          Layer.provideMerge(Layer.succeed(OpenCodeRuntime, OpenCodeRuntimeTestDouble)),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
          Layer.provideMerge(ServerSettingsService.layerTest()),
          Layer.provideMerge(providerSessionDirectoryTestLayer),
          Layer.provideMerge(NodeServices.layer),
        );
        const context = yield* Layer.buildWithScope(adapterLayer, scope);
        const adapter = yield* Effect.service(OpenCodeAdapter).pipe(Effect.provide(context));
        const eventsFiber = yield* adapter.streamEvents.pipe(Stream.runCollect, Effect.forkChild);

        yield* Scope.close(scope, Exit.void);
        scopeClosed = true;

        const exit = yield* Fiber.await(eventsFiber).pipe(Effect.timeout("1 second"));
        assert.equal(Exit.hasInterrupts(exit), true);
      } finally {
        if (!scopeClosed) {
          yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
        }
      }
    }),
  );

  for (const mimeType of ["text/plain", "text/markdown"]) {
    const name = mimeType === "text/plain" ? "review-notes.txt" : "review-notes.md";
    it.effect(
      `submits native commands with ${mimeType} attachments without adding metadata to arguments`,
      () =>
        Effect.gen(function* () {
          const adapter = yield* OpenCodeAdapter;
          runtimeMock.state.commands = [{ name: "review", description: "Review code" }];
          const threadId = asThreadId("native-command");
          yield* adapter.startSession({
            provider: "opencode",
            threadId,
            runtimeMode: "full-access",
          });
          while (!runtimeMock.state.emitEvent) yield* sleep(1);
          const result = yield* adapter
            .sendTurn({
              threadId,
              input: "/review current changes",
              attachments: [
                {
                  type: "file",
                  id: "review-notes",
                  name,
                  mimeType,
                  sizeBytes: 24,
                },
              ],
              resolvedAttachments: [
                {
                  type: "file",
                  id: "review-notes",
                  name,
                  mimeType,
                  sizeBytes: 24,
                  localPath: `/tmp/${name}`,
                },
              ],
              modelSelection: {
                instanceId: ProviderInstanceId.make("opencode"),
                model: "openai/gpt-5",
              },
            })
            .pipe(Effect.timeout("3 seconds"));
          assert.equal(result.threadId, threadId);
          assert.equal(runtimeMock.state.promptCalls.length, 0);
          assert.equal(runtimeMock.state.commandCalls[0]?.command, "review");
          assert.equal(runtimeMock.state.commandCalls[0]?.arguments, "current changes");
          assert.deepEqual(
            runtimeMock.state.commandCalls[0]?.parts.map((part) => part.filename),
            mimeType === "text/plain" ? [name] : [],
          );
          runtimeMock.state.releaseCommand?.();
          yield* adapter.stopSession(threadId);
        }),
    );
  }

  it.effect("rolls back session state when sendTurn fails before OpenCode accepts the prompt", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId: asThreadId("thread-send-turn-failure"),
        runtimeMode: "full-access",
      });

      runtimeMock.state.promptAsyncError = new Error("prompt failed");
      const terminal = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.threadId === "thread-send-turn-failure"),
        Stream.takeUntil(
          (event) => event.type === "turn.aborted" || event.type === "turn.completed",
        ),
        Stream.runCollect,
        Effect.forkChild,
      );
      const error = yield* adapter
        .sendTurn({
          threadId: asThreadId("thread-send-turn-failure"),
          input: "Fix it",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "openai/gpt-5",
          },
        })
        .pipe(Effect.flip);
      const sessions = yield* adapter.listSessions();

      assert.equal(error._tag, "ProviderAdapterRequestError");
      if (error._tag !== "ProviderAdapterRequestError") {
        throw new Error("Unexpected error type");
      }
      assert.equal(error.detail, "prompt failed");
      assert.equal(
        error.message,
        "Provider adapter request failed (opencode) for session.promptAsync: prompt failed",
      );
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]?.status, "ready");
      assert.equal(sessions[0]?.activeTurnId, undefined);
      assert.equal(sessions[0]?.lastError, "prompt failed");
      const failure = Array.from(yield* Fiber.join(terminal)).at(-1);
      assert.equal(failure?.type, "turn.completed");
      assert.deepEqual(failure?.payload, { state: "failed", errorMessage: "prompt failed" });
    }),
  );

  it.effect("passes agent and variant options for the adapter's bound custom instance id", () => {
    const customInstanceId = ProviderInstanceId.make("opencode_zen");
    const adapterLayer = Layer.effect(
      OpenCodeAdapter,
      makeOpenCodeAdapter(openCodeAdapterTestSettings, {
        instanceId: customInstanceId,
      }),
    ).pipe(
      Layer.provideMerge(Layer.succeed(OpenCodeRuntime, OpenCodeRuntimeTestDouble)),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId: asThreadId("thread-custom-instance"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: asThreadId("thread-custom-instance"),
        input: "Fix it",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("opencode_zen"),
          "anthropic/claude-sonnet-4-5",
          [
            { id: "agent", value: "github-copilot" },
            { id: "variant", value: "high" },
          ],
        ),
      });

      assert.deepEqual(runtimeMock.state.promptCalls.at(-1), {
        messageID: (runtimeMock.state.promptCalls.at(-1) as { messageID: string }).messageID,
        sessionID: "http://127.0.0.1:9999/session",
        model: {
          providerID: "anthropic",
          modelID: "claude-sonnet-4-5",
        },
        agent: "github-copilot",
        variant: "high",
        parts: [{ type: "text", text: "Fix it" }],
      });
    }).pipe(Effect.provide(adapterLayer));
  });

  it.effect("uses the bound custom instance id for fallback sendTurn model selection", () => {
    const customInstanceId = ProviderInstanceId.make("opencode_zen");
    const adapterLayer = Layer.effect(
      OpenCodeAdapter,
      makeOpenCodeAdapter(openCodeAdapterTestSettings, {
        instanceId: customInstanceId,
      }),
    ).pipe(
      Layer.provideMerge(Layer.succeed(OpenCodeRuntime, OpenCodeRuntimeTestDouble)),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("thread-custom-instance-fallback-model");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId,
        runtimeMode: "full-access",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("opencode_zen"),
          "anthropic/claude-sonnet-4-5",
        ),
      });

      yield* adapter.sendTurn({
        threadId,
        input: "Fix it",
      });

      assert.deepEqual(runtimeMock.state.promptCalls.at(-1), {
        messageID: (runtimeMock.state.promptCalls.at(-1) as { messageID: string }).messageID,
        sessionID: "http://127.0.0.1:9999/session",
        model: {
          providerID: "anthropic",
          modelID: "claude-sonnet-4-5",
        },
        parts: [{ type: "text", text: "Fix it" }],
      });
    }).pipe(Effect.provide(adapterLayer));
  });

  it.effect("uses plain model input when modelSelection is absent", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("thread-plain-model");
      const session = yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId,
        runtimeMode: "full-access",
        model: "openai/gpt-5",
      });

      yield* adapter.sendTurn({
        threadId,
        input: "Fix it",
      });

      assert.equal(session.model, "openai/gpt-5");
      assert.deepEqual(runtimeMock.state.promptCalls.at(-1), {
        messageID: (runtimeMock.state.promptCalls.at(-1) as { messageID: string }).messageID,
        sessionID: "http://127.0.0.1:9999/session",
        model: {
          providerID: "openai",
          modelID: "gpt-5",
        },
        parts: [{ type: "text", text: "Fix it" }],
      });
    }),
  );

  it.effect("rejects sendTurn model selections for another instance id", () => {
    const customInstanceId = ProviderInstanceId.make("opencode_zen");
    const adapterLayer = Layer.effect(
      OpenCodeAdapter,
      makeOpenCodeAdapter(openCodeAdapterTestSettings, {
        instanceId: customInstanceId,
      }),
    ).pipe(
      Layer.provideMerge(Layer.succeed(OpenCodeRuntime, OpenCodeRuntimeTestDouble)),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("thread-custom-instance-wrong-selection");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId,
        runtimeMode: "full-access",
      });

      const error = yield* adapter
        .sendTurn({
          threadId,
          input: "Fix it",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("opencode"),
            "anthropic/claude-sonnet-4-5",
          ),
        })
        .pipe(Effect.flip);

      assert.equal(error._tag, "ProviderAdapterValidationError");
      if (error._tag !== "ProviderAdapterValidationError") {
        throw new Error("Unexpected error type");
      }
      assert.equal(
        error.issue,
        "OpenCode model selection is bound to instance 'opencode', expected 'opencode_zen'.",
      );
      assert.deepEqual(runtimeMock.state.promptCalls, []);
    }).pipe(Effect.provide(adapterLayer));
  });

  it.effect("reverts the full thread when rollback removes every assistant turn", () =>
    Effect.gen(function* () {
      const adapter = yield* OpenCodeAdapter;
      const threadId = asThreadId("thread-rollback-all");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("opencode"),
        threadId,
        runtimeMode: "full-access",
      });

      runtimeMock.state.messages = [
        {
          info: { id: "assistant-1", role: "assistant" },
          parts: [],
        },
        {
          info: { id: "assistant-2", role: "assistant" },
          parts: [],
        },
      ];

      const snapshot = yield* adapter.rollbackThread(threadId, 2);

      assert.deepEqual(runtimeMock.state.revertCalls, [
        { sessionID: "http://127.0.0.1:9999/session", messageID: "assistant-1" },
      ]);
      assert.deepEqual(snapshot.turns, []);
    }),
  );

  it.effect("deduplicates overlapping assistant text deltas after part updates", () =>
    Effect.sync(() => {
      const firstUpdate = mergeOpenCodeAssistantText(undefined, "Hello");
      const overlapDelta = appendOpenCodeAssistantTextDelta(firstUpdate.latestText, "lo world");
      const secondUpdate = mergeOpenCodeAssistantText(overlapDelta.nextText, "Hello world!");

      assert.deepEqual(
        [firstUpdate.deltaToEmit, overlapDelta.deltaToEmit, secondUpdate.deltaToEmit],
        ["Hello", " world", "!"],
      );
      assert.equal(secondUpdate.latestText, "Hello world!");
    }),
  );

  it.effect("writes provider-native observability records using the session thread id", () =>
    Effect.gen(function* () {
      const nativeEvents: Array<{
        readonly event?: {
          readonly provider?: string;
          readonly threadId?: string;
          readonly providerThreadId?: string;
          readonly type?: string;
        };
      }> = [];
      const nativeThreadIds: Array<string | null> = [];
      runtimeMock.state.subscribedEvents = [
        {
          type: "message.updated",
          properties: {
            info: {
              id: "msg-missing-session",
              role: "assistant",
            },
          },
        },
        {
          type: "message.updated",
          properties: {
            sessionID: "http://127.0.0.1:9999/other-session",
            info: {
              id: "msg-other-session",
              role: "assistant",
            },
          },
        },
        {
          type: "message.updated",
          properties: {
            sessionID: "http://127.0.0.1:9999/session",
            info: {
              id: "msg-native-log",
              role: "assistant",
            },
          },
        },
      ];

      const nativeEventLogger = {
        filePath: "memory://opencode-native-events",
        write: (event: unknown, threadId: ThreadId | null) => {
          nativeEvents.push(event as (typeof nativeEvents)[number]);
          nativeThreadIds.push(threadId ?? null);
          return Effect.void;
        },
        close: () => Effect.void,
      };

      const adapterLayer = Layer.effect(
        OpenCodeAdapter,
        makeOpenCodeAdapter(openCodeAdapterTestSettings, {
          nativeEventLogger,
        }),
      ).pipe(
        Layer.provideMerge(Layer.succeed(OpenCodeRuntime, OpenCodeRuntimeTestDouble)),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(
          ServerSettingsService.layerTest({
            providers: {
              opencode: {
                binaryPath: "fake-opencode",
                serverUrl: "http://127.0.0.1:9999",
                serverPassword: "secret-password",
              },
            },
          }),
        ),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      const session = yield* Effect.gen(function* () {
        const adapter = yield* OpenCodeAdapter;
        const started = yield* adapter.startSession({
          provider: ProviderDriverKind.make("opencode"),
          threadId: asThreadId("thread-native-log"),
          runtimeMode: "full-access",
        });
        yield* sleep(10);
        return started;
      }).pipe(Effect.provide(adapterLayer));

      assert.equal(session.threadId, "thread-native-log");
      assert.equal(nativeEvents.length, 1);
      assert.equal(
        nativeEvents.some((record) => record.event?.provider === "opencode"),
        true,
      );
      assert.equal(
        nativeEvents.some(
          (record) => record.event?.providerThreadId === "http://127.0.0.1:9999/session",
        ),
        true,
      );
      assert.equal(
        nativeEvents.some((record) => record.event?.threadId === "thread-native-log"),
        true,
      );
      assert.equal(
        nativeEvents.some((record) => record.event?.type === "message.updated"),
        true,
      );
      assert.equal(
        nativeThreadIds.every((threadId) => threadId === "thread-native-log"),
        true,
      );
    }),
  );

  it.effect("keeps the event pump alive when native event logging fails", () =>
    Effect.gen(function* () {
      runtimeMock.state.subscribedEvents = [
        {
          type: "message.updated",
          properties: {
            sessionID: "http://127.0.0.1:9999/session",
            info: {
              id: "msg-native-log-failure",
              role: "assistant",
            },
          },
        },
      ];

      const nativeEventLogger = {
        filePath: "memory://opencode-native-events",
        write: () => Effect.die(new Error("native log write failed")),
        close: () => Effect.void,
      };

      const adapterLayer = Layer.effect(
        OpenCodeAdapter,
        makeOpenCodeAdapter(openCodeAdapterTestSettings, {
          nativeEventLogger,
        }),
      ).pipe(
        Layer.provideMerge(Layer.succeed(OpenCodeRuntime, OpenCodeRuntimeTestDouble)),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(
          ServerSettingsService.layerTest({
            providers: {
              opencode: {
                binaryPath: "fake-opencode",
                serverUrl: "http://127.0.0.1:9999",
                serverPassword: "secret-password",
              },
            },
          }),
        ),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      // Capture closeCalls *inside* the provided layer scope: the adapter's
      // layer finalizer now tears down any live sessions when the layer
      // closes (which is exactly what we want for leak prevention), so
      // inspecting closeCalls after `Effect.provide` completes would observe
      // the teardown — not the behavior under test. We care that the event
      // pump kept the session alive while logging was failing.
      const { sessions, closeCallsDuringRun } = yield* Effect.gen(function* () {
        const adapter = yield* OpenCodeAdapter;
        yield* adapter.startSession({
          provider: ProviderDriverKind.make("opencode"),
          threadId: asThreadId("thread-native-log-failure"),
          runtimeMode: "full-access",
        });
        yield* sleep(10);
        return {
          sessions: yield* adapter.listSessions(),
          closeCallsDuringRun: [...runtimeMock.state.closeCalls],
        };
      }).pipe(Effect.provide(adapterLayer));

      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]?.threadId, "thread-native-log-failure");
      assert.deepEqual(closeCallsDuringRun, []);
    }),
  );
});
