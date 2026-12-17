import {
  AGENT_BRIDGE_TURN_SUBMITTED_ACTIVITY_KIND,
  PROVIDER_CONTEXT_HANDOFF_ACTIVITY_KIND,
  SCHEDULED_TASK_TURN_SUBMITTED_ACTIVITY_KIND,
  WORKSPACE_BRANCH_CHANGED_ACTIVITY_KIND,
  WORKSPACE_NOTE_ACTIVITY_KIND,
  type OrchestrationThreadActivity,
  type TurnId,
} from "@t3tools/contracts";
import { automationToolSurface } from "@t3tools/shared/computerAction";
import { readToolActivityPayload } from "@t3tools/shared/orchestrationActivityPayload";

import { providerCallKey } from "./callKeys";
import { extractWorkLogRequestKind, inferWorkLogStatus } from "./payload";
import type { WorkLogEntry } from "./types";

const ALWAYS_VISIBLE_KINDS = new Set([
  "history-truncated",
  "runtime.warning",
  "runtime.error",
  "config.warning",
  "deprecation.notice",
  "mcp.status.updated",
  "mcp.oauth.completed",
  "hook.started",
  "hook.completed",
  // "Sent by … via F5 Agent Bridge" stays visible after later turns.
  AGENT_BRIDGE_TURN_SUBMITTED_ACTIVITY_KIND,
  // So does "Queued by scheduled task …" in a conversation bound to a task.
  SCHEDULED_TASK_TURN_SUBMITTED_ACTIVITY_KIND,
  // "Context handed off from … to …" marks where a provider switch happened.
  PROVIDER_CONTEXT_HANDOFF_ACTIVITY_KIND,
  // "Now on … (was …)" belongs to no turn and marks where the folder changed branch.
  WORKSPACE_BRANCH_CHANGED_ACTIVITY_KIND,
  // So does what F5 did to the workspace on its own, such as a switch that did not finish.
  WORKSPACE_NOTE_ACTIVITY_KIND,
]);

export function shouldKeepHistoricalWorkEntry(
  activity: OrchestrationThreadActivity,
  latestTurnId: TurnId | undefined,
  terminalCallKeys: ReadonlySet<string>,
): boolean {
  if (
    !latestTurnId ||
    activity.kind === "htmlRender" ||
    activity.kind === "mcpApp" ||
    activity.kind === "native.aside"
  ) {
    return true;
  }
  if (
    activity.turnId === latestTurnId ||
    (ALWAYS_VISIBLE_KINDS.has(activity.kind) && !activity.turnId)
  ) {
    return true;
  }

  const payload =
    activity.payload && typeof activity.payload === "object"
      ? (activity.payload as Record<string, unknown>)
      : null;
  const toolPayload = readToolActivityPayload(payload);
  // Automation cards are part of the conversation history. Keep every lifecycle
  // snapshot so coalescing retains the start time and handles lost completions.
  const isHistoricalAutomation =
    (activity.kind === "tool.started" ||
      activity.kind === "tool.updated" ||
      activity.kind === "tool.completed") &&
    toolPayload !== null &&
    automationToolSurface(toolPayload) !== undefined;
  const requestKind = extractWorkLogRequestKind(payload);
  const inferredStatus = inferWorkLogStatus(activity, toolPayload?.status);
  const isHistoricalFileChange =
    toolPayload?.itemType === "file_change" || requestKind === "file-change";
  // MCP cards are part of the conversation like automation cards; only finished calls
  // stay, so an earlier turn never shows a stale spinner.
  const isHistoricalMcpCall =
    toolPayload?.itemType === "mcp_tool_call" &&
    (inferredStatus === "completed" ||
      inferredStatus === "failed" ||
      inferredStatus === "declined");

  const isTerminalCodexCollaboration =
    Boolean(toolPayload?.codexCollaborationTool) &&
    (inferredStatus === "completed" ||
      inferredStatus === "failed" ||
      inferredStatus === "declined");
  // A failed or declined call stays, so its row and its group's issue pill outlive the turn.
  const isHistoricalFailure =
    (activity.kind === "tool.updated" || activity.kind === "tool.completed") &&
    (inferredStatus === "failed" || inferredStatus === "declined");
  // Every snapshot of a finished collaboration or MCP call, or of a failed call, stays, so
  // coalescing keeps the call's first id and position when its turn ends.
  const isLifecycleOfTerminalCall = Boolean(
    toolPayload?.providerItemId &&
    terminalCallKeys.has(providerCallKey(activity.turnId, toolPayload.providerItemId)),
  );

  return (
    isHistoricalAutomation ||
    isHistoricalMcpCall ||
    (isHistoricalFileChange && inferredStatus === "completed") ||
    isHistoricalFailure ||
    isTerminalCodexCollaboration ||
    isLifecycleOfTerminalCall
  );
}

/** Settled copies by their source entry, so a finished turn keeps its rows' identity. */
const settledEarlierTurnEntries = new WeakMap<WorkLogEntry, WorkLogEntry>();

/**
 * A read, search, command or other tool call. Automation, MCP and collaboration calls keep
 * their own retention rules and cards.
 */
function isPlainToolCall(
  payload: Parameters<typeof automationToolSurface>[0] & {
    readonly codexCollaborationTool?: unknown;
  },
): boolean {
  return (
    payload.itemType !== "mcp_tool_call" &&
    !payload.codexCollaborationTool &&
    automationToolSurface(payload) === undefined
  );
}

/**
 * What "Keep earlier turns' work" adds back: finished turns' plain tool calls. Warnings,
 * hooks and other turn-scoped rows still stay with their turn.
 */
export function isPlainToolCallActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind !== "tool.updated" && activity.kind !== "tool.completed") return false;
  const toolPayload = readToolActivityPayload(activity.payload);
  return toolPayload !== null && isPlainToolCall(toolPayload);
}

/**
 * A finished turn's call still marked running lost its completion; it shows without a
 * spinner. A subagent a steer left running stays live, as the timeline already allows.
 */
export function settleEarlierTurnEntry(
  entry: WorkLogEntry,
  latestTurnId: TurnId | undefined,
): WorkLogEntry {
  if (
    entry.status !== "inProgress" ||
    entry.subagentType ||
    !entry.turnId ||
    !latestTurnId ||
    entry.turnId === latestTurnId ||
    // Their cards tell an interrupted call from a finished one by this status.
    !isPlainToolCall(entry)
  ) {
    return entry;
  }
  const cached = settledEarlierTurnEntries.get(entry);
  if (cached) return cached;
  const { status: _status, ...settled } = entry;
  settledEarlierTurnEntries.set(entry, settled);
  return settled;
}
