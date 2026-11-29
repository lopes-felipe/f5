import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type RuntimeMode,
} from "@t3tools/contracts";
import { Effect, Fiber, Layer, Logger, Option } from "effect";
import { TestClock } from "effect/testing";
import { makeHtmlRenderRuntime } from "../htmlRender/HtmlRenderRuntime.ts";
import * as SqliteClient from "../persistence/NodeSqliteClient.ts";
import { callThreadTool, makeThreadMcpBroker, ThreadToolError } from "./threadMcpTools.ts";
import { makeThreadToolHandler } from "./threadToolRuntime.ts";
import { decideOrchestrationCommand } from "../orchestration/decider.ts";
import { SourceControlProviderError } from "../sourceControl/SourceControlProvider.ts";
import { mapGitHubCliError } from "../sourceControl/GitHubSourceControlProvider.ts";
import { makeGitHubRequestScheduler } from "../git/githubRequestScheduler.ts";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";

const threadId = ThreadId.makeUnsafe("runtime-thread");
const SECRET = "secret-token-from-a-caught-exception";
const GENERIC = [
  "Thread tool could not complete. Check the input and current thread, then retry.",
  "Thread tool failed or timed out. Retry after refreshing the thread.",
  "Thread tool failed. Check the PR target, account and current thread, then retry.",
];

const withCatalog = <A, E>(
  use: (
    call: (name: string, input: unknown) => Promise<{ text: string; isError?: boolean }>,
    logs: unknown[],
  ) => Effect.Effect<A, E>,
  runtimeMode: RuntimeMode = "full-access",
  turn?: {
    state: "running" | "completed";
    archived?: boolean;
    changed?: "replaced" | "settled" | "archived";
    events: Array<Omit<OrchestrationEvent, "sequence">>;
  },
  forgeFailure?: SourceControlProviderError,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "f5-tool-errors-")));
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => rm(root, { recursive: true, force: true })),
      );
      const model = {
        threads: [
          {
            id: threadId,
            projectId: "project",
            deletedAt: null,
            archivedAt: turn?.archived ? "2026-01-01T00:00:00.000Z" : null,
            runtimeMode,
            messages: [],
            latestTurn: turn ? { turnId: TurnId.makeUnsafe("running"), state: turn.state } : null,
          },
        ],
        projects: [{ id: "project", deletedAt: null, kind: "standard", workspaceRoot: root }],
      };
      const engine = {
        getReadModel: () => Effect.succeed(model as never),
        dispatch: () => Effect.die("unused"),
      };
      const html = yield* makeHtmlRenderRuntime({
        engine,
        attachmentsDir: path.join(root, "attachments"),
        preview: { render: () => Effect.die("unused") } as never,
      });
      const broker = yield* makeThreadMcpBroker;
      let delivered: unknown;
      const sendMessage = (command: OrchestrationCommand) =>
        Effect.gen(function* () {
          const thread = model.threads[0]!;
          if (turn?.changed === "replaced") thread.latestTurn!.turnId = TurnId.makeUnsafe("next");
          if (turn?.changed === "settled") thread.latestTurn!.state = "completed";
          if (turn?.changed === "archived") thread.archivedAt = "2026-01-01T00:00:00.000Z";
          const result = yield* decideOrchestrationCommand({ command, readModel: model as never });
          const events = Array.isArray(result) ? result : [result];
          if (events.length === 0)
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "Command produced no events.",
            });
          for (const event of events) {
            turn?.events.push(event);
            if (event.type === "thread.message-sent") delivered = event.payload;
          }
          return { sequence: 1 };
        });
      const logs: unknown[] = [];
      const captureLogs = Logger.layer([Logger.make((options) => void logs.push(options.message))]);
      const handler = makeThreadToolHandler({
        engine,
        sendMessage,
        html,
        federation: (forgeFailure
          ? {
              parseUrl: () =>
                Effect.succeed({
                  provider: "github",
                  host: "github.com",
                  repository: "org/repo",
                  number: 1,
                }),
              resolve: () => Effect.fail(forgeFailure),
            }
          : {
              parseUrl: () => Effect.die(SECRET),
              resolve: () => Effect.die(SECRET),
            }) as never,
        ...(forgeFailure ? { pullRequests: (() => Effect.fail(forgeFailure)) as never } : {}),
        settlement: { settleFromAgent: () => Effect.fail(new Error(SECRET)) } as never,
        watches: {
          startWatch: () => Effect.fail({ _tag: "GitHubError", message: SECRET }),
          stopWatch: () => Effect.die(new Error(SECRET)),
        } as never,
        guides: {} as never,
        links: { getThreadLinks: () => Effect.succeed([]) } as never,
        themes: () => Effect.succeed({ updated: true }),
        messages: {
          getByMessageId: () => Effect.succeed(Option.fromNullishOr(delivered)),
        } as never,
        plans: {} as never,
        sql: {} as never,
      });
      yield* broker.register((id, request) =>
        handler(id, request).pipe(Effect.provide(captureLogs)),
      );
      return yield* use(async (name, input) => {
        const result = await callThreadTool({ broker, threadId, claudeSdk: true }, name, input);
        const text = result.content.map((block) => ("text" in block ? block.text : "")).join("");
        return { text, ...(result.isError ? { isError: true } : {}) };
      }, logs);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqliteClient.layerMemory()))),
  );

it.effect("sends verbatim Markdown as a completed assistant message on the active turn", () => {
  const events: Array<Omit<OrchestrationEvent, "sequence">> = [];
  const text = "  The draft\n\n**Markdown**\n";
  return withCatalog(
    (call) =>
      Effect.gen(function* () {
        const result = yield* Effect.promise(() => call("send_to_user", { message: text }));
        assert.isUndefined(result.isError);
        assert.lengthOf(events, 1);
        assert.deepInclude(events[0], { type: "thread.message-sent" });
        assert.include(events[0]!.payload, {
          threadId,
          text,
          turnId: TurnId.makeUnsafe("running"),
          role: "assistant",
          streaming: false,
        });
      }),
    "full-access",
    { state: "running", events },
  );
});

it.effect("rejects missing, completed, archived, and replaced turns", () =>
  Effect.gen(function* () {
    for (const scenario of [
      undefined,
      { state: "completed" },
      { state: "running", archived: true },
      { state: "running", changed: "replaced" },
      { state: "running", changed: "settled" },
      { state: "running", changed: "archived" },
    ] as const) {
      const events: Array<Omit<OrchestrationEvent, "sequence">> = [];
      yield* withCatalog(
        (call) =>
          Effect.gen(function* () {
            const result = yield* Effect.promise(() => call("send_to_user", { message: "draft" }));
            assert.isTrue(result.isError);
            assert.include(
              result.text,
              scenario && "changed" in scenario
                ? "The active turn changed before sending."
                : "There is no active turn to send from.",
            );
            assert.isEmpty(events);
          }),
        "full-access",
        scenario ? { ...scenario, events } : undefined,
      );
    }
  }),
);

it.effect("permits environment theme writes only in full-access mode", () =>
  Effect.gen(function* () {
    for (const mode of ["approval-required", "auto-accept-edits", "full-access"] as const) {
      yield* withCatalog(
        (call) =>
          Effect.gen(function* () {
            const result = yield* Effect.promise(() => call("theme_set", { appearance: "dark" }));
            if (mode === "full-access") {
              assert.isUndefined(result.isError);
              assert.deepStrictEqual(JSON.parse(result.text), { updated: true });
            } else {
              assert.isTrue(result.isError);
              assert.include(result.text, "requires an active full-access thread");
            }
          }),
        mode,
      );
    }
  }),
);

it.effect("returns a rejected page's message to the agent word for word", () =>
  withCatalog((call) =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        call("html_render", {
          html: '<div style="min-height:100vh">Chart</div>',
          title: "Chart",
          height: 300,
        }),
      );
      assert.deepStrictEqual(result, {
        text: "The page uses a viewport height unit (100vh). The frame grows to fit the page, so a size that follows the viewport makes it grow again and again. Let content set the height, or use fixed pixel heights.",
        isError: true,
      });
      const empty = yield* Effect.promise(() => call("html_preview", { html: "" }));
      assert.deepStrictEqual(empty, {
        text: "Unknown thread tool or invalid input.",
        isError: true,
      });
    }),
  ),
);

it.effect("keeps caught exceptions and defects from PR, watch and settle tools generic", () =>
  withCatalog((call) =>
    Effect.gen(function* () {
      for (const [name, input] of [
        ["thread_settle", {}],
        ["watch_pull_request", { pr: "https://github.com/org/repo/pull/1" }],
        ["unwatch_pull_request", {}],
        ["pull_request_review_guide_read", { pr: "https://github.com/org/repo/pull/1" }],
      ] as const) {
        const result = yield* Effect.promise(() => call(name, input));
        assert.isTrue(result.isError, name);
        assert.notInclude(result.text, SECRET, name);
        assert.include(GENERIC, result.text, name);
      }
      // An authored message about the request itself still reaches the agent.
      const target = yield* Effect.promise(() => call("pull_request_review_guide_read", {}));
      assert.deepStrictEqual(target, {
        text: "Specify a PR URL or key, or link exactly one PR to this thread.",
        isError: true,
      });
    }),
  ),
);

it.effect("tells the agent why the forge refused, without the error's detail", () =>
  Effect.gen(function* () {
    const forgeError = (
      kind: SourceControlProviderError["kind"],
      extra: Partial<ConstructorParameters<typeof SourceControlProviderError>[0]> = {},
    ) =>
      new SourceControlProviderError({
        provider: "github",
        operation: "request",
        kind,
        detail: SECRET,
        code: SECRET,
        ...extra,
      });
    // A real scheduler refusal, carried through the GitHub provider's error mapping.
    const scheduler = makeGitHubRequestScheduler(
      () => 0,
      () => 0.5,
    );
    scheduler.networkFailure("github.com");
    const deferred = mapGitHubCliError(
      yield* scheduler.run("github.com", "rest", Effect.void).pipe(Effect.flip),
    );
    const paused = (retry: string) =>
      `The forge is rate limiting or recovering from errors, so F5 paused requests. ${retry}`;
    for (const [error, expected] of [
      [deferred, paused("Retry in about 30 seconds.")],
      [
        forgeError("rate_limited", {
          operation: "schedule",
          rateLimit: { retryAfterSeconds: 240 },
        }),
        paused("Retry in about 240 seconds."),
      ],
      [forgeError("rate_limited", { retryAfterSeconds: 45 }), paused("Retry in about 45 seconds.")],
      [
        forgeError("rate_limited", { rateLimit: { retryAfterSeconds: 0 } }),
        paused("Retry shortly."),
      ],
      [forgeError("rate_limited"), paused("Retry shortly.")],
      [
        forgeError("network"),
        "The forge could not be reached or returned a server error. Retry shortly.",
      ],
      [
        forgeError("timeout"),
        "The forge could not be reached or returned a server error. Retry shortly.",
      ],
      [
        forgeError("unauthenticated"),
        "The forge account for this repository needs to be reconnected in F5 settings.",
      ],
      [
        forgeError("forbidden"),
        "The forge refused this request for the connected account. It may lack permission for this action.",
      ],
      [
        forgeError("not_found"),
        "The forge returned not found for this request. Check the pull request, repository, path or ref.",
      ],
      [forgeError("provider_missing"), "This forge is not supported for this action in F5."],
      [forgeError("unsupported"), "This forge is not supported for this action in F5."],
      [forgeError("generic"), GENERIC[2]!],
    ] as const) {
      yield* withCatalog(
        (call, logs) =>
          Effect.gen(function* () {
            for (const tool of ["pull_request_review_guide_read", "pull_request_read"] as const) {
              logs.length = 0;
              const result = yield* Effect.promise(() =>
                call(tool, { pr: "https://github.com/org/repo/pull/1" }),
              );
              assert.deepStrictEqual(result, { text: expected, isError: true }, error.kind);
              // Identifying fields only, naming the inner tool for forge PR calls.
              assert.deepStrictEqual(
                logs,
                [
                  [
                    "thread tool failed",
                    {
                      tool,
                      tag: "SourceControlProviderError",
                      kind: error.kind,
                      operation: error.operation,
                    },
                  ],
                ],
                tool,
              );
              assert.notInclude(JSON.stringify(logs), SECRET, tool);
            }
          }),
        "full-access",
        undefined,
        error,
      );
    }
  }),
);

it.effect("does not log authored thread tool errors", () =>
  withCatalog((call, logs) =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() => call("pull_request_review_guide_read", {}));
      assert.isTrue(result.isError);
      assert.isEmpty(logs);
    }),
  ),
);

it.effect("maps a timed-out tool to the generic timeout message", () =>
  Effect.gen(function* () {
    const broker = yield* makeThreadMcpBroker;
    yield* broker.register(() => Effect.never);
    const fiber = yield* broker
      .call(threadId, { name: "thread_status" })
      .pipe(Effect.asVoid, Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("31 seconds");
    const error = yield* Fiber.join(fiber);
    assert.instanceOf(error, ThreadToolError);
    assert.equal(
      error.message,
      "Thread tool failed or timed out. Retry after refreshing the thread.",
    );
  }).pipe(Effect.scoped),
);
