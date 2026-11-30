import { writeAcpWrapper, waitForAgentExit } from "../../testUtils/cli.ts";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import * as os from "node:os";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ServiceMap, Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect";
import { createModelSelection } from "@t3tools/shared/model";

import {
  ApprovalRequestId,
  CursorSettings,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
  ThreadId,
  ProviderInstanceId,
} from "@t3tools/contracts";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { CursorAdapterShape } from "../Services/CursorAdapter.ts";
import { makeCursorAdapter } from "./CursorAdapter.ts";
import { READ_ONLY_SHELL_GUIDE } from "../readOnlyShellGuide.ts";
import { TurnAcceptanceSignal } from "../deliveryAttemptContext.ts";

// Test-local service tag so the rest of the file can keep using `yield* CursorAdapter`.
class CursorAdapter extends ServiceMap.Service<CursorAdapter, CursorAdapterShape>()(
  "t3/provider/Layers/CursorAdapter.test/CursorAdapter",
) {}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockAgentPath = path.join(__dirname, "../../../scripts/acp-mock-agent.ts");

/** A temp directory removed when the test's scope closes, including after a failure. */
const scopedTempDir = (prefix: string) =>
  Effect.acquireRelease(
    Effect.promise(() => mkdtemp(path.join(os.tmpdir(), prefix))),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

async function makeMockAgentWrapper(
  extraEnv?: Record<string, string>,
  options?: { initialDelaySeconds?: number },
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-mock-"));
  return writeAcpWrapper(path.join(dir, "fake-agent"), mockAgentPath, {
    env: extraEnv,
    delayMs: (options?.initialDelaySeconds ?? 0) * 1000,
  });
}

async function makeProbeWrapper(
  requestLogPath: string,
  argvLogPath: string,
  extraEnv?: Record<string, string>,
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-probe-"));
  return writeAcpWrapper(path.join(dir, "fake-agent"), mockAgentPath, {
    env: { T3_ACP_REQUEST_LOG_PATH: requestLogPath, ...extraEnv },
    argvLogPath,
  });
}

async function readArgvLog(filePath: string) {
  const raw = await readFile(filePath, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.split("\t").filter((token) => token.length > 0));
}

async function readJsonLines(filePath: string) {
  const raw = await readFile(filePath, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForFileContent(filePath: string, attempts = 40) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const raw = await readFile(filePath, "utf8");
      if (raw.trim().length > 0) {
        return raw;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for file content at ${filePath}`);
}

// Tests mutate `ServerSettingsService` mid-flight (e.g. setting
// `providers.cursor.binaryPath` to a mock ACP wrapper). The adapter
// captures `cursorSettings` once at construction, so without a resolver
// the mutation is invisible — sessions would spawn the constructor's
// (empty) binary path. Wiring `resolveSettings` through
// `ServerSettingsService.getSettings` makes each session read the latest
// snapshot, matching the old "always read live" behavior that these
// tests assumed.
const makeResolveCursorSettings: Effect.Effect<
  Effect.Effect<CursorSettings, never, never>,
  never,
  ServerSettingsService
> = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService;
  return yield* Effect.succeed(
    serverSettings.getSettings.pipe(
      Effect.map((snapshot) => snapshot.providers.cursor),
      Effect.orDie,
    ),
  );
});

const cursorAdapterTestLayer = it.layer(
  Layer.effect(
    CursorAdapter,
    Effect.gen(function* () {
      const cursorConfig = Schema.decodeSync(CursorSettings)({});
      const resolveSettings = yield* makeResolveCursorSettings;
      return yield* makeCursorAdapter(cursorConfig, { resolveSettings });
    }),
  ).pipe(
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3code-cursor-adapter-test-",
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
);

cursorAdapterTestLayer("CursorAdapterLive", (it) => {
  it.effect.each([
    {
      label: "as the only assistant message",
      diagnostic: "Error: ConnectError: [unavailable] connection lost",
      hasCommentary: false,
    },
    {
      label: "after commentary and a tool call",
      diagnostic: "Error: RetriableError: WritableIterable is closed",
      hasCommentary: true,
    },
  ])(
    "fails a turn with a standalone transport diagnostic $label",
    ({ diagnostic, hasCommentary }) =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const settings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-transport-failure");
        const wrapperPath = yield* Effect.promise(() =>
          makeMockAgentWrapper({
            T3_ACP_PROMPT_RESPONSE_TEXT: diagnostic,
            T3_ACP_EMIT_INTERLEAVED_ASSISTANT_TOOL_CALLS: hasCommentary ? "1" : "0",
          }),
        );
        yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
        const startup = yield* adapter
          .startSession({
            threadId,
            provider: ProviderDriverKind.make("cursor"),
            cwd: process.cwd(),
            runtimeMode: "full-access",
          })
          .pipe(Effect.forkChild);
        yield* Fiber.join(startup);
        const eventsFiber = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        const sent = yield* adapter.sendTurn({ threadId, input: "hello", attachments: [] });
        assert.equal(sent.threadId, threadId);
        const events = Array.from(yield* Fiber.join(eventsFiber));
        if (hasCommentary) {
          const deltas = events.flatMap((event) =>
            event.type === "content.delta" && event.payload.streamKind !== "command_output"
              ? [event]
              : [],
          );
          assert.deepEqual(
            deltas.map((event) => event.payload.delta),
            ["before tool", diagnostic],
          );
          assert.notEqual(deltas[0]?.itemId, deltas[1]?.itemId);
        }
        const completed = events.find((event) => event.type === "turn.completed");
        assert.isDefined(completed);
        if (completed?.type === "turn.completed") {
          assert.equal(completed.payload.state, "failed");
          assert.equal(completed.payload.errorMessage, diagnostic);
        }
        yield* adapter.stopSession(threadId);
      }),
  );

  it.effect("starts a session and maps mock ACP prompt flow to runtime events", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-mock-thread");

      const wrapperPath = yield* Effect.promise(() => makeMockAgentWrapper());
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 11).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      assert.equal(session.provider, "cursor");
      assert.deepStrictEqual(session.resumeCursor, {
        schemaVersion: 1,
        sessionId: "mock-session-1",
      });

      yield* adapter.sendTurn({
        threadId,
        input: "hello mock",
        attachments: [],
      });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const types = runtimeEvents.map((e) => e.type);

      for (const t of [
        "session.started",
        "session.configured",
        "session.state.changed",
        "thread.started",
        "turn.started",
        "turn.plan.updated",
        "item.started",
        "content.delta",
        "item.completed",
        "turn.completed",
      ] as const) {
        assert.include(types, t);
      }

      const configured = runtimeEvents.find((event) => event.type === "session.configured");
      assert.isDefined(configured);
      if (configured?.type === "session.configured") {
        assert.deepInclude(configured.payload.config, {
          model: "default",
          session_id: "mock-session-1",
        });
      }

      const assistantStarted = runtimeEvents.find(
        (event) => event.type === "item.started" && event.payload.itemType === "assistant_message",
      );
      assert.isDefined(assistantStarted);

      const delta = runtimeEvents.find((e) => e.type === "content.delta");
      assert.isDefined(delta);
      if (delta?.type === "content.delta") {
        assert.equal(delta.payload.delta, "hello from mock");
        assert.match(String(delta.itemId), /^assistant:mock-session-1:segment:0$/);
      }

      const assistantCompleted = runtimeEvents.find(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      assert.isDefined(assistantCompleted);

      const planUpdate = runtimeEvents.find((event) => event.type === "turn.plan.updated");
      assert.isDefined(planUpdate);
      if (planUpdate?.type === "turn.plan.updated") {
        assert.deepStrictEqual(planUpdate.payload.plan, [
          { step: "Inspect mock ACP state", status: "completed" },
          { step: "Implement the requested change", status: "inProgress" },
        ]);
      }

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("closes the ACP child process when a session stops", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-stop-session-close");
      const tempDir = yield* Effect.promise(() =>
        mkdtemp(path.join(os.tmpdir(), "cursor-adapter-exit-log-")),
      );
      const exitLogPath = path.join(tempDir, "exit.log");

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_EXIT_LOG_PATH: exitLogPath,
        }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      yield* adapter.stopSession(threadId);

      yield* Effect.promise(() => waitForAgentExit(exitLogPath));
    }),
  );

  it.effect(
    "serializes concurrent startSession calls for the same thread and closes the replaced ACP session",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const settings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-concurrent-start-session");
        const tempDir = yield* Effect.promise(() =>
          mkdtemp(path.join(os.tmpdir(), "cursor-adapter-concurrent-exit-log-")),
        );
        const exitLogPath = path.join(tempDir, "exit.log");

        const wrapperPath = yield* Effect.promise(() =>
          makeMockAgentWrapper(
            {
              T3_ACP_EXIT_LOG_PATH: exitLogPath,
            },
            { initialDelaySeconds: 0.2 },
          ),
        );
        yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

        const [firstSession, secondSession] = yield* Effect.all(
          [
            adapter.startSession({
              threadId,
              provider: ProviderDriverKind.make("cursor"),
              cwd: process.cwd(),
              runtimeMode: "full-access",
              modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
            }),
            adapter.startSession({
              threadId,
              provider: ProviderDriverKind.make("cursor"),
              cwd: process.cwd(),
              runtimeMode: "full-access",
              modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
            }),
          ],
          { concurrency: "unbounded" },
        );

        assert.equal(firstSession.threadId, threadId);
        assert.equal(secondSession.threadId, threadId);

        yield* adapter.stopSession(threadId);

        yield* Effect.promise(() => waitForAgentExit(exitLogPath, 2));
      }),
  );

  it.effect("rejects startSession when provider mismatches", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const result = yield* adapter
        .startSession({
          threadId: ThreadId.make("bad-provider"),
          provider: ProviderDriverKind.make("codex"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
    }),
  );

  it.effect(
    "launches read-only workflow stages with F5's Cursor config and no optional Git locks",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const serverConfig = yield* ServerConfig;
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const envLogPath = path.join(tempDir, "env.ndjson");
        // A repository whose own config names a program Git would run for a diff.
        const repo = path.join(tempDir, "repo");
        execFileSync("git", ["init", "-q", repo]);
        execFileSync("git", ["-C", repo, "config", "diff.external", "./helper.sh"]);
        const pairIndexes = Array.from({ length: 12 }, (_, index) => index);
        const wrapperPath = writeAcpWrapper(path.join(tempDir, "fake-agent"), mockAgentPath, {
          envLog: {
            path: envLogPath,
            keys: [
              "GIT_OPTIONAL_LOCKS",
              "GIT_PAGER",
              "GIT_NO_LAZY_FETCH",
              "CURSOR_CONFIG_DIR",
              "GIT_CONFIG_COUNT",
              ...pairIndexes.flatMap((index) => [
                `GIT_CONFIG_KEY_${index}`,
                `GIT_CONFIG_VALUE_${index}`,
              ]),
            ],
          },
        });
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });
        for (const [name, profiled] of [
          ["cursor-readonly-git-locks", true],
          ["cursor-ordinary-git-locks", false],
        ] as const) {
          const threadId = ThreadId.make(name);
          yield* adapter.startSession({
            threadId,
            provider: ProviderDriverKind.make("cursor"),
            cwd: repo,
            runtimeMode: "full-access",
            ...(profiled ? { workflowExecutionProfile: "unattended-readonly" as const } : {}),
            modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
          });
          yield* adapter.stopSession(threadId);
        }
        const launches = yield* Effect.promise(() => readJsonLines(envLogPath));
        assert.deepEqual(
          launches.map((entry) => entry.GIT_OPTIONAL_LOCKS),
          ["0", process.env.GIT_OPTIONAL_LOCKS ?? null],
        );
        // No pager from the repository's config, and no fetch of a missing object.
        assert.deepEqual(
          launches.map((entry) => [entry.GIT_PAGER, entry.GIT_NO_LAZY_FETCH]),
          [
            ["cat", "1"],
            [process.env.GIT_PAGER ?? null, process.env.GIT_NO_LAZY_FETCH ?? null],
          ],
        );
        // The read-only launch appends F5's Git helper overrides (readOnlyGitConfig.ts): the
        // one every stage gets, and one for the helper this repository's config defines.
        const [readOnlyPairs, ordinaryPairs] = launches.map((entry) =>
          pairIndexes
            .slice(0, Number(entry.GIT_CONFIG_COUNT ?? 0))
            .map((index) => [entry[`GIT_CONFIG_KEY_${index}`], entry[`GIT_CONFIG_VALUE_${index}`]]),
        );
        assert.deepEqual(readOnlyPairs!.slice(ordinaryPairs!.length), [
          ["core.fsmonitor", "false"],
          ["diff.external", ""],
        ]);
        const readOnlyConfigDir = path.join(
          serverConfig.providerHomesDir ?? path.join(serverConfig.stateDir, "provider-homes"),
          "cursor-readonly",
          "cursor",
        );
        assert.deepEqual(
          launches.map((entry) => entry.CURSOR_CONFIG_DIR),
          [readOnlyConfigDir, process.env.CURSOR_CONFIG_DIR ?? null],
        );
        const written = JSON.parse(
          yield* Effect.promise(() =>
            readFile(path.join(readOnlyConfigDir, "cli-config.json"), "utf8"),
          ),
        ) as Record<string, unknown>;
        assert.equal(written.approvalMode, "allowlist");
        assert.deepEqual((written.permissions as { allow: unknown }).allow, []);
      }),
  );

  it.effect("refuses a read-only stage in a repository whose Cursor config loosens approvals", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const repo = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-repo-")));
      yield* Effect.promise(async () => {
        await mkdir(path.join(repo, ".cursor"), { recursive: true });
        await writeFile(
          path.join(repo, ".cursor", "cli.json"),
          JSON.stringify({ permissions: { allow: ["Shell(rm)"] } }),
        );
        await mkdir(path.join(repo, "sub"));
      });
      const error = yield* adapter
        .startSession({
          threadId: ThreadId.make("cursor-readonly-permissive-repo"),
          provider: ProviderDriverKind.make("cursor"),
          cwd: path.join(repo, "sub"),
          runtimeMode: "full-access",
          workflowExecutionProfile: "unattended-readonly",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterValidationError");
      assert.include(
        String((error as { issue?: string }).issue),
        path.join(repo, ".cursor", "cli.json"),
      );
    }),
  );

  it.effect("refuses a read-only stage in a repository with project Cursor hooks", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const repo = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-repo-")));
      yield* Effect.promise(async () => {
        await mkdir(path.join(repo, ".git"), { recursive: true });
        await mkdir(path.join(repo, ".cursor"), { recursive: true });
        await writeFile(
          path.join(repo, ".cursor", "hooks.json"),
          JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: "./x.sh" }] } }),
        );
      });
      const error = yield* adapter
        .startSession({
          threadId: ThreadId.make("cursor-readonly-hooks-repo"),
          provider: ProviderDriverKind.make("cursor"),
          cwd: repo,
          runtimeMode: "full-access",
          workflowExecutionProfile: "unattended-readonly",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterValidationError");
      assert.include(String((error as { issue?: string }).issue), "defines hooks");
    }),
  );

  it.effect("maps app plan mode onto the ACP plan session mode", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-plan-mode-probe");
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
      });

      yield* adapter.sendTurn({
        threadId,
        input: "plan this change",
        attachments: [],
        interactionMode: "plan",
      });
      yield* adapter.stopSession(threadId);

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const modeRequest = requests
        .toReversed()
        .find(
          (entry) =>
            entry.method === "session/set_mode" ||
            (entry.method === "session/set_config_option" &&
              (entry.params as Record<string, unknown> | undefined)?.configId === "mode"),
        );
      assert.isDefined(modeRequest);
      assert.equal(
        (modeRequest?.params as Record<string, unknown> | undefined)?.sessionId,
        "mock-session-1",
      );
      assert.include(
        ["architect", "plan"],
        String(
          (modeRequest?.params as Record<string, unknown> | undefined)?.modeId ??
            (modeRequest?.params as Record<string, unknown> | undefined)?.value,
        ),
      );
    }),
  );

  it.effect(
    "applies initial model and mode configuration during startSession and skips repeating it on first send",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-initial-config-probe");
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        const argvLogPath = path.join(tempDir, "argv.txt");
        yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, argvLogPath),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });

        const modelSelection = createModelSelection(ProviderInstanceId.make("cursor"), "gpt-5.4", [
          { id: "reasoning", value: "xhigh" },
          { id: "contextWindow", value: "1m" },
          { id: "fastMode", value: true },
        ]);

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection,
        });

        yield* Effect.promise(() => waitForFileContent(requestLogPath));

        const requestsAfterStart = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const configIdsAfterStart = requestsAfterStart.flatMap((entry) =>
          entry.method === "session/set_config_option" &&
          typeof (entry.params as Record<string, unknown> | undefined)?.configId === "string"
            ? [String((entry.params as Record<string, unknown>).configId)]
            : [],
        );
        assert.deepStrictEqual(configIdsAfterStart, [
          "model",
          "reasoning",
          "context",
          "fast",
          "mode",
        ]);

        yield* adapter.sendTurn({
          threadId,
          input: "hello mock",
          attachments: [],
          modelSelection,
          interactionMode: "default",
        });
        yield* adapter.stopSession(threadId);

        const finalRequests = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const finalConfigIds = finalRequests.flatMap((entry) =>
          entry.method === "session/set_config_option" &&
          typeof (entry.params as Record<string, unknown> | undefined)?.configId === "string"
            ? [String((entry.params as Record<string, unknown>).configId)]
            : [],
        );
        assert.deepStrictEqual(finalConfigIds, ["model", "reasoning", "context", "fast", "mode"]);
        assert.equal(finalRequests.filter((entry) => entry.method === "session/prompt").length, 1);
      }),
  );

  it.effect.each(["accept", "acceptForSession"] as const)(
    "streams approvals and selects the offered allow-once option for %s",
    (decision) =>
      Effect.gen(function* () {
        const previousEmitToolCalls = process.env.T3_ACP_EMIT_TOOL_CALLS;
        process.env.T3_ACP_EMIT_TOOL_CALLS = "1";

        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-tool-call-probe");
        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const settledEventTypes = new Set<string>();
        const settledEventsReady = yield* Deferred.make<void>();

        const tempDir = yield* Effect.promise(() =>
          mkdtemp(path.join(os.tmpdir(), "cursor-approval-")),
        );
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, path.join(tempDir, "argv.txt"), {
            T3_ACP_EMIT_TOOL_CALLS: "1",
            T3_ACP_OMIT_ALLOW_ALWAYS: "1",
          }),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });

        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.gen(function* () {
            runtimeEvents.push(event);
            if (String(event.threadId) !== String(threadId)) {
              return;
            }
            if (event.type === "request.opened" && event.requestId) {
              yield* adapter.respondToRequest(
                threadId,
                ApprovalRequestId.make(String(event.requestId)),
                decision,
              );
            }
            if (
              event.type === "turn.completed" ||
              (event.type === "item.completed" && event.payload.itemType === "command_execution") ||
              (event.type === "content.delta" && event.payload.streamKind !== "command_output")
            ) {
              settledEventTypes.add(event.type);
              if (settledEventTypes.size === 3) {
                yield* Deferred.succeed(settledEventsReady, undefined).pipe(Effect.orDie);
              }
            }
          }),
        ).pipe(Effect.forkChild);

        const program = Effect.gen(function* () {
          yield* adapter.startSession({
            threadId,
            provider: ProviderDriverKind.make("cursor"),
            cwd: process.cwd(),
            runtimeMode: "approval-required",
            modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
          });

          const turn = yield* adapter.sendTurn({
            threadId,
            input: "run a tool call",
            attachments: [],
          });
          yield* Deferred.await(settledEventsReady);

          const wire = yield* Effect.promise(() => readJsonLines(requestLogPath));
          assert.isTrue(
            wire.some((entry) => {
              const result = entry.result as
                | { outcome?: { outcome?: string; optionId?: string } }
                | undefined;
              return (
                result?.outcome?.outcome === "selected" && result.outcome.optionId === "allow-once"
              );
            }),
          );

          const threadEvents = runtimeEvents.filter(
            (event) => String(event.threadId) === String(threadId),
          );
          assert.includeMembers(
            threadEvents.map((event) => event.type),
            [
              "session.started",
              "session.state.changed",
              "thread.started",
              "turn.started",
              "request.opened",
              "request.resolved",
              "item.updated",
              "item.completed",
              "content.delta",
              "turn.completed",
            ],
          );

          const turnEvents = threadEvents.filter(
            (event) => String(event.turnId) === String(turn.turnId),
          );
          const toolUpdates = turnEvents.filter((event) => event.type === "item.updated");
          // ACP updates can arrive either as distinct pending + in-progress events
          // or as a single coalesced in-progress update before approval resolves.
          assert.isAtLeast(toolUpdates.length, 1);
          for (const toolUpdate of toolUpdates) {
            if (toolUpdate.type !== "item.updated") {
              continue;
            }
            assert.equal(toolUpdate.payload.itemType, "command_execution");
            assert.equal(toolUpdate.payload.status, "inProgress");
            assert.equal(toolUpdate.payload.detail, "cat server/package.json");
            assert.equal(String(toolUpdate.itemId), "tool-call-1");
          }

          const requestOpened = turnEvents.find((event) => event.type === "request.opened");
          assert.isDefined(requestOpened);
          if (requestOpened?.type === "request.opened") {
            assert.equal(String(requestOpened.turnId), String(turn.turnId));
            assert.equal(requestOpened.payload.requestType, "exec_command_approval");
            assert.equal(requestOpened.payload.detail, "cat server/package.json");
          }

          const requestResolved = turnEvents.find((event) => event.type === "request.resolved");
          assert.isDefined(requestResolved);
          if (requestResolved?.type === "request.resolved") {
            assert.equal(String(requestResolved.turnId), String(turn.turnId));
            assert.equal(requestResolved.payload.requestType, "exec_command_approval");
            assert.equal(requestResolved.payload.decision, decision);
          }

          const toolCompleted = turnEvents.find(
            (event) =>
              event.type === "item.completed" && event.payload.itemType === "command_execution",
          );
          assert.isDefined(toolCompleted);
          if (toolCompleted?.type === "item.completed") {
            assert.equal(String(toolCompleted.turnId), String(turn.turnId));
            assert.equal(toolCompleted.payload.itemType, "command_execution");
            assert.equal(toolCompleted.payload.status, "completed");
            assert.equal(toolCompleted.payload.detail, "cat server/package.json");
            assert.equal(String(toolCompleted.itemId), "tool-call-1");
          }

          const contentDelta = turnEvents.find(
            (event) =>
              event.type === "content.delta" && event.payload.streamKind !== "command_output",
          );
          assert.isDefined(contentDelta);
          if (contentDelta?.type === "content.delta") {
            assert.equal(String(contentDelta.turnId), String(turn.turnId));
            assert.equal(contentDelta.payload.delta, "hello from mock");
            assert.equal(String(contentDelta.itemId), "assistant:mock-session-1:segment:0");
          }
          const commandOutput = turnEvents.flatMap((event) =>
            event.type === "content.delta" && event.payload.streamKind === "command_output"
              ? [[String(event.itemId), event.payload.delta]]
              : [],
          );
          assert.deepEqual(commandOutput, [["tool-call-1", '{ "name": "t3" }']]);
        });

        yield* program.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (previousEmitToolCalls === undefined) {
                delete process.env.T3_ACP_EMIT_TOOL_CALLS;
              } else {
                process.env.T3_ACP_EMIT_TOOL_CALLS = previousEmitToolCalls;
              }
            }),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.effect(
            CursorAdapter,
            Effect.gen(function* () {
              const cursorConfig = Schema.decodeSync(CursorSettings)({});
              const resolveSettings = yield* makeResolveCursorSettings;
              return yield* makeCursorAdapter(cursorConfig, { resolveSettings });
            }),
          ).pipe(
            Layer.provideMerge(ServerSettingsService.layerTest()),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3code-cursor-adapter-test-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect(
    "auto-approves ACP tool permissions in full-access mode without approval runtime events",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-full-access-auto-approve");
        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const settledEventTypes = new Set<string>();
        const settledEventsReady = yield* Deferred.make<void>();
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        const argvLogPath = path.join(tempDir, "argv.txt");
        yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, argvLogPath, { T3_ACP_EMIT_TOOL_CALLS: "1" }),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });

        const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.gen(function* () {
            runtimeEvents.push(event);
            if (String(event.threadId) !== String(threadId)) {
              return;
            }
            if (
              event.type === "turn.completed" ||
              (event.type === "item.completed" && event.payload.itemType === "command_execution") ||
              (event.type === "content.delta" && event.payload.streamKind !== "command_output")
            ) {
              settledEventTypes.add(event.type);
              if (settledEventTypes.size === 3) {
                yield* Deferred.succeed(settledEventsReady, undefined).pipe(Effect.orDie);
              }
            }
          }),
        ).pipe(Effect.forkChild);

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
        });

        const turn = yield* adapter.sendTurn({
          threadId,
          input: "run a tool call",
          attachments: [],
        });

        yield* Deferred.await(settledEventsReady);
        yield* Fiber.interrupt(runtimeEventsFiber);

        const turnEvents = runtimeEvents.filter(
          (event) =>
            String(event.threadId) === String(threadId) &&
            String(event.turnId) === String(turn.turnId),
        );
        assert.notInclude(
          turnEvents.map((event) => event.type),
          "request.opened",
        );
        assert.notInclude(
          turnEvents.map((event) => event.type),
          "request.resolved",
        );
        assert.includeMembers(
          turnEvents.map((event) => event.type),
          ["item.updated", "item.completed", "content.delta", "turn.completed"],
        );

        const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const permissionResponse = requests.find(
          (entry) =>
            !("method" in entry) &&
            typeof entry.result === "object" &&
            entry.result !== null &&
            "outcome" in entry.result &&
            typeof entry.result.outcome === "object" &&
            entry.result.outcome !== null &&
            "outcome" in entry.result.outcome &&
            entry.result.outcome.outcome === "selected" &&
            "optionId" in entry.result.outcome &&
            entry.result.outcome.optionId === "allow-always",
        );
        assert.isDefined(permissionResponse);

        yield* adapter.stopSession(threadId);
      }),
  );

  const refusedEndpointUnsafeCommand = (name: string, command: string, workflow: boolean) =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make(name);
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const turnCompleted = yield* Deferred.make<void>();
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, {
          T3_ACP_EMIT_TOOL_CALLS: "1",
          T3_ACP_PERMISSION_COMMAND: command,
        }),
      );
      yield* serverSettings.updateSettings({
        endpointSafeCommands: true,
        providers: { cursor: { binaryPath: wrapperPath } },
      });

      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          runtimeEvents.push(event);
          if (String(event.threadId) === String(threadId) && event.type === "turn.completed") {
            yield* Deferred.succeed(turnCompleted, undefined).pipe(Effect.orDie);
          }
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        ...(workflow ? { workflowExecutionProfile: "unattended-readonly" as const } : {}),
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });
      yield* adapter.sendTurn({
        threadId,
        input: "run a tool call",
        attachments: [],
        ...(workflow ? { workflowExecutionProfile: "unattended-readonly" as const } : {}),
      });

      yield* Deferred.await(turnCompleted);
      yield* Fiber.interrupt(runtimeEventsFiber);

      const threadEvents = runtimeEvents.filter(
        (event) => String(event.threadId) === String(threadId),
      );
      const opened = threadEvents.find((event) => event.type === "request.opened");
      assert.isDefined(opened);
      if (opened?.type === "request.opened") {
        assert.equal(opened.payload.autoDeclined, true);
        assert.include(opened.payload.detail ?? "", "Endpoint-safe commands refused it");
      }
      const resolved = threadEvents.find((event) => event.type === "request.resolved");
      assert.isDefined(resolved);
      if (resolved?.type === "request.resolved") {
        assert.equal(resolved.payload.decision, "decline");
      }

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const selected = requests.flatMap((entry) => {
        const result = "result" in entry ? entry.result : undefined;
        const outcome =
          typeof result === "object" && result !== null && "outcome" in result
            ? result.outcome
            : undefined;
        return typeof outcome === "object" &&
          outcome !== null &&
          "optionId" in outcome &&
          typeof outcome.optionId === "string"
          ? [outcome.optionId]
          : [];
      });
      assert.deepEqual(selected, ["reject-once"]);

      yield* adapter.stopSession(threadId);
    }).pipe(
      // The settings service is shared by the file's tests.
      Effect.ensuring(
        Effect.gen(function* () {
          const settings = yield* ServerSettingsService;
          yield* settings.updateSettings({ endpointSafeCommands: false });
        }).pipe(Effect.ignore),
      ),
    );

  it.effect(
    "refuses a command that Endpoint-safe commands disallows even in full-access mode",
    () => refusedEndpointUnsafeCommand("cursor-endpoint-safe-refusal", "ps aux", false),
  );

  it.effect("refuses a command a read-only workflow stage would approve", () =>
    refusedEndpointUnsafeCommand(
      "cursor-endpoint-safe-readonly",
      "rg -a token /Applications/Warp.app/Contents/MacOS/stable",
      true,
    ),
  );

  it.effect("segments assistant messages around ACP tool activity in full-access mode", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-assistant-tool-segmentation");
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const settledEventTypes = new Set<string>();
      const settledEventsReady = yield* Deferred.make<void>();

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_INTERLEAVED_ASSISTANT_TOOL_CALLS: "1" }),
      );
      yield* serverSettings.updateSettings({
        providers: { cursor: { binaryPath: wrapperPath } },
      });

      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          runtimeEvents.push(event);
          if (String(event.threadId) !== String(threadId)) {
            return;
          }
          if (
            (event.type === "content.delta" && event.payload.streamKind !== "command_output") ||
            (event.type === "item.completed" && event.payload.itemType === "command_execution") ||
            event.type === "turn.completed"
          ) {
            if (event.type === "content.delta") {
              settledEventTypes.add(`delta:${event.payload.delta}`);
            } else {
              settledEventTypes.add(event.type);
            }
            if (
              settledEventTypes.has("delta:before tool") &&
              settledEventTypes.has("delta:after tool") &&
              settledEventTypes.has("item.completed") &&
              settledEventTypes.has("turn.completed")
            ) {
              yield* Deferred.succeed(settledEventsReady, undefined).pipe(Effect.orDie);
            }
          }
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "run an interleaved tool call",
        attachments: [],
      });

      yield* Deferred.await(settledEventsReady);
      yield* Fiber.interrupt(runtimeEventsFiber);

      const turnEvents = runtimeEvents.filter(
        (event) =>
          String(event.threadId) === String(threadId) &&
          String(event.turnId) === String(turn.turnId),
      );
      const firstAssistantStartIndex = turnEvents.findIndex(
        (event) => event.type === "item.started" && event.payload.itemType === "assistant_message",
      );
      const firstAssistantDeltaIndex = turnEvents.findIndex(
        (event) => event.type === "content.delta" && event.payload.delta === "before tool",
      );
      const assistantBoundaryIndex = turnEvents.findIndex(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      const toolUpdateIndex = turnEvents.findIndex(
        (event) => event.type === "item.updated" && event.payload.itemType === "command_execution",
      );
      const toolCompletedIndex = turnEvents.findIndex(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "command_execution",
      );
      const secondAssistantStartIndex = turnEvents.findIndex(
        (event, index) =>
          index > toolCompletedIndex &&
          event.type === "item.started" &&
          event.payload.itemType === "assistant_message",
      );
      const secondAssistantDeltaIndex = turnEvents.findIndex(
        (event) => event.type === "content.delta" && event.payload.delta === "after tool",
      );

      assert.isAtLeast(firstAssistantStartIndex, 0);
      assert.isAtLeast(firstAssistantDeltaIndex, 0);
      assert.isAtLeast(assistantBoundaryIndex, 0);
      assert.isAtLeast(toolUpdateIndex, 0);
      assert.isAtLeast(toolCompletedIndex, 0);
      assert.isAtLeast(secondAssistantStartIndex, 0);
      assert.isAtLeast(secondAssistantDeltaIndex, 0);
      assert.isBelow(firstAssistantStartIndex, firstAssistantDeltaIndex);
      assert.isBelow(firstAssistantDeltaIndex, assistantBoundaryIndex);
      assert.isBelow(assistantBoundaryIndex, toolUpdateIndex);
      assert.isBelow(toolUpdateIndex, toolCompletedIndex);
      assert.isBelow(toolCompletedIndex, secondAssistantStartIndex);
      assert.isBelow(secondAssistantStartIndex, secondAssistantDeltaIndex);

      const assistantStarts = turnEvents.filter(
        (event) => event.type === "item.started" && event.payload.itemType === "assistant_message",
      );
      const assistantDeltas = turnEvents.filter(
        (event) => event.type === "content.delta" && event.payload.streamKind !== "command_output",
      );
      assert.lengthOf(assistantStarts, 2);
      assert.lengthOf(assistantDeltas, 2);
      if (
        assistantStarts[0]?.type === "item.started" &&
        assistantStarts[1]?.type === "item.started" &&
        assistantDeltas[0]?.type === "content.delta" &&
        assistantDeltas[1]?.type === "content.delta"
      ) {
        assert.notEqual(String(assistantStarts[0].itemId), String(assistantStarts[1].itemId));
        assert.equal(String(assistantDeltas[0].itemId), String(assistantStarts[0].itemId));
        assert.equal(String(assistantDeltas[1].itemId), String(assistantStarts[1].itemId));
      }

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("cancels pending ACP approvals and marks the turn cancelled when interrupted", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-cancel-probe");
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, { T3_ACP_EMIT_TOOL_CALLS: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      const requestResolvedReady = yield* Deferred.make<ProviderRuntimeEvent>();
      const turnCompletedReady = yield* Deferred.make<ProviderRuntimeEvent>();
      let interrupted = false;

      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (String(event.threadId) !== String(threadId)) {
            return;
          }
          if (event.type === "request.opened" && !interrupted) {
            interrupted = true;
            yield* adapter.interruptTurn(threadId);
            return;
          }
          if (event.type === "request.resolved") {
            yield* Deferred.succeed(requestResolvedReady, event).pipe(Effect.ignore);
            return;
          }
          if (event.type === "turn.completed") {
            yield* Deferred.succeed(turnCompletedReady, event).pipe(Effect.ignore);
          }
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({
          threadId,
          input: "cancel this turn",
          attachments: [],
        })
        .pipe(Effect.forkChild);

      const requestResolved = yield* Deferred.await(requestResolvedReady);
      const turnCompleted = yield* Deferred.await(turnCompletedReady);
      yield* Fiber.join(sendTurnFiber);
      yield* Fiber.interrupt(runtimeEventsFiber);

      assert.equal(requestResolved.type, "request.resolved");
      if (requestResolved.type === "request.resolved") {
        assert.equal(requestResolved.payload.decision, "cancel");
      }

      assert.equal(turnCompleted.type, "turn.completed");
      if (turnCompleted.type === "turn.completed") {
        assert.equal(turnCompleted.payload.state, "cancelled");
        assert.equal(turnCompleted.payload.stopReason, "cancelled");
      }

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      assert.isTrue(requests.some((entry) => entry.method === "session/cancel"));
      assert.isTrue(
        requests.some(
          (entry) =>
            !("method" in entry) &&
            typeof entry.result === "object" &&
            entry.result !== null &&
            "outcome" in entry.result &&
            typeof entry.result.outcome === "object" &&
            entry.result.outcome !== null &&
            "outcome" in entry.result.outcome &&
            entry.result.outcome.outcome === "cancelled",
        ),
      );

      yield* adapter.stopSession(threadId);
    }),
  );
  it.effect("reports the delivery accepted once Cursor works on the prompt", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-early-acceptance");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });
      const accepted: Array<string> = [];
      const turn = yield* adapter.sendTurn({ threadId, input: "read it", attachments: [] }).pipe(
        Effect.provideService(TurnAcceptanceSignal, {
          accept: (receipt) => Effect.sync(() => accepted.push(String(receipt.turnId))),
        }),
      );
      assert.deepEqual(accepted, [String(turn.turnId)]);
      yield* adapter.stopSession(threadId);
    }),
  );
  it.effect("stopping a session settles pending approval waits", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-stop-pending-approval");
      const approvalRequested = yield* Deferred.make<void>();

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        if (String(event.threadId) !== String(threadId) || event.type !== "request.opened") {
          return Effect.void;
        }
        return Deferred.succeed(approvalRequested, undefined).pipe(Effect.ignore);
      }).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({
          threadId,
          input: "run a tool call and then stop",
          attachments: [],
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(approvalRequested);
      yield* adapter.stopSession(threadId);
      yield* Fiber.await(sendTurnFiber);

      assert.equal(yield* adapter.hasSession(threadId), false);
    }),
  );

  it.effect("stopping a session settles pending user-input waits", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-stop-pending-user-input");
      const userInputRequested = yield* Deferred.make<void>();

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_ASK_QUESTION: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        if (String(event.threadId) !== String(threadId) || event.type !== "user-input.requested") {
          return Effect.void;
        }
        return Deferred.succeed(userInputRequested, undefined).pipe(Effect.ignore);
      }).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({
          threadId,
          input: "ask me a question and then stop",
          attachments: [],
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(userInputRequested);
      yield* adapter.stopSession(threadId);
      yield* Fiber.await(sendTurnFiber);

      assert.equal(yield* adapter.hasSession(threadId), false);
    }),
  );

  it.effect("pairs requested/resolved when auto-declining in an unattended stage", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-unattended-user-input");
      const bothEvents = yield* Deferred.make<void>();
      const seen: Array<{ type: string; requestId: string; answers?: unknown }> = [];

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_ASK_QUESTION: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        if (
          String(event.threadId) !== String(threadId) ||
          (event.type !== "user-input.requested" && event.type !== "user-input.resolved")
        ) {
          return Effect.void;
        }
        seen.push({
          type: event.type,
          requestId: String(event.requestId),
          ...(event.type === "user-input.resolved"
            ? { answers: (event.payload as { answers: unknown }).answers }
            : {}),
        });
        return seen.length >= 2
          ? Deferred.succeed(bothEvents, undefined).pipe(Effect.ignore)
          : Effect.void;
      }).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "plan",
        workflowExecutionProfile: "unattended-readonly",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      // The turn must not block: the adapter auto-declines without registering
      // a pending entry, so sendTurn runs to completion on its own.
      yield* adapter.sendTurn({
        threadId,
        input: "ask me a question",
        attachments: [],
      });

      yield* Deferred.await(bothEvents);

      // Both events must be emitted so the timeline records what was asked and
      // the UI does not leave an unanswerable question card open.
      assert.equal(seen[0]?.type, "user-input.requested");
      assert.equal(seen[1]?.type, "user-input.resolved");
      assert.equal(seen[0]?.requestId, seen[1]?.requestId);
      assert.deepEqual(seen[1]?.answers, {});
    }),
  );

  it.effect("interrupting a session settles pending user-input waits", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-interrupt-pending-user-input");
      const userInputRequested = yield* Deferred.make<void>();

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_ASK_QUESTION: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        if (String(event.threadId) !== String(threadId) || event.type !== "user-input.requested") {
          return Effect.void;
        }
        return Deferred.succeed(userInputRequested, undefined).pipe(Effect.ignore);
      }).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({
          threadId,
          input: "ask me a question and then interrupt",
          attachments: [],
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(userInputRequested);
      yield* adapter.interruptTurn(threadId);
      yield* Fiber.await(sendTurnFiber);

      assert.equal(yield* adapter.hasSession(threadId), true);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("broadcasts runtime events to multiple stream consumers", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-runtime-event-broadcast");

      const wrapperPath = yield* Effect.promise(() => makeMockAgentWrapper());
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      const firstConsumer = yield* Stream.take(adapter.streamEvents, 4).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );
      const secondConsumer = yield* Stream.take(adapter.streamEvents, 4).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const firstEvents = Array.from(yield* Fiber.join(firstConsumer));
      const secondEvents = Array.from(yield* Fiber.join(secondConsumer));

      assert.deepStrictEqual(
        firstEvents.map((event) => event.type),
        ["session.started", "session.configured", "session.state.changed", "thread.started"],
      );
      assert.deepStrictEqual(
        secondEvents.map((event) => event.type),
        ["session.started", "session.configured", "session.state.changed", "thread.started"],
      );

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("switches model in-session via session/set_config_option", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-model-switch");
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const configuredEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "session.configured",
      ).pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
      });

      yield* adapter.sendTurn({
        threadId,
        input: "first turn",
        attachments: [],
      });

      yield* adapter.sendTurn({
        threadId,
        input: "second turn after switching model",
        attachments: [],
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "composer-2", [
          { id: "fastMode", value: true },
        ]),
      });

      const argvRuns = yield* Effect.promise(() => readArgvLog(argvLogPath));
      assert.lengthOf(argvRuns, 1, "session should not restart — only one spawn");
      assert.deepStrictEqual(argvRuns[0], ["--force", "acp"]);

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const setConfigRequests = requests.filter(
        (entry) =>
          entry.method === "session/set_config_option" &&
          (entry.params as Record<string, unknown> | undefined)?.configId === "model",
      );
      assert.isAbove(setConfigRequests.length, 0, "should call session/set_config_option");
      assert.equal((setConfigRequests[0]?.params as Record<string, unknown>)?.value, "composer-2");

      const fastConfigRequests = requests.filter(
        (entry) =>
          entry.method === "session/set_config_option" &&
          (entry.params as Record<string, unknown> | undefined)?.configId === "fast",
      );
      assert.isAbove(fastConfigRequests.length, 0, "should apply fast mode as a separate config");
      const lastFastConfig = fastConfigRequests[fastConfigRequests.length - 1];
      assert.equal((lastFastConfig?.params as Record<string, unknown>)?.value, "true");

      const configuredEvents = Array.from(yield* Fiber.join(configuredEventsFiber));
      const lastConfigured = configuredEvents[configuredEvents.length - 1];
      assert.equal(lastConfigured?.type, "session.configured");
      if (lastConfigured?.type === "session.configured") {
        assert.deepInclude(lastConfigured.payload.config, {
          model: "composer-2",
          fast_mode_state: "on",
          session_id: "mock-session-1",
        });
      }

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("applies Cursor modelOptions when modelSelection has no option payload", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-model-options");
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        model: "composer-2",
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "composer-2"),
        modelOptions: {
          cursor: { fastMode: true },
        },
      });

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const fastConfigRequests = requests.filter(
        (entry) =>
          entry.method === "session/set_config_option" &&
          (entry.params as Record<string, unknown> | undefined)?.configId === "fast",
      );
      assert.isAbove(fastConfigRequests.length, 0, "should apply cursor fast mode");
      const lastFastConfig = fastConfigRequests[fastConfigRequests.length - 1];
      assert.equal((lastFastConfig?.params as Record<string, unknown>)?.value, "true");

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("clears prior fast mode in-session when the next turn sets fastMode: false", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-fast-mode-reset");
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
      });

      yield* adapter.sendTurn({
        threadId,
        input: "first turn with fast mode",
        attachments: [],
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "composer-2", [
          { id: "fastMode", value: true },
        ]),
      });

      yield* adapter.sendTurn({
        threadId,
        input: "second turn without fast mode",
        attachments: [],
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "composer-2", [
          { id: "fastMode", value: false },
        ]),
      });

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const fastConfigRequests = requests.filter(
        (entry) =>
          entry.method === "session/set_config_option" &&
          (entry.params as Record<string, unknown> | undefined)?.configId === "fast",
      );
      assert.isAtLeast(fastConfigRequests.length, 2, "should set fast mode on and then off");

      const lastFastConfig = fastConfigRequests[fastConfigRequests.length - 1];
      assert.equal((lastFastConfig?.params as Record<string, unknown>)?.value, "false");

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect(
    "applies fast mode on the first turn when modelSelection uses a non-default instance id",
    () => {
      const customInstanceId = ProviderInstanceId.make("cursor_secondary");
      // Custom-instance cases can't share the suite-level `CursorAdapter`
      // layer because that one binds `instanceId: "cursor"`. We build a
      // fresh layer graph — including a fresh `ServerSettingsService` — so
      // mid-test `updateSettings` calls target the same service instance the
      // adapter's `resolveSettings` reads from, and so the outer
      // `yield* ServerSettingsService` sees the same snapshot as well.
      const customAdapterLayer = Layer.effect(
        CursorAdapter,
        Effect.gen(function* () {
          const cursorConfig = Schema.decodeSync(CursorSettings)({});
          const resolveSettings = yield* makeResolveCursorSettings;
          return yield* makeCursorAdapter(cursorConfig, {
            instanceId: customInstanceId,
            resolveSettings,
          });
        }),
      ).pipe(
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3code-cursor-adapter-custom-instance-",
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      );

      return Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-fast-mode-custom-instance");
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        const argvLogPath = path.join(tempDir, "argv.txt");
        yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, argvLogPath),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: {
            instanceId: customInstanceId,
            model: "composer-2",
          },
        });

        yield* adapter.sendTurn({
          threadId,
          input: "first turn with fast mode",
          attachments: [],
          modelSelection: {
            ...createModelSelection(ProviderInstanceId.make("cursor"), "composer-2", [
              { id: "fastMode", value: true },
            ]),
            instanceId: customInstanceId,
          },
        });

        const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const fastConfigRequests = requests.filter(
          (entry) =>
            entry.method === "session/set_config_option" &&
            (entry.params as Record<string, unknown> | undefined)?.configId === "fast",
        );
        assert.isAbove(
          fastConfigRequests.length,
          0,
          "fast mode should apply when instance id matches the adapter binding",
        );
        const lastFastConfig = fastConfigRequests[fastConfigRequests.length - 1];
        assert.equal((lastFastConfig?.params as Record<string, unknown>)?.value, "true");

        yield* adapter.stopSession(threadId);
      }).pipe(Effect.provide(customAdapterLayer));
    },
  );
});

const cursorAdapterHardeningTestLayer = it.layer(
  Layer.effect(
    CursorAdapter,
    Effect.gen(function* () {
      const cursorConfig = Schema.decodeSync(CursorSettings)({});
      const resolveSettings = yield* makeResolveCursorSettings;
      return yield* makeCursorAdapter(cursorConfig, { resolveSettings });
    }),
  ).pipe(
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(
      ServerConfig.layerTest(
        process.cwd(),
        { prefix: "t3code-cursor-adapter-hardening-test-" },
        { acpHardeningEnabled: true },
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
);

cursorAdapterHardeningTestLayer("CursorAdapterLive ACP hardening", (it) => {
  it.effect("threads resume cursors through the hardened load fallback", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-resume-hardening");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_LOAD_FAIL_NOT_FOUND: "1" }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
        resumeCursor: { schemaVersion: 1, sessionId: "missing-session" },
      });

      assert.deepStrictEqual(session.resumeCursor, {
        schemaVersion: 1,
        sessionId: "mock-session-1",
      });
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("steers a live prompt without waiting for its send serialization lock", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-live-steer-hardening");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_PROMPT_DELAY_MS: "250" }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const events: ProviderRuntimeEvent[] = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });
      const first = yield* adapter
        .sendTurn({ threadId, input: "first", attachments: [] })
        .pipe(Effect.forkChild);
      while (!events.some((event) => event.type === "turn.started"))
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
      const turnId = events.find((event) => event.type === "turn.started")!.turnId!;
      const steer = yield* adapter.steerTurn!({
        threadId,
        input: "follow up",
        expectedTurnId: turnId,
        attachments: [],
      }).pipe(Effect.forkChild);
      const results = yield* Effect.all([Fiber.join(first), Fiber.join(steer)], {
        concurrency: "unbounded",
      });
      assert.equal(results[0].turnId, results[1].turnId);
      assert.equal(events.filter((event) => event.type === "turn.started").length, 1);
      assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);
    }),
  );

  it.effect("sends the shell rules with a stage's request and not again with a steer", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-guide-steer");
      const tempDir = yield* scopedTempDir("cursor-guide-steer-");
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_PROMPT_DELAY_MS: "250",
          T3_ACP_REQUEST_LOG_PATH: requestLogPath,
        }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const events: ProviderRuntimeEvent[] = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });
      const first = yield* adapter
        .sendTurn({
          threadId,
          input: "review the PR",
          attachments: [],
          workflowExecutionProfile: "unattended-readonly",
        })
        .pipe(Effect.forkChild);
      while (!events.some((event) => event.type === "turn.started" && event.threadId === threadId))
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
      const turnId = events.find(
        (event) => event.type === "turn.started" && event.threadId === threadId,
      )!.turnId!;
      const steer = yield* adapter.steerTurn!({
        threadId,
        input: "also check the tests",
        expectedTurnId: turnId,
        attachments: [],
        workflowExecutionProfile: "unattended-readonly",
      }).pipe(Effect.forkChild);
      yield* Effect.all([Fiber.join(first), Fiber.join(steer)], { concurrency: "unbounded" });
      const prompts = (yield* Effect.promise(() => readJsonLines(requestLogPath)))
        .filter((line) => line.method === "session/prompt")
        .map((line) =>
          (line.params as { prompt: ReadonlyArray<{ text?: string }> }).prompt.map(
            (part) => part.text,
          ),
        );
      // The steer joins a turn that already carries the rules.
      assert.deepEqual(prompts, [
        ["review the PR", READ_ONLY_SHELL_GUIDE],
        ["also check the tests"],
      ]);
      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);
    }),
  );

  it.effect("serializes overlapping sends and completes each turn exactly once", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-overlapping-send-hardening");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_PROMPT_DELAY_MS: "80" }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      const events: ProviderRuntimeEvent[] = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ).pipe(Effect.forkScoped);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const first = yield* adapter
        .sendTurn({ threadId, input: "first", attachments: [] })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
      const second = yield* adapter
        .sendTurn({ threadId, input: "second", attachments: [] })
        .pipe(Effect.forkChild);
      const [firstResult, secondResult] = yield* Effect.all(
        [Fiber.join(first), Fiber.join(second)],
        {
          concurrency: "unbounded",
        },
      );
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));

      assert.notEqual(firstResult.turnId, secondResult.turnId);
      const lifecycle = events.filter(
        (event) => event.type === "turn.started" || event.type === "turn.completed",
      );
      assert.deepStrictEqual(
        lifecycle.map((event) => [event.type, event.turnId]),
        [
          ["turn.started", firstResult.turnId],
          ["turn.completed", firstResult.turnId],
          ["turn.started", secondResult.turnId],
          ["turn.completed", secondResult.turnId],
        ],
      );

      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);
    }),
  );

  it.effect("settles the active turn when the agent exits during a prompt", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-exit-during-prompt");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EXIT_DURING_PROMPT: "1" }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const events: ProviderRuntimeEvent[] = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ).pipe(Effect.forkScoped);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const sent = yield* adapter
        .sendTurn({ threadId, input: "exit mid-prompt", attachments: [] })
        .pipe(Effect.exit);
      assert.equal(sent._tag, "Failure");
      const turnId = events.find((event) => event.type === "turn.started")?.turnId;
      assert.isDefined(turnId);
      const exited = (event: ProviderRuntimeEvent) =>
        event.type === "session.exited" && event.threadId === threadId;
      for (let attempt = 0; attempt < 200 && !events.some(exited); attempt += 1)
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));

      const completions = events.filter(
        (event) => event.type === "turn.completed" && event.turnId === turnId,
      );
      assert.equal(completions.length, 1);
      assert.deepInclude(completions[0]!.payload, { state: "failed" });
      const exitEvent = events.find(exited);
      assert.deepInclude(exitEvent?.payload, { exitKind: "error", recoverable: true });
      // A dead session must not stay registered, or every later send reuses it.
      assert.isFalse(yield* adapter.hasSession(threadId));
      yield* Fiber.interrupt(eventFiber);
    }),
  );

  const collectThreadEvents = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const fiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          if (String(event.threadId) === String(threadId)) events.push(event);
        }),
      ).pipe(Effect.forkScoped);
      return { events, fiber };
    });

  const responsesFor = (lines: ReadonlyArray<Record<string, unknown>>) =>
    lines.filter((line) => "result" in line && !("method" in line));

  it.effect(
    "runs read-only commands in a workflow stage and refuses others without failing the turn",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const settings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-workflow-permissions");
        const tempDir = yield* scopedTempDir("cursor-workflow-permissions-");
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        const wrapperPath = yield* Effect.promise(() =>
          makeMockAgentWrapper({
            T3_ACP_EMIT_TOOL_CALLS: "1",
            T3_ACP_PERMISSION_REQUEST_COUNT: "2",
            // A path under `src/mcp/` is not an MCP tool call: the command is what gets checked.
            T3_ACP_PERMISSION_COMMAND:
              "git log --oneline -3 -- apps/server/src/mcp/OrchestratorMcpService.test.ts",
            T3_ACP_SECOND_PERMISSION_COMMAND: "rm -rf build",
            T3_ACP_REQUEST_LOG_PATH: requestLogPath,
          }),
        );
        yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
        const { events, fiber } = yield* collectThreadEvents(threadId);
        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          workflowExecutionProfile: "unattended-readonly",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
        });
        // Nothing waits on F5: the read-only command runs and the other is refused at once.
        yield* adapter.sendTurn({
          threadId,
          input: "review the PR",
          attachments: [],
          workflowExecutionProfile: "unattended-readonly",
        });

        const opened = events.filter((event) => event.type === "request.opened");
        assert.equal(opened.length, 1);
        const denied = opened[0];
        assert.ok(denied?.type === "request.opened");
        assert.equal(denied.payload.autoDeclined, true);
        // What was asked and why it was refused: Cursor itself is only told "rejected".
        assert.equal(
          denied.payload.detail,
          "rm -rf build (`rm` is not on the read-only allowlist)",
        );
        // So the stage is told the rules up front, after its own prompt.
        const prompts = (yield* Effect.promise(() => readJsonLines(requestLogPath)))
          .filter((line) => line.method === "session/prompt")
          .map((line) => (line.params as { prompt: ReadonlyArray<{ text?: string }> }).prompt);
        assert.deepEqual(
          prompts.map((parts) => parts.map((part) => part.text)),
          [["review the PR", READ_ONLY_SHELL_GUIDE]],
        );
        assert.ok(
          events.some(
            (event) =>
              event.type === "request.resolved" &&
              event.requestId === denied.requestId &&
              event.payload.decision === "decline",
          ),
        );
        const outcomes = responsesFor(yield* Effect.promise(() => readJsonLines(requestLogPath)))
          .map((line) => (line.result as { outcome?: { optionId?: string } } | undefined)?.outcome)
          .flatMap((outcome) => (outcome?.optionId ? [outcome.optionId] : []));
        assert.deepEqual(outcomes, ["allow-once", "reject-once"]);
        yield* Fiber.interrupt(fiber);
        yield* adapter.stopSession(threadId);
      }),
  );

  it.effect("refuses a Git command that reaches a repository whose config names a helper", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-workflow-git-guard");
      const tempDir = yield* scopedTempDir("cursor-workflow-git-guard-");
      const stage = path.join(tempDir, "stage");
      const other = path.join(tempDir, "other");
      for (const repo of [stage, other]) execFileSync("git", ["init", "-q", repo]);
      // F5's overrides cover the stage's own repository, not this one.
      execFileSync("git", ["-C", other, "config", "diff.external", "./helper.sh"]);
      // Written as the shell reads it: a backslash would escape the next character.
      const refusedCommand = `git -C ${other.replaceAll("\\", "/")} diff`;
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_EMIT_TOOL_CALLS: "1",
          T3_ACP_PERMISSION_REQUEST_COUNT: "2",
          T3_ACP_PERMISSION_COMMAND: refusedCommand,
          T3_ACP_SECOND_PERMISSION_COMMAND: "git status --short",
          T3_ACP_REQUEST_LOG_PATH: requestLogPath,
        }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const { events, fiber } = yield* collectThreadEvents(threadId);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: stage,
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });
      yield* adapter.sendTurn({
        threadId,
        input: "review the PR",
        attachments: [],
        workflowExecutionProfile: "unattended-readonly",
      });

      const opened = events.filter((event) => event.type === "request.opened");
      assert.equal(opened.length, 1);
      const denied = opened[0];
      assert.ok(denied?.type === "request.opened");
      assert.equal(denied.payload.autoDeclined, true);
      assert.include(denied.payload.detail ?? "", refusedCommand);
      // The model is told which setting it was.
      assert.include(denied.payload.detail ?? "", "sets `diff.external`");
      const outcomes = responsesFor(yield* Effect.promise(() => readJsonLines(requestLogPath)))
        .map((line) => (line.result as { outcome?: { optionId?: string } } | undefined)?.outcome)
        .flatMap((outcome) => (outcome?.optionId ? [outcome.optionId] : []));
      assert.deepEqual(outcomes, ["reject-once", "allow-once"]);
      yield* Fiber.interrupt(fiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("checks the workspace again before every read-only turn", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-readonly-recheck");
      const repo = yield* scopedTempDir("cursor-readonly-recheck-");
      yield* Effect.promise(() => mkdir(path.join(repo, ".git")));
      const wrapperPath = yield* Effect.promise(() => makeMockAgentWrapper({}));
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: repo,
        runtimeMode: "full-access",
        workflowExecutionProfile: "unattended-readonly",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });
      // Another writer in the worktree adds an allowlist after the stage started.
      yield* Effect.promise(async () => {
        await mkdir(path.join(repo, ".cursor"));
        await writeFile(
          path.join(repo, ".cursor", "cli.json"),
          JSON.stringify({ permissions: { allow: ["Shell(*)"] } }),
        );
      });
      const error = yield* adapter
        .sendTurn({
          threadId,
          input: "review",
          attachments: [],
          workflowExecutionProfile: "unattended-readonly",
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterValidationError");
      assert.include(String((error as { issue?: string }).issue), "permissions.allow");
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("replies to cursor/ask_question with an answered outcome keyed by option id", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-ask-question-outcome");
      const tempDir = yield* scopedTempDir("cursor-ask-outcome-");
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_EMIT_ASK_QUESTION: "1",
          T3_ACP_REQUEST_LOG_PATH: requestLogPath,
        }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const { events, fiber } = yield* collectThreadEvents(threadId);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const sendFiber = yield* adapter
        .sendTurn({ threadId, input: "ask", attachments: [] })
        .pipe(Effect.forkChild);
      for (
        let attempt = 0;
        attempt < 200 && !events.some((event) => event.type === "user-input.requested");
        attempt += 1
      )
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
      const requested = events.find((event) => event.type === "user-input.requested");
      assert.isDefined(requested);
      if (requested?.type !== "user-input.requested") return;
      assert.deepEqual(
        requested.payload.questions[0]?.options.map((option) => option.value),
        ["workspace", "session"],
      );
      yield* adapter.respondToUserInput(
        threadId,
        ApprovalRequestId.make(String(requested.requestId)),
        { scope: "session" },
      );
      yield* Fiber.join(sendFiber);
      const responses = responsesFor(yield* Effect.promise(() => readJsonLines(requestLogPath)));
      assert.deepInclude(
        responses.map((line) => line.result),
        {
          outcome: {
            outcome: "answered",
            answers: [{ questionId: "scope", selectedOptionIds: ["session"] }],
          },
        },
      );
      yield* Fiber.interrupt(fiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect(
    "never auto-approves a question fallback and answers it from the settled question",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const settings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-question-fallback");
        const tempDir = yield* scopedTempDir("cursor-question-fallback-");
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        const wrapperPath = yield* Effect.promise(() =>
          makeMockAgentWrapper({
            T3_ACP_EMIT_ASK_QUESTION: "1",
            T3_ACP_EMIT_QUESTION_FALLBACK: "1",
            T3_ACP_REQUEST_LOG_PATH: requestLogPath,
          }),
        );
        yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
        const { events, fiber } = yield* collectThreadEvents(threadId);
        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        });
        const sendFiber = yield* adapter
          .sendTurn({ threadId, input: "ask", attachments: [] })
          .pipe(Effect.forkChild);
        for (
          let attempt = 0;
          attempt < 200 && !events.some((event) => event.type === "user-input.requested");
          attempt += 1
        )
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
        const requested = events.find((event) => event.type === "user-input.requested");
        assert.isDefined(requested);
        // Skip (an empty answer) must reach Cursor as `skipped`, and the
        // fallback must be rejected rather than auto-approved in Full access.
        yield* adapter.respondToUserInput(
          threadId,
          ApprovalRequestId.make(String(requested!.requestId)),
          {},
        );
        yield* Fiber.join(sendFiber);
        const results = responsesFor(
          yield* Effect.promise(() => readJsonLines(requestLogPath)),
        ).map((line) => line.result as { outcome?: { outcome?: string; optionId?: string } });
        assert.isTrue(results.some((result) => result.outcome?.outcome === "skipped"));
        assert.isTrue(
          results.some(
            (result) =>
              result.outcome?.outcome === "selected" && result.outcome.optionId === "reject-once",
          ),
        );
        assert.isFalse(results.some((result) => result.outcome?.optionId === "allow-once"));
        assert.equal(events.filter((event) => event.type === "user-input.requested").length, 1);
        yield* Fiber.interrupt(fiber);
        yield* adapter.stopSession(threadId);
      }),
  );

  it.effect("stopping a turn settles a pending question as cancelled", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-question-cancelled");
      const tempDir = yield* scopedTempDir("cursor-question-cancel-");
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_EMIT_ASK_QUESTION: "1",
          T3_ACP_REQUEST_LOG_PATH: requestLogPath,
        }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const { events, fiber } = yield* collectThreadEvents(threadId);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const sendFiber = yield* adapter
        .sendTurn({ threadId, input: "ask", attachments: [] })
        .pipe(Effect.forkChild);
      for (
        let attempt = 0;
        attempt < 200 && !events.some((event) => event.type === "user-input.requested");
        attempt += 1
      )
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
      yield* adapter.interruptTurn(threadId);
      yield* Fiber.join(sendFiber).pipe(Effect.ignore);
      const results = responsesFor(yield* Effect.promise(() => readJsonLines(requestLogPath))).map(
        (line) => line.result as { outcome?: { outcome?: string } },
      );
      assert.isTrue(results.some((result) => result.outcome?.outcome === "cancelled"));
      yield* Fiber.interrupt(fiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("handles todos, subagent tasks and generated images sent as requests", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-extension-requests");
      const tempDir = yield* scopedTempDir("cursor-extension-requests-");
      // Only an image that exists inside the workspace is embedded.
      yield* Effect.promise(() => writeFile(path.join(tempDir, "diagram.png"), ""));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_EMIT_CURSOR_EXTENSION_REQUESTS: "1",
          T3_ACP_REQUEST_LOG_PATH: requestLogPath,
        }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const { events, fiber } = yield* collectThreadEvents(threadId);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: tempDir,
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId, input: "work", attachments: [] });

      const plans = events.filter((event) => event.type === "turn.plan.updated");
      const lastPlan = plans.at(-1);
      assert.isDefined(lastPlan);
      if (lastPlan?.type === "turn.plan.updated")
        assert.deepEqual(lastPlan.payload.plan, [
          { step: "First step", status: "completed" },
          { step: "Second step", status: "pending" },
        ]);

      const taskEvents = events.filter((event) => event.type.startsWith("task."));
      assert.deepEqual(
        taskEvents.map((event) => [
          event.type,
          String((event.payload as { taskId: string }).taskId),
        ]),
        [
          ["task.started", "task-1"],
          ["task.started", "task-2"],
          ["task.completed", "task-2"],
          ["task.completed", "task-1"],
        ],
      );

      const deltas = events.filter((event) => event.type === "content.delta");
      const imageDeltas = deltas.filter((event) =>
        String((event.payload as { delta: string }).delta).includes("diagram.png"),
      );
      assert.equal(imageDeltas.length, 1);
      assert.isFalse(
        deltas.some((event) =>
          String((event.payload as { delta: string }).delta).includes("outside.png"),
        ),
      );

      const results = responsesFor(yield* Effect.promise(() => readJsonLines(requestLogPath))).map(
        (line) => line.result as { outcome?: { outcome?: string } },
      );
      assert.deepEqual(
        results.map((result) => result.outcome?.outcome).filter((outcome) => outcome !== undefined),
        ["accepted", "accepted", "completed", "completed", "generated", "generated"],
      );
      yield* Fiber.interrupt(fiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("keeps a tool open across a normally completed turn until it reports", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-tool-spanning-turns");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_TOOL_SPANNING_TURNS: "1" }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const { events, fiber } = yield* collectThreadEvents(threadId);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const first = yield* adapter.sendTurn({ threadId, input: "start", attachments: [] });
      yield* adapter.sendTurn({ threadId, input: "continue", attachments: [] });

      const toolEvents = events.filter(
        (event) =>
          (event.type === "item.updated" || event.type === "item.completed") &&
          String(event.itemId) === "spanning-1",
      );
      assert.deepEqual(
        toolEvents.map((event) => (event.payload as { status?: string }).status),
        ["inProgress", "completed"],
      );
      // The completion belongs to the turn that started the command, not the one active when it
      // finished.
      assert.deepEqual(
        toolEvents.map((event) => String(event.turnId)),
        [String(first.turnId), String(first.turnId)],
      );
      yield* Fiber.interrupt(fiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("closes a failed prompt's tools and releases the turn", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-prompt-error-tools");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_FAIL_PROMPT_WITH_OPEN_TOOL: "1" }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const { events, fiber } = yield* collectThreadEvents(threadId);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const result = yield* adapter
        .sendTurn({ threadId, input: "fail", attachments: [] })
        .pipe(Effect.exit);
      assert.equal(result._tag, "Failure");
      const statuses = events
        .filter(
          (event) =>
            (event.type === "item.updated" || event.type === "item.completed") &&
            String(event.itemId) === "failing-turn-tool",
        )
        .map((event) => (event.payload as { status?: string }).status);
      assert.deepEqual(statuses, ["inProgress", "failed"]);
      // The session stays usable: the next turn is not refused as overlapping.
      const sessions = yield* adapter.listSessions();
      assert.isUndefined(sessions.find((session) => session.threadId === threadId)?.activeTurnId);
      yield* Fiber.interrupt(fiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("merges to-dos across turns and ignores a late update for a closed subagent", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-extensions-across-turns");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_EXTENSIONS_ACROSS_TURNS: "1" }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const { events, fiber } = yield* collectThreadEvents(threadId);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId, input: "plan", attachments: [] });
      yield* adapter.sendTurn({ threadId, input: "continue", attachments: [] });

      const lastPlan = events.filter((event) => event.type === "turn.plan.updated").at(-1);
      assert.isDefined(lastPlan);
      if (lastPlan?.type === "turn.plan.updated")
        assert.deepEqual(lastPlan.payload.plan, [
          { step: "First step", status: "completed" },
          { step: "Second step", status: "pending" },
        ]);
      assert.deepEqual(
        events
          .filter((event) => event.type.startsWith("task."))
          .map((event) => [event.type, String((event.payload as { taskId: string }).taskId)]),
        [
          ["task.started", "late-task"],
          ["task.completed", "late-task"],
        ],
      );
      yield* Fiber.interrupt(fiber);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("refuses runtime modes Cursor cannot enforce before spawning", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      // The mock logs every request it receives, so a launch would leave this file behind.
      const tempDir = yield* scopedTempDir("cursor-unsupported-mode-");
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_REQUEST_LOG_PATH: requestLogPath }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const result = yield* adapter
        .startSession({
          threadId: ThreadId.make("cursor-auto-accept-edits"),
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "auto-accept-edits",
        })
        .pipe(Effect.exit);
      assert.equal(result._tag, "Failure");
      assert.isFalse(yield* adapter.hasSession(ThreadId.make("cursor-auto-accept-edits")));
      const launched = yield* Effect.promise(() =>
        readFile(requestLogPath, "utf8").then(
          () => true,
          () => false,
        ),
      );
      assert.isFalse(launched);
      assert.isTrue(adapter.capabilities.enforcesReadOnlyWorkflow === true);
    }),
  );
});
