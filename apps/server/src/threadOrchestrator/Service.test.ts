import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer, Stream, PubSub, Queue, Scope, Exit } from "effect";
import { describe } from "vitest";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  ProviderInstanceId,
  ThreadId,
  TurnId,
  MessageId,
  type OrchestrationCommand,
  type ThreadTurnStartCommand,
} from "@t3tools/contracts";
import { ServerConfig } from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { NextTurnQueueStoreLive } from "../nextTurnQueue/Layers/NextTurnQueueStore.ts";
import { NextTurnQueueStore } from "../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { FakeAgentBridgeHost, thread, project, provider } from "../agentBridge/testing/fakeHost.ts";
import { callThreadTool, threadToolDefinitions } from "../mcp/threadMcpTools.ts";
import { makeCoordinator } from "./Service.ts";
import { coordinatorGate, coordinatorProfile } from "./gate.ts";
import { page } from "./results.ts";
import type { Dependencies } from "./dispatch.ts";

const layer = NextTurnQueueStoreLive.pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "coordinator-test-" })),
  Layer.provideMerge(NodeServices.layer),
);
for (const scenario of [
  "restart",
  "interruption",
  "claude",
  "repair",
  "checkpoint",
  "cancel",
  "steer",
  "stop",
  "child-input",
  "delayed-turn-start",
  "unrelated-turn",
] as const)
  describe(`Coordinator runtime · ${scenario}`, () => {
    it.effect("runs two children, survives restart and wakes once with ordered evidence", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const queue = yield* NextTurnQueueStore;
        const fake = new FakeAgentBridgeHost();
        const driver = scenario === "claude" ? "claudeAgent" : "codex";
        fake.providers = [provider(driver, driver)];
        const model = { instanceId: ProviderInstanceId.make(driver), model: "model-a" };
        const parent = ThreadId.makeUnsafe("parent");
        const at = new Date(Date.now() - 30000).toISOString();
        fake.projects = [project("p", process.cwd())];
        fake.settings = { ...fake.settings, experimentalThreadOrchestrator: true };
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES ('p','p',${process.cwd()},'[]',${at},${at})`;
        const add = (id: ThreadId) =>
          Effect.gen(function* () {
            fake.threads.push(thread(id, "p", { modelSelection: model }));
            yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model,model_selection_json,runtime_mode,interaction_mode,created_at,last_interaction_at,updated_at) VALUES (${id},'p','t','model-a',${JSON.stringify(model)},'approval-required','default',${at},${at},${at})`;
          });
        yield* add(parent);
        const issued: ThreadTurnStartCommand[] = [];
        const observingWake = yield* Queue.sliding<void>(1);
        // Recheck state on publication or delivery, including changes that raced the waiter.
        const changes = yield* Queue.sliding<void>(1);
        const signal = Queue.offer(changes, undefined).pipe(Effect.asVoid);
        const runtime = Effect.succeed({
          engine: {
            dispatch: (c: OrchestrationCommand) =>
              c.type === "thread.create" ? add(c.threadId) : Effect.die("Unexpected command"),
          },
          delivery: { outcomes: Stream.empty },
          notify: (id: ThreadId) =>
            Effect.gen(function* () {
              const cmd = (yield* queue.listByThread(id)).items.at(-1)?.command;
              if (!cmd || issued.some((c) => c.commandId === cmd.commandId)) return;
              assert.equal(cmd.workflowExecutionProfile, "unattended-readonly");
              assert.deepEqual(yield* coordinatorProfile(sql, cmd.commandId), {
                workflowExecutionProfile: "unattended-readonly",
              });
              assert.equal(yield* coordinatorGate(sql, fake.settings, cmd.commandId), "ready");
              assert.equal(
                yield* coordinatorGate(
                  sql,
                  { ...fake.settings, experimentalThreadOrchestrator: false },
                  cmd.commandId,
                ),
                "wait",
              );
              yield* sql`INSERT INTO provider_turn_deliveries(delivery_id,thread_id,command_id,message_id,state,provider_turn_id,event_json,created_at,updated_at)
 VALUES(${cmd.commandId},${id},${cmd.commandId},${cmd.message.messageId},'accepted',${cmd.commandId + "-turn"},'{}',${at},${at})`;
              issued.push(cmd);
              yield* signal;
            }),
        }) as unknown as Dependencies["runtime"];
        const make = () =>
          makeCoordinator({
            sql,
            queue,
            host: {
              ...fake.shape,
              getSubmission: (id) =>
                queue.getBySubmissionId(id).pipe(
                  Effect.orDie,
                  Effect.tap(() =>
                    issued[3]?.commandId === id
                      ? Queue.offer(observingWake, undefined)
                      : Effect.void,
                  ),
                ),
            },
            roles: new Map(),
            local: true,
            desktop: false,
            chrome: () => Effect.succeed(false),
            settingsChanges: Stream.empty,
            publish: () => signal,
            runtime,
            git: {} as Dependencies["git"],
            diff: {} as Dependencies["diff"],
          });
        let service = make();
        const scope = yield* Scope.fork(yield* Effect.scope);
        yield* service.start.pipe(Effect.provideService(Scope.Scope, scope));
        const run = yield* service.begin({
          threadId: parent,
          operationId: "start",
          goal: "Inspect both",
        });
        const waitFor = (check: () => boolean) =>
          Effect.gen(function* () {
            while (!check()) yield* Queue.take(changes);
          });
        const complete = (cmd: ThreadTurnStartCommand, text: string) =>
          Effect.gen(function* () {
            const turnId = TurnId.makeUnsafe(cmd.commandId + "-turn");
            yield* sql`UPDATE provider_turn_deliveries SET state='accepted',provider_turn_id=${turnId} WHERE command_id=${cmd.commandId}`;
            yield* sql`UPDATE turn_submissions SET disposition='started' WHERE submission_id=${cmd.commandId}`;
            fake.threads = fake.threads.map((t) =>
              t.id === cmd.threadId
                ? {
                    ...t,
                    latestTurn: {
                      turnId,
                      state:
                        scenario === "interruption" && cmd === issued[1]
                          ? "interrupted"
                          : "completed",
                      processingQuiescedAt: at,
                      completedAt: at,
                    } as never,
                    messages: [
                      {
                        role: "assistant",
                        text,
                        turnId,
                        id: MessageId.makeUnsafe(turnId + "-answer"),
                        streaming: false,
                      } as never,
                    ],
                  }
                : t,
            );
            yield* PubSub.publish(fake.queueChanges, cmd.threadId);
          });
        yield* waitFor(() => issued.length === 1);
        const waitStatus = (status: string) =>
          Effect.gen(function* () {
            while (true) {
              const saved = yield* service.get(parent);
              if (saved?.status === status) return saved;
              yield* Queue.take(changes);
            }
          });
        if (scenario === "checkpoint") {
          yield* service.tool(parent, {
            name: "orchestrator_decide",
            runId: run.runId,
            input: {
              generation: 1,
              requestId: "question",
              action: {
                kind: "ask_user",
                question: "Which layout?",
                rationale: "Product decision",
              },
            },
          });
          yield* complete(issued[0]!, "Waiting.");
          const waiting = yield* waitStatus("awaiting_user");
          yield* Scope.close(scope, Exit.void);
          service = make();
          yield* service.start;
          const reply = {
            runId: run.runId,
            revision: waiting.revision,
            checkpointId: waiting.checkpoint!.id,
            action: "answer" as const,
            answer: "Tabs",
          };
          yield* service.mutate(reply);
          assert.isTrue(yield* Effect.isFailure(service.mutate(reply)));
          yield* waitFor(() => issued.length === 2);
          assert.include(issued[1]!.message.text, "Tabs");
          return;
        }
        const delegate = {
          name: "orchestrator_decide",
          runId: run.runId,
          input: {
            generation: 1,
            requestId: "batch",
            action: {
              kind: "delegate",
              rationale: "Two views",
              tasks: ["first", "second"].map((title) => ({
                title,
                prompt: title,
                kind: "research" as const,
                model,
              })),
            },
          },
        } as const;
        yield* service.tool(parent, delegate);
        yield* service.tool(parent, delegate);
        assert.equal(issued.length, 1);
        if (scenario === "steer") {
          yield* PubSub.publish(fake.domainEvents, {
            type: "thread.message-sent",
            payload: { threadId: parent, role: "user", authorship: "human" },
          } as never);
          const paused = yield* waitStatus("paused");
          assert.deepEqual(yield* service.attention, [parent]);
          assert.equal(yield* coordinatorGate(sql, fake.settings, issued[0]!.commandId), "cancel");
          yield* complete(issued[0]!, "Ignore this.");
          yield* service.mutate({ runId: run.runId, revision: paused.revision, action: "resume" });
          yield* waitFor(() => issued.length === 2);
          assert.equal(issued[1]!.threadId, parent);
          assert.isEmpty(yield* service.attention);
          assert.isEmpty((yield* service.get(parent))!.tasks);
          yield* Scope.close(scope, Exit.void);
          return;
        }
        yield* complete(issued[0]!, "Delegating.");
        yield* waitFor(() => issued.length === 3);
        const pending = yield* waitStatus("waiting");
        if (scenario === "stop" || scenario === "child-input") {
          if (scenario === "child-input") {
            yield* PubSub.publish(fake.domainEvents, {
              type: "thread.message-sent",
              payload: { threadId: issued[1]!.threadId, role: "user", authorship: "human" },
            } as never);
            yield* Effect.yieldNow;
            assert.equal((yield* service.get(parent))?.status, "waiting");
          }
          const stopped = yield* service.mutate({
            runId: run.runId,
            revision: pending.revision,
            action: "stop",
          });
          assert.include(stopped.reason!, "first");
          assert.equal(yield* coordinatorGate(sql, fake.settings, issued[0]!.commandId), "cancel");
          assert.equal(yield* coordinatorGate(sql, fake.settings, issued[1]!.commandId), "ready");
          yield* Scope.close(scope, Exit.void);
          return;
        }
        if (scenario === "cancel") {
          yield* service.mutate({
            runId: run.runId,
            revision: pending.revision,
            action: "cancel",
            taskId: pending.tasks[0]!.id,
          });
          assert.equal(yield* coordinatorGate(sql, fake.settings, issued[1]!.commandId), "cancel");
          assert.equal(yield* coordinatorGate(sql, fake.settings, issued[2]!.commandId), "ready");
          yield* complete(issued[2]!, "remaining result");
          yield* waitFor(() => issued.length === 4);
          assert.include(issued[3]!.message.text, "Cancelled by user");
          yield* Scope.close(scope, Exit.void);
          return;
        }
        yield* complete(issued[2]!, "second answer");
        yield* Scope.close(scope, Exit.void);
        service = make();
        yield* service.start;
        assert.equal(issued.length, 3);
        if (scenario === "repair") {
          const child = issued[1]!;
          yield* sql`INSERT INTO workflow_background_launches(thread_id,activation_id,item_id,origin,handling,outcome,needs_result,started) VALUES(${child.threadId},'work','item',${child.commandId + "-turn"},'workflow','completed',1,1)`;
          yield* complete(child, "partial response");
          yield* waitFor(() => issued.length === 4);
          const repair = issued[3]!;
          assert.equal(repair.commandId, child.commandId + ":results");
          yield* sql`INSERT INTO workflow_background_turns(thread_id,turn_id,available_results) VALUES(${child.threadId},${repair.commandId + "-turn"},'["work"]')`;
          yield* complete(repair, "verified result");
          yield* waitFor(() => issued.length === 5);
          assert.include(issued[4]!.message.text, "verified result");
          assert.notInclude(issued[4]!.message.text, "partial response");
          return;
        }
        yield* complete(issued[1]!, "first answer");
        yield* PubSub.publish(fake.queueChanges, issued[1]!.threadId);
        yield* waitFor(() => issued.length === 4);
        const text = issued[3]!.message.text;
        const first = scenario === "interruption" ? "Turn interrupted." : "first answer";
        assert.include(text, first);
        assert.isBelow(text.indexOf(first), text.indexOf("second answer"));
        if (scenario === "delayed-turn-start" || scenario === "unrelated-turn") {
          // Reconcile an accepted wake while the previous decision is still visible.
          if (scenario === "unrelated-turn") {
            const thread = fake.threads.find((t) => t.id === parent)!;
            fake.threads = fake.threads.map((t) =>
              t === thread
                ? { ...t, latestTurn: { ...t.latestTurn!, turnId: TurnId.makeUnsafe("unrelated") } }
                : t,
            );
          }
          yield* PubSub.publish(fake.queueChanges, parent);
          yield* Queue.take(observingWake);
          yield* service.drain;
          const observed = (yield* service.get(parent))!;
          if (scenario === "unrelated-turn") {
            assert.equal(observed.status, "paused");
            assert.equal(observed.reason, "Turn ownership changed.");
            return;
          }
          assert.equal(observed.status, "deciding");
          assert.equal(observed.generation, 2);
          yield* service.tool(parent, { name: "orchestrator_status", runId: run.runId });
          service = make();
          yield* service.start;
        }
        assert.isTrue(yield* Effect.isFailure(service.tool(parent, delegate)));
        yield* service.tool(parent, {
          name: "orchestrator_decide",
          runId: run.runId,
          input: {
            generation: 2,
            requestId: "end",
            action: { kind: "finish", summary: "Done", evidence: "Both answers", risks: "None" },
          },
        });
        yield* complete(issued[3]!, "Done.");
        yield* waitStatus("completed");
        const sidebar = yield* service.sidebar;
        assert.isEmpty(sidebar.attention);
        assert.sameDeepMembers(
          [...sidebar.children],
          issued.slice(1, 3).map((cmd) => ({
            parentId: parent,
            threadId: cmd.threadId,
            workflowId: null,
          })),
        );
        assert.lengthOf(issued, 4);
        assert.lengthOf(yield* sql`SELECT * FROM thread_orchestrator_events WHERE delivered=1`, 2);
      }).pipe(Effect.provide(layer)),
    );
  });
it("limits authenticated catalogs to coordinator operations and read-only tools", async () => {
  for (const access of ["full", "read-only"] as const) {
    assert.isFalse(threadToolDefinitions(access).some((t) => t.name.startsWith("orchestrator_")));
    const result = await callThreadTool(
      {
        access,
        threadId: ThreadId.makeUnsafe("parent"),
        broker: { call: () => Effect.die("unauthorized") },
      },
      "orchestrator_status",
      {},
    );
    assert.isTrue(result.isError);
  }
  assert.lengthOf(
    threadToolDefinitions("coordinator").filter((t) => t.name.startsWith("orchestrator_")),
    3,
  );
  assert.isFalse(threadToolDefinitions("coordinator").some((t) => t.name === "pull_request_merge"));
});
it("paginates multibyte evidence without splitting characters", () => {
  const s = "a" + "中".repeat(4000);
  const first = page(s, 0);
  assert.isAtMost(Buffer.byteLength(first.untrustedEvidence), 8192);
  assert.equal(first.untrustedEvidence + page(s, first.nextOffset!).untrustedEvidence, s);
});
