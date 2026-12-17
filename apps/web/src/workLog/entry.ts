import {
  HtmlRenderReference,
  ProviderItemId,
  type OrchestrationThreadActivity,
  type TurnId,
  type UserInputQuestion,
} from "@t3tools/contracts";
import { deriveNarratedActivityDisplayHints } from "@t3tools/shared/commandSummary";
import { readMcpAppView } from "@t3tools/shared/mcpApp";
import { readToolActivityPayload } from "@t3tools/shared/orchestrationActivityPayload";
import { Schema } from "effect";

import type { RuntimeWarningVisibility } from "../appSettings";
import { mcpToolNameServerKey, resolveMcpServerLabel } from "../lib/mcpServerDisplay";
import { formatUsageLimitActivityLabel, readUsageLimitActivityDisplay } from "../lib/usageLimits";
import { isWorkLogIssue } from "./filters";
import {
  asFiniteNumber,
  asPayloadRecord,
  asTrimmedString,
  asUnknownRecord,
  collapseWhitespace,
  extractWorkLogItemType,
  extractWorkLogRequestKind,
  inferWorkLogStatus,
  normalizeStringList,
  workLogPayload,
} from "./payload";
import type { WorkLogDiagnostic, WorkLogEntry } from "./types";
import {
  isUserInputStillPending,
  userInputAnswerPreview,
  userInputQuestionText,
  userInputResolution,
  workLogUserInput,
} from "./userInput";

/** Real MCP server names from status events, keyed by their flattened tool-name form. */
export function mcpStatusServerNamesByKey(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const activity of activities) {
    if (activity.kind !== "mcp.status.updated") continue;
    const name = asTrimmedString(workLogPayload(activity)?.name);
    if (name) names.set(mcpToolNameServerKey(name), name);
  }
  return names;
}

function asHookOutcome(value: unknown): WorkLogDiagnostic["outcome"] {
  switch (value) {
    case "success":
    case "error":
    case "cancelled":
      return value;
    default:
      return undefined;
  }
}

function isPostToolUseHookEvent(value: string | undefined): boolean {
  return value?.replace(/[^a-z0-9]/giu, "").toLowerCase() === "posttooluse";
}

function providerItemIdFromPayload(
  payload: Record<string, unknown> | null,
): ProviderItemId | undefined {
  const value = asTrimmedString(payload?.providerItemId);
  return value ? ProviderItemId.makeUnsafe(value) : undefined;
}

function diagnosticFromActivity(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
): WorkLogDiagnostic | undefined {
  if (activity.kind === "hook.started" || activity.kind === "hook.completed") {
    const id = asTrimmedString(payload?.hookId);
    if (!id) {
      return undefined;
    }
    const status =
      asTrimmedString(payload?.rawStatus) ??
      asTrimmedString(payload?.outcome) ??
      (activity.kind === "hook.started" ? "running" : "unknown");
    const hookEvent = asTrimmedString(payload?.hookEvent);
    const output = asTrimmedString(payload?.output);
    const rawOutcome = asHookOutcome(payload?.outcome);
    const outcome =
      status === "stopped" &&
      isPostToolUseHookEvent(hookEvent) &&
      (rawOutcome === undefined || rawOutcome === "cancelled")
        ? "success"
        : rawOutcome;
    const handlerType = asTrimmedString(payload?.handlerType);
    const executionMode = asTrimmedString(payload?.executionMode);
    const scope = asTrimmedString(payload?.scope);
    const source = asTrimmedString(payload?.source);
    const sourcePath = asTrimmedString(payload?.sourcePath);
    const displayOrder = asFiniteNumber(payload?.displayOrder);
    const statusMessage = asTrimmedString(payload?.statusMessage);
    const durationMs = asFiniteNumber(payload?.durationMs);
    const providerInstanceId = asTrimmedString(payload?.providerInstanceId);
    return {
      type: "hook",
      id,
      status,
      ...(outcome ? { outcome } : {}),
      ...(hookEvent ? { hookEvent } : {}),
      ...(providerInstanceId ? { providerInstanceId } : {}),
      ...(handlerType ? { handlerType } : {}),
      ...(executionMode ? { executionMode } : {}),
      ...(scope ? { scope } : {}),
      ...(source ? { source } : {}),
      ...(sourcePath ? { sourcePath } : {}),
      ...(displayOrder !== undefined ? { displayOrder } : {}),
      ...(statusMessage ? { statusMessage } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(output ? { output } : {}),
      ...(Array.isArray(payload?.entries) ? { entries: payload.entries } : {}),
    };
  }

  if (
    activity.kind === "approval-review.started" ||
    activity.kind === "approval-review.completed"
  ) {
    const id = asTrimmedString(payload?.reviewId);
    if (!id) {
      return undefined;
    }
    const actionType = asTrimmedString(payload?.actionType);
    const riskLevel = asTrimmedString(payload?.riskLevel);
    const rationale = asTrimmedString(payload?.rationale);
    const durationMs = asFiniteNumber(payload?.durationMs);
    return {
      type: "approval-review",
      id,
      status:
        asTrimmedString(payload?.status) ??
        (activity.kind === "approval-review.started" ? "inProgress" : "unknown"),
      ...(actionType ? { actionType } : {}),
      ...(riskLevel ? { riskLevel } : {}),
      ...(rationale ? { rationale } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }
  return undefined;
}

function extractWorkLogDisplayHints(input: {
  payload: Record<string, unknown> | null;
  toolPayload: ReturnType<typeof readToolActivityPayload>;
  detail?: string;
}): Pick<WorkLogEntry, "lineSummary" | "readPaths" | "searchSummary"> {
  const payloadReadPaths = normalizeStringList(input.payload?.readPaths);
  const payloadLineSummary = asTrimmedString(input.payload?.lineSummary);
  const payloadSearchSummary = asTrimmedString(input.payload?.searchSummary);
  const readPaths = input.toolPayload?.readPaths ?? payloadReadPaths;
  const lineSummary = input.toolPayload?.lineSummary ?? payloadLineSummary;
  const searchSummary = input.toolPayload?.searchSummary ?? payloadSearchSummary;
  const fallbackHints =
    !readPaths && !lineSummary && !searchSummary && input.detail
      ? deriveNarratedActivityDisplayHints(input.detail)
      : null;
  const resolvedReadPaths = readPaths ?? fallbackHints?.readPaths;
  const resolvedLineSummary = lineSummary ?? fallbackHints?.lineSummary;
  const resolvedSearchSummary = searchSummary ?? fallbackHints?.searchSummary;

  return {
    ...(resolvedReadPaths ? { readPaths: resolvedReadPaths } : {}),
    ...(resolvedLineSummary ? { lineSummary: resolvedLineSummary } : {}),
    ...(resolvedSearchSummary ? { searchSummary: resolvedSearchSummary } : {}),
  };
}

function stripTrailingExitCode(value: string): {
  output: string | null;
  exitCode?: number | undefined;
} {
  const trimmed = value.trim();
  const match = /^(?<output>[\s\S]*?)(?:\s*<exited with exit code (?<code>\d+)>)\s*$/i.exec(
    trimmed,
  );
  if (!match?.groups) {
    return {
      output: trimmed.length > 0 ? trimmed : null,
    };
  }
  const exitCode = Number.parseInt(match.groups.code ?? "", 10);
  const normalizedOutput = match.groups.output?.trim() ?? "";
  return {
    output: normalizedOutput.length > 0 ? normalizedOutput : null,
    ...(Number.isInteger(exitCode) ? { exitCode } : {}),
  };
}

function isGenericToolActivitySummary(value: string): boolean {
  return /^(?:tool(?: call)?(?: (?:started|updated))?|tool)$/i.test(value.trim());
}

// Activities keep their identity across store updates, so a streamed append
// reuses every earlier row instead of rebuilding it. Entries are never mutated
// after derivation; later passes copy the ones they change.
const workLogEntryByActivity = new WeakMap<
  OrchestrationThreadActivity,
  { readonly cacheKey: string; readonly entry: WorkLogEntry }
>();

export interface WorkLogEntryContext {
  readonly latestTurnId: TurnId | undefined;
  readonly runtimeWarningVisibility: RuntimeWarningVisibility;
  /** The requests the composer still offers; open Q&A cards follow it when given. */
  readonly pendingUserInputRequestIds: ReadonlySet<string> | undefined;
  readonly userInputQuestions: ReadonlyMap<string, ReadonlyArray<UserInputQuestion>>;
  /** Muse and Pi resolve with a value-free receipt; only these resolutions carry answers. */
  readonly answeredUserInputRequestIds: ReadonlySet<string>;
  readonly toolCallKeyByActivity: ReadonlyMap<OrchestrationThreadActivity, string>;
  readonly toolStartedAtByCallKey: ReadonlyMap<string, string>;
  readonly mcpStatusNamesByKey: ReadonlyMap<string, string>;
}

/** One activity's work log entry, reused while the activity and its cache key are unchanged. */
export function workLogEntryFromActivity(
  activity: OrchestrationThreadActivity,
  context: WorkLogEntryContext,
): WorkLogEntry {
  const {
    latestTurnId,
    runtimeWarningVisibility,
    pendingUserInputRequestIds,
    userInputQuestions,
    answeredUserInputRequestIds,
    toolCallKeyByActivity,
    toolStartedAtByCallKey,
    mcpStatusNamesByKey,
  } = context;
  const payload = workLogPayload(activity);
  const questions =
    (activity.kind === "user-input.resolved" || activity.kind === "user-input.requested") &&
    typeof payload?.requestId === "string"
      ? userInputQuestions.get(payload.requestId)
      : undefined;
  const userInput = !questions
    ? undefined
    : activity.kind === "user-input.requested"
      ? workLogUserInput(
          questions,
          undefined,
          isUserInputStillPending(
            String(payload?.requestId),
            activity.turnId,
            latestTurnId,
            pendingUserInputRequestIds,
          )
            ? "pending"
            : "unanswered",
        )
      : userInputResolution(payload, answeredUserInputRequestIds, questions);
  // "User input submitted" buries what was asked: lead with the question and keep the
  // answer as the row's detail.
  const answeredQuestion =
    activity.kind === "user-input.resolved" ? userInputQuestionText(questions) : "";
  const toolCallKey = toolCallKeyByActivity.get(activity);
  const toolStartedAt = toolCallKey ? toolStartedAtByCallKey.get(toolCallKey) : undefined;
  const startedAt = toolStartedAt && toolStartedAt < activity.createdAt ? toolStartedAt : undefined;
  // Only these inputs depend on more than the activity itself.
  const toolPayload = readToolActivityPayload(activity.payload);
  const mcpServerLabel = toolPayload?.mcpServerName
    ? resolveMcpServerLabel(toolPayload.mcpServerName, mcpStatusNamesByKey)
    : null;
  const cacheKey =
    activity.kind === "runtime.warning"
      ? runtimeWarningVisibility
      : JSON.stringify([userInput ?? null, answeredQuestion, startedAt ?? null, mcpServerLabel]);
  const cached = workLogEntryByActivity.get(activity);
  if (cached?.cacheKey === cacheKey) {
    return cached.entry;
  }
  const diagnostic = diagnosticFromActivity(activity, payload);
  const warningCategory = asTrimmedString(payload?.category);
  const usageLimit =
    activity.kind === "runtime.warning" || activity.kind === "runtime.error"
      ? readUsageLimitActivityDisplay(payload?.usageLimit)
      : null;
  const label = usageLimit
    ? formatUsageLimitActivityLabel(usageLimit)
    : diagnostic?.type === "hook" &&
        diagnostic.status === "stopped" &&
        diagnostic.outcome === "success"
      ? `${diagnostic.hookEvent ?? "postToolUse"} hook applied output replacement`
      : toolPayload?.title && isGenericToolActivitySummary(activity.summary)
        ? toolPayload.title
        : activity.kind === "runtime.warning" &&
            (runtimeWarningVisibility === "full" ||
              warningCategory === "guardian" ||
              warningCategory === "verification" ||
              warningCategory === "protocol" ||
              payload?.actionable === true)
          ? typeof payload?.message === "string" && payload.message.length > 0
            ? payload.message
            : activity.summary
          : activity.summary;
  const answerPreview = answeredQuestion ? userInputAnswerPreview(payload?.answers) : "";
  const entry: WorkLogEntry = {
    ...(typeof payload?.requestId === "string" ? { requestId: payload.requestId } : {}),
    id: activity.id,
    createdAt: activity.createdAt,
    label: answeredQuestion && answerPreview ? answeredQuestion : label,
    tone: usageLimit || activity.tone === "approval" ? "info" : activity.tone,
    activityKind: activity.kind,
    ...(answeredQuestion && answerPreview ? { detail: answerPreview } : {}),
    ...(userInput ? { userInput } : {}),
    ...(startedAt ? { startedAt } : {}),
  };
  if (
    activity.kind === "runtime.warning" &&
    asPayloadRecord(payload?.detail)?.noticeTitle &&
    typeof payload?.message === "string"
  )
    entry.detail = payload.message;
  if (activity.kind === "native.aside") {
    const aside = payload?.nativeAside as Record<string, unknown> | undefined;
    entry.label = "Aside: " + String(aside?.question ?? "");
    entry.detail =
      typeof aside?.text === "string"
        ? aside.text
        : "No text answer; ask as a normal message instead.";
  }
  if (activity.kind === "mcpApp") {
    const app = readMcpAppView(payload);
    if (app) entry.mcpApp = app;
  }
  if (activity.kind === "htmlRender") {
    const parsed = Schema.decodeUnknownOption(HtmlRenderReference)(payload?.htmlRender);
    if (parsed._tag === "Some") entry.htmlRender = parsed.value;
  }
  if (activity.turnId) {
    entry.turnId = activity.turnId;
  }
  const itemType = extractWorkLogItemType(payload);
  const requestKind = extractWorkLogRequestKind(payload);
  const detailSource =
    toolPayload?.detail ??
    (payload && typeof payload.detail === "string" && payload.detail.length > 0
      ? payload.detail
      : undefined);
  if (detailSource) {
    const detail = stripTrailingExitCode(detailSource).output;
    if (detail) {
      entry.detail = detail;
    }
  } else if (activity.kind === "runtime.error" && !usageLimit) {
    // The row label is the generic "Runtime error"; the retained message says what failed.
    const message = asTrimmedString(payload?.message);
    if (message && collapseWhitespace(message) !== collapseWhitespace(entry.label)) {
      entry.detail = message;
    }
  }
  if (toolPayload?.command) {
    entry.command = toolPayload.command;
  }
  if (toolPayload?.providerItemId) {
    entry.providerItemId = toolPayload.providerItemId;
  }
  const payloadProviderItemId = providerItemIdFromPayload(payload);
  if (diagnostic && payloadProviderItemId) {
    entry.parentProviderItemId = payloadProviderItemId;
  }
  const displayHints = extractWorkLogDisplayHints({
    payload,
    toolPayload,
    ...(entry.detail ? { detail: entry.detail } : {}),
  });
  if (displayHints.readPaths && displayHints.readPaths.length > 0) {
    entry.readPaths = displayHints.readPaths;
  }
  if (displayHints.lineSummary) {
    entry.lineSummary = displayHints.lineSummary;
  }
  if (displayHints.searchSummary) {
    entry.searchSummary = displayHints.searchSummary;
  }
  if (toolPayload?.changedFiles && toolPayload.changedFiles.length > 0) {
    entry.changedFiles = toolPayload.changedFiles;
  }
  if (toolPayload?.imagePath) entry.imagePath = toolPayload.imagePath;
  if (toolPayload?.title) {
    entry.toolTitle = toolPayload.title;
  }
  const inferredStatus = inferWorkLogStatus(activity, toolPayload?.status);
  if (inferredStatus) {
    entry.status = inferredStatus;
  }
  if (toolPayload?.fileChangeId) {
    entry.fileChangeId = toolPayload.fileChangeId;
  }
  if (itemType) {
    entry.itemType = itemType;
  }
  if (requestKind) {
    entry.requestKind = requestKind;
  }
  if (toolPayload?.subagentType) {
    entry.subagentType = toolPayload.subagentType;
  }
  if (toolPayload?.subagentDescription) {
    entry.subagentDescription = toolPayload.subagentDescription;
  }
  if (toolPayload?.subagentPrompt) {
    entry.subagentPrompt = toolPayload.subagentPrompt;
  }
  if (toolPayload?.subagentResult) {
    entry.subagentResult = toolPayload.subagentResult;
  }
  if (toolPayload?.subagentModel) {
    entry.subagentModel = toolPayload.subagentModel;
  }
  if (toolPayload?.reasoningEffort) entry.reasoningEffort = toolPayload.reasoningEffort;
  if (toolPayload?.subagentThreadId) {
    entry.subagentThreadId = toolPayload.subagentThreadId;
  }
  if (toolPayload?.subagentPath) {
    entry.subagentPath = toolPayload.subagentPath;
  }
  if (toolPayload?.subagentSenderThreadId) {
    entry.subagentSenderThreadId = toolPayload.subagentSenderThreadId;
  }
  if (toolPayload?.subagentReceiverThreadIds && toolPayload.subagentReceiverThreadIds.length > 0) {
    entry.subagentReceiverThreadIds = toolPayload.subagentReceiverThreadIds;
  }
  if (toolPayload?.codexCollaborationTool) {
    entry.codexCollaborationTool = toolPayload.codexCollaborationTool;
  }
  if (toolPayload?.subagentStates && toolPayload.subagentStates.length > 0) {
    entry.subagentStates = toolPayload.subagentStates;
  }
  if (toolPayload?.subagentStatesTruncated) {
    entry.subagentStatesTruncated = true;
  }
  if (toolPayload?.mcpServerName) {
    entry.mcpServerName = toolPayload.mcpServerName;
    if (mcpServerLabel) entry.mcpServerLabel = mcpServerLabel;
  }
  if (toolPayload?.computerTool === true) entry.computerTool = true;
  if (toolPayload?.computerTool === true && toolPayload.computerStep) {
    entry.computerStep = toolPayload.computerStep;
  }
  if (toolPayload?.mcpToolName) {
    entry.mcpToolName = toolPayload.mcpToolName;
  }
  if (toolPayload?.mcpInput) {
    entry.mcpInput = toolPayload.mcpInput;
  }
  if (toolPayload?.mcpResult) {
    entry.mcpResult = toolPayload.mcpResult;
  }
  if (toolPayload?.mcpImages) {
    entry.mcpImages = toolPayload.mcpImages;
  }
  if (toolPayload?.mcpImagesOmitted) {
    entry.mcpImagesOmitted = toolPayload.mcpImagesOmitted;
  }
  if (diagnostic) {
    entry.diagnostic = diagnostic;
    entry.category = diagnostic.type === "hook" ? "hook" : "review";
  } else if (toolPayload || entry.mcpApp) {
    entry.category = "tool";
  } else if (
    activity.kind === "runtime.warning" ||
    activity.kind === "runtime.error" ||
    activity.kind === "auth.status" ||
    activity.kind === "config.warning"
  ) {
    entry.category = "issue";
  } else {
    entry.category = "other";
  }
  if (activity.kind === "runtime.warning" && warningCategory) {
    entry.warningCategory = warningCategory;
  }
  if (activity.kind === "runtime.warning") {
    const detail = asUnknownRecord(payload?.detail);
    const warningProtocolMethod =
      asTrimmedString(payload?.protocolMethod) ??
      asTrimmedString(detail?.method) ??
      asTrimmedString(detail?.requestMethod);
    const warningProtocolValue =
      asTrimmedString(payload?.protocolValue) ??
      asTrimmedString(detail?.itemType) ??
      asTrimmedString(detail?.type) ??
      asTrimmedString(detail?.kind);
    if (warningProtocolMethod) {
      entry.warningProtocolMethod = warningProtocolMethod;
    }
    if (warningProtocolValue) {
      entry.warningProtocolValue = warningProtocolValue;
    }
  }
  entry.isIssue = usageLimit !== null || isWorkLogIssue(entry);
  if (usageLimit) entry.usageLimited = true;
  workLogEntryByActivity.set(activity, { cacheKey, entry });
  return entry;
}
