import {
  CodeReviewWorkflowId,
  InvestigationWorkflowId,
  PlanningWorkflowId,
  type OrchestrationReadModel,
  type OrchestrationRetryWorkflowResult,
} from "@t3tools/contracts";
import type { mobileMethods, mobileResults } from "@t3tools/contracts/mobile/v1";
import {
  codeReviewReviewers,
  investigationCrossReviews,
  investigationInvestigators,
  planningBranches,
} from "@t3tools/shared/workflowParticipants";
import { Effect } from "effect";
import type { WorkflowServiceShape } from "../orchestration/Services/WorkflowService.ts";
import type { CodeReviewWorkflowServiceShape } from "../orchestration/Services/CodeReviewWorkflowService.ts";
import type { InvestigationWorkflowServiceShape } from "../orchestration/Services/InvestigationWorkflowService.ts";
import { MobileRouteError } from "./listener.ts";

type Workflow = (typeof mobileResults.getWorkflows.Type.workflows)[number];
type Stage = Workflow["stages"][number];
type Retry = typeof mobileMethods.retryWorkflow.Type;

function workflowRows(model: OrchestrationReadModel): Workflow[] {
  const live = new Map(
    model.threads
      .filter((thread) => !thread.deletedAt && !thread.archivedAt)
      .map((thread) => [thread.id as string, !!thread.pendingUserInputs?.length]),
  );
  const stage = (label: string, status: string, threadId: string | null): Stage => ({
    label: label.slice(0, 100),
    status,
    threadId: threadId && live.has(threadId) ? threadId : null,
    needsAnswer: !!threadId && live.get(threadId) === true,
  });
  function row(
    kind: Workflow["kind"],
    workflow: { id: string; projectId: string; title: string; updatedAt: string },
    stages: Stage[],
  ): Workflow {
    return {
      kind,
      id: workflow.id,
      projectId: workflow.projectId,
      title: workflow.title.slice(0, 240),
      updatedAt: workflow.updatedAt,
      stages,
      canRetry: stages.some((entry) => entry.status === "error" || entry.status === "failed"),
    };
  }
  const active = (workflow: { archivedAt: string | null; deletedAt: string | null }) =>
    !workflow.archivedAt && !workflow.deletedAt;
  return [
    ...model.planningWorkflows
      .filter(active)
      .map((workflow) =>
        row("planning", workflow, [
          ...planningBranches(workflow).flatMap((branch) => [
            stage("Author " + branch.branchId, branch.status, branch.authorThreadId),
            ...branch.reviews.map((review) =>
              stage("Review of " + branch.branchId, review.status, review.threadId),
            ),
          ]),
          stage("Merge", workflow.merge.status, workflow.merge.threadId),
          ...(workflow.readerPass
            ? [stage("Reader pass", workflow.readerPass.status, workflow.readerPass.readerThreadId)]
            : []),
          ...(workflow.implementation
            ? [
                stage(
                  "Implementation",
                  workflow.implementation.status,
                  workflow.implementation.threadId,
                ),
                ...workflow.implementation.codeReviews.map((review) =>
                  stage("Implementation review", review.status, review.threadId),
                ),
              ]
            : []),
        ]),
      ),
    ...model.codeReviewWorkflows
      .filter(active)
      .map((workflow) =>
        row("review", workflow, [
          ...codeReviewReviewers(workflow).map(({ reviewer }) =>
            stage(reviewer.label, reviewer.status, reviewer.threadId),
          ),
          stage("Consolidation", workflow.consolidation.status, workflow.consolidation.threadId),
        ]),
      ),
    ...model.investigationWorkflows
      .filter(active)
      .map((workflow) =>
        row("investigation", workflow, [
          ...investigationInvestigators(workflow).flatMap(({ investigator }) => [
            stage(
              investigator.label,
              investigator.investigationStatus,
              investigator.investigationThreadId,
            ),
            ...(workflow.selfReviewEnabled
              ? [
                  stage(
                    "Self-review · " + investigator.label,
                    investigator.selfReviewStatus,
                    investigator.selfReviewThreadId,
                  ),
                ]
              : []),
          ]),
          ...investigationCrossReviews(workflow).map((review) =>
            stage("Cross-review", review.status, review.threadId),
          ),
          stage("Synthesis", workflow.synthesis.status, workflow.synthesis.threadId),
        ]),
      ),
  ];
}

export function listMobileWorkflows(model: OrchestrationReadModel) {
  return {
    workflows: workflowRows(model)
      .sort(
        (left, right) =>
          Number(right.stages.some((stage) => stage.needsAnswer)) -
            Number(left.stages.some((stage) => stage.needsAnswer)) ||
          right.updatedAt.localeCompare(left.updatedAt) ||
          left.id.localeCompare(right.id),
      )
      .slice(0, 40),
  };
}

export async function retryMobileWorkflow(
  input: Retry,
  model: OrchestrationReadModel,
  authorized: () => boolean,
  services: {
    workflowService: Pick<WorkflowServiceShape, "retryWorkflow">;
    codeReviewWorkflowService: Pick<CodeReviewWorkflowServiceShape, "retryWorkflow">;
    investigationWorkflowService: Pick<InvestigationWorkflowServiceShape, "retryWorkflow">;
  },
) {
  const row = workflowRows(model).find(
    (entry) => entry.kind === input.kind && entry.id === input.workflowId,
  );
  if (!row?.canRetry || row.updatedAt !== input.updatedAt)
    throw new MobileRouteError("stale-action");
  if (!authorized()) throw new MobileRouteError("forbidden");
  const request: Effect.Effect<OrchestrationRetryWorkflowResult | void, Error> =
    input.kind === "planning"
      ? services.workflowService.retryWorkflow({
          workflowId: PlanningWorkflowId.makeUnsafe(input.workflowId),
          allowPossibleDuplicate: false,
        })
      : input.kind === "review"
        ? services.codeReviewWorkflowService.retryWorkflow({
            workflowId: CodeReviewWorkflowId.makeUnsafe(input.workflowId),
            scope: row.stages.slice(0, -1).some((entry) => entry.status === "error")
              ? "failed"
              : "consolidation",
            allowPossibleDuplicate: false,
          })
        : services.investigationWorkflowService.retryWorkflow({
            workflowId: InvestigationWorkflowId.makeUnsafe(input.workflowId),
            scope: "failed",
          });
  const result = await Effect.runPromise(request).catch(() => {
    throw new MobileRouteError("rejected");
  });
  return { status: result?.status === "confirmation_required" ? "host-confirmation" : "started" };
}
