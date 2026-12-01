import { derivePendingApprovals, type PendingApproval } from "@t3tools/shared/pendingApprovals";
import {
  findLatestProposedPlan,
  hasActionableProposedPlan,
  isLatestTurnSettled as latestTurnSettled,
} from "@t3tools/shared/threadAttention";
import { recordBrowserWork } from "./lib/performanceCounters";
import { messageListStructure } from "./lib/streamingTextRevision";
import { Schema } from "effect";
import {
  ApprovalRequestId,
  ElicitationDescriptor,
  type ElicitationReceiptState,
  type ProviderItemId,
  type RuntimeItemStatus,
  type OrchestrationCommandExecutionSummary,
  type OrchestrationLatestTurn,
  type OrchestrationThreadActivity,
  type OrchestrationProposedPlanId,
  type ProviderKind,
  type UserInputQuestion,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import { projectPendingUserInputActivity } from "@t3tools/shared/pendingUserInputs";
import { answerMessageLinkId, parseAnswerDeliveryRecord } from "@t3tools/shared/answerDelivery";
import {
  REASONING_STATUS_ACTIVITY_KIND,
  readToolActivityPayload,
} from "@t3tools/shared/orchestrationActivityPayload";

import type {
  ChatMessage,
  ProposedPlan,
  SessionPhase,
  Thread,
  ThreadSession,
  TurnDiffSummary,
} from "./types";
import {
  classifyCompactCommand,
  isGenericCommandTitle,
  parseCommandExecutionTitle,
  resolveCommandExecutionSummaryText,
} from "@t3tools/shared/commandSummary";
import { compareCommandExecutions } from "./lib/commandExecutions";
import { diagnosticCallKeyResolver, providerCallKey } from "./workLog/callKeys";
import {
  asPayloadRecord,
  asTrimmedString,
  compareActivitiesByOrder,
  inferWorkLogStatus,
} from "./workLog/payload";
import type { WorkLogEntry, WorkLogUserInput } from "./workLog/types";
import { parseUserInputQuestions, withDeliveredAnswers } from "./workLog/userInput";

export { deriveWorkLogEntries } from "./workLog/deriveWorkLogEntries";
export { matchesWorkLogFilter } from "./workLog/filters";
export { hookPluginIdFromSourcePath, isHookApprovalRequired } from "./workLog/hookApproval";
export type {
  WorkLogDiagnostic,
  WorkLogEntry,
  WorkLogUserInput,
  WorkLogUserInputQuestion,
} from "./workLog/types";

export type ProviderPickerKind = ProviderKind;

export const PROVIDER_OPTIONS: Array<{
  value: ProviderPickerKind;
  label: string;
  available: boolean;
}> = [
  { value: "codex", label: "Codex", available: true },
  { value: "claudeAgent", label: "Claude", available: true },
  { value: "cursor", label: "Cursor", available: true },
  { value: "opencode", label: "OpenCode", available: true },
  { value: "grok", label: "Grok", available: true },
  { value: "antigravity", label: "Antigravity", available: true },
  { value: "muse", label: "Muse Code", available: true },
  { value: "acp", label: "Custom ACP agent", available: true },
  { value: "pi", label: "Pi", available: true },
];

export {
  derivePendingApprovals,
  findLatestProposedPlan,
  hasActionableProposedPlan,
  type PendingApproval,
};

export interface PendingUserInput {
  responseMode?: "message" | undefined;
  blocking?: boolean | undefined;
  elicitation?: ElicitationDescriptor | undefined;
  receipt?: ElicitationReceiptState | undefined;
  requestId: ApprovalRequestId;
  createdAt: string;
  questions: ReadonlyArray<UserInputQuestion>;
}

export interface ActivePlanState {
  createdAt: string;
  turnId: TurnId | null;
  explanation?: string | null;
  steps: Array<{
    step: string;
    status: "pending" | "inProgress" | "completed";
  }>;
}

export interface LatestProposedPlanState {
  id: OrchestrationProposedPlanId;
  createdAt: string;
  updatedAt: string;
  turnId: TurnId | null;
  planMarkdown: string;
  implementedAt: string | null;
  implementationThreadId: ThreadId | null;
}

export type TimelineEntry =
  | {
      id: string;
      kind: "message";
      createdAt: string;
      message: ChatMessage;
      /** The Q&A card of the question this message answered, shown in place of its text. */
      userInput?: WorkLogUserInput;
    }
  | {
      id: string;
      kind: "proposed-plan";
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      id: string;
      kind: "work";
      createdAt: string;
      entry: WorkLogEntry;
    }
  | {
      id: string;
      kind: "command";
      createdAt: string;
      commandExecution: OrchestrationCommandExecutionSummary;
      nestedDiagnostics?: ReadonlyArray<WorkLogEntry>;
    };

export function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "0ms";
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 10_000) return `${(durationMs / 1_000).toFixed(1)}s`;
  if (durationMs < 60_000) return `${Math.round(durationMs / 1_000)}s`;
  if (durationMs >= 3_599_500) {
    const minutes = Math.round(durationMs / 60_000);
    return minutes % 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes / 60}h`;
  }
  const minutes = Math.floor(durationMs / 60_000);
  const seconds = Math.round((durationMs % 60_000) / 1_000);
  if (seconds === 0) return `${minutes}m`;
  if (seconds === 60) return `${minutes + 1}m`;
  return `${minutes}m ${seconds}s`;
}

export function formatElapsed(startIso: string, endIso: string | undefined): string | null {
  if (!endIso) return null;
  const startedAt = Date.parse(startIso);
  const endedAt = Date.parse(endIso);
  if (Number.isNaN(startedAt) || Number.isNaN(endedAt) || endedAt < startedAt) {
    return null;
  }
  return formatDuration(endedAt - startedAt);
}

type LatestTurnTiming = Pick<OrchestrationLatestTurn, "turnId" | "startedAt" | "completedAt">;
type SessionActivityState = Pick<ThreadSession, "orchestrationStatus" | "activeTurnId">;

export interface LocalDispatchSnapshot {
  startedAt: string;
  preparingWorktree: boolean;
  latestTurnTurnId: TurnId | null;
  latestTurnRequestedAt: string | null;
  latestTurnStartedAt: string | null;
  latestTurnCompletedAt: string | null;
  sessionOrchestrationStatus: ThreadSession["orchestrationStatus"] | null;
  sessionUpdatedAt: string | null;
}

export function createLocalDispatchSnapshot(
  activeThread: Thread | undefined,
  options?: { preparingWorktree?: boolean },
): LocalDispatchSnapshot {
  const latestTurn = activeThread?.latestTurn ?? null;
  const session = activeThread?.session ?? null;
  return {
    startedAt: new Date().toISOString(),
    preparingWorktree: Boolean(options?.preparingWorktree),
    latestTurnTurnId: latestTurn?.turnId ?? null,
    latestTurnRequestedAt: latestTurn?.requestedAt ?? null,
    latestTurnStartedAt: latestTurn?.startedAt ?? null,
    latestTurnCompletedAt: latestTurn?.completedAt ?? null,
    sessionOrchestrationStatus: session?.orchestrationStatus ?? null,
    sessionUpdatedAt: session?.updatedAt ?? null,
  };
}

export function hasServerAcknowledgedLocalDispatch(input: {
  localDispatch: LocalDispatchSnapshot | null;
  phase: SessionPhase;
  latestTurn: Thread["latestTurn"] | null;
  session: Thread["session"] | null;
  hasPendingApproval: boolean;
  hasPendingUserInput: boolean;
  threadError: string | null | undefined;
}): boolean {
  if (!input.localDispatch) {
    return false;
  }
  if (
    input.phase === "running" ||
    input.hasPendingApproval ||
    input.hasPendingUserInput ||
    Boolean(input.threadError)
  ) {
    return true;
  }

  const latestTurn = input.latestTurn ?? null;
  const session = input.session ?? null;

  return (
    input.localDispatch.latestTurnTurnId !== (latestTurn?.turnId ?? null) ||
    input.localDispatch.latestTurnRequestedAt !== (latestTurn?.requestedAt ?? null) ||
    input.localDispatch.latestTurnStartedAt !== (latestTurn?.startedAt ?? null) ||
    input.localDispatch.latestTurnCompletedAt !== (latestTurn?.completedAt ?? null) ||
    input.localDispatch.sessionOrchestrationStatus !== (session?.orchestrationStatus ?? null) ||
    input.localDispatch.sessionUpdatedAt !== (session?.updatedAt ?? null)
  );
}

export function isLatestTurnSettled(
  latestTurn: LatestTurnTiming | null,
  session: SessionActivityState | null,
): boolean {
  return latestTurnSettled(latestTurn, session?.orchestrationStatus ?? null);
}

export function deriveActiveWorkStartedAt(
  latestTurn: LatestTurnTiming | null,
  session: SessionActivityState | null,
  sendStartedAt: string | null,
): string | null {
  if (!isLatestTurnSettled(latestTurn, session)) {
    return latestTurn?.startedAt ?? sendStartedAt;
  }
  return sendStartedAt;
}

export function derivePendingUserInputs(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): PendingUserInput[] {
  let pending: readonly PendingUserInput[] = [];
  for (const activity of activities.toSorted(compareActivitiesByOrder)) {
    pending = projectPendingUserInputActivity(
      pending,
      activity,
      (request, payload) => {
        const elicitation = Schema.decodeUnknownOption(ElicitationDescriptor)(payload.elicitation);
        const questions =
          parseUserInputQuestions(payload) ?? (elicitation._tag === "Some" ? [] : null);
        if (!questions || typeof payload.requestId !== "string") return null;
        return {
          requestId: ApprovalRequestId.makeUnsafe(payload.requestId),
          ...(payload.responseMode === "message" ? { responseMode: "message" as const } : {}),
          ...(payload.blocking === false ? { blocking: false } : {}),
          ...(elicitation._tag === "Some" ? { elicitation: elicitation.value } : {}),
          createdAt: request.createdAt,
          questions,
        };
      },
      true,
    );
  }
  return pending.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function deriveActivePlanState(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  latestTurnId: TurnId | undefined,
  taskSnapshot?: {
    tasks: ReadonlyArray<Thread["tasks"][number]>;
    turnId: TurnId | null;
    updatedAt: string | null;
  },
): ActivePlanState | null {
  const ordered = [...activities].toSorted(compareActivitiesByOrder);
  const candidates = ordered.filter((activity) => {
    if (activity.kind !== "turn.plan.updated") {
      return false;
    }
    if (!latestTurnId) {
      return true;
    }
    return activity.turnId === latestTurnId;
  });
  const latest = candidates.at(-1);
  const payload =
    latest?.payload && typeof latest.payload === "object"
      ? (latest.payload as Record<string, unknown>)
      : null;
  const planSteps = Array.isArray(payload?.plan)
    ? payload.plan
        .map((entry) => {
          if (!entry || typeof entry !== "object") return null;
          const record = entry as Record<string, unknown>;
          if (typeof record.step !== "string") {
            return null;
          }
          const status =
            record.status === "completed" || record.status === "inProgress"
              ? record.status
              : "pending";
          return {
            step: record.step,
            status,
          };
        })
        .filter(
          (
            step,
          ): step is {
            step: string;
            status: "pending" | "inProgress" | "completed";
          } => step !== null,
        )
    : [];

  const shouldUseTaskSnapshot =
    latestTurnId !== undefined &&
    taskSnapshot?.turnId === latestTurnId &&
    taskSnapshot.updatedAt !== null &&
    taskSnapshot.tasks.length > 0 &&
    (latest === undefined || taskSnapshot.updatedAt >= latest.createdAt);
  if (shouldUseTaskSnapshot) {
    const tasksUpdatedAt = taskSnapshot.updatedAt!;
    return {
      createdAt: tasksUpdatedAt,
      turnId: latestTurnId,
      ...(payload && "explanation" in payload
        ? { explanation: payload.explanation as string | null }
        : {}),
      steps: taskSnapshot.tasks.map((task) => ({
        step: task.activeForm,
        status:
          task.status === "completed"
            ? "completed"
            : task.status === "in_progress"
              ? "inProgress"
              : "pending",
      })),
    };
  }

  if (!latest || planSteps.length === 0) {
    return null;
  }

  return {
    createdAt: latest.createdAt,
    turnId: latest.turnId,
    ...(payload && "explanation" in payload
      ? { explanation: payload.explanation as string | null }
      : {}),
    steps: planSteps,
  };
}

export type LiveWorkActivity =
  | { kind: "thinking"; detail: string | null }
  | {
      kind: "tool";
      providerItemId: string | null;
      title: string;
      /** The turn's latest reasoning heading, kept in view while a later tool runs. */
      thought?: string;
    }
  /** The provider is retrying a dropped model stream; `attempt` reads like "2/5". */
  | { kind: "reconnecting"; attempt: string | null }
  /**
   * The turn runs with no tool, reasoning, or hook open and does not wait on
   * the user, so the model is most likely producing its next step. Codex
   * reports reasoning only once it has finished, so this covers it. Work the
   * activities do not show, such as provider context compaction, reads the
   * same.
   */
  | { kind: "idle" }
  | null;

/**
 * The turn whose live activity the Working label may show: only a running
 * session whose active turn is the latest turn. Sending or connecting before
 * a turn exists, terminal/error sessions, and a stale `activeTurnId` get none.
 */
export function deriveLiveWorkTurnId(
  session: Pick<ThreadSession, "status" | "activeTurnId"> | null | undefined,
  latestTurnId: TurnId | null | undefined,
): TurnId | undefined {
  return session?.status === "running" && latestTurnId && session.activeTurnId === latestTurnId
    ? latestTurnId
    : undefined;
}

/** A running command can use its shell input, a tool title, or a generic status. */
function liveToolTitle(
  activity: OrchestrationThreadActivity,
  payload: ReturnType<typeof readToolActivityPayload>,
): string {
  if (payload?.itemType === "command_execution") {
    return resolveCommandExecutionSummaryText({
      command: payload.command ?? "",
      detail: payload.detail ?? null,
      title: payload.title ?? null,
      status: "running",
    });
  }
  return payload?.title ?? activity.summary.replace(/ started$/, "");
}

function isTerminalItemStatus(status: RuntimeItemStatus | undefined): boolean {
  return status === "completed" || status === "failed" || status === "declined";
}

/** A provider error it will retry, such as Codex's "Reconnecting... 2/5". */
function isRetryingWarning(activity: OrchestrationThreadActivity): boolean {
  return (
    activity.kind === "runtime.warning" &&
    asPayloadRecord(asPayloadRecord(activity.payload)?.detail)?.willRetry === true
  );
}

/**
 * When the activity last changed. The reasoning status is upserted in place
 * and keeps its first `createdAt`, so its latest write carries `updatedAt`.
 */
function activityChangedAt(activity: OrchestrationThreadActivity): string {
  if (activity.kind !== REASONING_STATUS_ACTIVITY_KIND) return activity.createdAt;
  return asTrimmedString(asPayloadRecord(activity.payload)?.updatedAt) ?? activity.createdAt;
}

/**
 * Activities that show the model stream produced something. Status and
 * metadata activities (plans, MCP status, hooks, warnings) arrive without
 * it, so they cannot prove that a stream retry recovered.
 */
const MODEL_PROGRESS_ACTIVITY_KINDS: ReadonlySet<string> = new Set([
  REASONING_STATUS_ACTIVITY_KIND,
  "tool.started",
  "tool.updated",
  "tool.completed",
  "approval.requested",
  "approval.auto-declined",
  "approval.resolved",
  "user-input.requested",
  "user-input.resolved",
]);

/**
 * When an assistant message of the turn last showed output. Assistant text
 * is a message rather than an activity, so it reaches the live label here.
 */
export function deriveLatestAssistantOutputAt(
  messages: ReadonlyArray<Pick<ChatMessage, "role" | "turnId" | "createdAt" | "completedAt">>,
  turnId: TurnId | undefined,
): string | null {
  if (!turnId) return null;
  let latest: string | null = null;
  for (const message of messages) {
    if (message.role !== "assistant" || message.turnId !== turnId) continue;
    const at = message.completedAt ?? message.createdAt;
    if (!latest || at > latest) latest = at;
  }
  return latest;
}

/**
 * What the latest turn is doing right now: the most recently started item
 * that has not finished. A completion only closes its own item, so a
 * background tool finishing does not hide a newer tool or active reasoning.
 * A terminal status is final for its item: activities without a session
 * sequence can sort a start after its completion when timestamps tie.
 * With nothing open, a turn waiting on the user or running a hook reads as
 * generic work; a stream retry that no model output has followed yet reads
 * as reconnecting; otherwise the model is between items.
 */
export function deriveLiveWorkActivity(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  latestTurnId: TurnId | undefined,
  options?: {
    /** A pending approval, question, or blocking form. */
    readonly awaitingUser?: boolean;
    /** From {@link deriveLatestAssistantOutputAt}. */
    readonly latestAssistantOutputAt?: string | null;
  },
): LiveWorkActivity {
  if (!latestTurnId) return null;
  const ordered = activities
    .filter((activity) => activity.turnId === latestTurnId)
    .toSorted(compareActivitiesByOrder);
  const items = new Map<
    string,
    {
      startIndex: number;
      status: RuntimeItemStatus | undefined;
      activity: Exclude<LiveWorkActivity, null>;
    }
  >();
  // The latest model progress; the index breaks timestamp ties.
  let progressAt = "";
  let progressIndex = -1;
  const openHookIds = new Set<string>();
  ordered.forEach((activity, index) => {
    if (MODEL_PROGRESS_ACTIVITY_KINDS.has(activity.kind)) {
      const changedAt = activityChangedAt(activity);
      if (changedAt > progressAt || (changedAt === progressAt && index > progressIndex)) {
        progressAt = changedAt;
        progressIndex = index;
      }
    }
    if (activity.kind === "hook.started" || activity.kind === "hook.completed") {
      const hookId = asTrimmedString(asPayloadRecord(activity.payload)?.hookId);
      if (hookId && activity.kind === "hook.started") openHookIds.add(hookId);
      if (hookId && activity.kind === "hook.completed") openHookIds.delete(hookId);
      return;
    }
    if (activity.kind === REASONING_STATUS_ACTIVITY_KIND) {
      const payload = asPayloadRecord(activity.payload);
      const detail = asTrimmedString(payload?.detail) ?? null;
      items.set(activity.id, {
        startIndex: index,
        status: payload?.state === "active" ? "inProgress" : "completed",
        activity: { kind: "thinking", detail },
      });
      return;
    }
    if (
      activity.kind !== "tool.started" &&
      activity.kind !== "tool.updated" &&
      activity.kind !== "tool.completed"
    ) {
      return;
    }
    const payload = readToolActivityPayload(activity.payload);
    const status =
      activity.kind === "tool.started"
        ? "inProgress"
        : inferWorkLogStatus(activity, payload?.status);
    if (!payload?.providerItemId) {
      // Without an item id a completion cannot name its start; it closes
      // every id-less tool started before it.
      if (activity.kind === "tool.started") {
        items.set(activity.id, {
          startIndex: index,
          status,
          activity: { kind: "tool", providerItemId: null, title: liveToolTitle(activity, payload) },
        });
      } else if (isTerminalItemStatus(status)) {
        for (const [key, item] of items) {
          if (item.activity.kind === "tool" && item.activity.providerItemId === null) {
            items.set(key, { ...item, status });
          }
        }
      }
      return;
    }
    const existing = items.get(payload.providerItemId);
    items.set(payload.providerItemId, {
      startIndex: existing ? Math.min(existing.startIndex, index) : index,
      status: isTerminalItemStatus(existing?.status) ? existing?.status : status,
      activity: {
        kind: "tool",
        providerItemId: payload.providerItemId,
        title: liveToolTitle(activity, payload),
      },
    });
  });
  let live: { startIndex: number; activity: Exclude<LiveWorkActivity, null> } | null = null;
  for (const item of items.values()) {
    if (item.status !== "inProgress") continue;
    if (!live || item.startIndex > live.startIndex) live = item;
  }
  if (live) {
    if (live.activity.kind !== "tool") return live.activity;
    // A thought is often a finding; without this, the next tool call hides it.
    let thought: string | null = null;
    let thoughtIndex = -1;
    for (const item of items.values()) {
      if (
        item.activity.kind === "thinking" &&
        item.activity.detail &&
        item.startIndex > thoughtIndex
      ) {
        thought = item.activity.detail;
        thoughtIndex = item.startIndex;
      }
    }
    return thought ? { ...live.activity, thought } : live.activity;
  }
  if (options?.awaitingUser) return null;
  const retryIndex = ordered.findLastIndex(isRetryingWarning);
  const retry = ordered[retryIndex];
  if (retry) {
    const assistantOutputAt = options?.latestAssistantOutputAt ?? "";
    const recovered =
      progressAt > retry.createdAt ||
      (progressAt === retry.createdAt && progressIndex > retryIndex) ||
      assistantOutputAt >= retry.createdAt;
    if (!recovered) {
      const message = asTrimmedString(asPayloadRecord(retry.payload)?.message);
      const attempt = message?.match(/\d+\s*\/\s*\d+/)?.[0].replace(/\s+/g, "") ?? null;
      return { kind: "reconnecting", attempt };
    }
  }
  if (openHookIds.size > 0) return null;
  return { kind: "idle" };
}

export function hasToolActivityForTurn(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  turnId: TurnId | null | undefined,
): boolean {
  if (!turnId) return false;
  return activities.some((activity) => activity.turnId === turnId && activity.tone === "tool");
}

/**
 * Per-caller reuse state for `deriveTimelineEntries`, typically held in a
 * `useRef`. An entry whose source objects are unchanged keeps its previous
 * object, and an unchanged entry list keeps its previous array, so memoized
 * timeline rows only re-render when their own entry changed.
 */
const timelineStructures = new WeakMap<ReadonlyArray<TimelineEntry>, object>();
export function setTimelineEntriesStructure(
  entries: ReadonlyArray<TimelineEntry>,
  structure: object,
) {
  timelineStructures.set(entries, structure);
}
export const timelineEntriesStructure = (
  entries: ReadonlyArray<TimelineEntry>,
): object | undefined => timelineStructures.get(entries);
const EMPTY_COMMAND_EXECUTIONS: ReadonlyArray<OrchestrationCommandExecutionSummary> = [];

export interface TimelineEntryCache {
  structure?: object;
  plans?: ReadonlyArray<ProposedPlan>;
  work?: ReadonlyArray<WorkLogEntry>;
  commands?: ReadonlyArray<OrchestrationCommandExecutionSummary>;
  structuralDerivations: number;
  contentUpdates: number;
  entries: Map<string, { readonly sources: ReadonlyArray<unknown>; readonly entry: TimelineEntry }>;
  result: TimelineEntry[] | null;
}

export function createTimelineEntryCache(): TimelineEntryCache {
  return { entries: new Map(), result: null, structuralDerivations: 0, contentUpdates: 0 };
}

function sameSources(left: ReadonlyArray<unknown>, right: ReadonlyArray<unknown>): boolean {
  return (
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
  );
}

function samePlanStructure(
  previous: ReadonlyArray<ProposedPlan>,
  next: ReadonlyArray<ProposedPlan>,
) {
  return (
    previous === next ||
    (previous.length === next.length &&
      previous.every((plan, index) => {
        const updated = next[index]!;
        return (
          plan === updated ||
          (plan.id === updated.id &&
            plan.createdAt === updated.createdAt &&
            plan.turnId === updated.turnId &&
            plan.implementedAt === updated.implementedAt &&
            plan.implementationThreadId === updated.implementationThreadId)
        );
      }))
  );
}

export function deriveTimelineEntries(
  messages: ChatMessage[],
  proposedPlans: ProposedPlan[],
  workEntries: WorkLogEntry[],
  commandExecutions: ReadonlyArray<OrchestrationCommandExecutionSummary> = EMPTY_COMMAND_EXECUTIONS,
  cache?: TimelineEntryCache,
): TimelineEntry[] {
  const structure = messageListStructure(messages);
  if (
    cache?.result &&
    cache.structure === structure &&
    cache.work &&
    (cache.work === workEntries || sameSources(cache.work, workEntries)) &&
    cache.commands === commandExecutions &&
    cache.plans &&
    samePlanStructure(cache.plans, proposedPlans)
  ) {
    const byId = new Map<string, ChatMessage>(messages.map((message) => [message.id, message]));
    const updatedPlans =
      cache.plans === proposedPlans
        ? undefined
        : new Map(proposedPlans.map((plan) => [plan.id, plan]));
    cache.plans = proposedPlans;
    cache.work = workEntries;
    let changed = false;
    const result = cache.result.map((entry) => {
      if (entry.kind === "proposed-plan") {
        const proposedPlan = updatedPlans?.get(entry.proposedPlan.id);
        if (!proposedPlan || proposedPlan === entry.proposedPlan) return entry;
        changed = true;
        const next = { ...entry, proposedPlan };
        cache.entries.set(entry.id, { sources: [proposedPlan], entry: next });
        return next;
      }
      if (entry.kind !== "message") return entry;
      const message = byId.get(entry.id);
      if (!message || message === entry.message) return entry;
      changed = true;
      const next = entry.userInput
        ? { ...entry, message, userInput: withDeliveredAnswers(entry.userInput, message.text) }
        : { ...entry, message };
      cache.entries.set(entry.id, { sources: [message], entry: next });
      return next;
    });
    if (changed) {
      const identity = timelineStructures.get(cache.result);
      if (identity) timelineStructures.set(result, identity);
      cache.contentUpdates++;
      recordBrowserWork("timelineContentUpdates");
      cache.result = result;
    }
    return cache.result;
  }
  if (cache) {
    cache.structure = structure;
    cache.plans = proposedPlans;
    cache.work = workEntries;
    cache.commands = commandExecutions;
    cache.structuralDerivations++;
    recordBrowserWork("timelineDerivations");
  }
  const nextCacheEntries: TimelineEntryCache["entries"] = new Map();
  const reuse = (
    id: string,
    sources: ReadonlyArray<unknown>,
    build: () => TimelineEntry,
  ): TimelineEntry => {
    const cached = cache?.entries.get(id);
    const entry = cached && sameSources(cached.sources, sources) ? cached.entry : build();
    nextCacheEntries.set(id, { sources, entry });
    return entry;
  };

  // A message-mode answer is a real user message that starts its own turn, so it keeps its
  // row (turn boundaries, revert, fork). Its Q&A card renders inside that row instead of as
  // a separate one, with the answers that were actually delivered. A message with
  // attachments, or one the user rewrote, stays a bubble beside its card.
  const answeredCardsByLink = new Map<string, WorkLogEntry>();
  for (const entry of workEntries) {
    const link = entry.userInput?.answerMessageId;
    if (link && !answeredCardsByLink.has(link)) answeredCardsByLink.set(link, entry);
  }
  const foldedCardIds = new Set<string>();
  const deliveredMessageByCardId = new Map<string, ChatMessage>();
  const messageRows: TimelineEntry[] = messages.map((message) => {
    const link = answeredCardsByLink.size > 0 ? answerMessageLinkId(message.id) : null;
    const card = link ? answeredCardsByLink.get(link) : undefined;
    if (card?.userInput && !deliveredMessageByCardId.has(card.id)) {
      deliveredMessageByCardId.set(card.id, message);
      const cardUserInput = card.userInput;
      if (
        (message.attachments?.length ?? 0) === 0 &&
        parseAnswerDeliveryRecord(message.text) !== null
      ) {
        foldedCardIds.add(card.id);
        return reuse(message.id, [message, card], () => ({
          id: message.id,
          kind: "message",
          createdAt: message.createdAt,
          message,
          userInput: withDeliveredAnswers(cardUserInput, message.text),
        }));
      }
    }
    return reuse(message.id, [message], () => ({
      id: message.id,
      kind: "message",
      createdAt: message.createdAt,
      message,
    }));
  });
  const proposedPlanRows: TimelineEntry[] = proposedPlans.map((proposedPlan) =>
    reuse(proposedPlan.id, [proposedPlan], () => ({
      id: proposedPlan.id,
      kind: "proposed-plan",
      createdAt: proposedPlan.createdAt,
      proposedPlan,
    })),
  );
  const diagnosticEntries = workEntries.filter((entry) => entry.diagnostic !== undefined);
  const regularWorkEntries = workEntries.filter((entry) => entry.diagnostic === undefined);
  const diagnosticCallKey = diagnosticCallKeyResolver([
    ...regularWorkEntries,
    ...commandExecutions,
  ]);
  const pendingDiagnosticsByProviderItemId = new Map<string, WorkLogEntry[]>();
  for (const diagnostic of diagnosticEntries) {
    const key = diagnosticCallKey(diagnostic);
    if (!key) continue;
    const existing = pendingDiagnosticsByProviderItemId.get(key) ?? [];
    existing.push(diagnostic);
    pendingDiagnosticsByProviderItemId.set(key, existing);
  }
  const takeDiagnostics = (
    turnId: TurnId | null | undefined,
    providerItemId: ProviderItemId | null | undefined,
  ) => {
    if (!providerItemId) {
      return undefined;
    }
    const key = providerCallKey(turnId, providerItemId);
    const diagnostics = pendingDiagnosticsByProviderItemId.get(key);
    if (!diagnostics) {
      return undefined;
    }
    pendingDiagnosticsByProviderItemId.delete(key);
    return diagnostics;
  };

  const workRows: TimelineEntry[] = regularWorkEntries.flatMap((entry) => {
    if (foldedCardIds.has(entry.id)) return [];
    const nestedDiagnostics = takeDiagnostics(entry.turnId, entry.providerItemId);
    const deliveredMessage = deliveredMessageByCardId.get(entry.id);
    const sources = [
      entry,
      ...(nestedDiagnostics ?? []),
      ...(deliveredMessage ? [deliveredMessage] : []),
    ];
    return reuse(entry.id, sources, () => {
      const deliveredEntry =
        deliveredMessage && entry.userInput
          ? { ...entry, userInput: withDeliveredAnswers(entry.userInput, deliveredMessage.text) }
          : entry;
      const nestedEntry = nestedDiagnostics
        ? { ...deliveredEntry, nestedDiagnostics }
        : deliveredEntry;
      return {
        id: nestedEntry.id,
        kind: "work",
        createdAt: nestedEntry.createdAt,
        entry: nestedEntry,
      };
    });
  });
  const commandRows = [...commandExecutions]
    .toSorted(compareCommandExecutions)
    .map((commandExecution) => {
      const providerItemId = commandExecution.providerItemId;
      const nestedDiagnostics = takeDiagnostics(commandExecution.turnId, providerItemId);
      return reuse(commandExecution.id, [commandExecution, ...(nestedDiagnostics ?? [])], () => {
        const row = commandTimelineEntry(commandExecution);
        if (!nestedDiagnostics) return row;
        if (row.kind === "work") return { ...row, entry: { ...row.entry, nestedDiagnostics } };
        if (row.kind === "command") return { ...row, nestedDiagnostics };
        return row;
      });
    });
  const uncorrelatedDiagnosticRows: TimelineEntry[] = diagnosticEntries
    .filter((entry) => {
      const key = diagnosticCallKey(entry);
      return !key || pendingDiagnosticsByProviderItemId.has(key);
    })
    .map((entry) =>
      reuse(entry.id, [entry], () => ({
        id: entry.id,
        kind: "work",
        createdAt: entry.createdAt,
        entry,
      })),
    );
  const result = [
    ...messageRows,
    ...proposedPlanRows,
    ...workRows,
    ...uncorrelatedDiagnosticRows,
    ...commandRows,
  ].toSorted(compareTimelineEntries);
  timelineStructures.set(result, {});
  if (!cache) return result;
  cache.entries = nextCacheEntries;
  if (cache.result && sameSources(cache.result, result)) return cache.result;
  cache.result = result;
  return result;
}

export function deriveCommandTimelineEntries(
  executions: ReadonlyArray<OrchestrationCommandExecutionSummary>,
): TimelineEntry[] {
  return [...executions].toSorted(compareCommandExecutions).map(commandTimelineEntry);
}

function commandTimelineEntry(
  commandExecution: OrchestrationCommandExecutionSummary,
): TimelineEntry {
  const commandClassification = classifyCompactCommand(commandExecution.command);
  // Background titles carry a " — <status>" suffix that labels should not show.
  const baseTitle = commandExecution.title
    ? parseCommandExecutionTitle(commandExecution.title).baseTitle
    : null;
  const specificTitle = baseTitle && !isGenericCommandTitle(baseTitle) ? baseTitle : null;
  if (commandClassification.kind === "file-read") {
    const label = specificTitle ?? "Read file";
    return {
      id: commandExecution.id,
      kind: "work" as const,
      createdAt: commandExecution.startedAt,
      entry: {
        id: commandExecution.id,
        createdAt: commandExecution.startedAt,
        label,
        ...(commandExecution.cwd ? { cwd: commandExecution.cwd } : {}),
        tone: "tool" as const,
        turnId: commandExecution.turnId,
        ...(commandExecution.providerItemId
          ? { providerItemId: commandExecution.providerItemId }
          : {}),
        changedFiles: commandClassification.fileRead.filePaths,
        requestKind: "file-read" as const,
        // The Tools work log filter matches it like the tool row it replaces.
        category: "tool" as const,
        toolTitle: label,
        ...(commandClassification.fileRead.lineSummary
          ? { detail: commandClassification.fileRead.lineSummary }
          : {}),
      },
    };
  }

  if (commandClassification.kind === "search") {
    const label = specificTitle ?? commandClassification.summary;
    return {
      id: commandExecution.id,
      kind: "work" as const,
      createdAt: commandExecution.startedAt,
      entry: {
        id: commandExecution.id,
        createdAt: commandExecution.startedAt,
        label,
        ...(commandExecution.cwd ? { cwd: commandExecution.cwd } : {}),
        tone: "tool" as const,
        turnId: commandExecution.turnId,
        ...(commandExecution.providerItemId
          ? { providerItemId: commandExecution.providerItemId }
          : {}),
        itemType: "command_execution" as const,
        requestKind: "command" as const,
        category: "tool" as const,
        toolTitle: label,
      },
    };
  }

  return {
    id: commandExecution.id,
    kind: "command" as const,
    createdAt: commandExecution.startedAt,
    commandExecution,
  };
}

export function compareTimelineEntries(left: TimelineEntry, right: TimelineEntry): number {
  const createdAtOrder = left.createdAt.localeCompare(right.createdAt);
  if (createdAtOrder !== 0) {
    return createdAtOrder;
  }
  const leftBoundary = left.kind === "work" && left.entry.activityKind === "session.context-reset";
  const rightBoundary =
    right.kind === "work" && right.entry.activityKind === "session.context-reset";
  if (leftBoundary !== rightBoundary) return leftBoundary ? -1 : 1;
  if (left.kind === "command" && right.kind === "command") {
    return (
      left.commandExecution.startedSequence - right.commandExecution.startedSequence ||
      left.commandExecution.id.localeCompare(right.commandExecution.id)
    );
  }
  return left.id.localeCompare(right.id);
}

export function inferCheckpointTurnCountByTurnId(
  summaries: TurnDiffSummary[],
): Record<TurnId, number> {
  const sorted = [...summaries].toSorted((a, b) => a.completedAt.localeCompare(b.completedAt));
  const result: Record<TurnId, number> = {};
  for (let index = 0; index < sorted.length; index += 1) {
    const summary = sorted[index];
    if (!summary) continue;
    result[summary.turnId] = index + 1;
  }
  return result;
}

export function derivePhase(session: ThreadSession | null): SessionPhase {
  if (!session || session.status === "closed") return "disconnected";
  if (session.status === "connecting") return "connecting";
  if (session.status === "running") return "running";
  return "ready";
}
