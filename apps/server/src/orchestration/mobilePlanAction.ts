import type { OrchestrationThread } from "@t3tools/contracts";
import {
  findLatestProposedPlan,
  hasActionableProposedPlan,
  isLatestTurnSettled,
} from "@t3tools/shared/threadAttention";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";

export const MOBILE_PLAN_BYTES = 48 * 1024;

export function mobilePlanAction(thread: OrchestrationThread) {
  if (
    thread.interactionMode !== "plan" ||
    thread.proposedPlansOmitted ||
    thread.session?.activeTurnId ||
    thread.session?.status === "starting" ||
    !isLatestTurnSettled(thread.latestTurn, thread.session?.status ?? null)
  )
    return null;
  const plan = findLatestProposedPlan(thread.proposedPlans, thread.latestTurn?.turnId);
  if (
    !plan ||
    plan.turnId !== thread.latestTurn?.turnId ||
    !hasActionableProposedPlan(plan) ||
    Buffer.byteLength(JSON.stringify(plan.planMarkdown)) > MOBILE_PLAN_BYTES
  )
    return null;
  return {
    plan,
    revision: canonicalJsonHash([plan.id, plan.turnId, plan.updatedAt, plan.planMarkdown]),
  };
}
