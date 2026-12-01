import type { OrchestrationThreadActivity, TurnId, UserInputQuestion } from "@t3tools/contracts";
import { isIgnorableCodexProcessStderrMessage } from "@t3tools/shared/codexStderr";
import { automationToolSurface } from "@t3tools/shared/computerAction";
import {
  REASONING_STATUS_ACTIVITY_KIND,
  readToolActivityPayload,
} from "@t3tools/shared/orchestrationActivityPayload";

import type { RuntimeWarningVisibility } from "../appSettings";
import { readUsageLimitActivityDisplay } from "../lib/usageLimits";
import {
  asTrimmedString,
  extractWorkLogItemType,
  inferWorkLogStatus,
  workLogPayload,
} from "./payload";

function isFailedToolActivity(activity: OrchestrationThreadActivity): boolean {
  const status = inferWorkLogStatus(activity, readToolActivityPayload(activity.payload)?.status);
  return status === "failed" || status === "declined" || activity.tone === "error";
}

/** Claude's AskUserQuestion tool row repeats what the Q&A card already shows. */
function isQuestionToolActivity(activity: OrchestrationThreadActivity): boolean {
  if (!activity.kind.startsWith("tool.")) return false;
  const toolPayload = readToolActivityPayload(activity.payload);
  return (
    toolPayload?.itemType === "dynamic_tool_call" &&
    /^askuserquestion\s*:/i.test(toolPayload.detail ?? "")
  );
}

function isCommandToolLifecycleActivity(activity: OrchestrationThreadActivity): boolean {
  if (
    activity.kind !== "tool.started" &&
    activity.kind !== "tool.updated" &&
    activity.kind !== "tool.completed"
  ) {
    return false;
  }
  const payload =
    activity.payload && typeof activity.payload === "object"
      ? (activity.payload as Record<string, unknown>)
      : null;
  return extractWorkLogItemType(payload) === "command_execution";
}

/** Bookkeeping activities that never become a work log row. */
const NEVER_LOGGED_KINDS: ReadonlySet<string> = new Set([
  "runtime.configured",
  REASONING_STATUS_ACTIVITY_KIND,
  "account.updated",
  "account.rate-limits.updated",
  "task.started",
  "task.completed",
]);

export interface WorkLogCandidateContext {
  readonly userInputQuestions: ReadonlyMap<string, ReadonlyArray<UserInputQuestion>>;
  readonly resolvedUserInputRequestIds: ReadonlySet<string>;
  /** Turns whose questions became Q&A cards. */
  readonly questionRequestTurnIds: ReadonlySet<TurnId>;
  /** The one usage-limit warning or error that stands for each turn. */
  readonly usageLimitRowByTurn: ReadonlyMap<TurnId, OrchestrationThreadActivity>;
  readonly suppressCommandToolLifecycle: boolean;
  readonly runtimeWarningVisibility: RuntimeWarningVisibility;
}

/** Whether an activity can become a work log row, before retention and mode filters apply. */
export function isWorkLogCandidate(
  activity: OrchestrationThreadActivity,
  context: WorkLogCandidateContext,
): boolean {
  const payload = workLogPayload(activity);

  if (activity.kind === "user-input.requested") {
    // The resolved row carries the questions and the answers.
    const requestId = payload?.requestId;
    if (
      typeof requestId === "string" &&
      context.userInputQuestions.has(requestId) &&
      context.resolvedUserInputRequestIds.has(requestId)
    ) {
      return false;
    }
  }
  // A failed call, or one rejected before any question was asked, keeps its tool row.
  if (
    isQuestionToolActivity(activity) &&
    activity.turnId !== null &&
    context.questionRequestTurnIds.has(activity.turnId) &&
    !isFailedToolActivity(activity)
  ) {
    return false;
  }

  if (
    (activity.kind === "runtime.warning" || activity.kind === "runtime.error") &&
    activity.turnId &&
    readUsageLimitActivityDisplay(payload?.usageLimit) &&
    context.usageLimitRowByTurn.get(activity.turnId)?.id !== activity.id
  ) {
    return false;
  }

  if (context.suppressCommandToolLifecycle && isCommandToolLifecycleActivity(activity)) {
    return false;
  }

  if (activity.kind === "runtime.warning") {
    const message = typeof payload?.message === "string" ? payload.message : "";
    if (isIgnorableCodexProcessStderrMessage(message)) {
      return false;
    }
    const category = asTrimmedString(payload?.category);
    const alwaysVisible =
      category === "guardian" ||
      category === "verification" ||
      category === "protocol" ||
      payload?.actionable === true ||
      readUsageLimitActivityDisplay(payload?.usageLimit) !== null;
    if (!alwaysVisible && context.runtimeWarningVisibility === "hidden") {
      return false;
    }
  }

  if (activity.kind === "tool.started") {
    const toolPayload = readToolActivityPayload(activity.payload);
    // Codex reports MCP calls only as start + completion, so a running computer or
    // preview call needs its start; coalescing folds it into the completion.
    if (
      !toolPayload?.codexCollaborationTool &&
      !(toolPayload?.providerItemId && automationToolSurface(toolPayload))
    ) {
      return false;
    }
  }

  return !NEVER_LOGGED_KINDS.has(activity.kind) && activity.summary !== "Checkpoint captured";
}
