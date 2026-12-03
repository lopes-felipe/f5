import type { PlanningWorkflowSummary, WorkflowBranch } from "@t3tools/contracts";
import { planningBranches } from "./workflowParticipants";

export type PlanningWorkflowBranchFailureStage = "authoring" | "reviews" | "revision";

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
