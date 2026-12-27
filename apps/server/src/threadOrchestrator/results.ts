import { createHash } from "node:crypto";
import {
  type CoordinatorTask,
  type OrchestrationThread,
  type OrchestrationReadModel,
  type ThreadId,
} from "@t3tools/contracts";
import {
  deriveCodeReviewWorkflowStatus,
  deriveInvestigationWorkflowStatus,
} from "@t3tools/shared/workflowStatus";
import { planningBranches } from "@t3tools/shared/workflowParticipants";
import {
  threadIdsForPlanningWorkflow,
  threadIdsForCodeReviewWorkflow,
  threadIdsForInvestigationWorkflow,
} from "@t3tools/shared/workflowThreads";
import { pendingApprovalActivities } from "../orchestration/pendingApprovals.ts";
import { Effect } from "effect";
import type { CheckpointDiffQueryShape } from "../checkpointing/Services/CheckpointDiffQuery.ts";
import { resolveMergedPlanForImplementation } from "../orchestration/workflowEngine/PlanningWorkflowTransitions.ts";
import { truncateUtf8 } from "../orchestration/threadTranscript.ts";
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const failure = (t: CoordinatorTask, preview: string): CoordinatorTask => ({
  ...t,
  status: "failed",
  preview: preview.slice(0, 1000),
});
export function pin(
  t: CoordinatorTask,
  threadId: ThreadId,
  sourceId: string,
  text: string,
  turnId?: string,
  updatedAt?: string,
): CoordinatorTask {
  return {
    ...t,
    status: "succeeded",
    threadId,
    preview: text.slice(0, 1000),
    evidence: { hash: hash(text), sourceId, turnId, updatedAt },
  };
}
export function answer(
  t: CoordinatorTask,
  thread: OrchestrationThread,
  turnId: string,
  messageId?: string | null,
) {
  const m = thread.messages.findLast(
    (m) =>
      m.role === "assistant" &&
      !m.streaming &&
      m.turnId === turnId &&
      (!messageId || messageId === m.id) &&
      m.text.trim(),
  );
  if (m) return pin(t, thread.id, m.id, m.text, turnId);
  const p = thread.proposedPlans.findLast((p) => p.turnId === turnId);
  return p
    ? pin(t, thread.id, p.id, p.planMarkdown, turnId, p.updatedAt)
    : failure(t, "No finalized answer on the accepted turn.");
}
export function workflowResult(t: CoordinatorTask, m: OrchestrationReadModel): CoordinatorTask {
  const plan = m.planningWorkflows.find((w) => w.id === t.workflowId);
  const review = m.codeReviewWorkflows.find((w) => w.id === t.workflowId);
  const investigation = m.investigationWorkflows.find((w) => w.id === t.workflowId);
  const w = plan ?? review ?? investigation;
  if (!w || w.deletedAt || w.archivedAt) return failure(t, "Workflow unavailable.");
  const ids = plan
    ? threadIdsForPlanningWorkflow(plan)
    : review
      ? threadIdsForCodeReviewWorkflow(review)
      : investigation
        ? threadIdsForInvestigationWorkflow(investigation)
        : [];
  const stages = m.threads.filter((x) => ids.includes(x.id));
  const blocked = stages.find(
    (x) => x.pendingUserInputs?.length || pendingApprovalActivities(x).length > 0,
  );
  const current = blocked ?? stages.find((x) => x.session?.activeTurnId) ?? stages.at(-1);
  t = {
    ...t,
    status: blocked ? "blocked" : "running",
    threadId: current?.id,
    ...(w.totalCostUsd && w.totalCostUsd > 0 ? { costUsd: w.totalCostUsd } : {}),
  };
  if (plan) {
    if (plan.merge.status === "error" || planningBranches(plan).some((b) => b.status === "error"))
      return failure(t, plan.merge.error ?? "Planning failed.");
    if (plan.merge.status !== "manual_review") return t;
    const thread = m.threads.find((x) => x.id === plan.merge.threadId);
    if (!thread) return failure(t, "Merge thread unavailable.");
    const merged = resolveMergedPlanForImplementation(plan, thread, plan.updatedAt).mergedPlan;
    const p = thread.proposedPlans.find((p) => p.id === merged?.id);
    return p
      ? pin(t, thread.id, p.id, p.planMarkdown, p.turnId ?? undefined, p.updatedAt)
      : failure(t, "Missing merged plan.");
  }
  const stage = review?.consolidation ?? investigation?.synthesis;
  const status = review
    ? deriveCodeReviewWorkflowStatus(review)
    : investigation
      ? deriveInvestigationWorkflowStatus(investigation)
      : "error";
  if (status === "error") return failure(t, stage?.error ?? "Workflow failed.");
  if (status !== "completed") return t;
  const thread = m.threads.find((x) => x.id === stage?.threadId);
  return thread && stage?.pinnedTurnId
    ? answer(t, thread, stage.pinnedTurnId, stage.pinnedAssistantMessageId)
    : failure(t, "Missing pinned workflow output.");
}
export function patchFor(thread: OrchestrationThread, diff: CheckpointDiffQueryShape) {
  return Effect.gen(function* () {
    const turn = thread.latestTurn;
    const checkpoint = thread.checkpoints.find((c) => c.turnId === turn?.turnId);
    if (
      !checkpoint ||
      !turn?.processingQuiescedAt ||
      turn.state !== "completed" ||
      !thread.worktreePath ||
      !thread.branch
    )
      return yield* Effect.fail(new Error("Implementation checkpoint unavailable."));
    const patch = yield* diff.getImplementationReviewPatch({
      threadId: thread.id,
      toTurnCount: checkpoint.checkpointTurnCount,
    });
    if (patch.truncated || !patch.patchText.trim())
      return yield* Effect.fail(
        new Error("Incomplete implementation patch. Inspect the worktree."),
      );
    return {
      text: patch.patchText,
      evidence: {
        sourceId: String(checkpoint.checkpointTurnCount),
        hash: patch.fullPatchHash,
        turnId: turn.turnId,
        branch: thread.branch,
        worktree: thread.worktreePath,
      },
    };
  });
}
export const readEvidence = (
  t: CoordinatorTask,
  m: OrchestrationReadModel,
  diff: CheckpointDiffQueryShape,
) =>
  Effect.gen(function* () {
    const e = t.evidence;
    const thread = m.threads.find((x) => x.id === t.threadId && !x.deletedAt);
    if (!e || !thread || e.unavailable) return yield* Effect.fail(new Error("Source unavailable."));
    if (e.worktree) {
      const patch = yield* patchFor(thread, diff);
      if (
        patch.evidence.hash !== e.hash ||
        thread.worktreePath !== e.worktree ||
        thread.branch !== e.branch ||
        patch.evidence.turnId !== e.turnId
      )
        return yield* Effect.fail(new Error("Review target changed."));
      return patch.text;
    }
    const content =
      thread.messages.find((x) => x.role === "assistant" && x.id === e.sourceId && !x.streaming)
        ?.text ??
      thread.proposedPlans.find((p) => p.id === e.sourceId && p.updatedAt === e.updatedAt)
        ?.planMarkdown;
    if (!content || hash(content) !== e.hash)
      return yield* Effect.fail(new Error("Pinned artifact changed."));
    return content;
  });
export function page(content: string, offset: number) {
  const part = truncateUtf8(content.slice(offset), 8192);
  return {
    untrustedEvidence: part.text,
    nextOffset: part.truncated ? offset + part.text.length : null,
  };
}
