import type { PlanningWorkflowSummary, WorkflowBranch } from "@t3tools/contracts";
import { planningBranches } from "./workflowParticipants";

export type PlanningWorkflowBranchFailureStage = "authoring" | "reviews" | "revision";

export const implementationWaitingLabels = {
  work: "Waiting for background tasks",
  results: "Processing background task results",
  implementation: "Waiting for implementation to finish",
} as const;

export function implementationWaitingLabel(stage: PlanningWorkflowSummary["implementation"]) {
  if (stage?.status !== "implementing" && stage?.status !== "applying_reviews") return null;
  return stage.waitingReason ? implementationWaitingLabels[stage.waitingReason] : null;
}

export function canRetryFailedPlanningWorkflow(workflow: PlanningWorkflowSummary): boolean {
  return (
    workflow.readerPass?.status === "error" ||
    workflow.merge.status === "error" ||
    workflow.implementation?.status === "error" ||
    planningBranches(workflow).some(
      (branch) =>
        (branch.status === "error" && !!branch.error) ||
        branch.reviews.some((review) => review.status === "error"),
    )
  );
}

/**
 * Infers the owner of a legacy branch-level error. New records persist
 * authoring/revision failures on errorStage and review failures on reviews.
 */
export function planningWorkflowBranchFailureStage(
  branch: WorkflowBranch,
): PlanningWorkflowBranchFailureStage | null {
  if (branch.status !== "error") {
    return null;
  }
  if (branch.errorStage) {
    return branch.errorStage;
  }
  if (!branch.planTurnId) {
    return "authoring";
  }
  return branch.reviews.length > 0 &&
    branch.reviews.every((review) => review.status === "completed")
    ? "revision"
    : "reviews";
}
