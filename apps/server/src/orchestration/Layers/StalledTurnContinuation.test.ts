import { TestClock } from "effect/testing";
import { assert, it } from "@effect/vitest";
import { Clock, Effect, FileSystem, Layer, Schema, Stream, type Scope } from "effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  OrchestrationThread,
  ProjectId,
  ThreadId,
  TurnId,
  type ModelSelection,
} from "@t3tools/contracts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { TextGeneration } from "../../git/Services/TextGeneration.ts";
import { makeNextTurnQueueStore } from "../../nextTurnQueue/Layers/NextTurnQueueStore.ts";
import { NextTurnQueueStore } from "../../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { NextTurnQueueDispatcher } from "../../nextTurnQueue/Services/NextTurnQueueDispatcher.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { STALLED_CONTINUE_PREFIX } from "../stalledTurn.ts";
import { makeStalledTurnContinuation } from "./StalledTurnContinuation.ts";

const threadId = ThreadId.makeUnsafe("stalled-thread");
const turnId = TurnId.makeUnsafe("turn-9");
const helper = {
  instanceId: "claudeAgent",
  model: "claude-haiku-5-5",
} as unknown as ModelSelection;

type Verdict = "unfinished" | "finished" | "question";

const fixture = (options: {
  readonly verdict?: Verdict;
  readonly projectKind?: "scratch";
  /** Runs while the helper model "thinks", to model the user stepping in. */
  readonly duringClassification?: (state: {
    thread: OrchestrationThread;
    queue: typeof NextTurnQueueStore.Service;
  }) => Effect.Effect<OrchestrationThread>;
}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-05T12:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const now = new Date(yield* Clock.currentTimeMillis).toISOString();
    yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,default_model,scripts_json,created_at,updated_at,deleted_at) VALUES('stalled-project','Project','/tmp',NULL,'[]',${now},${now},NULL)`;
    yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model,branch,worktree_path,latest_turn_id,archived_at,created_at,last_interaction_at,updated_at,deleted_at) VALUES(${threadId},'stalled-project','Thread','gpt-5.1-codex',NULL,NULL,${turnId},NULL,${now},${now},${now},NULL)`;
    let thread = Schema.decodeUnknownSync(OrchestrationThread)({
      id: threadId,
      projectId: ProjectId.makeUnsafe("stalled-project"),
      title: "Thread",
      model: "gpt-5.1-codex",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      latestTurn: {
        turnId,
        state: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        assistantMessageId: null,
      },
      archivedAt: null,
      createdAt: now,
      lastInteractionAt: now,
      updatedAt: now,
      deletedAt: null,
      messages: [],
      tasks: [],
      tasksTurnId: null,
      tasksUpdatedAt: null,
      activities: [],
      checkpoints: [],
      session: null,
    });
    const store = yield* makeNextTurnQueueStore;
    const calls: Array<{ modelSelection?: ModelSelection }> = [];
    const notified: Array<ThreadId> = [];
    const message = (id: string, role: string, text: string, at: string, turn: string | null) =>
      sql`INSERT INTO projection_thread_messages(message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at) VALUES(${id},${threadId},${turn},${role},${text},0,${at},${at})`;
    const fakes = Layer.mergeAll(
      Layer.mock(OrchestrationEngineService)({
        getReadModel: () =>
          Effect.succeed({
            threads: [thread],
            projects: [
              {
                id: ProjectId.makeUnsafe("stalled-project"),
                workspaceRoot: "/tmp",
                deletedAt: null,
                ...(options.projectKind ? { kind: options.projectKind } : {}),
              },
            ],
          } as never),
        streamDomainEvents: Stream.empty,
        readEvents: () => Stream.empty,
      }),
      Layer.succeed(NextTurnQueueStore, store),
      Layer.mock(NextTurnQueueDispatcher)({
        changes: Stream.empty,
        summaryChanges: Stream.empty,
        notify: (id) =>
          Effect.sync(() => {
            notified.push(id);
          }),
      }),
      Layer.mock(TextGeneration)({
        generateStructuredJson: ((input: { modelSelection?: ModelSelection }) =>
          Effect.gen(function* () {
            calls.push(input);
            if (options.duringClassification)
              thread = yield* options.duringClassification({ thread, queue: store });
            return { verdict: options.verdict ?? "unfinished" };
          })) as never,
      }),
    );
    const service = yield* makeStalledTurnContinuation.pipe(Effect.provide(fakes));
    const items = () => store.listByThread(threadId).pipe(Effect.map((data) => data.items));
    return { service, store, items, calls, notified, message, now };
  });

function run<A, E>(
  test: Effect.Effect<
    A,
    E,
    SqlClient.SqlClient | ServerSettingsService | ServerConfig | Scope.Scope | FileSystem.FileSystem
  >,
  settings: Parameters<typeof ServerSettingsService.layerTest>[0] = {
    shipPolicy: { mode: "pr" },
    textGenerationModelSelection: helper,
  },
) {
  return Effect.scoped(test).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqlitePersistenceMemory,
        ServerSettingsService.layerTest(settings),
        ServerConfig.layerTest(process.cwd(), { prefix: "f5-stalled-turn-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
}

const seed = (f: Effect.Success<ReturnType<typeof fixture>>, assistantRows = 1) =>
  Effect.gen(function* () {
    yield* f.message("user:1", "user", "Implement it", "2026-12-05T11:00:00.000Z", turnId);
    for (let index = 0; index < assistantRows; index++) {
      const at = new Date(Date.parse("2026-12-05T11:01:00.000Z") + index * 1000).toISOString();
      yield* f.message(
        `assistant:${index}`,
        "assistant",
        index === assistantRows - 1 ? "Typecheck passes. Running the full checks:" : "Working",
        at,
        turnId,
      );
    }
  });

it.effect("queues a continuation with the project's helper and the thread's live modes", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture({});
      yield* seed(f);
      yield* f.service.consider(threadId, turnId);
      const items = yield* f.items();
      assert.lengthOf(items, 1);
      const command = items[0]!.command;
      assert.isTrue(command.commandId.startsWith(STALLED_CONTINUE_PREFIX));
      assert.strictEqual(
        command.type === "thread.turn.start" ? command.presentation : null,
        "continuation",
      );
      assert.deepStrictEqual(f.calls[0]?.modelSelection, helper);
      assert.deepStrictEqual(f.notified, [threadId]);
      // The same turn never queues twice.
      yield* f.service.consider(threadId, turnId);
      assert.lengthOf(yield* f.items(), 1);
    }),
  ),
);

it.effect("does nothing when the helper says finished or question", () =>
  Effect.gen(function* () {
    for (const verdict of ["finished", "question"] as const)
      yield* run(
        Effect.gen(function* () {
          const f = yield* fixture({ verdict });
          yield* seed(f);
          yield* f.service.consider(threadId, turnId);
          assert.lengthOf(yield* f.items(), 0);
        }),
      );
  }),
);

it.effect("keeps the two-in-a-row cap after a turn with many assistant messages", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture({});
      yield* f.message("user:1", "user", "Implement it", "2026-12-05T10:00:00.000Z", "turn-7");
      yield* f.message(
        `${STALLED_CONTINUE_PREFIX}${threadId}:turn-7`,
        "user",
        "continue",
        "2026-12-05T10:30:00.000Z",
        "turn-8",
      );
      yield* f.message(
        `${STALLED_CONTINUE_PREFIX}${threadId}:turn-8`,
        "user",
        "continue",
        "2026-12-05T10:59:00.000Z",
        turnId,
      );
      for (let index = 0; index < 20; index++)
        yield* f.message(
          `assistant:${index}`,
          "assistant",
          index === 19 ? "Next: wire the settings UI." : "Working",
          new Date(Date.parse("2026-12-05T11:00:00.000Z") + index * 1000).toISOString(),
          turnId,
        );
      yield* f.service.consider(threadId, turnId);
      assert.lengthOf(f.calls, 0);
      assert.lengthOf(yield* f.items(), 0);
    }),
  ),
);

it.effect("skips scratch projects and threads without a policy", () =>
  Effect.gen(function* () {
    yield* run(
      Effect.gen(function* () {
        const f = yield* fixture({ projectKind: "scratch" });
        yield* seed(f);
        yield* f.service.consider(threadId, turnId);
        assert.lengthOf(f.calls, 0);
      }),
    );
    yield* run(
      Effect.gen(function* () {
        const f = yield* fixture({});
        yield* seed(f);
        yield* f.service.consider(threadId, turnId);
        assert.lengthOf(f.calls, 0);
      }),
      { shipPolicy: { mode: "off" } },
    );
  }),
);

it.effect("drops the verdict when the user steps in while the helper runs", () =>
  Effect.gen(function* () {
    const steps: ReadonlyArray<
      (thread: OrchestrationThread) => Partial<OrchestrationThread> | null
    > = [(thread) => ({ archivedAt: thread.updatedAt }), () => ({ interactionMode: "plan" })];
    for (const step of steps)
      yield* run(
        Effect.gen(function* () {
          const f = yield* fixture({
            duringClassification: ({ thread }) =>
              Effect.succeed({ ...thread, ...step(thread) } as OrchestrationThread),
          });
          yield* seed(f);
          yield* f.service.consider(threadId, turnId);
          assert.lengthOf(f.calls, 1);
          assert.lengthOf(yield* f.items(), 0);
        }),
      );
  }),
);
