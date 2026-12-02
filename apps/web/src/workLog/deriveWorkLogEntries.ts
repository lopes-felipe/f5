import type { OrchestrationThreadActivity, TurnId } from "@t3tools/contracts";
import { automationToolSurface } from "@t3tools/shared/computerAction";
import { readToolActivityPayload } from "@t3tools/shared/orchestrationActivityPayload";

import type { RuntimeWarningVisibility, WorkLogMode } from "../appSettings";
import { readUsageLimitActivityDisplay } from "../lib/usageLimits";
import { preserveAutomationRunBoundaries } from "./automationRuns";
import { diagnosticCallKeyResolver, providerCallKey } from "./callKeys";
import { isWorkLogCandidate } from "./candidates";
import { pairDiagnosticLifecycles } from "./diagnostics";
import { mcpStatusServerNamesByKey, workLogEntryFromActivity } from "./entry";
import { matchesWorkLogMode } from "./filters";
import { collapseHookApprovalFailures } from "./hookApproval";
import { compareActivitiesByOrder, inferWorkLogStatus, workLogPayload } from "./payload";
import { coalesceProtocolWarnings } from "./protocolWarnings";
import {
  isPlainToolCallActivity,
  settleEarlierTurnEntry,
  shouldKeepHistoricalWorkEntry,
} from "./retention";
import {
  coalesceProviderItemSnapshots,
  dedupeProviderItemWorkLogEntries,
  stripDeliveredDraft,
} from "./snapshots";
import { correlateSubagentActivities } from "./subagents";
import type { WorkLogEntry } from "./types";
import { userInputQuestionsByRequestId } from "./userInput";

/**
 * The work log rows of a thread's activities. Each pass returns the entries it did not
 * change by identity, so timeline rows built from them are reused across derivations.
 */
export function deriveWorkLogEntries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  latestTurnId: TurnId | undefined,
  options?: {
    readonly suppressCommandToolLifecycle?: boolean;
    readonly runtimeWarningVisibility?: RuntimeWarningVisibility;
    readonly mode?: WorkLogMode;
    /** The requests the composer still offers; open Q&A cards follow it when given. */
    readonly pendingUserInputRequestIds?: ReadonlySet<string>;
    /** Keep every work row of finished turns, not only their edits, MCP and automation calls. */
    readonly keepEarlierTurnWork?: boolean;
  },
): WorkLogEntry[] {
  const runtimeWarningVisibility = options?.runtimeWarningVisibility ?? "hidden";
  const mode = options?.mode ?? "essential";
  const keepEarlierTurnWork = options?.keepEarlierTurnWork === true;
  const ordered = [...activities].toSorted(compareActivitiesByOrder);
  // Finished collaboration and MCP calls, and any call that failed or was declined.
  const terminalCallKeys = new Set<string>();
  for (const activity of ordered) {
    const payload = readToolActivityPayload(activity.payload);
    const status = inferWorkLogStatus(activity, payload?.status);
    if (
      payload?.providerItemId &&
      (status === "failed" ||
        status === "declined" ||
        ((payload.codexCollaborationTool || payload.itemType === "mcp_tool_call") &&
          status === "completed"))
    ) {
      terminalCallKeys.add(providerCallKey(activity.turnId, payload.providerItemId));
    }
  }
  const userInputQuestions = userInputQuestionsByRequestId(ordered);
  const mcpStatusNamesByKey = mcpStatusServerNamesByKey(ordered);
  const resolvedUserInputRequestIds = new Set<string>();
  // Muse and Pi resolve with a value-free receipt; only these resolutions carry answers.
  const answeredUserInputRequestIds = new Set<string>();
  const questionRequestTurnIds = new Set<TurnId>();
  // Most `tool.started` activities are filtered out below, so collect start times first.
  const toolStartedAtByCallKey = new Map<string, string>();
  const toolCallKeyByActivity = new Map<OrchestrationThreadActivity, string>();
  for (const activity of ordered) {
    if (activity.kind === "user-input.requested" || activity.kind === "user-input.resolved") {
      const payload = workLogPayload(activity);
      const requestId = typeof payload?.requestId === "string" ? payload.requestId : undefined;
      if (!requestId) continue;
      if (activity.kind === "user-input.requested") {
        if (activity.turnId && userInputQuestions.has(requestId)) {
          questionRequestTurnIds.add(activity.turnId);
        }
        continue;
      }
      // An indeterminate receipt leaves the request open, as `derivePendingUserInputs` does,
      // so its card stays until a final resolution replaces it.
      if (payload?.receipt !== "indeterminate") resolvedUserInputRequestIds.add(requestId);
      if (payload?.answers && typeof payload.answers === "object") {
        answeredUserInputRequestIds.add(requestId);
      }
      continue;
    }
    if (!activity.kind.startsWith("tool.")) continue;
    const providerItemId = readToolActivityPayload(activity.payload)?.providerItemId;
    if (!providerItemId) continue;
    const callKey = providerCallKey(activity.turnId, providerItemId);
    toolCallKeyByActivity.set(activity, callKey);
    const startedAt = toolStartedAtByCallKey.get(callKey);
    if (!startedAt || activity.createdAt < startedAt) {
      toolStartedAtByCallKey.set(callKey, activity.createdAt);
    }
  }
  const isQuestionUserInputActivity = (activity: OrchestrationThreadActivity) => {
    if (activity.kind !== "user-input.requested" && activity.kind !== "user-input.resolved") {
      return false;
    }
    const requestId = workLogPayload(activity)?.requestId;
    return typeof requestId === "string" && userInputQuestions.has(requestId);
  };
  const retainedActivityIds = new Set(
    ordered
      .filter(
        (activity) =>
          (keepEarlierTurnWork && isPlainToolCallActivity(activity)) ||
          shouldKeepHistoricalWorkEntry(activity, latestTurnId, terminalCallKeys) ||
          // Q&A cards stay in the timeline after their turn ends.
          isQuestionUserInputActivity(activity),
      )
      .map((activity) => String(activity.id)),
  );
  // A usage limit arrives as one warning per exhausted window and then as the
  // turn's error; show one row per turn. The error carries the combined reset,
  // so it wins; until it arrives, the latest warning stands in.
  const usageLimitRowByTurn = new Map<TurnId, OrchestrationThreadActivity>();
  for (const activity of ordered) {
    if (
      (activity.kind !== "runtime.warning" && activity.kind !== "runtime.error") ||
      !activity.turnId ||
      !readUsageLimitActivityDisplay(workLogPayload(activity)?.usageLimit)
    ) {
      continue;
    }
    if (
      usageLimitRowByTurn.get(activity.turnId)?.kind !== "runtime.error" ||
      activity.kind === "runtime.error"
    ) {
      usageLimitRowByTurn.set(activity.turnId, activity);
    }
  }
  const candidateContext = {
    userInputQuestions,
    resolvedUserInputRequestIds,
    questionRequestTurnIds,
    usageLimitRowByTurn,
    suppressCommandToolLifecycle: options?.suppressCommandToolLifecycle === true,
    runtimeWarningVisibility,
  };
  const entryContext = {
    latestTurnId,
    runtimeWarningVisibility,
    pendingUserInputRequestIds: options?.pendingUserInputRequestIds,
    userInputQuestions,
    answeredUserInputRequestIds,
    toolCallKeyByActivity,
    toolStartedAtByCallKey,
    mcpStatusNamesByKey,
  };
  const entries = ordered
    .filter((activity) => isWorkLogCandidate(activity, candidateContext))
    .map((activity) => workLogEntryFromActivity(activity, entryContext));

  const deduped = dedupeProviderItemWorkLogEntries(
    coalesceProviderItemSnapshots(correlateSubagentActivities(entries)),
  );
  const paired = pairDiagnosticLifecycles(deduped.map(stripDeliveredDraft));
  const modeFiltered = paired.filter((entry) => matchesWorkLogMode(entry, mode));
  // Runs are delimited while every row is present. The category filter applies when
  // rows render, so work it hides cannot join two runs.
  const filtered = preserveAutomationRunBoundaries(modeFiltered);
  const automationDiagnosticCallKey = diagnosticCallKeyResolver(
    filtered.filter((entry) => automationToolSurface(entry) !== undefined),
  );
  const historical = filtered.filter(
    (entry) =>
      retainedActivityIds.has(entry.id) ||
      (entry.diagnostic !== undefined && automationDiagnosticCallKey(entry) !== undefined),
  );
  const settled = keepEarlierTurnWork
    ? historical.map((entry) => settleEarlierTurnEntry(entry, latestTurnId))
    : historical;
  return coalesceProtocolWarnings(collapseHookApprovalFailures(settled));
}
