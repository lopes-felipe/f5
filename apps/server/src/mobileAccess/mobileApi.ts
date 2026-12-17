import {
  ApprovalRequestId,
  CommandId,
  HtmlRenderReference,
  MessageId,
  OrchestrationCommandExecutionId,
  ProviderApprovalOption,
  ProviderApprovalPresentation,
  ThreadId,
  TurnId,
  ToolLifecycleItemType,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationMessage,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type ServerProvider,
} from "@t3tools/contracts";
import type {
  MobileApproval,
  MobileCommandExecution,
  MobileMessage,
  MobilePendingInput,
  MobileShell,
  MobileAppearance,
  MobileThreadShell,
  MobileThreadTail,
  MobileTurnSummary,
} from "@t3tools/contracts/mobile/v1";
import {
  compareActivities,
  pendingApprovalActivities,
} from "@t3tools/shared/pendingActivityWindow";
import { requestKindFromRequestType } from "@t3tools/shared/pendingApprovals";
import { resolveApprovalOptions } from "@t3tools/shared/approvalOptions";
import {
  approvalNotificationPreview,
  notificationTextQuestion,
} from "@t3tools/shared/mobileNotificationActions";
import { boundMobileMessageText } from "@t3tools/shared/messageMerge";
import { activeSteerTurnId } from "@t3tools/shared/providerRuntimeCapabilities";
import {
  archivedWorkflowThreadIds,
  threadIdsForPlanningWorkflow,
  threadIdsForCodeReviewWorkflow,
  threadIdsForInvestigationWorkflow,
} from "@t3tools/shared/workflowThreads";
import {
  findLatestProposedPlan,
  hasActionableProposedPlan,
  isLatestTurnSettled,
} from "@t3tools/shared/threadAttention";
import { timeOrderedUuid } from "@t3tools/shared/ids";
import { Cause, Effect, Option, Schema, Stream } from "effect";
import type { SqlError } from "effect/unstable/sql/SqlError";
import type {
  OrchestrationCommandGuard,
  OrchestrationEngineShape,
} from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { ThreadCommandExecutionQueryShape } from "../orchestration/Services/ThreadCommandExecutionQuery.ts";
import type { CheckpointDiffQueryShape } from "../checkpointing/Services/CheckpointDiffQuery.ts";
import { readMobileCheckpointReview } from "./mobileCheckpointReview.ts";
import { commandExecutionIdForRuntimeItem } from "../orchestration/commandExecutionIds.ts";
import { deriveToolActivityPresentation } from "@t3tools/shared/toolActivity";
import { readToolActivityPayload } from "@t3tools/shared/orchestrationActivityPayload";
import { resolveCommandExecutionSummaryText } from "@t3tools/shared/commandSummary";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import type { makeMobileNewConversations } from "./newConversations.ts";
import { listMobileWorkflows, type retryMobileWorkflow } from "./mobileWorkflows.ts";
import { MOBILE_PLAN_BYTES } from "../orchestration/mobilePlanAction.ts";
import { MobileRouteError, type MobileCall } from "./listener.ts";
import type { makeMobileQueue } from "./mobileQueue.ts";
import {
  mobileThreadControls,
  raisesThreadAccess,
  threadControlCommands,
  threadControlsRevision,
} from "./threadControls.ts";
import {
  mobileImplementation,
  mobileReplyAvailable,
  mobileReplyRevision,
  type makeMobileReplies,
} from "./replies.ts";

function readPlan(thread: OrchestrationThread) {
  return findLatestProposedPlan(thread.proposedPlans, thread.latestTurn?.turnId);
}

function readApprovals(thread: OrchestrationThread): (typeof MobileApproval.Type)[] {
  return pendingApprovalActivities(thread.activities.toSorted(compareActivities)).map(
    (activity) => {
      const payload = (activity.payload ?? {}) as Record<string, unknown>;
      const presentation = Schema.decodeUnknownOption(ProviderApprovalPresentation)(
        payload.presentation,
      );
      const prompt = presentation._tag === "Some" ? presentation.value : undefined;
      const legacyKind = requestKindFromRequestType(payload.requestType);
      const kind =
        typeof payload.requestKind === "string" ? payload.requestKind : (legacyKind ?? "unknown");
      const supported =
        (kind === "command" || kind === "file-read" || kind === "file-change") &&
        payload.requestedPermissions == null &&
        legacyKind !== "permission" &&
        legacyKind !== "mcp-elicitation" &&
        prompt?.fullAccessOverride === undefined &&
        prompt?.blockedPath === undefined &&
        // Malformed presentation data cannot be assumed to omit a host-only control.
        (payload.presentation == null || presentation._tag === "Some") &&
        [prompt?.description, prompt?.decisionReason, payload.detail].every(
          (value) => typeof value !== "string" || encodedBytes(value) <= 4096,
        );
      const advertised =
        Array.isArray(payload.approvalOptions) && payload.approvalOptions.length
          ? payload.approvalOptions.filter(Schema.is(ProviderApprovalOption))
          : undefined;
      const available =
        supported && (advertised === undefined || advertised.length > 0)
          ? resolveApprovalOptions({
              requestKind: kind,
              approvalOptions: advertised,
              suppressAlwaysAllowRule: true,
            }).map((option) => option.decision)
          : [];
      const ordered = prompt?.defaultToNo
        ? (["decline", "accept", "cancel"] as const)
        : (["accept", "decline", "cancel"] as const);
      return {
        requestId: payload.requestId as string,
        kind,
        title: boundedText(prompt?.title ?? activity.summary, 1024),
        ...(typeof payload.detail === "string"
          ? { detail: boundedText(payload.detail, 4096) }
          : {}),
        ...(prompt?.description ? { description: boundedText(prompt.description, 4096) } : {}),
        ...(prompt?.decisionReason
          ? { decisionReason: boundedText(prompt.decisionReason, 4096) }
          : {}),
        ...(prompt?.defaultToNo ? { defaultToNo: true } : {}),
        decisions: supported ? ordered.filter((decision) => available.includes(decision)) : [],
      };
    },
  );
}

export type MobileHtmlRenderRow = {
  readonly id: string;
  readonly createdAt: string;
  readonly payload: unknown;
};
export const MOBILE_HTML_RENDER_CARDS = 8;

/**
 * The thread's latest pages, oldest first, each page at its newest version: every page in a
 * chain or branch of versions collapses to the latest one. Rows come oldest first, and rows
 * with the same time keep that order. The phone fetches them by id.
 */
export function latestHtmlRenders(rows: readonly MobileHtmlRenderRow[]) {
  const pages = rows
    .flatMap((activity) => {
      const reference = Schema.decodeUnknownOption(HtmlRenderReference)(
        (activity.payload as { htmlRender?: unknown } | null)?.htmlRender,
      );
      return Option.isSome(reference) ? [{ activity, reference: reference.value }] : [];
    })
    .toSorted((left, right) => left.activity.createdAt.localeCompare(right.activity.createdAt));
  const predecessor = new Map(
    pages.flatMap(({ reference }) =>
      reference.replaces ? [[reference.attachmentId, reference.replaces] as const] : [],
    ),
  );
  const root = (attachmentId: string) => {
    const path = [attachmentId];
    for (let next = predecessor.get(attachmentId); next; next = predecessor.get(next)) {
      const loop = path.indexOf(next);
      // A cycle has no first version; its smallest id stands in, the same from every member.
      if (loop !== -1) return path.slice(loop).toSorted()[0]!;
      path.push(next);
    }
    return path.at(-1)!;
  };
  // Later pages win, so each page keeps only its newest version.
  const newest = new Map(pages.map((page) => [root(page.reference.attachmentId), page]));
  return [...newest.values()]
    .toSorted((left, right) => left.activity.createdAt.localeCompare(right.activity.createdAt))
    .slice(-MOBILE_HTML_RENDER_CARDS)
    .map(({ activity, reference }) => ({
      id: activity.id,
      createdAt: activity.createdAt,
      kind: "htmlRender",
      summary: boundedText(reference.title, 300),
      htmlRender: {
        attachmentId: reference.attachmentId,
        title: boundedText(reference.title, 300),
        height: reference.height,
      },
    }));
}

function readInputs(thread: OrchestrationThread): (typeof MobilePendingInput.Type)[] {
  return (thread.pendingUserInputs ?? []).map((input) => ({
    requestId: input.requestId,
    hostOnly: input.elicitation !== undefined,
    responseMode: input.responseMode === "message" ? "message" : "native",
    questions: input.elicitation
      ? []
      : input.questions.map((question) => ({
          id: question.id,
          header: question.header,
          question: question.question,
          options: question.options.map(({ label, description, value }) => ({
            label,
            description,
            ...(value === undefined ? {} : { value }),
          })),
          ...(question.initialAnswer !== undefined
            ? { initialAnswer: question.initialAnswer }
            : {}),
          ...(question.multiSelect !== undefined ? { multiSelect: question.multiSelect } : {}),
          ...(question.optional !== undefined ? { optional: question.optional } : {}),
          ...(question.allowCustomAnswer !== undefined
            ? { allowCustomAnswer: question.allowCustomAnswer }
            : {}),
        })),
  }));
}

export function mobileThreadShell(
  thread: OrchestrationThread,
  pendingApprovalRequestIds: readonly string[],
  workflow = false,
  workflowArchived = false,
): typeof MobileThreadShell.Type {
  const latest = thread.latestTurn;
  const status = thread.session?.status ?? null;
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    branch: thread.branch,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    latestActivityAt: thread.lastInteractionAt,
    archivedAt: thread.archivedAt ?? (workflowArchived ? thread.updatedAt : null),
    snoozedUntil: thread.snoozedUntil ?? null,
    settledAt: thread.settledAt ?? null,
    interactionMode: thread.interactionMode,
    runtimeMode: thread.runtimeMode,
    sessionStatus: status === "starting" ? "connecting" : status,
    activeTurnId: thread.session?.activeTurnId ?? null,
    steerTurnId: activeSteerTurnId(thread),
    latestTurn: latest && {
      turnId: latest.turnId,
      state: latest.state,
      completedAt: latest.completedAt,
    },
    workflowRole: workflow ? "step" : null,
    isSideChat: thread.sideChatOf != null,
    attention: {
      pendingApprovalRequestIds,
      pendingInputRequestIds: (thread.pendingUserInputs ?? []).map((input) => input.requestId),
      planReady:
        thread.interactionMode === "plan" &&
        thread.proposedPlansOmitted !== true &&
        isLatestTurnSettled(latest, status) &&
        hasActionableProposedPlan(readPlan(thread)),
      latestFailedTurnId: latest?.state === "error" ? latest.turnId : null,
      latestCompletedTurnId: latest?.state === "completed" ? latest.turnId : null,
    },
  };
}

function encodedBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

type ThreadActivity = OrchestrationThread["activities"][number];
type MobileTailActivity = ThreadActivity & {
  kind: "tool.started" | "tool.updated" | "tool.completed" | "runtime.error";
};

function mobileTailActivities(activities: readonly ThreadActivity[]): MobileTailActivity[] {
  // ACP may publish only updates until a call completes. Show one running row
  // per command still open, while preserving the existing start/completion rows.
  const seen = new Set<string>();
  for (const item of activities) {
    if (item.kind !== "tool.started" && item.kind !== "tool.completed") continue;
    const id = readToolActivityPayload(item.payload)?.providerItemId;
    if (id) seen.add(JSON.stringify([item.turnId, id]));
  }
  return activities
    .toReversed()
    .filter((item): item is MobileTailActivity => {
      if (
        item.kind === "tool.started" ||
        item.kind === "tool.completed" ||
        item.kind === "runtime.error"
      )
        return true;
      if (item.kind !== "tool.updated") return false;
      const tool = readToolActivityPayload(item.payload);
      if (tool?.itemType !== "command_execution" || !tool.providerItemId) return false;
      const key = JSON.stringify([item.turnId, tool.providerItemId]);
      if (seen.has(key)) return false;
      seen.add(key);
      return tool.status === "inProgress" || tool.status === undefined;
    })
    .reverse();
}

export const MOBILE_TURN_SUMMARIES = 12;

/**
 * Recent turns with their checkpoint diff stats, oldest first: one per ready checkpoint, plus the
 * latest turn while it has none yet (running, failed or interrupted).
 */
export function mobileTurnSummaries(
  thread: Pick<OrchestrationThread, "checkpoints" | "latestTurn">,
): (typeof MobileTurnSummary.Type)[] {
  const ready = thread.checkpoints.filter((checkpoint) => checkpoint.status === "ready");
  const readyCounts = new Set(ready.map((checkpoint) => checkpoint.checkpointTurnCount));
  const turns: (typeof MobileTurnSummary.Type)[] = ready
    .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
    .map((checkpoint) => ({
      turnId: checkpoint.turnId,
      state: "completed",
      startedAt: null,
      completedAt: checkpoint.completedAt,
      review: {
        turnCount: checkpoint.checkpointTurnCount,
        canReviewTurn:
          checkpoint.checkpointTurnCount === 1 ||
          readyCounts.has(checkpoint.checkpointTurnCount - 1),
      },
      ...(checkpoint.files.length > 0 && {
        diffStats: {
          files: checkpoint.files.length,
          additions: checkpoint.files.reduce((sum, file) => sum + file.additions, 0),
          deletions: checkpoint.files.reduce((sum, file) => sum + file.deletions, 0),
        },
      }),
    }));
  const latest = thread.latestTurn;
  const index = latest ? turns.findIndex((turn) => turn.turnId === latest.turnId) : -1;
  if (latest && index === -1)
    turns.push({
      turnId: latest.turnId,
      state: latest.state,
      startedAt: latest.startedAt,
      completedAt: latest.completedAt,
    });
  else if (latest && index !== -1)
    turns[index] = { ...turns[index]!, state: latest.state, startedAt: latest.startedAt };
  return turns.slice(-MOBILE_TURN_SUMMARIES);
}

function activityStatus(
  kind: MobileTailActivity["kind"],
  toolStatus: string | undefined,
): "running" | "completed" | "failed" {
  if (kind === "runtime.error" || toolStatus === "failed" || toolStatus === "declined")
    return "failed";
  return kind === "tool.completed" ? "completed" : "running";
}

function boundedText(value: string, maxBytes: number): string {
  if (encodedBytes(value) <= maxBytes) return value;
  // A UTF-16 unit requires at most six bytes in JSON, including escaped controls.
  return value.slice(0, Math.floor((maxBytes - 80) / 6)) + "\n[Open on the host for the full text]";
}

function boundedRows<T>(rows: readonly T[], budget: number): T[] {
  const kept: T[] = [];
  for (const row of rows) {
    budget -= encodedBytes(row) + 1;
    if (budget < 0) break;
    kept.push(row);
  }
  return kept;
}

function message(message: OrchestrationMessage): typeof MobileMessage.Type {
  const imageCount = message.attachments?.filter(({ type }) => type === "image").length ?? 0;
  return {
    messageId: message.id,
    ...boundMobileMessageText(message.text),
    role: message.role,
    ...(imageCount > 0 && { imageCount }),
    streaming: message.streaming,
    createdAt: message.createdAt,
  };
}

function checkAnswers(
  input: typeof MobilePendingInput.Type,
  answers: Readonly<Record<string, string | readonly string[]>>,
) {
  if (Object.keys(answers).some((key) => !input.questions.some(({ id }) => key === id)))
    throw new MobileRouteError("invalid-request");
  for (const question of input.questions) {
    const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
    const values = typeof answer === "string" ? [answer] : (answer ?? []);
    if (question.optional && values.every((value) => value === "")) continue;
    if (
      values.length === 0 ||
      (values.length > 1 && !question.multiSelect) ||
      new Set(values).size !== values.length ||
      values.some(
        (value) =>
          !value.trim() ||
          (question.allowCustomAnswer === false &&
            !question.options.some((option) => (option.value ?? option.label) === value)),
      )
    )
      throw new MobileRouteError("invalid-request");
  }
}

type ApiCall = Exclude<
  MobileCall,
  {
    method:
      | "subscribe"
      | "probe"
      | "registerPush"
      | "setPresence"
      | "setNotificationPrefs"
      | "getDevicePreferences"
      | "renameDevice"
      | "unregisterPush"
      | "reportClientError"
      | "registerLiveActivity"
      | "registerLiveActivityToken"
      | "endLiveActivity";
  }
>;

export const MOBILE_THREAD_LIST_MAX = 50;

/** Threads that belong to a workflow, and those archived with their workflow. */
export function workflowThreads(
  model: Pick<
    OrchestrationReadModel,
    "planningWorkflows" | "codeReviewWorkflows" | "investigationWorkflows"
  >,
) {
  return {
    archived: archivedWorkflowThreadIds(
      model.planningWorkflows,
      model.codeReviewWorkflows,
      model.investigationWorkflows,
    ),
    workflow: new Set<string>([
      ...model.planningWorkflows.flatMap(threadIdsForPlanningWorkflow),
      ...model.codeReviewWorkflows.flatMap(threadIdsForCodeReviewWorkflow),
      ...model.investigationWorkflows.flatMap(threadIdsForInvestigationWorkflow),
    ]),
  };
}

/** Archived threads, most recently active first, after `cursor` in that order. */
export function archivedThreadPage(
  threads: readonly OrchestrationThread[],
  cursor: { latestActivityAt: string; threadId: string } | undefined,
  limit: number,
) {
  // One code-unit order for sorting and for finding the cursor, newest first.
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const newerFirst = (left: { at: string; id: string }, right: { at: string; id: string }) =>
    compare(right.at, left.at) || compare(right.id, left.id);
  const key = (thread: OrchestrationThread) => ({ at: thread.lastInteractionAt, id: thread.id });
  const ordered = threads
    .filter((thread) => thread.deletedAt === null && thread.archivedAt !== null)
    .toSorted((left, right) => newerFirst(key(left), key(right)));
  const start = cursor
    ? ordered.findIndex(
        (thread) =>
          // The first thread that sorts after the cursor.
          newerFirst({ at: cursor.latestActivityAt, id: cursor.threadId }, key(thread)) < 0,
      )
    : 0;
  if (start === -1) return { threads: [], cursor: null };
  const page = ordered.slice(start, start + Math.min(limit, MOBILE_THREAD_LIST_MAX));
  const last = page.at(-1);
  return {
    threads: page,
    cursor:
      last && start + page.length < ordered.length
        ? { latestActivityAt: last.lastInteractionAt, threadId: last.id }
        : null,
  };
}

export function makeMobileApi(options: {
  retryWorkflow: (
    body: Parameters<typeof retryMobileWorkflow>[0],
    authorized: () => boolean,
  ) => Promise<unknown>;
  incarnation: string;
  engine: () => Promise<OrchestrationEngineShape>;
  history: ProjectionSnapshotQueryShape["getThreadHistoryPage"];
  commandExecution: ThreadCommandExecutionQueryShape["getThreadCommandExecution"];
  checkpointDiff: Pick<CheckpointDiffQueryShape, "getTurnDiff">;
  replies: ReturnType<typeof makeMobileReplies>;
  conversations: ReturnType<typeof makeMobileNewConversations>;
  queue: ReturnType<typeof makeMobileQueue>;
  pendingApprovals: (
    threadIds?: readonly string[],
  ) => Effect.Effect<ReadonlyMap<string, readonly string[]>, SqlError>;
  /** The thread's most recent `htmlRender` activities from storage, oldest first. */
  htmlRenders: (threadId: string) => Effect.Effect<readonly MobileHtmlRenderRow[], SqlError>;
  dispatch: (
    engine: OrchestrationEngineShape,
    command: OrchestrationCommand,
    guard: OrchestrationCommandGuard,
  ) => Promise<unknown>;
  /** Provider snapshots, for the models and access modes a thread may switch to. */
  providers?: () => Promise<readonly ServerProvider[]>;
  /** The host's environment theme for the phone. */
  appearance?: () => Promise<typeof MobileAppearance.Type>;
}) {
  let activeCheckpointReviews = 0;
  async function readModel(): Promise<OrchestrationReadModel> {
    const engine = await options.engine();
    return Effect.runPromise(engine.getReadModel());
  }

  async function shell(ids?: readonly string[]): Promise<typeof MobileShell.Type> {
    const selected = ids ? new Set(ids) : null;
    const model = await readModel();
    const { archived, workflow } = workflowThreads(model);
    const pending = await Effect.runPromise(options.pendingApprovals(ids));
    return {
      snapshotSequence: model.snapshotSequence,
      backendIncarnation: options.incarnation,
      projects: ids
        ? []
        : model.projects
            .filter((p) => p.deletedAt === null)
            .map((p) => ({ id: p.id, name: p.title, canStartConversation: !isScratchProject(p) })),
      threads: model.threads
        .filter((thread) => thread.deletedAt === null && (!selected || selected.has(thread.id)))
        .map((thread) =>
          mobileThreadShell(
            thread,
            pending.get(thread.id) ?? [],
            workflow.has(thread.id),
            archived.has(thread.id),
          ),
        ),
    };
  }

  return {
    shell,
    readModel,
    async notificationAction(threadId: string, kind: "approval" | "input", requestId: string) {
      if (kind === "approval") {
        const engine = await options.engine();
        await Effect.runPromise(
          engine.ensureThreadActivities?.([ThreadId.makeUnsafe(threadId)]) ?? Effect.void,
        );
      }
      const thread = (await readModel()).threads.find(
        (item) => item.id === threadId && item.deletedAt === null,
      );
      if (!thread) return "missing" as const;
      if (kind === "approval") {
        const approval = readApprovals(thread).find((item) => item.requestId === requestId);
        if (!approval) return "missing" as const;
        const preview = approvalNotificationPreview(approval);
        return preview ? { category: "F5_APPROVAL", preview } : undefined;
      }
      const input = readInputs(thread).find((item) => item.requestId === requestId);
      if (!input) return "missing" as const;
      const question = notificationTextQuestion(input);
      if (question) return { category: "F5_INPUT", preview: question.question };
    },
    async replay(afterSequence: number, throughSequence: number) {
      if (throughSequence - afterSequence > 128) return null;
      if (throughSequence === afterSequence) return [];
      const engine = await options.engine();
      const events = (
        await Effect.runPromise(
          Stream.runCollect(
            engine.readEvents(afterSequence, {
              limit: throughSequence - afterSequence,
            }),
          ),
        )
      ).filter((event) => event.sequence <= throughSequence);
      if (events.length !== throughSequence - afterSequence) return null;
      return events;
    },
    async call(call: ApiCall, authorized: () => boolean, deviceId: string): Promise<unknown> {
      if (call.method === "getWorkflows") {
        const model = await readModel();
        if (!authorized()) throw new MobileRouteError("forbidden");
        return listMobileWorkflows(model);
      }
      if (call.method === "retryWorkflow") return options.retryWorkflow(call.body, authorized);
      if (call.method === "getAppearance") {
        if (!options.appearance) throw new MobileRouteError("host-only");
        return options.appearance();
      }
      if (call.method === "listThreads") {
        const model = await readModel();
        const { archived, workflow } = workflowThreads(model);
        // Threads archived with their workflow come back with it, on the desktop; the phone
        // lists only what it can unarchive.
        const page = archivedThreadPage(
          model.threads.filter((thread) => !archived.has(thread.id)),
          call.body.cursor,
          call.body.limit,
        );
        const pending = await Effect.runPromise(
          options.pendingApprovals(page.threads.map((thread) => thread.id)),
        );
        return {
          threads: page.threads.map((thread) =>
            mobileThreadShell(thread, pending.get(thread.id) ?? [], workflow.has(thread.id)),
          ),
          cursor: page.cursor,
        };
      }
      if (call.method === "getThreadShells") return shell(call.body.threadIds);
      if (call.method === "submissionStatus") return options.replies.status(call.body);
      if (call.method === "releaseReplyImage") {
        if (!authorized()) throw new MobileRouteError("forbidden");
        return options.replies.releaseImage(deviceId, call.body.threadId, call.body.uploadId);
      }
      if (call.method === "getNewConversationDefaults")
        return options.conversations.defaults(call.body.projectId, await readModel());
      if (call.method === "startConversation")
        return options.conversations.start(call.body, await readModel(), authorized, deviceId);
      if (call.method === "submitReply") {
        if (/^\s*[/$][a-z]/i.test(call.body.text)) {
          const engine = await options.engine();
          await Effect.runPromise(
            engine.ensureThreadActivities?.([ThreadId.makeUnsafe(call.body.threadId)]) ??
              Effect.void,
          );
        }
        const model = await readModel();
        const thread = model.threads.find(
          (entry) => entry.id === call.body.threadId && entry.deletedAt === null,
        );
        return options.replies.submit(
          call.body,
          thread && mobileReplyAvailable(thread, model) ? thread : undefined,
          authorized,
          deviceId,
          model,
        );
      }
      const engine = await options.engine();
      const threadId = ThreadId.makeUnsafe(call.body.threadId);
      await Effect.runPromise(engine.ensureThreadActivities?.([threadId]) ?? Effect.void);
      const current = await Effect.runPromise(engine.getReadModel());
      const thread = current.threads.find(
        (entry) => entry.id === threadId && entry.deletedAt === null,
      );
      if (!thread) throw new MobileRouteError("stale-action");
      if (call.method === "getCheckpointReview") {
        const { scope, turnCount } = call.body;
        const ready = (count: number) =>
          thread.checkpoints.some(
            (checkpoint) =>
              checkpoint.status === "ready" && checkpoint.checkpointTurnCount === count,
          );
        if (
          turnCount < 1 ||
          !ready(turnCount) ||
          (scope === "turn" && turnCount > 1 && !ready(turnCount - 1))
        )
          throw new MobileRouteError("stale-action");
        if (!authorized()) throw new MobileRouteError("forbidden");
        if (activeCheckpointReviews >= 2) throw new MobileRouteError("busy", 1000);
        activeCheckpointReviews++;
        try {
          return await readMobileCheckpointReview(
            options.checkpointDiff.getTurnDiff,
            {
              threadId,
              fromTurnCount: scope === "turn" ? turnCount - 1 : 0,
              toTurnCount: turnCount,
            },
            authorized,
          );
        } finally {
          activeCheckpointReviews--;
        }
      }
      if (call.method === "getCommandExecution") {
        const { commandExecution: execution } = await Effect.runPromise(
          options.commandExecution({
            threadId,
            commandExecutionId: OrchestrationCommandExecutionId.makeUnsafe(call.body.id),
          }),
        );
        return (execution && {
          id: execution.id,
          title: boundedText(execution.title ?? execution.command, 4096),
          status: execution.status,
          output: boundedText(execution.output, 256 * 1024),
          truncated: execution.outputTruncated || encodedBytes(execution.output) > 256 * 1024,
        }) satisfies typeof MobileCommandExecution.Type;
      }
      if (call.method === "getThreadHistory") {
        const page = await Effect.runPromise(
          options.history({
            threadId,
            beforeMessageCursor: {
              createdAt: call.body.cursor.createdAt,
              messageId: MessageId.makeUnsafe(call.body.cursor.messageId),
            },
            beforeCheckpointTurnCount: null,
            beforeCommandExecutionCursor: null,
            activityCursor: null,
            messageLimit: call.body.limit,
            checkpointLimit: 0,
            commandExecutionLimit: 0,
            activityLimit: 0,
          }),
        );
        const messages = boundedRows(page.messages.map(message).reverse(), 512 * 1024).reverse();
        const oldest = messages[0];
        return {
          snapshotSequence: page.detailSequence,
          messages,
          cursor:
            oldest && (messages.length < page.messages.length || page.hasOlderMessages)
              ? { createdAt: oldest.createdAt, messageId: oldest.messageId }
              : null,
        };
      }
      if (call.method === "getThreadTail") {
        const readyCheckpoints = thread.checkpoints.filter(
          (checkpoint) => checkpoint.status === "ready",
        );
        const turnCount = readyCheckpoints.reduce(
          (highest, checkpoint) => Math.max(highest, checkpoint.checkpointTurnCount),
          0,
        );
        const approvals = boundedRows(readApprovals(thread), 96 * 1024);
        const messages = boundedRows(
          thread.messages.slice(-call.body.messageLimit).map(message).reverse(),
          512 * 1024,
        ).reverse();
        const plan = readPlan(thread);
        const canReply = mobileReplyAvailable(thread, current);
        const replyImageLimits = canReply ? await options.replies.imageLimits?.(thread) : undefined;
        const implementation = canReply ? mobileImplementation(thread, current) : null;
        return {
          snapshotSequence: current.snapshotSequence,
          ...(turnCount > 0 && {
            reviewCheckpoint: {
              turnCount,
              canReviewTurn:
                turnCount === 1 ||
                readyCheckpoints.some(
                  (checkpoint) => checkpoint.checkpointTurnCount === turnCount - 1,
                ),
            },
          }),
          ...(canReply && {
            replyRevision: mobileReplyRevision(thread),
            replyModel: boundedText(thread.model, 256),
          }),
          ...(replyImageLimits && { replyImageLimits }),
          ...(implementation && { implementationRevision: implementation.revision }),
          messages,
          hasOlderMessages:
            thread.messages.length >= call.body.messageLimit ||
            messages.length < thread.messages.length,
          approvals,
          pendingInputs: boundedRows(
            readInputs(thread).map((input) =>
              encodedBytes(input) > 48 * 1024 ? { ...input, hostOnly: true, questions: [] } : input,
            ),
            128 * 1024,
          ),
          plan: plan ? boundedText(plan.planMarkdown, MOBILE_PLAN_BYTES) : null,
          activity: [
            ...mobileTailActivities(thread.activities)
              .slice(-24)
              .map(({ id, createdAt, kind, summary, payload, turnId }) => {
                const data = payload as Record<string, unknown> | undefined;
                const itemType = Schema.is(ToolLifecycleItemType)(data?.itemType)
                  ? data?.itemType
                  : undefined;
                const providerItemId =
                  typeof data?.providerItemId === "string" ? data.providerItemId : undefined;
                const executionId =
                  itemType === "command_execution" && providerItemId
                    ? commandExecutionIdForRuntimeItem(threadId, providerItemId)
                    : null;
                const command =
                  itemType === "command_execution" ? readToolActivityPayload(payload) : null;
                const display =
                  command && !command.command
                    ? resolveCommandExecutionSummaryText({
                        command: "",
                        title: command.title ?? null,
                        status:
                          command.status === "failed"
                            ? "failed"
                            : command.status === "declined"
                              ? "declined"
                              : kind === "tool.completed"
                                ? "completed"
                                : "running",
                      })
                    : itemType
                      ? deriveToolActivityPresentation({
                          itemType,
                          title: typeof data?.title === "string" ? data.title : undefined,
                          data: data?.data,
                          fallbackSummary: summary,
                        }).summary
                      : summary;
                const toolStatus = readToolActivityPayload(payload)?.status;
                return {
                  id,
                  createdAt,
                  kind: kind === "tool.updated" ? "tool.started" : kind,
                  summary: boundedText(display, 300),
                  ...(executionId && executionId.length <= 128 && { executionId }),
                  ...(turnId && { turnId }),
                  status: activityStatus(kind, toolStatus),
                  ...(itemType && { toolName: itemType }),
                };
              }),
            // Read from storage: the retained activity window drops pages in busy threads.
            // A failed page read drops the cards, not the whole thread.
            ...latestHtmlRenders(
              await Effect.runPromise(
                options.htmlRenders(threadId).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("could not read the thread's pages for the phone", {
                      threadId,
                      cause: Cause.pretty(cause),
                    }).pipe(Effect.as([])),
                  ),
                ),
              ),
            ),
          ].toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)),
          turns: mobileTurnSummaries(thread),
        } satisfies typeof MobileThreadTail.Type;
      }
      if (call.method === "updateQueue" && !mobileReplyAvailable(thread, current))
        throw new MobileRouteError("host-only");
      if (call.method === "getQueue" || call.method === "updateQueue")
        return options.queue(
          thread,
          authorized,
          call.method === "updateQueue" ? call.body : undefined,
        );
      if (call.method === "getThreadControls")
        return mobileThreadControls(thread, (await options.providers?.()) ?? []);
      if (call.method === "setThreadControls") {
        const steps = threadControlCommands(thread, (await options.providers?.()) ?? [], call.body);
        for (const { command, admits } of steps) {
          await options.dispatch(engine, command, (snapshot) => {
            if (!authorized()) return false;
            const currentThread = snapshot.threads.find(
              (item) => item.id === threadId && item.deletedAt === null,
            );
            return Boolean(currentThread && admits(currentThread));
          });
          if (
            command.type === "thread.runtime-mode.set" &&
            raisesThreadAccess(thread, command.runtimeMode)
          )
            await Effect.runPromise(
              Effect.logInfo("phone raised a thread's access", {
                threadId,
                deviceId,
                from: thread.runtimeMode,
                to: command.runtimeMode,
              }),
            );
        }
        const updated = (await readModel()).threads.find((item) => item.id === threadId);
        return { revision: updated ? threadControlsRevision(updated) : call.body.revision };
      }
      const base = {
        threadId,
        commandId: CommandId.makeUnsafe(timeOrderedUuid()),
        createdAt: new Date().toISOString(),
      };
      const dispatch = (
        command: OrchestrationCommand,
        check?: (current: OrchestrationThread) => boolean,
      ) =>
        options.dispatch(engine, command, (snapshot) => {
          if (!authorized()) return false;
          const currentThread = snapshot.threads.find(
            (item) => item.id === threadId && item.deletedAt === null,
          );
          return Boolean(currentThread && (check?.(currentThread) ?? true));
        });
      switch (call.method) {
        case "respondToApproval": {
          const { requestId, decision } = call.body;
          const approval = readApprovals(thread).find(
            (candidate) => candidate.requestId === requestId,
          );
          if (!approval) throw new MobileRouteError("stale-action");
          if (!approval.decisions.length) throw new MobileRouteError("host-only");
          if (!approval.decisions.includes(decision)) throw new MobileRouteError("invalid-request");
          return dispatch(
            {
              ...base,
              type: "thread.approval.respond",
              requestId: ApprovalRequestId.makeUnsafe(requestId),
              decision,
            },
            (currentThread) =>
              readApprovals(currentThread).some(
                (option) => option.requestId === requestId && option.decisions.includes(decision),
              ),
          );
        }
        case "respondToQuestion":
        case "dismissQuestion": {
          const requestId = ApprovalRequestId.makeUnsafe(call.body.requestId);
          const input = readInputs(thread).find((candidate) => candidate.requestId === requestId);
          if (!input) throw new MobileRouteError("stale-action");
          if (input.hostOnly) throw new MobileRouteError("host-only");
          const check = (currentThread: OrchestrationThread) =>
            currentThread.pendingUserInputs?.some(
              (pending) => pending.requestId === requestId && !pending.elicitation,
            ) ?? false;
          if (call.method === "dismissQuestion")
            return dispatch({ ...base, type: "thread.user-input.dismiss", requestId }, check);
          checkAnswers(input, call.body.answers);
          return dispatch(
            {
              ...base,
              type: "thread.user-input.respond",
              requestId,
              answers: call.body.answers,
            },
            check,
          );
        }
        case "interrupt": {
          const turnId = TurnId.makeUnsafe(call.body.turnId);
          if (thread.session?.activeTurnId !== turnId) throw new MobileRouteError("stale-action");
          return dispatch(
            { ...base, type: "thread.turn.interrupt", turnId },
            (currentThread) => currentThread.session?.activeTurnId === turnId,
          );
        }
        case "settle":
          return dispatch({ ...base, type: "thread.settle", expectedUpdatedAt: thread.updatedAt });
        case "unsettle":
          return dispatch({ ...base, type: "thread.unsettle", reason: "user" });
        case "snooze": {
          const time = Date.parse(call.body.until);
          if (!Number.isFinite(time) || time <= Date.now() || time > Date.now() + 365 * 86_400_000)
            throw new MobileRouteError("invalid-request");
          return dispatch({ ...base, type: "thread.snooze", until: new Date(time).toISOString() });
        }
        case "unsnooze":
          return dispatch({
            ...base,
            type: "thread.unsnooze",
            ...(thread.snoozedUntil ? { expectedSnoozedUntil: thread.snoozedUntil } : {}),
          });
        case "archive":
          return dispatch({ ...base, type: "thread.archive" });
        case "unarchive":
          if (thread.archivedAt === null) throw new MobileRouteError("stale-action");
          // It would stay hidden with its workflow; that comes back on the desktop.
          if (workflowThreads(current).archived.has(thread.id))
            throw new MobileRouteError("host-only");
          return dispatch(
            { ...base, type: "thread.unarchive" },
            (currentThread) => currentThread.archivedAt !== null,
          );
      }
    },
  };
}

export function mobileEventAffectsShell(event: OrchestrationEvent): boolean {
  switch (event.type) {
    case "thread.activity-appended":
      return /^(approval\.|provider\.approval\.respond\.failed$|user-input\.|elicitation\.)/.test(
        event.payload.activity.kind,
      );
    case "thread.message-sent":
      return !event.payload.streaming;
    case "thread.imported-messages-removed":
    case "thread.session-set":
    case "thread.runtime-mode-set":
    case "thread.interaction-mode-set":
    case "thread.turn-start-requested":
    case "thread.user-input-resolved":
    case "thread.proposed-plan-upserted":
    case "thread.turn-processing-quiesced":
    case "thread.reverted":
    case "thread.created":
    case "thread.meta-updated":
    case "thread.deleted":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
      return true;
    default:
      return (
        event.type === "project.created" ||
        event.type === "project.meta-updated" ||
        event.type === "project.deleted" ||
        (event.aggregateKind === "project" && event.type.includes("workflow"))
      );
  }
}
