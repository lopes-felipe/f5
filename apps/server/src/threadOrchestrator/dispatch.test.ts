import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  CoordinatorRun,
  PlanningWorkflowId,
  ThreadId,
  TurnId,
  type CoordinatorTask,
  type OrchestrationReadModel,
} from "@t3tools/contracts";
import { FakeAgentBridgeHost, project, thread } from "../agentBridge/testing/fakeHost.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { buildPlanningWorkflowRecord } from "../orchestration/workflowRecordBuilders.ts";
import { workflowRequirementReferences } from "../orchestration/threadReferenceGrants.ts";
import { makeDispatch, type Dependencies } from "./dispatch.ts";
import { workflowResult, readEvidence, patchFor, hash } from "./results.ts";
import { reserve } from "./decisions.ts";
import { prompt } from "./prompts.ts";

const slot = { provider: "codex" as const, model: "model-a" };
const run = Schema.decodeUnknownSync(CoordinatorRun)({
  runId: "test-run",
  threadId: "parent",
  projectId: "p",
  checkout: "/fixture",
  goal: "Review navigation",
  parentTitle: "Roadmap",
  revision: 0,
  generation: 1,
  status: "deciding",
  turns: 1,
  updatedAt: 1,
  activeMs: 0,
  limits: { tasks: 12, turns: 12, hours: 2 },
  tasks: [],
  decisions: [],
  model: { instanceId: "codex", model: "model-a" },
});
const at = "2026-12-01T00:00:00.000Z";
it.layer(SqlitePersistenceMemory)("Coordinated workflows", (it) => {
  it.effect(
    "pins a manual-review plan, checks replay and binds implementation to its exact approval",
    () =>
      Effect.gen(function* () {
        const fake = new FakeAgentBridgeHost();
        fake.projects = [project("p", run.checkout)];
        const sql = yield* SqlClient.SqlClient;
        let head = "a".repeat(40);
        let starts = 0;
        let allocations = 0;
        const dispatch = makeDispatch({
          host: fake.shape,
          sql,
          desktop: false,
          local: true,
          chrome: () => Effect.succeed(false),
          git: {
            inspectCheckout: () =>
              Effect.succeed({
                branch: "main",
                headSha: head,
                operation: null,
                canonicalRoot: run.checkout,
                hasTrackedChanges: true,
                changedPaths: ["draft.md"],
              }),
            allocateWorktreePath: () => Effect.sync(() => "/worktree/" + ++allocations),
          } as unknown as Dependencies["git"],
          queue: {} as Dependencies["queue"],
          diff: {} as Dependencies["diff"],
          runtime: Effect.succeed({
            workflows: {
              planning: {
                startImplementation: (input: Record<string, unknown>) =>
                  Effect.sync(() => {
                    starts++;
                    assert.equal(input.runtimeMode, "approval-required");
                    assert.equal(input.envMode, "worktree");
                    assert.equal(input.codeReviewEnabled, false);
                  }),
              },
            },
          }) as unknown as Dependencies["runtime"],
        });
        const r = reserve(
          run,
          {
            kind: "delegate",
            rationale: "design",
            tasks: [
              {
                kind: "planning",
                title: "Plan",
                requirement: "Read f5://thread/ffc50054-d3df-441c-8fc9-685f7793e28e",
                authors: [run.model, run.model],
                merge: run.model,
              },
            ],
          },
          () => "planning-id",
        );
        const task = r.tasks[0]!;
        const w = buildPlanningWorkflowRecord({
          templateId: "builtin.planning.dual",
          templateVersion: 2,
          workflowId: PlanningWorkflowId.makeUnsafe(task.workflowId!),
          projectId: r.projectId,
          title: "Plan",
          slug: "plan",
          createdAt: at,
          requirementPrompt: prompt(r, task),
          plansDirectory: "plans",
          selfReviewEnabled: true,
          authors: ["one", "two"].map((id) => ({ threadId: ThreadId.makeUnsafe(id), slot })),
          merge: slot,
        });
        const merge = ThreadId.makeUnsafe("merge");
        const snapshot = (text: string): OrchestrationReadModel => ({
          ...base,
          planningWorkflows: [
            { ...w, merge: { ...w.merge, threadId: merge, status: "manual_review" } },
          ],
          threads: [
            thread(merge, "p", {
              proposedPlans: [
                {
                  id: "plan",
                  turnId: "merge-turn",
                  planMarkdown: text,
                  implementedAt: null,
                  updatedAt: at,
                } as never,
              ],
            }),
          ],
        });
        const base = yield* fake.shape.readSnapshot;
        const m = snapshot("Implement tabs");
        assert.deepEqual(workflowRequirementReferences(m, merge), []);
        assert.isTrue(yield* dispatch.launch(r, task, m));
        assert.isTrue(
          yield* Effect.isFailure(
            dispatch.launch(r, task, {
              ...m,
              planningWorkflows: [{ ...w, requirementPrompt: "unrelated" }],
            }),
          ),
        );
        const plan = workflowResult(task, m);
        assert.equal(plan.evidence?.hash, hash("Implement tabs"));
        const impl = reserve(
          { ...r, generation: 2, tasks: [plan] },
          {
            kind: "delegate",
            rationale: "GO",
            tasks: [
              { kind: "implementation", target: plan.id, title: "Implement", model: r.model },
            ],
          },
          () => "implementation",
        );
        const pending = impl.tasks[1]!;
        const approval = yield* dispatch.approve(impl, pending, m);
        assert.include(approval.question, "draft.md");
        assert.isTrue(yield* Effect.isFailure(dispatch.launch(impl, pending, m)));
        const approved = {
          ...pending,
          destination: approval.approval!.destination,
          approved: approval.fingerprint,
        };
        assert.isTrue(
          yield* Effect.isFailure(dispatch.launch(impl, approved, snapshot("Changed plan"))),
        );
        head = "b".repeat(40);
        assert.isTrue(yield* Effect.isFailure(dispatch.launch(impl, approved, m)));
        assert.equal(starts, 0);
        head = "a".repeat(40);
        assert.isTrue(yield* dispatch.launch(impl, approved, m));
        assert.equal(starts, 1);
        assert.equal(allocations, 2);
      }),
  );
  it.effect("invalidates the pinned review on a changed patch or truncation", () =>
    Effect.gen(function* () {
      const turnId = TurnId.makeUnsafe("checkpoint");
      const implementation = thread("implementation", "p", {
        branch: "f5/feat/impl",
        worktreePath: "/fixture/worktree",
        checkpoints: [{ turnId, checkpointTurnCount: 2 } as never],
        latestTurn: { turnId, state: "completed", processingQuiescedAt: at } as never,
      });
      let text = "diff --git a/file b/file";
      let truncated = false;
      const diff = {
        getImplementationReviewPatch: () =>
          Effect.succeed({
            patchText: text,
            fullPatchHash: hash(text),
            truncated,
            truncationReason: null,
          }),
      } as unknown as Dependencies["diff"];
      const patch = yield* patchFor(implementation, diff);
      const task: CoordinatorTask = {
        id: "task",
        generation: 1,
        threadId: implementation.id,
        status: "succeeded",
        preview: "patch",
        evidence: patch.evidence,
        request: { kind: "implementation", title: "work", model: run.model, target: "plan" },
      };
      const m = {
        ...(yield* new FakeAgentBridgeHost().shape.readSnapshot),
        threads: [implementation],
      };
      assert.equal(yield* readEvidence(task, m, diff), text);
      text += "\n+changed";
      assert.isTrue(yield* Effect.isFailure(readEvidence(task, m, diff)));
      truncated = true;
      assert.isTrue(yield* Effect.isFailure(patchFor(implementation, diff)));
    }),
  );
});
