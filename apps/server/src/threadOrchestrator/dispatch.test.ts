import { assert, it } from "@effect/vitest";
import { Effect, Schema, Layer } from "effect";
import { mkdtempSync, writeFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { GitCoreTestLive } from "../git/testLayers.ts";
import { GitCore } from "../git/Services/GitCore.ts";
import { GitServiceLive } from "../git/Layers/GitService.ts";
import { ServerConfig } from "../config.ts";
import { canonicalWorktreePath } from "../git/worktreePaths.ts";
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
import { workflowResult, readEvidence, patchFor, hash, pin } from "./results.ts";
import { reserve } from "./decisions.ts";
import { updatePlanningBranch } from "@t3tools/shared/workflowParticipants";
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
it("detects live edits and commits in an approved symlinked worktree even when checkpoint metadata is unchanged", async () => {
  // Resolve Windows short names in TEMP just as fs.promises.realpath does for the junction.
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "coordinator-drift-")));
  const repo = join(home, "repo");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, stdio: "pipe" },
    );
  try {
    git(home, "init", "-b", "main", repo);
    git(repo, "commit", "--allow-empty", "-m", "base");
    symlinkSync(home, join(home, "alias"), process.platform === "win32" ? "junction" : "dir");
    const destination = await canonicalWorktreePath(join(home, "alias", "implementation"));
    assert.equal(destination, join(home, "implementation"));
    const layer = GitCoreTestLive.pipe(
      Layer.provide(ServerConfig.layerTest(repo, { prefix: "coordinator-git-" })),
      Layer.provide(GitServiceLive),
      Layer.provide(NodeServices.layer),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const core = yield* GitCore;
        const branch = "f5/feat/drift";
        yield* core.createWorktree({
          cwd: repo,
          path: destination,
          branch: "main",
          newBranch: branch,
          resolveAvailableNewBranch: false,
        });
        const file = join(destination, "file");
        writeFileSync(file, "first");
        const turnId = TurnId.makeUnsafe("work");
        const child = thread("work", "p", {
          branch,
          worktreePath: destination,
          checkpoints: [{ turnId, checkpointTurnCount: 1, status: "ready" } as never],
          latestTurn: { turnId, state: "completed", processingQuiescedAt: at } as never,
        });
        const diff = {
          getImplementationReviewPatch: () =>
            Effect.succeed({ patchText: "first", fullPatchHash: hash("first"), truncated: false }),
        } as unknown as Dependencies["diff"];
        const pinned = yield* patchFor(child, diff, core);
        const task: CoordinatorTask = {
          id: "i",
          generation: 1,
          status: "succeeded",
          threadId: child.id,
          preview: "first",
          request: { kind: "implementation", title: "Implement", target: "plan", model: run.model },
          evidence: pinned.evidence,
        };
        const m = { ...(yield* new FakeAgentBridgeHost().shape.readSnapshot), threads: [child] };
        assert.equal(yield* readEvidence(task, m, diff, core), "first");
        writeFileSync(file, "other");
        assert.isTrue(yield* Effect.isFailure(readEvidence(task, m, diff, core)));
        git(destination, "add", "file");
        git(destination, "commit", "-m", "manual edit");
        assert.isTrue(yield* Effect.isFailure(readEvidence(task, m, diff, core)));
      }).pipe(Effect.provide(layer)),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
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
        const retries: boolean[] = [];
        let revised = "";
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
                createWorkflow: (input: { requirementPrompt: string }) =>
                  Effect.sync(() => {
                    revised = input.requirementPrompt;
                    return "coordinated-revised";
                  }),
                retryWorkflow: (input: { workflowId: string; allowPossibleDuplicate: boolean }) =>
                  Effect.sync(() => {
                    assert.equal(input.workflowId, task.workflowId);
                    retries.push(input.allowPossibleDuplicate);
                    return {
                      status: input.allowPossibleDuplicate ? "retried" : "confirmation_required",
                    };
                  }),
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
        const failedReview = updatePlanningBranch(w, "a", (branch) => ({
          ...branch,
          status: "reviews_requested" as const,
          reviews: [{ status: "error", error: "review failed" } as never],
        }));
        const failedSnapshot = { ...m, planningWorkflows: [failedReview] };
        const failed = workflowResult(task, failedSnapshot);
        assert.equal(failed.status, "failed");
        const retry = reserve(
          { ...r, generation: 2, tasks: [failed] },
          {
            kind: "delegate",
            rationale: "Retry failed reviewer",
            tasks: [{ kind: "retry", title: "Retry reviewer", target: task.id }],
          },
          () => "retry",
        );
        const attempt = retry.tasks[1]!;
        assert.equal(yield* dispatch.launch(retry, attempt, failedSnapshot), "confirmation");
        assert.isTrue(
          yield* dispatch.launch(retry, { ...attempt, duplicateConfirmed: true }, failedSnapshot),
        );
        assert.deepEqual(retries, [false, true]);
        const longPlan = snapshot("Detail ".repeat(800) + "Preserve the final constraint");
        const source = workflowResult(task, longPlan);
        const revision = reserve(
          { ...r, generation: 2, tasks: [source] },
          {
            kind: "delegate",
            rationale: "Revise",
            tasks: [{ kind: "follow_up", title: "Revision", target: task.id, prompt: "Add tests" }],
          },
          () => "revised",
        );
        assert.isTrue(yield* dispatch.launch(revision, revision.tasks[1]!, longPlan));
        assert.include(revised, "Preserve the final constraint");
        assert.include(revised, "Add tests");
        assert.include(revised, "Read f5://thread/");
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
        modelSelection: run.model,
        branch: "f5/feat/impl",
        worktreePath: "/fixture/worktree",
        checkpoints: [{ turnId, checkpointTurnCount: 2, status: "ready" } as never],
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
      let changes = "one";
      const git = {
        inspectCheckout: () =>
          Effect.succeed({
            headSha: "head",
            changesFingerprint: changes,
            canonicalRoot: implementation.worktreePath,
            branch: implementation.branch,
          }),
      } as unknown as Dependencies["git"];
      const patch = yield* patchFor(implementation, diff, git);
      const task: CoordinatorTask = {
        id: "task",
        generation: 1,
        threadId: implementation.id,
        status: "succeeded",
        preview: "patch",
        evidence: patch.evidence,
        request: { kind: "implementation", title: "work", model: run.model, target: "plan" },
      };
      const fake = new FakeAgentBridgeHost();
      const planText = "Check navigation. ".repeat(120) + "Keep keyboard shortcuts.";
      const merge = thread("merge", "p", {
        proposedPlans: [{ id: "merged", updatedAt: at, planMarkdown: planText } as never],
      });
      fake.projects = [project("p", run.checkout)];
      const m = { ...(yield* fake.shape.readSnapshot), threads: [implementation, merge] };
      const plan = pin(
        {
          id: "plan",
          status: "running",
          generation: 1,
          preview: "",
          request: {
            kind: "planning",
            title: "Plan",
            requirement: "Build navigation",
            authors: [run.model, run.model],
            merge: run.model,
          },
        },
        merge.id,
        "merged",
        planText,
        "merge-turn",
        at,
      );
      const reviews: string[] = [];
      const dispatch = makeDispatch({
        sql: yield* SqlClient.SqlClient,
        host: fake.shape,
        git,
        diff,
        local: true,
        desktop: false,
        chrome: () => Effect.succeed(false),
        queue: {} as Dependencies["queue"],
        runtime: Effect.succeed({
          workflows: {
            codeReview: {
              createWorkflow: (
                input: { reviewPrompt: string },
                reservation: { workflowId: string; reviewWorktree: string },
              ) =>
                Effect.sync(() => {
                  assert.equal(reservation.reviewWorktree, implementation.worktreePath);
                  reviews.push(input.reviewPrompt);
                  return reservation.workflowId;
                }),
            },
          },
        }) as unknown as Dependencies["runtime"],
      });
      const review = (r: CoordinatorRun, target: string) =>
        reserve(
          r,
          {
            kind: "delegate",
            rationale: "Review patch",
            tasks: [
              {
                kind: "code_review",
                title: "Review",
                target,
                reviewers: [run.model, run.model],
                consolidation: run.model,
              },
            ],
          },
          () => "review-" + r.generation,
        );
      const first = review({ ...run, generation: 2, tasks: [plan, task] }, task.id);
      assert.isTrue(yield* dispatch.launch(first, first.tasks.at(-1)!, m));
      assert.include(reviews[0]!, "Keep keyboard shortcuts.");
      assert.isTrue(reviews[0]!.endsWith(text));
      const proposal = reserve(
        {
          ...first,
          generation: 3,
          tasks: [plan, task, { ...first.tasks.at(-1)!, status: "succeeded" }],
        },
        {
          kind: "delegate",
          rationale: "Correct tabs",
          tasks: [{ kind: "follow_up", title: "Correct", target: task.id, prompt: "Fix shortcut" }],
        },
        () => "correct",
      );
      const correction = proposal.tasks.at(-1)!;
      const authorization = yield* dispatch.approve(proposal, correction, m);
      assert.include(authorization.question, "Fix shortcut");
      const original = text;
      text += "\n+corrected shortcut";
      const corrected = {
        ...correction,
        status: "succeeded" as const,
        approved: authorization.fingerprint,
        evidence: (yield* patchFor(implementation, diff, git)).evidence,
      };
      const again = review(
        { ...proposal, generation: 4, tasks: [...proposal.tasks.slice(0, -1), corrected] },
        corrected.id,
      );
      assert.isTrue(yield* dispatch.launch(again, again.tasks.at(-1)!, m));
      assert.isTrue(reviews[1]!.endsWith(text));
      text = "x".repeat(120000);
      const oversized = {
        ...corrected,
        evidence: (yield* patchFor(implementation, diff, git)).evidence,
      };
      const tooLarge = review(
        { ...proposal, generation: 4, tasks: [plan, task, oversized] },
        oversized.id,
      );
      assert.isTrue(yield* Effect.isFailure(dispatch.launch(tooLarge, tooLarge.tasks.at(-1)!, m)));
      assert.lengthOf(reviews, 2);
      text = original;
      assert.equal(yield* readEvidence(task, m, diff, git), text);
      changes = "two";
      assert.isTrue(yield* Effect.isFailure(readEvidence(task, m, diff, git)));
      changes = "one";
      text += "\n+changed";
      assert.isTrue(yield* Effect.isFailure(readEvidence(task, m, diff, git)));
      truncated = true;
      assert.isTrue(yield* Effect.isFailure(patchFor(implementation, diff, git)));
    }),
  );
});
