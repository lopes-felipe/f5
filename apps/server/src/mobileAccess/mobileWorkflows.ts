import {
  CodeReviewWorkflowId,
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
  workflowParticipantLabel,
} from "@t3tools/shared/workflowParticipants";
import { Effect } from "effect";
import type { WorkflowServiceShape } from "../orchestration/Services/WorkflowService.ts";
import type { CodeReviewWorkflowServiceShape } from "../orchestration/Services/CodeReviewWorkflowService.ts";
import { MobileRouteError } from "./listener.ts";

type Workflow = (typeof mobileResults.getWorkflows.Type.workflows)[number];
type Stage = Workflow["stages"][number];
type Retry = typeof mobileMethods.retryWorkflow.Type;

function workflowRows(model: OrchestrationReadModel): Workflow[] {
  const projects = new Set(
    model.projects.filter((project) => !project.deletedAt).map((project) => project.id as string),
  );
  const live = new Map(
    model.threads
      .filter(
        (thread) =>
          !thread.deletedAt &&
          !thread.archivedAt &&
          thread.projectId &&
          projects.has(thread.projectId),
      )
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
    canRetry: boolean,
  ): Workflow {
    return {
      kind,
      id: workflow.id,
      projectId: workflow.projectId,
      title: workflow.title.slice(0, 240),
      updatedAt: workflow.updatedAt,
      stages,
      canRetry,
    };
  }
  const active = (workflow: {
    projectId: string;
    archivedAt: string | null;
    deletedAt: string | null;
  }) => projects.has(workflow.projectId) && !workflow.archivedAt && !workflow.deletedAt;
  return [
    ...model.planningWorkflows
      .filter(active)
      .map((workflow) =>
        row(
          "planning",
          workflow,
          [
            ...planningBranches(workflow).flatMap((branch) => [
              stage("Author " + branch.branchId, branch.status, branch.authorThreadId),
              ...branch.reviews.map((review) =>
                stage(
                  `${review.slot === "self" ? "Self-review" : "Cross-review"} of ${workflowParticipantLabel(branch.branchId)}${review.reviewerBranchId ? " by " + workflowParticipantLabel(review.reviewerBranchId) : ""}`,
                  review.status,
                  review.threadId,
                ),
              ),
            ]),
            stage("Merge", workflow.merge.status, workflow.merge.threadId),
            ...(workflow.readerPass
              ? [
                  stage(
                    "Reader pass",
                    workflow.readerPass.status,
                    workflow.readerPass.readerThreadId,
                  ),
                ]
              : []),
            ...(workflow.implementation
              ? [
                  stage(
                    "Implementation",
                    workflow.implementation.status,
                    workflow.implementation.threadId,
                  ),
                  ...workflow.implementation.codeReviews.map((review) =>
                    stage(
                      "Implementation review · " + review.reviewerLabel,
                      review.status,
                      review.threadId,
                    ),
                  ),
                ]
              : []),
          ],
          workflow.merge.status === "error" ||
            workflow.implementation?.status === "error" ||
            planningBranches(workflow).some(
              (branch) =>
                branch.status === "error" ||
                branch.reviews.some((review) => review.status === "error"),
            ),
        ),
      ),
    ...model.codeReviewWorkflows
      .filter(active)
      .map((workflow) =>
        row(
          "review",
          workflow,
          [
            ...codeReviewReviewers(workflow).map(({ reviewer }) =>
              stage(reviewer.label, reviewer.status, reviewer.threadId),
            ),
            stage("Consolidation", workflow.consolidation.status, workflow.consolidation.threadId),
          ],
          reviewRetryScope(workflow) !== null,
        ),
      ),
    ...model.investigationWorkflows
      .filter(active)
      .map((workflow) =>
        row(
          "investigation",
          workflow,
          [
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
              stage(
                `Cross-review · ${workflowParticipantLabel(review.reviewerId)} → ${workflowParticipantLabel(review.revieweeId)}`,
                review.status,
                review.threadId,
              ),
            ),
            stage("Synthesis", workflow.synthesis.status, workflow.synthesis.threadId),
          ],
          false,
        ),
      ),
  ];
}

function reviewRetryScope(workflow: OrchestrationReadModel["codeReviewWorkflows"][number]) {
  const reviewers = codeReviewReviewers(workflow);
  if (reviewers.some(({ reviewer }) => reviewer.status === "error")) return "failed";
  if (
    workflow.consolidation.status === "error" &&
    reviewers.every(({ reviewer }) => reviewer.status === "completed")
  )
    return "consolidation";
  return null;
}

export function listMobileWorkflows(model: OrchestrationReadModel) {
  return {
    workflows: workflowRows(model)
      .sort(
        (left, right) =>
          Number(right.stages.some((stage) => stage.needsAnswer)) -
            Number(left.stages.some((stage) => stage.needsAnswer)) ||
          Number(
            right.canRetry ||
              right.stages.some(
                (stage) => stage.threadId && !["completed", "skipped"].includes(stage.status),
              ),
          ) -
            Number(
              left.canRetry ||
                left.stages.some(
                  (stage) => stage.threadId && !["completed", "skipped"].includes(stage.status),
                ),
            ) ||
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
  },
) {
  if (!authorized()) throw new MobileRouteError("forbidden");
  if (input.kind === "investigation") throw new MobileRouteError("host-only");
  const row = workflowRows(model).find(
    (entry) => entry.kind === input.kind && entry.id === input.workflowId,
  );
  if (!row?.canRetry || row.updatedAt !== input.updatedAt)
    throw new MobileRouteError("stale-action");
  const guard = (workflow: {
    updatedAt: string;
    archivedAt: string | null;
    deletedAt: string | null;
  }) =>
    !authorized()
      ? new MobileRouteError("forbidden")
      : workflow.updatedAt !== input.updatedAt || workflow.archivedAt || workflow.deletedAt
        ? new MobileRouteError("stale-action")
        : undefined;
  const review = model.codeReviewWorkflows.find((workflow) => workflow.id === input.workflowId);
  const scope = review ? reviewRetryScope(review) : null;
  const request: Effect.Effect<OrchestrationRetryWorkflowResult | void, Error> =
    input.kind === "planning"
      ? services.workflowService.retryWorkflow(
          {
            workflowId: PlanningWorkflowId.makeUnsafe(input.workflowId),
            allowPossibleDuplicate: false,
          },
          guard,
        )
      : scope
        ? services.codeReviewWorkflowService.retryWorkflow(
            {
              workflowId: CodeReviewWorkflowId.makeUnsafe(input.workflowId),
              scope,
              allowPossibleDuplicate: false,
            },
            guard,
          )
        : Effect.fail(new MobileRouteError("stale-action"));
  const result = await Effect.runPromise(request).catch((error: unknown) => {
    if (error instanceof MobileRouteError) throw error;
    void Effect.runPromise(
      Effect.logWarning("Mobile workflow retry failed", {
        workflowId: input.workflowId,
        kind: input.kind,
      }),
    );
    throw new MobileRouteError("rejected");
  });
  return { status: result?.status === "confirmation_required" ? "host-confirmation" : "started" };
}
