import { ScheduledOrigin, WORKTREE_SETUP_ACTIVITY_KIND } from "@t3tools/contracts";
import { boundedHistoryStreams } from "../historyWindow.ts";
import { readCompletedReply } from "../completedReply.ts";
import { compareActivities } from "@t3tools/shared/pendingActivityWindow";
import { ReadSqlClient } from "../../persistence/ReadSqlClient.ts";
import { makeThreadFind } from "../threadFind.ts";
import { SnapshotReadClients, withSnapshotRead } from "../../persistence/snapshotReadExecutor.ts";
import {
  PlanningWorkflowSummary,
  CodeReviewWorkflowSummary,
  InvestigationWorkflowSummary,
} from "@t3tools/contracts";
import { ThreadTitleState } from "@t3tools/contracts";
import {
  RewindDraft,
  PendingUserInput,
  THREAD_PULL_REQUEST_SHELL_LIMIT,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  ChatAttachment,
  CodeReviewWorkflow,
  EventId,
  InvestigationWorkflow,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  OrchestrationCommandExecutionSummary,
  OrchestrationCommandExecutionId,
  OrchestrationCheckpointFile,
  OrchestrationGetThreadHistoryPageInput,
  OrchestrationGetStartupSnapshotResult,
  OrchestrationGetThreadTailDetailsInput,
  OrchestrationReadModel,
  OrchestrationThreadHistoryPage,
  OrchestrationThreadDetails,
  OrchestrationThreadTailDetails,
  ProjectSkill,
  TaskItem,
  ThreadCompaction,
  ThreadTaskTracking,
  ThreadReference,
  ThreadSessionNotes,
  PlanningWorkflow,
  ProjectMemory,
  ProjectScript,
  TurnId,
  ThreadId,
  UserMessageSkillCall,
  type OrchestrationCheckpointSummary,
  type OrchestrationCommandExecutionCursor,
  type OrchestrationLatestTurn,
  type OrchestrationMessage,
  type OrchestrationProposedPlan,
  type OrchestrationProject,
  type OrchestrationSession,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { Effect, Layer, Option, Schema, Struct } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";
import { compactThreadActivityPayload } from "@t3tools/shared/orchestrationActivityPayload";
import { archivedWorkflowThreadIds } from "@t3tools/shared/workflowThreads";

import { ProjectionCheckpointRepositoryLive } from "../../persistence/Layers/ProjectionCheckpoints.ts";
import { ProjectionStateRepositoryLive } from "../../persistence/Layers/ProjectionState.ts";
import { ProjectionThreadActivityRepositoryLive } from "../../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionThreadCommandExecutionSummaryDbRowSchema } from "../../persistence/Layers/ProjectionThreadCommandExecutions.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionThreadRepositoryLive } from "../../persistence/Layers/ProjectionThreads.ts";
import {
  isPersistenceError,
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type ProjectionRepositoryError,
} from "../../persistence/Errors.ts";
import { ProjectionCheckpoint } from "../../persistence/Services/ProjectionCheckpoints.ts";
import { ProjectionCheckpointRepository } from "../../persistence/Services/ProjectionCheckpoints.ts";
import { ProjectionProjectMemory } from "../../persistence/Services/ProjectionProjectMemories.ts";
import { ProjectionProject } from "../../persistence/Services/ProjectionProjects.ts";
import { ProjectionProjectSkill } from "../../persistence/Services/ProjectionProjectSkills.ts";
import { ProjectionState } from "../../persistence/Services/ProjectionState.ts";
import { ProjectionStateRepository } from "../../persistence/Services/ProjectionState.ts";
import { ProjectionThreadActivity } from "../../persistence/Services/ProjectionThreadActivities.ts";
import { ProjectionThreadActivityRepository } from "../../persistence/Services/ProjectionThreadActivities.ts";
import { ProjectionThreadMessage } from "../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionThreadProposedPlan } from "../../persistence/Services/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSession } from "../../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionThread } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./ProjectionPipeline.ts";
import {
  MAX_THREAD_ACTIVITIES,
  MAX_THREAD_CHECKPOINTS,
  MAX_THREAD_MESSAGES,
  MAX_THREAD_PROPOSED_PLANS,
  MAX_READ_MODEL_ACTIVITIES,
} from "../readModelRetention.ts";
import { PROJECTION_TIMINGS_ENV, resolveAliasedBooleanEnv } from "../../envFlags.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";

const decodeReadModel = Schema.decodeUnknownEffect(OrchestrationReadModel);
const decodeThreadDetails = Schema.decodeUnknownEffect(OrchestrationThreadDetails);
const decodeThreadTailDetails = Schema.decodeUnknownEffect(OrchestrationThreadTailDetails);
const decodeThreadHistoryPage = Schema.decodeUnknownEffect(OrchestrationThreadHistoryPage);
const isTestRuntime = () => process.env.NODE_ENV === "test" || process.env.VITEST === "true";
const shouldLogProjectionTimings =
  !isTestRuntime() &&
  resolveAliasedBooleanEnv(PROJECTION_TIMINGS_ENV.primary, PROJECTION_TIMINGS_ENV.legacy).enabled;
const ProjectionProjectDbRowSchema = ProjectionProject.mapFields(
  Struct.assign({
    pinned: Schema.optional(Schema.BooleanFromBit),
    archived: Schema.optional(Schema.BooleanFromBit),
    defaultModelSelection: Schema.NullOr(
      Schema.fromJsonString(ProjectionProject.fields.defaultModelSelection),
    ),
    scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
  }),
);
const ProjectionProjectMemoryDbRowSchema = ProjectionProjectMemory;
const ProjectionProjectSkillDbRowSchema = ProjectionProjectSkill.mapFields(
  Struct.assign({
    allowedTools: Schema.fromJsonString(Schema.Array(Schema.String)),
    paths: Schema.fromJsonString(Schema.Array(Schema.String)),
  }),
);
const ProjectionThreadMessageDbRowSchema = ProjectionThreadMessage.mapFields(
  Struct.assign({
    authorship: Schema.NullOr(Schema.Literal("automation")),
    unsuccessfulTurn: Schema.BooleanFromBit,
    isStreaming: Schema.Number,
    reasoningText: Schema.NullOr(Schema.String),
    reasoningTokens: Schema.NullOr(Schema.Number),
    reasoningTokensEstimated: Schema.NullOr(Schema.Number),
    skillCall: Schema.NullOr(Schema.fromJsonString(UserMessageSkillCall)),
    attachments: Schema.NullOr(Schema.fromJsonString(Schema.Array(ChatAttachment))),
  }),
);
const ProjectionThreadProposedPlanDbRowSchema = ProjectionThreadProposedPlan;
const ProjectionThreadDbRowSchema = ProjectionThread.mapFields(
  Struct.assign({
    autoSettleDisabled: Schema.BooleanFromBit,
    tasks: Schema.fromJsonString(Schema.Array(TaskItem)),
    tasksTracking: Schema.optional(Schema.NullOr(Schema.fromJsonString(ThreadTaskTracking))).pipe(
      Schema.withDecodingDefault(() => null),
    ),
    modelSelection: Schema.NullOr(Schema.fromJsonString(ProjectionThread.fields.modelSelection)),
    compaction: Schema.NullOr(Schema.fromJsonString(ThreadCompaction)),
    sessionNotes: Schema.NullOr(Schema.fromJsonString(ThreadSessionNotes)),
    scheduledOrigin: Schema.optional(Schema.NullOr(Schema.fromJsonString(ScheduledOrigin))),
    threadReferences: Schema.fromJsonString(Schema.Array(ThreadReference)),
  }),
);
const ProjectionThreadSummaryDbRowSchema = Schema.Struct({
  sideChatOf: ProjectionThread.fields.sideChatOf,
  scheduledOrigin: Schema.optional(Schema.NullOr(Schema.fromJsonString(ScheduledOrigin))),
  threadId: ProjectionThread.fields.threadId,
  projectId: ProjectionThread.fields.projectId,
  title: ProjectionThread.fields.title,
  model: ProjectionThread.fields.model,
  modelSelection: Schema.NullOr(Schema.fromJsonString(ProjectionThread.fields.modelSelection)),
  runtimeMode: ProjectionThread.fields.runtimeMode,
  interactionMode: ProjectionThread.fields.interactionMode,
  branch: ProjectionThread.fields.branch,
  worktreePath: ProjectionThread.fields.worktreePath,
  scratchPath: ProjectionThread.fields.scratchPath,
  archivedAt: ProjectionThread.fields.archivedAt,
  settledAt: ProjectionThread.fields.settledAt,
  settledBy: ProjectionThread.fields.settledBy,
  autoSettleDisabled: Schema.BooleanFromBit,
  pinnedAt: ProjectionThread.fields.pinnedAt,
  pinOrderKey: ProjectionThread.fields.pinOrderKey,
  snoozedUntil: ProjectionThread.fields.snoozedUntil,
  snoozedAt: ProjectionThread.fields.snoozedAt,
  titleStateJson: ProjectionThread.fields.titleStateJson,
  titleSource: ProjectionThread.fields.titleSource,
  titleRevision: ProjectionThread.fields.titleRevision,
  titleUpdatedAt: ProjectionThread.fields.titleUpdatedAt,
  titleRegenerationRequestId: ProjectionThread.fields.titleRegenerationRequestId,
  titleRegenerationStartedAt: ProjectionThread.fields.titleRegenerationStartedAt,
  createdAt: ProjectionThread.fields.createdAt,
  lastInteractionAt: ProjectionThread.fields.lastInteractionAt,
  updatedAt: ProjectionThread.fields.updatedAt,
  deletedAt: ProjectionThread.fields.deletedAt,
  estimatedContextTokens: ProjectionThread.fields.estimatedContextTokens,
  modelContextWindowTokens: ProjectionThread.fields.modelContextWindowTokens,
});
type ProjectionThreadDetailDbRow = Schema.Schema.Type<typeof ProjectionThreadDbRowSchema>;
type ProjectionThreadSummaryDbRow = Schema.Schema.Type<typeof ProjectionThreadSummaryDbRowSchema>;
type ProjectionThreadSnapshotDbRow = ProjectionThreadDetailDbRow | ProjectionThreadSummaryDbRow;
type SnapshotScope = "getBootstrapSnapshot" | "getSnapshot" | "getStartupSnapshot";
type SnapshotHistoryLoadMode = "full" | "retained";
const ProjectionThreadActivityDbRowSchema = ProjectionThreadActivity.mapFields(
  Struct.assign({
    payload: Schema.fromJsonString(Schema.Unknown),
    sequence: Schema.NullOr(NonNegativeInt),
  }),
);
const ProjectionThreadSessionDbRowSchema = ProjectionThreadSession.mapFields(
  Struct.assign({
    usageLimit: Schema.NullOr(Schema.fromJsonString(ProjectionThreadSession.fields.usageLimit)),
    authFailure: Schema.NullOr(Schema.fromJsonString(ProjectionThreadSession.fields.authFailure)),
    capabilities: Schema.NullOr(Schema.fromJsonString(ProjectionThreadSession.fields.capabilities)),
    extensionStatuses: Schema.NullOr(
      Schema.fromJsonString(ProjectionThreadSession.fields.extensionStatuses),
    ),
  }),
);
const ProjectionCheckpointDbRowSchema = ProjectionCheckpoint.mapFields(
  Struct.assign({
    files: Schema.fromJsonString(Schema.Array(OrchestrationCheckpointFile)),
    checkpointOverlappedAt: Schema.NullOr(IsoDateTime),
  }),
);
const ProjectionLatestTurnDbRowSchema = Schema.Struct({
  threadId: ProjectionThread.fields.threadId,
  turnId: TurnId,
  state: Schema.String,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  processingQuiescedAt: Schema.NullOr(IsoDateTime),
  assistantMessageId: Schema.NullOr(MessageId),
});
const DEFAULT_THREAD_TAIL_MESSAGE_LIMIT = 120;
const DEFAULT_THREAD_TAIL_CHECKPOINT_LIMIT = 40;
const DEFAULT_THREAD_TAIL_ACTIVITY_LIMIT = MAX_THREAD_ACTIVITIES;
const DEFAULT_THREAD_TAIL_COMMAND_EXECUTION_LIMIT = 120;
const MAX_THREAD_HISTORY_MESSAGE_LIMIT = DEFAULT_THREAD_TAIL_MESSAGE_LIMIT;
const MAX_THREAD_HISTORY_CHECKPOINT_LIMIT = DEFAULT_THREAD_TAIL_CHECKPOINT_LIMIT;
// Paging remains wider than the in-memory tail so explicitly requested older
// history is still efficient to traverse after reducing bootstrap retention.
const MAX_THREAD_HISTORY_ACTIVITY_LIMIT = 500;
const MAX_THREAD_HISTORY_COMMAND_EXECUTION_LIMIT = DEFAULT_THREAD_TAIL_COMMAND_EXECUTION_LIMIT;
const ProjectionStateDbRowSchema = ProjectionState;
const ProjectionPlanningWorkflowDbRowSchema = Schema.Struct({
  workflowId: PlanningWorkflow.fields.id,
  projectId: PlanningWorkflow.fields.projectId,
  workflow: Schema.fromJsonString(PlanningWorkflow),
});
const ProjectionCodeReviewWorkflowDbRowSchema = Schema.Struct({
  workflowId: CodeReviewWorkflow.fields.id,
  projectId: CodeReviewWorkflow.fields.projectId,
  workflow: Schema.fromJsonString(CodeReviewWorkflow),
});
const ProjectionInvestigationWorkflowDbRowSchema = Schema.Struct({
  workflowId: InvestigationWorkflow.fields.id,
  projectId: InvestigationWorkflow.fields.projectId,
  workflow: Schema.fromJsonString(InvestigationWorkflow),
});

const REQUIRED_SNAPSHOT_PROJECTORS = [
  ORCHESTRATION_PROJECTOR_NAMES.projects,
  ORCHESTRATION_PROJECTOR_NAMES.projectMemories,
  ORCHESTRATION_PROJECTOR_NAMES.projectSkills,
  ORCHESTRATION_PROJECTOR_NAMES.planningWorkflows,
  ORCHESTRATION_PROJECTOR_NAMES.codeReviewWorkflows,
  ORCHESTRATION_PROJECTOR_NAMES.investigationWorkflows,
  ORCHESTRATION_PROJECTOR_NAMES.threads,
  ORCHESTRATION_PROJECTOR_NAMES.threadMessages,
  ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans,
  ORCHESTRATION_PROJECTOR_NAMES.threadActivities,
  ORCHESTRATION_PROJECTOR_NAMES.threadSessions,
  ORCHESTRATION_PROJECTOR_NAMES.threadTurns,
  ORCHESTRATION_PROJECTOR_NAMES.checkpoints,
] as const;

function maxIso(left: string | null, right: string): string {
  if (left === null) {
    return right;
  }
  return left > right ? left : right;
}

function compareIsoDescending(left: string, right: string): number {
  return right.localeCompare(left);
}

function compareThreadsByActivity(
  left: Pick<OrchestrationThread, "lastInteractionAt" | "createdAt" | "id">,
  right: Pick<OrchestrationThread, "lastInteractionAt" | "createdAt" | "id">,
): number {
  return (
    compareIsoDescending(left.lastInteractionAt, right.lastInteractionAt) ||
    compareIsoDescending(left.createdAt, right.createdAt) ||
    right.id.localeCompare(left.id)
  );
}

function sortProjectsByVisibleThreadActivity(
  projects: ReadonlyArray<OrchestrationProject>,
  threads: ReadonlyArray<OrchestrationThread>,
  planningWorkflows: ReadonlyArray<PlanningWorkflowSummary>,
  codeReviewWorkflows: ReadonlyArray<CodeReviewWorkflowSummary>,
  investigationWorkflows: ReadonlyArray<InvestigationWorkflowSummary>,
): OrchestrationProject[] {
  const hiddenWorkflowThreadIds = archivedWorkflowThreadIds(
    planningWorkflows,
    codeReviewWorkflows,
    investigationWorkflows,
  );
  const mostRecentThreadByProjectId = new Map<OrchestrationProject["id"], OrchestrationThread>();

  for (const thread of threads) {
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      hiddenWorkflowThreadIds.has(thread.id)
    ) {
      continue;
    }

    const current = mostRecentThreadByProjectId.get(thread.projectId);
    if (!current || compareThreadsByActivity(thread, current) < 0) {
      mostRecentThreadByProjectId.set(thread.projectId, thread);
    }
  }

  return projects.toSorted((left, right) => {
    const leftLastInteractionAt =
      mostRecentThreadByProjectId.get(left.id)?.lastInteractionAt ?? left.createdAt;
    const rightLastInteractionAt =
      mostRecentThreadByProjectId.get(right.id)?.lastInteractionAt ?? right.createdAt;

    return (
      compareIsoDescending(leftLastInteractionAt, rightLastInteractionAt) ||
      compareIsoDescending(left.createdAt, right.createdAt) ||
      right.id.localeCompare(left.id)
    );
  });
}

function computeSnapshotSequence(
  stateRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionStateDbRowSchema>>,
): number {
  if (stateRows.length === 0) {
    return 0;
  }
  const sequenceByProjector = new Map(
    stateRows.map((row) => [row.projector, row.lastAppliedSequence] as const),
  );

  let snapshotSequence: number | null = null;
  for (const projector of REQUIRED_SNAPSHOT_PROJECTORS) {
    const sequence = sequenceByProjector.get(projector);
    if (sequence === undefined) {
      return 0;
    }
    snapshotSequence = snapshotSequence === null ? sequence : Math.min(snapshotSequence, sequence);
  }

  return snapshotSequence ?? 0;
}

function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): ProjectionRepositoryError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}

/**
 * Retained activities: the newest `MAX_THREAD_ACTIVITIES` per thread (one
 * thread, or every live thread), capped by `MAX_READ_MODEL_ACTIVITIES` plus a
 * sentinel row. A single thread takes its tail directly from the rank index.
 * Startup ranks keys across threads before fetching the surviving payloads.
 * `unarchivedOnly` narrows the
 * all-thread form to threads that are not archived.
 */
export function retainedThreadActivitiesSql(
  sql: SqlClient.SqlClient,
  threadId: string | null,
  options?: { readonly unarchivedOnly?: boolean },
) {
  const liveThreadIds = options?.unarchivedOnly
    ? sql`SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL AND archived_at IS NULL`
    : sql`SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL`;
  const boundedActivities =
    threadId !== null
      ? sql`SELECT rowid AS rid
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
          ORDER BY sequence DESC, created_at DESC, activity_id DESC
          LIMIT ${MAX_THREAD_ACTIVITIES}`
      : sql`WITH ranked_activities AS (
      SELECT
        rowid AS rid,
        thread_id,
        sequence,
        created_at,
        activity_id,
        ROW_NUMBER() OVER (
          PARTITION BY thread_id
          ORDER BY
            sequence DESC,
            created_at DESC,
            activity_id DESC
        ) AS row_number
      FROM projection_thread_activities
      WHERE thread_id IN (${liveThreadIds})
    )
      SELECT rid
      FROM ranked_activities
      WHERE row_number <= ${MAX_THREAD_ACTIVITIES}
      ORDER BY
        row_number ASC,
        (sequence IS NULL) ASC,
        sequence DESC,
        created_at DESC,
        activity_id DESC
      -- Fetch one sentinel row so the caller can report when the global
      -- materialization budget truncated retained history.
      LIMIT ${MAX_READ_MODEL_ACTIVITIES + 1}
    `;
  return sql`
    WITH bounded_activities AS (${boundedActivities})
    SELECT
      activities.activity_id AS "activityId",
      activities.thread_id AS "threadId",
      activities.turn_id AS "turnId",
      activities.tone,
      activities.kind,
      activities.summary,
      activities.payload_json AS "payload",
      activities.sequence,
      activities.created_at AS "createdAt"
    FROM bounded_activities
    JOIN projection_thread_activities AS activities ON activities.rowid = bounded_activities.rid
    UNION
    SELECT activity_id AS "activityId", activities.thread_id AS "threadId", activities.turn_id AS "turnId",
      tone, kind, summary, payload_json AS "payload", sequence, activities.created_at AS "createdAt"
    FROM projection_pending_approvals pending
    CROSS JOIN projection_thread_activities activities
      ON activities.thread_id = pending.thread_id
      AND activities.kind = 'approval.requested'
      AND json_valid(activities.payload_json)
      AND json_extract(activities.payload_json, '$.requestId') = pending.request_id
    WHERE pending.status = 'pending'
      AND ${threadId === null ? sql`pending.thread_id IN (${liveThreadIds})` : sql`pending.thread_id = ${threadId}`}
    ORDER BY
      "threadId" ASC, sequence ASC, "createdAt" ASC, "activityId" ASC
  `;
}

/** Hydrate steps this slow are logged even without `T3CODE_LOG_PROJECTION_TIMINGS`. */
const SLOW_HYDRATE_STEP_LOG_MS = 250;

function withTimedLog<A, E, R>(params: {
  readonly kind: "query" | "request";
  readonly scope:
    | SnapshotScope
    | "getThreadDetails"
    | "getThreadHistoryPage"
    | "getThreadTailDetails";
  readonly name: string;
  readonly effect: Effect.Effect<A, E, R>;
}): Effect.Effect<A, E, R> {
  const slowOnly = !shouldLogProjectionTimings;
  if (
    slowOnly &&
    params.scope !== "getBootstrapSnapshot" &&
    params.scope !== "getStartupSnapshot"
  ) {
    return params.effect;
  }

  return Effect.suspend(() => {
    const startedAtMs = Date.now();
    return params.effect.pipe(
      Effect.tap(() => {
        const durationMs = Date.now() - startedAtMs;
        return slowOnly && durationMs < SLOW_HYDRATE_STEP_LOG_MS
          ? Effect.void
          : Effect.logInfo("projection timing", {
              kind: params.kind,
              scope: params.scope,
              name: params.name,
              durationMs,
            });
      }),
      Effect.tapError((cause) =>
        Effect.logWarning("projection timing failed", {
          kind: params.kind,
          scope: params.scope,
          name: params.name,
          durationMs: Date.now() - startedAtMs,
          cause,
        }),
      ),
    );
  });
}

function reasoningTokenFieldsFromRow(
  row: Pick<
    Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>,
    "reasoningTokens" | "reasoningTokensEstimated"
  >,
): Pick<OrchestrationMessage, "reasoningTokens" | "reasoningTokensEstimated"> {
  return {
    ...(row.reasoningTokens !== null ? { reasoningTokens: row.reasoningTokens } : {}),
    ...(row.reasoningTokensEstimated !== null
      ? { reasoningTokensEstimated: row.reasoningTokensEstimated === 1 }
      : {}),
  };
}

function toReadModelMessage(
  row: Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>,
): OrchestrationMessage {
  return {
    id: row.messageId,
    role: row.role,
    text: row.text,
    ...(row.authorship !== null ? { authorship: row.authorship } : {}),
    ...(row.unsuccessfulTurn ? { unsuccessfulTurn: true } : {}),
    ...(row.reasoningText !== null ? { reasoningText: row.reasoningText } : {}),
    ...reasoningTokenFieldsFromRow(row),
    ...(row.skillCall !== null ? { skillCall: row.skillCall } : {}),
    ...(row.attachments !== null ? { attachments: row.attachments } : {}),
    turnId: row.turnId,
    streaming: row.isStreaming === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toReadModelProposedPlan(
  row: Schema.Schema.Type<typeof ProjectionThreadProposedPlanDbRowSchema>,
): OrchestrationProposedPlan {
  return {
    id: row.planId,
    turnId: row.turnId,
    planMarkdown: row.planMarkdown,
    implementedAt: row.implementedAt,
    implementationThreadId: row.implementationThreadId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toReadModelActivity(
  row: Schema.Schema.Type<typeof ProjectionThreadActivityDbRowSchema>,
): OrchestrationThreadActivity {
  return {
    id: row.activityId,
    tone: row.tone,
    kind: row.kind,
    summary: row.summary,
    payload: compactThreadActivityPayload({
      kind: row.kind,
      payload: row.payload,
    }),
    turnId: row.turnId,
    ...(row.sequence !== null ? { sequence: row.sequence } : {}),
    createdAt: row.createdAt,
  };
}

function toReadModelCheckpoint(
  row: Schema.Schema.Type<typeof ProjectionCheckpointDbRowSchema>,
): OrchestrationCheckpointSummary {
  return {
    turnId: row.turnId,
    checkpointTurnCount: row.checkpointTurnCount,
    checkpointRef: row.checkpointRef,
    status: row.status,
    files: row.files,
    assistantMessageId: row.assistantMessageId,
    completedAt: row.completedAt,
    ...(row.checkpointOverlappedAt ? { checkpointOverlappedAt: row.checkpointOverlappedAt } : {}),
  };
}

function buildThreadSnapshot(params: {
  readonly row: ProjectionThreadSnapshotDbRow;
  readonly latestTurnByThread: ReadonlyMap<string, OrchestrationLatestTurn>;
  readonly sessionsByThread: ReadonlyMap<string, OrchestrationSession>;
  readonly messagesByThread: ReadonlyMap<string, Array<OrchestrationMessage>>;
  readonly proposedPlansByThread: ReadonlyMap<string, Array<OrchestrationProposedPlan>>;
  readonly activitiesByThread: ReadonlyMap<string, Array<OrchestrationThreadActivity>>;
  readonly checkpointsByThread: ReadonlyMap<string, Array<OrchestrationCheckpointSummary>>;
  readonly includeDetailFields: boolean;
  /** Archived threads' plans were not loaded; flag them so clients do not read `[]` as none. */
  readonly omitArchivedPlans?: boolean;
  /** Archived threads hold their worktree-setup activity only; flag them likewise. */
  readonly omitArchivedActivities?: boolean;
}): OrchestrationThread {
  const { row, includeDetailFields } = params;
  const plansOmitted = params.omitArchivedPlans === true && row.archivedAt !== null;
  const activitiesOmitted =
    params.omitArchivedActivities === true && row.archivedAt !== null && row.deletedAt === null;
  const detailRow = includeDetailFields && "tasks" in row && "compaction" in row ? row : null;
  return {
    id: row.threadId,
    projectId: row.projectId,
    title: row.title,
    model: row.model,
    ...(row.modelSelection !== null ? { modelSelection: row.modelSelection } : {}),
    runtimeMode: row.runtimeMode,
    interactionMode: row.interactionMode,
    branch: row.branch,
    worktreePath: row.worktreePath,
    scratchPath: row.scratchPath ?? null,
    ...(row.sideChatOf ? { sideChatOf: row.sideChatOf } : {}),
    latestTurn: params.latestTurnByThread.get(row.threadId) ?? null,
    archivedAt: row.archivedAt,
    settledAt: row.settledAt ?? null,
    settledBy: row.settledBy ?? null,
    autoSettleDisabled: row.autoSettleDisabled ?? false,
    pinnedAt: row.pinnedAt,
    pinOrderKey: row.pinOrderKey,
    snoozedUntil: row.snoozedUntil,
    snoozedAt: row.snoozedAt,
    ...(() => {
      if (!row.titleStateJson) return {};
      const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadTitleState))(
        row.titleStateJson,
      );
      return Option.isSome(decoded) ? { titleState: decoded.value } : {};
    })(),
    titleSource: row.titleSource,
    titleRevision: row.titleRevision,
    titleUpdatedAt: row.titleUpdatedAt,
    titleRegeneration:
      row.titleRegenerationRequestId !== null && row.titleRegenerationStartedAt !== null
        ? {
            requestId: row.titleRegenerationRequestId,
            startedAt: row.titleRegenerationStartedAt,
          }
        : null,
    createdAt: row.createdAt,
    lastInteractionAt: row.lastInteractionAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    estimatedContextTokens: row.estimatedContextTokens,
    modelContextWindowTokens: row.modelContextWindowTokens,
    messages: params.messagesByThread.get(row.threadId) ?? [],
    proposedPlans: plansOmitted ? [] : (params.proposedPlansByThread.get(row.threadId) ?? []),
    ...(plansOmitted ? { proposedPlansOmitted: true } : {}),
    tasks: detailRow?.tasks ?? [],
    tasksTurnId: detailRow?.tasksTurnId ?? null,
    tasksUpdatedAt: detailRow?.tasksUpdatedAt ?? null,
    tasksTracking: detailRow?.tasksTracking ?? null,
    activities: params.activitiesByThread.get(row.threadId) ?? [],
    ...(activitiesOmitted ? { activitiesOmitted: true } : {}),
    checkpoints: params.checkpointsByThread.get(row.threadId) ?? [],
    compaction: detailRow?.compaction ?? null,
    sessionNotes: detailRow?.sessionNotes ?? null,
    ...(row.scheduledOrigin ? { scheduledOrigin: row.scheduledOrigin } : {}),
    threadReferences: detailRow?.threadReferences ?? [],
    session: params.sessionsByThread.get(row.threadId) ?? null,
  };
}

function buildThreadDetailsResult(params: {
  readonly scope: "getStartupSnapshot" | "getThreadDetails";
  readonly threadId: OrchestrationThreadDetails["threadId"];
  readonly thread: ProjectionThread | null;
  readonly messages: ReadonlyArray<ProjectionThreadMessage>;
  readonly checkpoints: ReadonlyArray<ProjectionCheckpoint>;
  readonly detailSequence: number;
}): Effect.Effect<OrchestrationThreadDetails, ProjectionRepositoryError> {
  return decodeThreadDetails({
    threadId: params.threadId,
    messages: mapThreadDetailMessages(params.messages),
    checkpoints: params.checkpoints,
    tasks: params.thread?.tasks ?? [],
    tasksTurnId: params.thread?.tasksTurnId ?? null,
    tasksUpdatedAt: params.thread?.tasksUpdatedAt ?? null,
    tasksTracking: params.thread?.tasksTracking ?? null,
    sessionNotes: params.thread?.sessionNotes ?? null,
    ...(params.thread?.scheduledOrigin ? { scheduledOrigin: params.thread.scheduledOrigin } : {}),
    threadReferences: params.thread?.threadReferences ?? [],
    detailSequence: params.detailSequence,
  }).pipe(
    Effect.mapError(
      toPersistenceDecodeError(`ProjectionSnapshotQuery.${params.scope}:decodeThreadDetails`),
    ),
  );
}

function mapThreadDetailMessages(
  messages: ReadonlyArray<ProjectionThreadMessage>,
): Array<OrchestrationThreadTailDetails["messages"][number]> {
  return messages.map((message) => ({
    id: message.messageId,
    role: message.role,
    text: message.text,
    ...(message.authorship !== undefined ? { authorship: message.authorship } : {}),
    ...(message.unsuccessfulTurn ? { unsuccessfulTurn: true } : {}),
    turnId: message.turnId,
    streaming: message.isStreaming,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
    ...(message.reasoningText !== undefined ? { reasoningText: message.reasoningText } : {}),
    ...(message.reasoningTokens !== undefined ? { reasoningTokens: message.reasoningTokens } : {}),
    ...(message.reasoningTokensEstimated !== undefined
      ? { reasoningTokensEstimated: message.reasoningTokensEstimated }
      : {}),
    ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
  }));
}

function resolveOldestLoadedMessageCursor(
  messages: ReadonlyArray<ProjectionThreadMessage>,
): OrchestrationThreadTailDetails["oldestLoadedMessageCursor"] {
  const oldestMessage = messages[0];
  if (!oldestMessage) {
    return null;
  }
  return {
    createdAt: oldestMessage.createdAt,
    messageId: oldestMessage.messageId,
  };
}

function resolveNewestLoadedMessageCursor(
  messages: ReadonlyArray<ProjectionThreadMessage>,
): OrchestrationThreadHistoryPage["newestLoadedMessageCursor"] {
  const newestMessage = messages.at(-1);
  if (!newestMessage) return null;
  return {
    createdAt: newestMessage.createdAt,
    messageId: newestMessage.messageId,
  };
}

function resolveOldestLoadedCheckpointTurnCount(
  checkpoints: ReadonlyArray<ProjectionCheckpoint>,
): number | null {
  return checkpoints[0]?.checkpointTurnCount ?? null;
}

function resolveOldestLoadedActivityCursor(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): OrchestrationThreadTailDetails["oldestLoadedActivityCursor"] {
  const oldestActivity = activities[0];
  if (!oldestActivity) {
    return null;
  }
  return {
    sequenceIsNull: oldestActivity.sequence === undefined,
    sequence: oldestActivity.sequence ?? null,
    createdAt: oldestActivity.createdAt,
    activityId: oldestActivity.id,
  };
}

function resolveNewestLoadedActivityCursor(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): OrchestrationThreadHistoryPage["newestLoadedActivityCursor"] {
  const newestActivity = activities.at(-1);
  if (!newestActivity) {
    return null;
  }
  return {
    sequenceIsNull: newestActivity.sequence === undefined,
    sequence: newestActivity.sequence ?? null,
    createdAt: newestActivity.createdAt,
    activityId: newestActivity.id,
  };
}

function resolveOldestLoadedCommandExecutionCursor(
  commandExecutions: ReadonlyArray<OrchestrationCommandExecutionSummary>,
): OrchestrationCommandExecutionCursor | null {
  const oldestCommandExecution = commandExecutions[0];
  if (!oldestCommandExecution) {
    return null;
  }
  return {
    startedAt: oldestCommandExecution.startedAt,
    startedSequence: oldestCommandExecution.startedSequence,
    commandExecutionId: oldestCommandExecution.id,
  };
}

function toProjectionThreadMessageRecord(
  row: Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>,
): ProjectionThreadMessage {
  return {
    messageId: row.messageId,
    threadId: row.threadId,
    turnId: row.turnId,
    role: row.role,
    text: row.text,
    ...(row.authorship !== null ? { authorship: row.authorship } : {}),
    ...(row.unsuccessfulTurn ? { unsuccessfulTurn: true } : {}),
    ...(row.reasoningText !== null ? { reasoningText: row.reasoningText } : {}),
    ...reasoningTokenFieldsFromRow(row),
    ...(row.skillCall !== null ? { skillCall: row.skillCall } : {}),
    isStreaming: row.isStreaming === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.attachments !== null ? { attachments: row.attachments } : {}),
  };
}

function toProjectionCheckpointRecord(
  row: Schema.Schema.Type<typeof ProjectionCheckpointDbRowSchema>,
): ProjectionCheckpoint {
  return {
    threadId: row.threadId,
    turnId: row.turnId,
    checkpointTurnCount: row.checkpointTurnCount,
    checkpointRef: row.checkpointRef,
    status: row.status,
    files: row.files,
    assistantMessageId: row.assistantMessageId,
    completedAt: row.completedAt,
    ...(row.checkpointOverlappedAt ? { checkpointOverlappedAt: row.checkpointOverlappedAt } : {}),
  };
}

function toProjectionThreadCommandExecutionSummaryRecord(
  row: Schema.Schema.Type<typeof ProjectionThreadCommandExecutionSummaryDbRowSchema>,
): OrchestrationCommandExecutionSummary {
  return {
    id: row.id,
    threadId: row.threadId,
    turnId: row.turnId,
    providerItemId: row.providerItemId,
    command: row.command,
    ...(row.cwd !== null ? { cwd: row.cwd } : {}),
    ...(row.description !== null ? { description: row.description } : {}),
    title: row.title,
    status: row.status,
    detail: row.detail,
    exitCode: row.exitCode,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    updatedAt: row.updatedAt,
    startedSequence: row.startedSequence,
    lastUpdatedSequence: row.lastUpdatedSequence,
  };
}

function resolveThreadHistoryMessageLimit(messageLimit?: number): number {
  return Math.max(
    1,
    Math.min(messageLimit ?? DEFAULT_THREAD_TAIL_MESSAGE_LIMIT, MAX_THREAD_HISTORY_MESSAGE_LIMIT),
  );
}

function resolveThreadHistoryCheckpointLimit(checkpointLimit?: number): number {
  return Math.max(
    1,
    Math.min(
      checkpointLimit ?? DEFAULT_THREAD_TAIL_CHECKPOINT_LIMIT,
      MAX_THREAD_HISTORY_CHECKPOINT_LIMIT,
    ),
  );
}

function resolveThreadHistoryActivityLimit(activityLimit?: number): number {
  return Math.max(
    1,
    Math.min(
      activityLimit ?? DEFAULT_THREAD_TAIL_ACTIVITY_LIMIT,
      MAX_THREAD_HISTORY_ACTIVITY_LIMIT,
    ),
  );
}

function resolveThreadHistoryCommandExecutionLimit(commandExecutionLimit?: number): number {
  return Math.max(
    1,
    Math.min(
      commandExecutionLimit ?? DEFAULT_THREAD_TAIL_COMMAND_EXECUTION_LIMIT,
      MAX_THREAD_HISTORY_COMMAND_EXECUTION_LIMIT,
    ),
  );
}

function historyContinuationCursors(params: {
  checkpoints: ReadonlyArray<ProjectionCheckpoint>;
  activities: ReadonlyArray<OrchestrationThreadActivity>;
  commandExecutions: ReadonlyArray<OrchestrationCommandExecutionSummary>;
  deferredCheckpoint?: ProjectionCheckpoint | undefined;
  deferredActivity?: OrchestrationThreadActivity | undefined;
  deferredCommandExecution?: OrchestrationCommandExecutionSummary | undefined;
}) {
  // Keyset reads use strict "<". Appending NUL gives an exclusive boundary
  // immediately above a deferred opaque ID, so that row is included next time.
  const activity = params.deferredActivity;
  const command = params.deferredCommandExecution;
  return {
    oldestLoadedCheckpointTurnCount:
      resolveOldestLoadedCheckpointTurnCount(params.checkpoints) ??
      (params.deferredCheckpoint ? params.deferredCheckpoint.checkpointTurnCount + 1 : null),
    oldestLoadedActivityCursor:
      resolveOldestLoadedActivityCursor(params.activities) ??
      (activity
        ? {
            sequenceIsNull: activity.sequence === undefined,
            sequence: activity.sequence ?? null,
            createdAt: activity.createdAt,
            activityId: EventId.makeUnsafe(activity.id + "\0"),
          }
        : null),
    oldestLoadedCommandExecutionCursor:
      resolveOldestLoadedCommandExecutionCursor(params.commandExecutions) ??
      (command
        ? {
            startedAt: command.startedAt,
            startedSequence: command.startedSequence,
            commandExecutionId: OrchestrationCommandExecutionId.makeUnsafe(command.id + "\0"),
          }
        : null),
  };
}

function buildThreadTailDetailsResult(params: {
  readonly pendingActivities?: ReadonlyArray<OrchestrationThreadActivity>;
  readonly scope: "getStartupSnapshot" | "getThreadTailDetails";
  readonly threadId: OrchestrationThreadTailDetails["threadId"];
  readonly thread: ProjectionThread | null;
  readonly messages: ReadonlyArray<ProjectionThreadMessage>;
  readonly checkpoints: ReadonlyArray<ProjectionCheckpoint>;
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly commandExecutions: ReadonlyArray<OrchestrationCommandExecutionSummary>;
  readonly proposedPlans: ReadonlyArray<OrchestrationProposedPlan>;
  readonly hasOlderMessages: boolean;
  readonly hasOlderCheckpoints: boolean;
  readonly hasOlderActivities: boolean;
  readonly hasOlderCommandExecutions: boolean;
  readonly detailSequence: number;
}): Effect.Effect<OrchestrationThreadTailDetails, ProjectionRepositoryError> {
  const bounded = boundedHistoryStreams(params);
  const pending = params.pendingActivities ?? [];
  params = bounded;
  const activities = new Map(params.activities.map((activity) => [activity.id, activity]));
  for (const activity of pending) activities.set(activity.id, activity);
  return decodeThreadTailDetails({
    threadId: params.threadId,
    messages: mapThreadDetailMessages(params.messages),
    checkpoints: params.checkpoints,
    activities: [...activities.values()].toSorted(compareActivities),
    commandExecutions: params.commandExecutions,
    proposedPlans: params.proposedPlans,
    tasks: params.thread?.tasks ?? [],
    tasksTurnId: params.thread?.tasksTurnId ?? null,
    tasksUpdatedAt: params.thread?.tasksUpdatedAt ?? null,
    tasksTracking: params.thread?.tasksTracking ?? null,
    sessionNotes: params.thread?.sessionNotes ?? null,
    ...(params.thread?.scheduledOrigin ? { scheduledOrigin: params.thread.scheduledOrigin } : {}),
    threadReferences: params.thread?.threadReferences ?? [],
    hasOlderMessages: params.hasOlderMessages,
    hasOlderCheckpoints: params.hasOlderCheckpoints,
    hasOlderActivities: params.hasOlderActivities,
    hasOlderCommandExecutions: params.hasOlderCommandExecutions,
    oldestLoadedMessageCursor: resolveOldestLoadedMessageCursor(params.messages),
    ...historyContinuationCursors(bounded),
    detailSequence: params.detailSequence,
  }).pipe(
    Effect.mapError(
      toPersistenceDecodeError(`ProjectionSnapshotQuery.${params.scope}:decodeThreadTailDetails`),
    ),
  );
}

function buildThreadHistoryPageResult(params: {
  readonly forwardMessages?: boolean;
  readonly forwardActivities?: boolean;
  readonly threadId: OrchestrationThreadHistoryPage["threadId"];
  readonly messages: ReadonlyArray<ProjectionThreadMessage>;
  readonly checkpoints: ReadonlyArray<ProjectionCheckpoint>;
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly commandExecutions: ReadonlyArray<OrchestrationCommandExecutionSummary>;
  readonly hasOlderMessages: boolean;
  readonly hasNewerMessages?: boolean;
  readonly hasOlderCheckpoints: boolean;
  readonly hasOlderActivities: boolean;
  readonly hasNewerActivities?: boolean;
  readonly hasOlderCommandExecutions: boolean;
  readonly detailSequence: number;
}): Effect.Effect<OrchestrationThreadHistoryPage, ProjectionRepositoryError> {
  const bounded = boundedHistoryStreams(params, params.forwardMessages, params.forwardActivities);
  params = bounded;
  return decodeThreadHistoryPage({
    threadId: params.threadId,
    messages: mapThreadDetailMessages(params.messages),
    checkpoints: params.checkpoints,
    activities: params.activities,
    commandExecutions: params.commandExecutions,
    hasOlderMessages: params.hasOlderMessages,
    ...(params.hasNewerMessages !== undefined ? { hasNewerMessages: params.hasNewerMessages } : {}),
    hasOlderCheckpoints: params.hasOlderCheckpoints,
    hasOlderActivities: params.hasOlderActivities,
    ...(params.hasNewerActivities !== undefined
      ? { hasNewerActivities: params.hasNewerActivities }
      : {}),
    hasOlderCommandExecutions: params.hasOlderCommandExecutions,
    oldestLoadedMessageCursor: resolveOldestLoadedMessageCursor(params.messages),
    newestLoadedMessageCursor: resolveNewestLoadedMessageCursor(params.messages),
    ...historyContinuationCursors(bounded),
    newestLoadedActivityCursor: resolveNewestLoadedActivityCursor(params.activities),
    detailSequence: params.detailSequence,
  }).pipe(
    Effect.mapError(
      toPersistenceDecodeError(
        "ProjectionSnapshotQuery.getThreadHistoryPage:decodeThreadHistoryPage",
      ),
    ),
  );
}

const makeProjectionSnapshotQuery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Indexed by message identity; this also covers messages predating the event stamp.
  const messageMetadataSql = (
    messageId = sql`projection_thread_messages.message_id`,
    threadId = sql`projection_thread_messages.thread_id`,
    turnId = sql`projection_thread_messages.turn_id`,
  ) => sql`(
    SELECT source FROM thread_message_authorship a
    WHERE a.message_id = ${messageId}
      AND a.thread_id = ${threadId}
      AND a.source = 'automation'
  ) AS authorship,
  CASE WHEN role = 'assistant' THEN EXISTS (
    SELECT 1 FROM projection_turns t
    WHERE t.thread_id = ${threadId} AND t.turn_id = ${turnId} AND t.state IN ('error','interrupted')
  ) ELSE 0 END AS "unsuccessfulTurn"`;
  const reader = yield* Effect.serviceOption(ReadSqlClient);
  const searchThread = yield* makeThreadFind.pipe(
    Effect.provideService(
      SqlClient.SqlClient,
      Option.getOrElse(reader, () => sql),
    ),
  );

  /** Unresolved rewind drafts by thread, for every thread or just `threadId`. */
  const loadRewindDrafts = (threadId: string | null) =>
    Effect.gen(function* () {
      const draftRows = yield* sql<{
        readonly threadId: string;
        readonly operationId: string;
        readonly state: string;
        readonly draft: string;
        readonly targetMessageId: string;
        readonly mode: string;
        readonly error: string | null;
      }>`SELECT thread_id AS "threadId", operation_id AS "operationId", state, draft_json AS draft, target_message_id AS "targetMessageId", mode, error FROM rewind_operations WHERE draft_resolved_at IS NULL ${threadId === null ? sql`` : sql`AND thread_id = ${threadId}`} ORDER BY created_at`.pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.rewindDrafts:query",
            "ProjectionSnapshotQuery.rewindDrafts:decode",
          ),
        ),
      );
      const draftsByThread = new Map<string, RewindDraft[]>();
      for (const row of draftRows) {
        const json = Schema.decodeUnknownOption(
          Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
        )(row.draft);
        const decoded = Option.isSome(json)
          ? Schema.decodeUnknownOption(RewindDraft)({
              ...json.value,
              operationId: row.operationId,
              state: row.state,
              targetMessageId: row.targetMessageId,
              restoreFiles: row.mode === "conversation-and-files",
              error: row.error,
            })
          : Option.none();
        if (Option.isSome(decoded))
          draftsByThread.set(row.threadId, [
            ...(draftsByThread.get(row.threadId) ?? []),
            decoded.value,
          ]);
        else
          yield* Effect.logWarning("Skipping invalid rewind draft", {
            threadId: row.threadId,
            operationId: row.operationId,
          });
      }
      return draftsByThread;
    });

  const getRewindDrafts: ProjectionSnapshotQueryShape["getRewindDrafts"] = ({ threadId }) =>
    loadRewindDrafts(threadId).pipe(
      Effect.map((draftsByThread) => ({ threadId, drafts: draftsByThread.get(threadId) ?? [] })),
    );
  const projectionThreadRepository = yield* ProjectionThreadRepository;
  const projectionThreadActivityRepository = yield* ProjectionThreadActivityRepository;
  const projectionCheckpointRepository = yield* ProjectionCheckpointRepository;
  const projectionStateRepository = yield* ProjectionStateRepository;

  const listProjectRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionProjectDbRowSchema,
    execute: () =>
      sql`
        SELECT
          project_id AS "projectId",
          pinned,
          archived,
          kind,
          title,
          workspace_root AS "workspaceRoot",
          default_model AS "defaultModel",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        ORDER BY projection_projects.created_at DESC, projection_projects.project_id DESC
      `,
  });

  const listThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model,
          scheduled_origin_json AS "scheduledOrigin",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          scratch_path AS "scratchPath",
          side_chat_of AS "sideChatOf",
          latest_turn_id AS "latestTurnId",
          tasks_json AS "tasks",
          tasks_turn_id AS "tasksTurnId",
          tasks_updated_at AS "tasksUpdatedAt",
          tasks_tracking_json AS "tasksTracking",
          compaction_json AS "compaction",
          session_notes_json AS "sessionNotes",
          thread_references_json AS "threadReferences",
          settled_at AS "settledAt",settled_by AS "settledBy",auto_settle_disabled AS "autoSettleDisabled",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          pin_order_key AS "pinOrderKey",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          title_state_json AS "titleStateJson",
          title_source AS "titleSource",
          title_revision AS "titleRevision",
          title_updated_at AS "titleUpdatedAt",
          title_regeneration_request_id AS "titleRegenerationRequestId",
          title_regeneration_started_at AS "titleRegenerationStartedAt",
          created_at AS "createdAt",
          last_interaction_at AS "lastInteractionAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt",
          estimated_context_tokens AS "estimatedContextTokens",
          model_context_window_tokens AS "modelContextWindowTokens"
        FROM projection_threads
        ORDER BY last_interaction_at DESC, created_at DESC, thread_id DESC
      `,
  });
  const listThreadSummaryRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSummaryDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model,
          scheduled_origin_json AS "scheduledOrigin",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          scratch_path AS "scratchPath",
          side_chat_of AS "sideChatOf",
          settled_at AS "settledAt",settled_by AS "settledBy",auto_settle_disabled AS "autoSettleDisabled",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          pin_order_key AS "pinOrderKey",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          title_state_json AS "titleStateJson",
          title_source AS "titleSource",
          title_revision AS "titleRevision",
          title_updated_at AS "titleUpdatedAt",
          title_regeneration_request_id AS "titleRegenerationRequestId",
          title_regeneration_started_at AS "titleRegenerationStartedAt",
          created_at AS "createdAt",
          last_interaction_at AS "lastInteractionAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt",
          estimated_context_tokens AS "estimatedContextTokens",
          model_context_window_tokens AS "modelContextWindowTokens"
        FROM projection_threads
        ORDER BY last_interaction_at DESC, created_at DESC, thread_id DESC
      `,
  });
  const listThreadPinStateRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ revision: NonNegativeInt }),
    execute: () => sql`
      SELECT revision
      FROM projection_thread_pin_state
      WHERE singleton_id = 1
    `,
  });

  const listProjectMemoryRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionProjectMemoryDbRowSchema,
    execute: () =>
      sql`
        SELECT
          memory_id AS "memoryId",
          project_id AS "projectId",
          scope,
          type,
          name,
          description,
          body,
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_project_memories
        ORDER BY project_id ASC, updated_at DESC, memory_id ASC
      `,
  });

  const listProjectSkillRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionProjectSkillDbRowSchema,
    execute: () =>
      sql`
        SELECT
          project_id AS "projectId",
          skill_id AS "id",
          scope,
          command_name AS "commandName",
          display_name AS "displayName",
          description,
          argument_hint AS "argumentHint",
          allowed_tools_json AS "allowedTools",
          paths_json AS "paths",
          updated_at AS "updatedAt"
        FROM projection_project_skills
        ORDER BY project_id ASC, scope ASC, command_name ASC, skill_id ASC
      `,
  });

  const listThreadMessageRows = SqlSchema.findAll({
    Request: Schema.NullOr(ThreadId),
    Result: ProjectionThreadMessageDbRowSchema,
    execute: (threadId) =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          reasoning_text AS "reasoningText",
          reasoning_tokens AS "reasoningTokens",
          reasoning_tokens_estimated AS "reasoningTokensEstimated",
          skill_call_json AS "skillCall",
          ${messageMetadataSql()},
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        WHERE ${threadId === null ? sql`thread_id IN (SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL)` : sql`thread_id = ${threadId}`}
        ORDER BY thread_id ASC, created_at ASC, message_id ASC
      `,
  });

  const listRetainedThreadMessageRows = SqlSchema.findAll({
    Request: Schema.NullOr(ThreadId),
    Result: ProjectionThreadMessageDbRowSchema,
    execute: (threadId) =>
      sql`
        WITH ranked_messages AS (
          SELECT
            message_id AS "messageId",
            thread_id AS "threadId",
            turn_id AS "turnId",
            role,
            text,
            reasoning_text AS "reasoningText",
            reasoning_tokens AS "reasoningTokens",
            reasoning_tokens_estimated AS "reasoningTokensEstimated",
            skill_call_json AS "skillCall",
            attachments_json AS "attachments",
            is_streaming AS "isStreaming",
            created_at AS "createdAt",
            updated_at AS "updatedAt",
            ROW_NUMBER() OVER (
              PARTITION BY thread_id
              ORDER BY created_at DESC, message_id DESC
            ) AS row_number
          FROM projection_thread_messages
        WHERE ${threadId === null ? sql`thread_id IN (SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL)` : sql`thread_id = ${threadId}`}
        )
        SELECT
          "messageId",
          "threadId",
          "turnId",
          role,
          text,
          "reasoningText",
          "reasoningTokens",
          "reasoningTokensEstimated",
          "skillCall",
          ${messageMetadataSql(sql`ranked_messages."messageId"`, sql`ranked_messages."threadId"`, sql`ranked_messages."turnId"`)},
          "attachments",
          "isStreaming",
          "createdAt",
          "updatedAt"
        FROM ranked_messages
        WHERE row_number <= ${MAX_THREAD_MESSAGES}
        ORDER BY "threadId" ASC, "createdAt" ASC, "messageId" ASC
      `,
  });

  const listThreadProposedPlanRows = SqlSchema.findAll({
    Request: Schema.NullOr(ThreadId),
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: (threadId) =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        WHERE ${threadId === null ? sql`thread_id IN (SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL)` : sql`thread_id = ${threadId}`}
        ORDER BY thread_id ASC, created_at ASC, plan_id ASC
      `,
  });

  /** Plans of live, unarchived threads: archived plan bodies stay out of the startup snapshot. */
  const listUnarchivedThreadProposedPlanRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: () =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        WHERE thread_id IN (
          SELECT thread_id FROM projection_threads
          WHERE deleted_at IS NULL AND archived_at IS NULL
        )
        ORDER BY thread_id ASC, created_at ASC, plan_id ASC
      `,
  });

  const listRetainedThreadProposedPlanRows = SqlSchema.findAll({
    Request: Schema.NullOr(ThreadId),
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: (threadId) =>
      sql`
        WITH ranked_proposed_plans AS (
          SELECT
            plan_id AS "planId",
            thread_id AS "threadId",
            turn_id AS "turnId",
            plan_markdown AS "planMarkdown",
            implemented_at AS "implementedAt",
            implementation_thread_id AS "implementationThreadId",
            created_at AS "createdAt",
            updated_at AS "updatedAt",
            ROW_NUMBER() OVER (
              PARTITION BY thread_id
              ORDER BY created_at DESC, plan_id DESC
            ) AS row_number
          FROM projection_thread_proposed_plans
        WHERE ${threadId === null ? sql`thread_id IN (SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL)` : sql`thread_id = ${threadId}`}
        )
        SELECT
          "planId",
          "threadId",
          "turnId",
          "planMarkdown",
          "implementedAt",
          "implementationThreadId",
          "createdAt",
          "updatedAt"
        FROM ranked_proposed_plans
        WHERE row_number <= ${MAX_THREAD_PROPOSED_PLANS}
        ORDER BY "threadId" ASC, "createdAt" ASC, "planId" ASC
      `,
  });

  const listThreadActivityRows = SqlSchema.findAll({
    Request: Schema.NullOr(ThreadId),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: (threadId) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE ${threadId === null ? sql`thread_id IN (SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL)` : sql`thread_id = ${threadId}`}
        ORDER BY
          thread_id ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const listRetainedThreadActivityRows = SqlSchema.findAll({
    Request: Schema.NullOr(ThreadId),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: (threadId) => retainedThreadActivitiesSql(sql, threadId),
  });

  const listPendingApprovalActivityRows = SqlSchema.findAll({
    Request: ThreadId,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: (threadId) => sql`
      SELECT activity_id AS "activityId", thread_id AS "threadId", turn_id AS "turnId",
        tone, kind, summary, payload_json AS "payload", sequence, created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE thread_id = ${threadId} AND kind = 'approval.requested'
        AND json_valid(payload_json)
        AND json_extract(payload_json, '$.requestId') IN (
          SELECT request_id FROM projection_pending_approvals
          WHERE thread_id = ${threadId} AND status = 'pending'
        )
      ORDER BY sequence ASC, created_at ASC, activity_id ASC
    `,
  });

  const listUnarchivedRetainedThreadActivityRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: () => retainedThreadActivitiesSql(sql, null, { unarchivedOnly: true }),
  });

  // The only activities an archived thread keeps in memory (see
  // `isColdRetainedActivity`). The kind is a literal and the index is named so
  // this reads the partial index instead of every archived thread's history.
  const listArchivedThreadSetupActivityRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: () =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
          INDEXED BY idx_projection_thread_activities_worktree_setup
        WHERE kind = ${sql.literal(`'${WORKTREE_SETUP_ACTIVITY_KIND.replaceAll("'", "''")}'`)}
          AND thread_id IN (
            SELECT thread_id FROM projection_threads
            WHERE deleted_at IS NULL AND archived_at IS NOT NULL
          )
        ORDER BY
          thread_id ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const listThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          provider_session_id AS "providerSessionId",
          provider_thread_id AS "providerThreadId",
          runtime_mode AS "runtimeMode",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          last_error_id AS "lastErrorId",
          usage_limit_json AS "usageLimit",
          auth_failure_json AS "authFailure",
          last_error_occurred_at AS "lastErrorOccurredAt",
          last_error_retryability AS "lastErrorRetryability",
          estimated_context_tokens AS "estimatedContextTokens",
          model_context_window_tokens AS "modelContextWindowTokens",
          token_usage_source AS "tokenUsageSource",
          auto_compact_threshold AS "autoCompactThreshold",
          capabilities_json AS "capabilities",
          extension_statuses_json AS "extensionStatuses",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `,
  });

  const listCheckpointRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionCheckpointDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_overlapped_at AS "checkpointOverlappedAt",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          COALESCE(completed_at, started_at, requested_at) AS "completedAt"
        FROM projection_turns
        WHERE checkpoint_turn_count IS NOT NULL
        ORDER BY thread_id ASC, checkpoint_turn_count ASC
      `,
  });

  const listRetainedCheckpointRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionCheckpointDbRowSchema,
    execute: () =>
      sql`
        WITH ranked_checkpoints AS (
          SELECT
            thread_id AS "threadId",
            turn_id AS "turnId",
            checkpoint_turn_count AS "checkpointTurnCount",
            checkpoint_ref AS "checkpointRef",
            checkpoint_overlapped_at AS "checkpointOverlappedAt",
            checkpoint_status AS "status",
            checkpoint_files_json AS "files",
            assistant_message_id AS "assistantMessageId",
            COALESCE(completed_at, started_at, requested_at) AS "completedAt",
            ROW_NUMBER() OVER (
              PARTITION BY thread_id
              ORDER BY checkpoint_turn_count DESC, turn_id DESC
            ) AS row_number
          FROM projection_turns
          WHERE checkpoint_turn_count IS NOT NULL
        )
        SELECT
          "threadId",
          "turnId",
          "checkpointTurnCount",
          "checkpointRef",
          "checkpointOverlappedAt",
          "status",
          "files",
          "assistantMessageId",
          "completedAt"
        FROM ranked_checkpoints
        WHERE row_number <= ${MAX_THREAD_CHECKPOINTS}
        ORDER BY "threadId" ASC, "checkpointTurnCount" ASC
      `,
  });

  const listLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          state,
          requested_at AS "requestedAt",
          started_at AS "startedAt",
          completed_at AS "completedAt",
          processing_quiesced_at AS "processingQuiescedAt",
          assistant_message_id AS "assistantMessageId"
        FROM projection_turns
        WHERE turn_id IS NOT NULL
        ORDER BY thread_id ASC, requested_at DESC, turn_id DESC
      `,
  });

  const listProjectionStateRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionStateDbRowSchema,
    execute: () =>
      sql`
        SELECT
          projector,
          last_applied_sequence AS "lastAppliedSequence",
          updated_at AS "updatedAt"
        FROM projection_state
      `,
  });

  const listThreadTailMessageRows = SqlSchema.findAll({
    Request: OrchestrationGetThreadTailDetailsInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, messageLimit }) =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          reasoning_text AS "reasoningText",
          reasoning_tokens AS "reasoningTokens",
          reasoning_tokens_estimated AS "reasoningTokensEstimated",
          skill_call_json AS "skillCall",
          ${messageMetadataSql()},
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
        ORDER BY created_at DESC, message_id DESC
        LIMIT ${resolveThreadHistoryMessageLimit(messageLimit) + 1}
      `,
  });

  const listThreadHistoryMessageRows = SqlSchema.findAll({
    Request: OrchestrationGetThreadHistoryPageInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({
      threadId,
      anchorMessageId,
      anchorActivityId,
      beforeMessageCursor,
      afterMessageCursor,
      messageLimit,
    }) => {
      const cursor = beforeMessageCursor;
      const select = sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          reasoning_text AS "reasoningText",
          reasoning_tokens AS "reasoningTokens",
          reasoning_tokens_estimated AS "reasoningTokensEstimated",
          skill_call_json AS "skillCall",
          ${messageMetadataSql()},
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
      `;
      if (anchorMessageId != null || anchorActivityId != null) {
        const anchorCreatedAt =
          anchorMessageId != null
            ? sql`(SELECT created_at FROM projection_thread_messages WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId})`
            : sql`(SELECT created_at FROM projection_thread_activities WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId!})`;
        return sql`
          ${select}
          WHERE thread_id = ${threadId}
            AND (
              created_at < ${anchorCreatedAt}
              OR (
                created_at = ${anchorCreatedAt}
                ${anchorMessageId != null ? sql`AND message_id <= ${anchorMessageId}` : sql``}
              )
            )
          ORDER BY created_at DESC, message_id DESC
          LIMIT ${resolveThreadHistoryMessageLimit(messageLimit) + 1}
        `;
      }
      if (afterMessageCursor != null) {
        return sql`
          ${select}
          WHERE thread_id = ${threadId}
            AND (
              created_at > ${afterMessageCursor.createdAt}
              OR (
                created_at = ${afterMessageCursor.createdAt}
                AND message_id > ${afterMessageCursor.messageId}
              )
            )
          ORDER BY created_at ASC, message_id ASC
          LIMIT ${resolveThreadHistoryMessageLimit(messageLimit) + 1}
        `;
      }
      return cursor == null
        ? sql`
            ${select}
            WHERE thread_id = ${threadId}
              AND 1 = 0
          `
        : sql`
            ${select}
            WHERE thread_id = ${threadId}
              AND (
                created_at < ${cursor.createdAt}
                OR (
                  created_at = ${cursor.createdAt}
                  AND message_id < ${cursor.messageId}
                )
              )
            ORDER BY created_at DESC, message_id DESC
            LIMIT ${resolveThreadHistoryMessageLimit(messageLimit) + 1}
          `;
    },
  });

  const listThreadMessagesAfterAnchor = SqlSchema.findAll({
    Request: OrchestrationGetThreadHistoryPageInput,
    Result: Schema.Struct({ messageId: MessageId }),
    execute: ({ threadId, anchorMessageId, anchorActivityId }) =>
      anchorMessageId == null && anchorActivityId == null
        ? sql`SELECT message_id AS "messageId" FROM projection_thread_messages WHERE 1 = 0`
        : anchorMessageId != null
          ? sql`
            SELECT message_id AS "messageId"
            FROM projection_thread_messages
            WHERE thread_id = ${threadId}
              AND (
                created_at > (
                  SELECT created_at FROM projection_thread_messages
                  WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId}
                )
                OR (
                  created_at = (
                    SELECT created_at FROM projection_thread_messages
                    WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId}
                  )
                  AND message_id > ${anchorMessageId}
                )
              )
            LIMIT 1
          `
          : sql`
            SELECT message_id AS "messageId"
            FROM projection_thread_messages
            WHERE thread_id = ${threadId}
              AND created_at > (
                SELECT created_at FROM projection_thread_activities
                WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId!}
              )
            LIMIT 1
          `,
  });

  const listThreadActivitiesAtAnchor = SqlSchema.findAll({
    Request: OrchestrationGetThreadHistoryPageInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, anchorMessageId, anchorActivityId, activityLimit }) => {
      if (anchorMessageId == null && anchorActivityId == null) {
        return sql`
            SELECT
              activity_id AS "activityId", thread_id AS "threadId", turn_id AS "turnId",
              tone, kind, summary, payload_json AS "payload", sequence, created_at AS "createdAt"
            FROM projection_thread_activities WHERE 1 = 0
          `;
      }
      if (anchorActivityId != null) {
        return sql`
            SELECT
              activity_id AS "activityId",
              thread_id AS "threadId",
              turn_id AS "turnId",
              tone,
              kind,
              summary,
              payload_json AS "payload",
              sequence,
              created_at AS "createdAt"
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND (
                (
                  (SELECT sequence FROM projection_thread_activities
                    WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId}) IS NULL
                  AND sequence IS NULL
                  AND (
                    created_at < (SELECT created_at FROM projection_thread_activities
                      WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                    OR (
                      created_at = (SELECT created_at FROM projection_thread_activities
                        WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                      AND activity_id <= ${anchorActivityId}
                    )
                  )
                )
                OR (
                  (SELECT sequence FROM projection_thread_activities
                    WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId}) IS NOT NULL
                  AND (
                    sequence IS NULL
                    OR sequence < (SELECT sequence FROM projection_thread_activities
                      WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                    OR (
                      sequence = (SELECT sequence FROM projection_thread_activities
                        WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                      AND (
                        created_at < (SELECT created_at FROM projection_thread_activities
                          WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                        OR (
                          created_at = (SELECT created_at FROM projection_thread_activities
                            WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                          AND activity_id <= ${anchorActivityId}
                        )
                      )
                    )
                  )
                )
              )
            ORDER BY
              sequence DESC,
              created_at DESC,
              activity_id DESC
            LIMIT ${resolveThreadHistoryActivityLimit(activityLimit) + 1}
          `;
      }
      return sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND (
            turn_id = (SELECT turn_id FROM projection_thread_messages
              WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId!})
            OR created_at <= (SELECT created_at FROM projection_thread_messages
              WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId!})
          )
        ORDER BY sequence DESC, created_at DESC, activity_id DESC
        LIMIT ${resolveThreadHistoryActivityLimit(activityLimit) + 1}
      `;
    },
  });

  const listThreadActivitiesAfterCursor = SqlSchema.findAll({
    Request: OrchestrationGetThreadHistoryPageInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, afterActivityCursor, activityLimit }) => {
      if (afterActivityCursor == null) {
        return sql`
          SELECT activity_id AS "activityId", thread_id AS "threadId", turn_id AS "turnId",
            tone, kind, summary, payload_json AS "payload", sequence, created_at AS "createdAt"
          FROM projection_thread_activities WHERE 1 = 0
        `;
      }
      const newerThanCursor = afterActivityCursor.sequenceIsNull
        ? sql`
            AND (
              sequence IS NOT NULL
              OR created_at > ${afterActivityCursor.createdAt}
              OR (
                created_at = ${afterActivityCursor.createdAt}
                AND activity_id > ${afterActivityCursor.activityId}
              )
            )
          `
        : sql`
            AND sequence IS NOT NULL
            AND (
              sequence > ${afterActivityCursor.sequence}
              OR (
                sequence = ${afterActivityCursor.sequence}
                AND (
                  created_at > ${afterActivityCursor.createdAt}
                  OR (
                    created_at = ${afterActivityCursor.createdAt}
                    AND activity_id > ${afterActivityCursor.activityId}
                  )
                )
              )
            )
          `;
      return sql`
        SELECT
          activity_id AS "activityId", thread_id AS "threadId", turn_id AS "turnId",
          tone, kind, summary, payload_json AS "payload", sequence, created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
        ${newerThanCursor}
        ORDER BY sequence ASC, created_at ASC, activity_id ASC
        LIMIT ${resolveThreadHistoryActivityLimit(activityLimit) + 1}
      `;
    },
  });

  const listThreadActivitiesAfterAnchor = SqlSchema.findAll({
    Request: OrchestrationGetThreadHistoryPageInput,
    Result: Schema.Struct({ activityId: EventId }),
    execute: ({ threadId, anchorMessageId, anchorActivityId }) =>
      anchorActivityId != null
        ? sql`
            SELECT activity_id AS "activityId"
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND (
                (
                  (SELECT sequence FROM projection_thread_activities
                    WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId}) IS NULL
                  AND (
                    sequence IS NOT NULL
                    OR created_at > (SELECT created_at FROM projection_thread_activities
                      WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                    OR (
                      created_at = (SELECT created_at FROM projection_thread_activities
                        WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                      AND activity_id > ${anchorActivityId}
                    )
                  )
                )
                OR (
                  (SELECT sequence FROM projection_thread_activities
                    WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId}) IS NOT NULL
                  AND sequence IS NOT NULL
                  AND (
                    sequence > (SELECT sequence FROM projection_thread_activities
                      WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                    OR (
                      sequence = (SELECT sequence FROM projection_thread_activities
                        WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                      AND (
                        created_at > (SELECT created_at FROM projection_thread_activities
                          WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                        OR (
                          created_at = (SELECT created_at FROM projection_thread_activities
                            WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId})
                          AND activity_id > ${anchorActivityId}
                        )
                      )
                    )
                  )
                )
              )
            LIMIT 1
          `
        : anchorMessageId != null
          ? sql`
              SELECT activity_id AS "activityId"
              FROM projection_thread_activities
              WHERE thread_id = ${threadId}
                AND created_at > (
                  SELECT created_at
                  FROM projection_thread_messages
                  WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId}
                )
                AND (
                  (SELECT turn_id FROM projection_thread_messages
                    WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId}) IS NULL
                  OR turn_id IS NULL
                  OR turn_id <> (SELECT turn_id FROM projection_thread_messages
                    WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId})
                )
              LIMIT 1
            `
          : sql`SELECT activity_id AS "activityId" FROM projection_thread_activities WHERE 1 = 0`,
  });

  const listThreadTailCheckpointRows = SqlSchema.findAll({
    Request: OrchestrationGetThreadTailDetailsInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId, checkpointLimit }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_overlapped_at AS "checkpointOverlappedAt",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          COALESCE(completed_at, started_at, requested_at) AS "completedAt"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND checkpoint_turn_count IS NOT NULL
        ORDER BY checkpoint_turn_count DESC
        LIMIT ${resolveThreadHistoryCheckpointLimit(checkpointLimit) + 1}
      `,
  });

  const listThreadTailCommandExecutionRows = SqlSchema.findAll({
    Request: OrchestrationGetThreadTailDetailsInput,
    Result: ProjectionThreadCommandExecutionSummaryDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          command_execution_id AS id,
          thread_id AS "threadId",
          turn_id AS "turnId",
          provider_item_id AS "providerItemId",
          command,
          cwd,
          description,
          title,
          status,
          detail,
          exit_code AS "exitCode",
          started_at AS "startedAt",
          completed_at AS "completedAt",
          updated_at AS "updatedAt",
          started_sequence AS "startedSequence",
          last_updated_sequence AS "lastUpdatedSequence"
        FROM projection_thread_command_executions
        WHERE thread_id = ${threadId}
        ORDER BY started_at DESC, started_sequence DESC, command_execution_id DESC
        LIMIT ${DEFAULT_THREAD_TAIL_COMMAND_EXECUTION_LIMIT + 1}
      `,
  });

  const listThreadHistoryCheckpointRows = SqlSchema.findAll({
    Request: OrchestrationGetThreadHistoryPageInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({
      threadId,
      anchorMessageId,
      anchorActivityId,
      beforeCheckpointTurnCount,
      checkpointLimit,
    }) =>
      anchorMessageId != null || anchorActivityId != null
        ? sql`
            SELECT
              thread_id AS "threadId",
              turn_id AS "turnId",
              checkpoint_turn_count AS "checkpointTurnCount",
              checkpoint_ref AS "checkpointRef",
              checkpoint_overlapped_at AS "checkpointOverlappedAt",
              checkpoint_status AS "status",
              checkpoint_files_json AS "files",
              assistant_message_id AS "assistantMessageId",
              COALESCE(completed_at, started_at, requested_at) AS "completedAt"
            FROM projection_turns
            WHERE thread_id = ${threadId}
              AND checkpoint_turn_count IS NOT NULL
              AND (
                turn_id = COALESCE(
                  (SELECT turn_id FROM projection_thread_messages WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId ?? null}),
                  (SELECT turn_id FROM projection_thread_activities WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId ?? null})
                )
                OR completed_at <= COALESCE(
                  (SELECT created_at FROM projection_thread_messages WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId ?? null}),
                  (SELECT created_at FROM projection_thread_activities WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId ?? null})
                )
              )
            ORDER BY checkpoint_turn_count DESC
            LIMIT ${resolveThreadHistoryCheckpointLimit(checkpointLimit) + 1}
          `
        : beforeCheckpointTurnCount === null
          ? sql`
            SELECT
              thread_id AS "threadId",
              turn_id AS "turnId",
              checkpoint_turn_count AS "checkpointTurnCount",
              checkpoint_ref AS "checkpointRef",
              checkpoint_overlapped_at AS "checkpointOverlappedAt",
              checkpoint_status AS "status",
              checkpoint_files_json AS "files",
              assistant_message_id AS "assistantMessageId",
              COALESCE(completed_at, started_at, requested_at) AS "completedAt"
            FROM projection_turns
            WHERE thread_id = ${threadId}
              AND 1 = 0
          `
          : sql`
            SELECT
              thread_id AS "threadId",
              turn_id AS "turnId",
              checkpoint_turn_count AS "checkpointTurnCount",
              checkpoint_ref AS "checkpointRef",
              checkpoint_overlapped_at AS "checkpointOverlappedAt",
              checkpoint_status AS "status",
              checkpoint_files_json AS "files",
              assistant_message_id AS "assistantMessageId",
              COALESCE(completed_at, started_at, requested_at) AS "completedAt"
            FROM projection_turns
            WHERE thread_id = ${threadId}
              AND checkpoint_turn_count IS NOT NULL
              AND checkpoint_turn_count < ${beforeCheckpointTurnCount}
            ORDER BY checkpoint_turn_count DESC
            LIMIT ${resolveThreadHistoryCheckpointLimit(checkpointLimit) + 1}
          `,
  });

  const listThreadHistoryCommandExecutionRows = SqlSchema.findAll({
    Request: OrchestrationGetThreadHistoryPageInput,
    Result: ProjectionThreadCommandExecutionSummaryDbRowSchema,
    execute: ({
      threadId,
      anchorMessageId,
      anchorActivityId,
      beforeCommandExecutionCursor,
      commandExecutionLimit,
    }) => {
      if (anchorMessageId != null || anchorActivityId != null) {
        return sql`
          SELECT
            command_execution_id AS id,
            thread_id AS "threadId",
            turn_id AS "turnId",
            provider_item_id AS "providerItemId",
            command,
            cwd,
            description,
            title,
            status,
            detail,
            exit_code AS "exitCode",
            started_at AS "startedAt",
            completed_at AS "completedAt",
            updated_at AS "updatedAt",
            started_sequence AS "startedSequence",
            last_updated_sequence AS "lastUpdatedSequence"
          FROM projection_thread_command_executions
          WHERE thread_id = ${threadId}
            AND (
              turn_id = COALESCE(
                (SELECT turn_id FROM projection_thread_messages WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId ?? null}),
                (SELECT turn_id FROM projection_thread_activities WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId ?? null})
              )
              OR started_at <= COALESCE(
                (SELECT created_at FROM projection_thread_messages WHERE thread_id = ${threadId} AND message_id = ${anchorMessageId ?? null}),
                (SELECT created_at FROM projection_thread_activities WHERE thread_id = ${threadId} AND activity_id = ${anchorActivityId ?? null})
              )
            )
          ORDER BY started_at DESC, started_sequence DESC, command_execution_id DESC
          LIMIT ${resolveThreadHistoryCommandExecutionLimit(commandExecutionLimit) + 1}
        `;
      }
      const cursor = beforeCommandExecutionCursor!;
      return sql`
        SELECT
          command_execution_id AS id,
          thread_id AS "threadId",
          turn_id AS "turnId",
          provider_item_id AS "providerItemId",
          command,
          cwd,
          description,
          title,
          status,
          detail,
          exit_code AS "exitCode",
          started_at AS "startedAt",
          completed_at AS "completedAt",
          updated_at AS "updatedAt",
          started_sequence AS "startedSequence",
          last_updated_sequence AS "lastUpdatedSequence"
        FROM projection_thread_command_executions
        WHERE thread_id = ${threadId}
          AND (
            started_at < ${cursor.startedAt}
            OR (
              started_at = ${cursor.startedAt}
              AND started_sequence < ${cursor.startedSequence}
            )
            OR (
              started_at = ${cursor.startedAt}
              AND started_sequence = ${cursor.startedSequence}
              AND command_execution_id < ${cursor.commandExecutionId}
            )
          )
        ORDER BY started_at DESC, started_sequence DESC, command_execution_id DESC
        LIMIT ${resolveThreadHistoryCommandExecutionLimit(commandExecutionLimit) + 1}
      `;
    },
  });

  const readThreadTailMessages = (input: OrchestrationGetThreadTailDetailsInput) =>
    listThreadTailMessageRows(input).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadTailDetails:listTailMessages:query",
          "ProjectionSnapshotQuery.getThreadTailDetails:listTailMessages:decodeRows",
        ),
      ),
      Effect.map((rows) => {
        const limit = resolveThreadHistoryMessageLimit(input.messageLimit);
        const hasOlderMessages = rows.length > limit;
        const tailRows = rows.slice(0, limit).toReversed().map(toProjectionThreadMessageRecord);
        return { messages: tailRows, hasOlderMessages };
      }),
    );

  const readThreadHistoryMessages = (input: OrchestrationGetThreadHistoryPageInput) =>
    input.beforeMessageCursor === null &&
    input.afterMessageCursor == null &&
    input.anchorMessageId == null &&
    input.anchorActivityId == null
      ? Effect.succeed({
          messages: [] as ReadonlyArray<ProjectionThreadMessage>,
          hasOlderMessages: false,
          hasNewerMessages: false,
        })
      : Effect.all({
          rows: listThreadHistoryMessageRows(input),
          newerRows: listThreadMessagesAfterAnchor(input),
        }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadHistoryPage:listHistoryMessages:query",
              "ProjectionSnapshotQuery.getThreadHistoryPage:listHistoryMessages:decodeRows",
            ),
          ),
          Effect.map(({ rows, newerRows }) => {
            const limit = resolveThreadHistoryMessageLimit(input.messageLimit);
            const isForwardPage = input.afterMessageCursor != null;
            const hasMoreInDirection = rows.length > limit;
            const selectedRows = rows.slice(0, limit);
            const pageRows = (isForwardPage ? selectedRows : selectedRows.toReversed()).map(
              toProjectionThreadMessageRecord,
            );
            return {
              messages: pageRows,
              hasOlderMessages: isForwardPage ? false : hasMoreInDirection,
              hasNewerMessages: isForwardPage ? hasMoreInDirection : newerRows.length > 0,
            };
          }),
        );

  const readThreadTailCheckpoints = (input: OrchestrationGetThreadTailDetailsInput) =>
    listThreadTailCheckpointRows(input).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadTailDetails:listTailCheckpoints:query",
          "ProjectionSnapshotQuery.getThreadTailDetails:listTailCheckpoints:decodeRows",
        ),
      ),
      Effect.map((rows) => {
        const limit = resolveThreadHistoryCheckpointLimit(input.checkpointLimit);
        const hasOlderCheckpoints = rows.length > limit;
        const tailRows = rows.slice(0, limit).toReversed().map(toProjectionCheckpointRecord);
        return { checkpoints: tailRows, hasOlderCheckpoints };
      }),
    );

  const readThreadHistoryCheckpoints = (input: OrchestrationGetThreadHistoryPageInput) =>
    input.beforeCheckpointTurnCount === null &&
    input.anchorMessageId == null &&
    input.anchorActivityId == null
      ? Effect.succeed({
          checkpoints: [] as ReadonlyArray<ProjectionCheckpoint>,
          hasOlderCheckpoints: false,
        })
      : listThreadHistoryCheckpointRows(input).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadHistoryPage:listHistoryCheckpoints:query",
              "ProjectionSnapshotQuery.getThreadHistoryPage:listHistoryCheckpoints:decodeRows",
            ),
          ),
          Effect.map((rows) => {
            const limit = resolveThreadHistoryCheckpointLimit(input.checkpointLimit);
            const hasOlderCheckpoints = rows.length > limit;
            const pageRows = rows.slice(0, limit).toReversed().map(toProjectionCheckpointRecord);
            return { checkpoints: pageRows, hasOlderCheckpoints };
          }),
        );

  const readThreadTailCommandExecutions = (input: OrchestrationGetThreadTailDetailsInput) =>
    listThreadTailCommandExecutionRows(input).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadTailDetails:listTailCommandExecutions:query",
          "ProjectionSnapshotQuery.getThreadTailDetails:listTailCommandExecutions:decodeRows",
        ),
      ),
      Effect.map((rows) => {
        const limit = DEFAULT_THREAD_TAIL_COMMAND_EXECUTION_LIMIT;
        const hasOlderCommandExecutions = rows.length > limit;
        const tailRows = rows
          .slice(0, limit)
          .toReversed()
          .map(toProjectionThreadCommandExecutionSummaryRecord);
        return { commandExecutions: tailRows, hasOlderCommandExecutions };
      }),
    );

  const readThreadTailActivities = (input: OrchestrationGetThreadTailDetailsInput) => {
    const limit = resolveThreadHistoryActivityLimit(input.activityLimit);
    return projectionThreadActivityRepository
      .listPage({
        threadId: input.threadId,
        activityCursor: null,
        limit: limit + 1,
      })
      .pipe(
        Effect.mapError(
          toPersistenceSqlError(
            "ProjectionSnapshotQuery.getThreadTailDetails:listThreadActivities",
          ),
        ),
        Effect.map((rows) => {
          const hasOlderActivities = rows.length > limit;
          const activities = rows
            .slice(0, limit)
            .toReversed()
            .map((row) =>
              toReadModelActivity({
                ...row,
                sequence: row.sequence ?? null,
              }),
            );
          return { activities, hasOlderActivities };
        }),
        Effect.flatMap((result) =>
          listPendingApprovalActivityRows(input.threadId).pipe(
            Effect.map((pending) => ({
              ...result,
              pendingActivities: pending.map(toReadModelActivity),
            })),
          ),
        ),
      );
  };

  const readThreadHistoryActivities = (input: OrchestrationGetThreadHistoryPageInput) => {
    if (input.anchorMessageId != null || input.anchorActivityId != null) {
      const limit = resolveThreadHistoryActivityLimit(input.activityLimit);
      return Effect.all({
        rows: listThreadActivitiesAtAnchor(input),
        newerRows: listThreadActivitiesAfterAnchor(input),
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadHistoryPage:listAnchoredActivities:query",
            "ProjectionSnapshotQuery.getThreadHistoryPage:listAnchoredActivities:decodeRows",
          ),
        ),
        Effect.map(({ rows, newerRows }) => ({
          activities: rows
            .slice(0, limit)
            .toReversed()
            .map((row) => toReadModelActivity(row)),
          hasOlderActivities: rows.length > limit,
          hasNewerActivities: newerRows.length > 0,
        })),
      );
    }
    if (input.afterActivityCursor != null) {
      const limit = resolveThreadHistoryActivityLimit(input.activityLimit);
      return listThreadActivitiesAfterCursor(input).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadHistoryPage:listNewerActivities:query",
            "ProjectionSnapshotQuery.getThreadHistoryPage:listNewerActivities:decodeRows",
          ),
        ),
        Effect.map((rows) => ({
          activities: rows.slice(0, limit).map((row) => toReadModelActivity(row)),
          hasOlderActivities: false,
          hasNewerActivities: rows.length > limit,
        })),
      );
    }
    if (input.activityCursor === null) {
      return Effect.succeed({
        activities: [] as ReadonlyArray<OrchestrationThreadActivity>,
        hasOlderActivities: false,
        hasNewerActivities: false,
      });
    }
    const limit = resolveThreadHistoryActivityLimit(input.activityLimit);
    return projectionThreadActivityRepository
      .listPage({
        threadId: input.threadId,
        activityCursor: input.activityCursor,
        limit: limit + 1,
      })
      .pipe(
        Effect.mapError(
          toPersistenceSqlError(
            "ProjectionSnapshotQuery.getThreadHistoryPage:listThreadActivities",
          ),
        ),
        Effect.map((rows) => {
          const hasOlderActivities = rows.length > limit;
          const activities = rows
            .slice(0, limit)
            .toReversed()
            .map((row) =>
              toReadModelActivity({
                ...row,
                sequence: row.sequence ?? null,
              }),
            );
          return { activities, hasOlderActivities, hasNewerActivities: false };
        }),
      );
  };

  const readThreadHistoryCommandExecutions = (input: OrchestrationGetThreadHistoryPageInput) =>
    input.beforeCommandExecutionCursor === null &&
    input.anchorMessageId == null &&
    input.anchorActivityId == null
      ? Effect.succeed({
          commandExecutions: [] as ReadonlyArray<OrchestrationCommandExecutionSummary>,
          hasOlderCommandExecutions: false,
        })
      : listThreadHistoryCommandExecutionRows(input).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadHistoryPage:listHistoryCommandExecutions:query",
              "ProjectionSnapshotQuery.getThreadHistoryPage:listHistoryCommandExecutions:decodeRows",
            ),
          ),
          Effect.map((rows) => {
            const limit = resolveThreadHistoryCommandExecutionLimit(input.commandExecutionLimit);
            const hasOlderCommandExecutions = rows.length > limit;
            const pageRows = rows
              .slice(0, limit)
              .toReversed()
              .map(toProjectionThreadCommandExecutionSummaryRecord);
            return { commandExecutions: pageRows, hasOlderCommandExecutions };
          }),
        );

  const listPlanningWorkflowRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionPlanningWorkflowDbRowSchema,
    execute: () =>
      sql`
        SELECT
          workflow_id AS "workflowId",
          project_id AS "projectId",
          workflow_json AS "workflow"
        FROM projection_planning_workflows
        ORDER BY updated_at DESC, workflow_id DESC
      `,
  });

  const listCodeReviewWorkflowRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionCodeReviewWorkflowDbRowSchema,
    execute: () =>
      sql`
        SELECT
          workflow_id AS "workflowId",
          project_id AS "projectId",
          workflow_json AS "workflow"
        FROM projection_code_review_workflows
        ORDER BY updated_at DESC, workflow_id DESC
      `,
  });

  const listInvestigationWorkflowRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionInvestigationWorkflowDbRowSchema,
    execute: () =>
      sql`
        SELECT
          workflow_id AS "workflowId",
          project_id AS "projectId",
          workflow_json AS "workflow"
        FROM projection_investigation_workflows
        ORDER BY updated_at DESC, workflow_id DESC
      `,
  });

  // The exported executor pins this entire response to one reader transaction.
  const readSnapshotQueries = (params: {
    readonly scope: SnapshotScope;
    readonly historyLoadMode: SnapshotHistoryLoadMode;
    readonly includeMessages: boolean;
    readonly includeCheckpoints: boolean;
    readonly includeActivities: boolean;
    readonly includeDetailFields: boolean;
    /** Leave archived threads' plans out and flag them `proposedPlansOmitted`. */
    readonly omitArchivedPlans?: boolean;
    /** Load archived threads' worktree-setup activity only (retained mode). */
    readonly omitArchivedActivities?: boolean;
  }) =>
    Effect.gen(function* () {
      const stateRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listProjectionState",
        effect: listProjectionStateRows(undefined).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listProjectionState:query`,
              `ProjectionSnapshotQuery.${params.scope}:listProjectionState:decodeRows`,
            ),
          ),
        ),
      });
      const projectRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listProjects",
        effect: listProjectRows(undefined).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listProjects:query`,
              `ProjectionSnapshotQuery.${params.scope}:listProjects:decodeRows`,
            ),
          ),
        ),
      });
      const projectMemoryRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listProjectMemories",
        effect: listProjectMemoryRows(undefined).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listProjectMemories:query`,
              `ProjectionSnapshotQuery.${params.scope}:listProjectMemories:decodeRows`,
            ),
          ),
        ),
      });
      const projectSkillRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listProjectSkills",
        effect: listProjectSkillRows(undefined).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listProjectSkills:query`,
              `ProjectionSnapshotQuery.${params.scope}:listProjectSkills:decodeRows`,
            ),
          ),
        ),
      });
      const planningWorkflowRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listPlanningWorkflows",
        effect: (params.scope === "getStartupSnapshot"
          ? Effect.succeed([])
          : listPlanningWorkflowRows(undefined)
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listPlanningWorkflows:query`,
              `ProjectionSnapshotQuery.${params.scope}:listPlanningWorkflows:decodeRows`,
            ),
          ),
        ),
      });
      const codeReviewWorkflowRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listCodeReviewWorkflows",
        effect: (params.scope === "getStartupSnapshot"
          ? Effect.succeed([])
          : listCodeReviewWorkflowRows(undefined)
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listCodeReviewWorkflows:query`,
              `ProjectionSnapshotQuery.${params.scope}:listCodeReviewWorkflows:decodeRows`,
            ),
          ),
        ),
      });
      const investigationWorkflowRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listInvestigationWorkflows",
        effect: (params.scope === "getStartupSnapshot"
          ? Effect.succeed([])
          : listInvestigationWorkflowRows(undefined)
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listInvestigationWorkflows:query`,
              `ProjectionSnapshotQuery.${params.scope}:listInvestigationWorkflows:decodeRows`,
            ),
          ),
        ),
      });
      const threadRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listThreads",
        effect: (params.includeDetailFields
          ? listThreadRows(undefined)
          : listThreadSummaryRows(undefined)
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listThreads:query`,
              `ProjectionSnapshotQuery.${params.scope}:listThreads:decodeRows`,
            ),
          ),
        ),
      });
      const threadPinStateRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listThreadPinState",
        effect: listThreadPinStateRows(undefined).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listThreadPinState:query`,
              `ProjectionSnapshotQuery.${params.scope}:listThreadPinState:decodeRows`,
            ),
          ),
        ),
      });
      const messageRows = params.includeMessages
        ? yield* withTimedLog({
            kind: "query",
            scope: params.scope,
            name: "listThreadMessages",
            effect: (params.historyLoadMode === "retained"
              ? listRetainedThreadMessageRows(null)
              : listThreadMessageRows(null)
            ).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  `ProjectionSnapshotQuery.${params.scope}:listThreadMessages:query`,
                  `ProjectionSnapshotQuery.${params.scope}:listThreadMessages:decodeRows`,
                ),
              ),
            ),
          })
        : ([] as ReadonlyArray<Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>>);
      const proposedPlanRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listThreadProposedPlans",
        effect: (params.omitArchivedPlans
          ? listUnarchivedThreadProposedPlanRows(undefined)
          : params.historyLoadMode === "retained"
            ? listRetainedThreadProposedPlanRows(null)
            : listThreadProposedPlanRows(null)
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listThreadProposedPlans:query`,
              `ProjectionSnapshotQuery.${params.scope}:listThreadProposedPlans:decodeRows`,
            ),
          ),
        ),
      });
      const loadedActivityRows = params.includeActivities
        ? yield* withTimedLog({
            kind: "query",
            scope: params.scope,
            name: "listThreadActivities",
            effect: (params.historyLoadMode !== "retained"
              ? listThreadActivityRows(null)
              : params.omitArchivedActivities
                ? listUnarchivedRetainedThreadActivityRows(undefined)
                : listRetainedThreadActivityRows(null)
            ).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  `ProjectionSnapshotQuery.${params.scope}:listThreadActivities:query`,
                  `ProjectionSnapshotQuery.${params.scope}:listThreadActivities:decodeRows`,
                ),
              ),
            ),
          })
        : ([] as ReadonlyArray<Schema.Schema.Type<typeof ProjectionThreadActivityDbRowSchema>>);
      const archivedActivitiesOmitted =
        params.includeActivities &&
        params.historyLoadMode === "retained" &&
        params.omitArchivedActivities === true;
      const archivedSetupActivityRows = archivedActivitiesOmitted
        ? yield* withTimedLog({
            kind: "query",
            scope: params.scope,
            name: "listArchivedThreadSetupActivities",
            effect: listArchivedThreadSetupActivityRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  `ProjectionSnapshotQuery.${params.scope}:listArchivedThreadSetupActivities:query`,
                  `ProjectionSnapshotQuery.${params.scope}:listArchivedThreadSetupActivities:decodeRows`,
                ),
              ),
            ),
          })
        : [];
      const activitiesTruncated =
        params.historyLoadMode === "retained" &&
        loadedActivityRows.length > MAX_READ_MODEL_ACTIVITIES;
      if (activitiesTruncated) {
        yield* Effect.logWarning("projection snapshot activity retention budget was reached", {
          scope: params.scope,
          retainedActivityLimit: MAX_READ_MODEL_ACTIVITIES,
          perThreadActivityLimit: MAX_THREAD_ACTIVITIES,
        });
      }
      const boundedActivityRows = activitiesTruncated
        ? loadedActivityRows.slice(0, MAX_READ_MODEL_ACTIVITIES)
        : loadedActivityRows;
      // Archived and unarchived threads are disjoint, so no thread mixes the two lists.
      const activityRows = archivedSetupActivityRows.length
        ? [...boundedActivityRows, ...archivedSetupActivityRows]
        : boundedActivityRows;
      const sessionRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listThreadSessions",
        effect: listThreadSessionRows(undefined).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listThreadSessions:query`,
              `ProjectionSnapshotQuery.${params.scope}:listThreadSessions:decodeRows`,
            ),
          ),
        ),
      });
      const checkpointRows = params.includeCheckpoints
        ? yield* withTimedLog({
            kind: "query",
            scope: params.scope,
            name: "listCheckpoints",
            effect: (params.historyLoadMode === "retained"
              ? listRetainedCheckpointRows(undefined)
              : listCheckpointRows(undefined)
            ).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  `ProjectionSnapshotQuery.${params.scope}:listCheckpoints:query`,
                  `ProjectionSnapshotQuery.${params.scope}:listCheckpoints:decodeRows`,
                ),
              ),
            ),
          })
        : ([] as ReadonlyArray<Schema.Schema.Type<typeof ProjectionCheckpointDbRowSchema>>);
      const latestTurnRows = yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "listLatestTurns",
        effect: listLatestTurnRows(undefined).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${params.scope}:listLatestTurns:query`,
              `ProjectionSnapshotQuery.${params.scope}:listLatestTurns:decodeRows`,
            ),
          ),
        ),
      });

      const messagesByThread = new Map<string, Array<OrchestrationMessage>>();
      const memoriesByProject = new Map<string, Array<ProjectMemory>>();
      const skillsByProject = new Map<string, Array<ProjectSkill>>();
      const proposedPlansByThread = new Map<string, Array<OrchestrationProposedPlan>>();
      const activitiesByThread = new Map<string, Array<OrchestrationThreadActivity>>();
      const checkpointsByThread = new Map<string, Array<OrchestrationCheckpointSummary>>();
      const sessionsByThread = new Map<string, OrchestrationSession>();
      const latestTurnByThread = new Map<string, OrchestrationLatestTurn>();

      let updatedAt: string | null = null;

      for (const row of projectRows) {
        updatedAt = maxIso(updatedAt, row.updatedAt);
      }
      for (const row of projectMemoryRows) {
        updatedAt = maxIso(updatedAt, row.updatedAt);
        const projectMemories = memoriesByProject.get(row.projectId) ?? [];
        projectMemories.push({
          id: row.memoryId,
          projectId: row.projectId,
          scope: row.scope,
          type: row.type,
          name: row.name,
          description: row.description,
          body: row.body,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          deletedAt: row.deletedAt,
        });
        memoriesByProject.set(row.projectId, projectMemories);
      }
      for (const row of projectSkillRows) {
        updatedAt = maxIso(updatedAt, row.updatedAt);
        const projectSkills = skillsByProject.get(row.projectId) ?? [];
        projectSkills.push({
          id: row.id,
          projectId: row.projectId,
          scope: row.scope,
          commandName: row.commandName,
          displayName: row.displayName,
          description: row.description,
          argumentHint: row.argumentHint,
          allowedTools: row.allowedTools,
          paths: row.paths,
          updatedAt: row.updatedAt,
        });
        skillsByProject.set(row.projectId, projectSkills);
      }
      for (const row of planningWorkflowRows) {
        updatedAt = maxIso(updatedAt, row.workflow.updatedAt);
      }
      for (const row of codeReviewWorkflowRows) {
        updatedAt = maxIso(updatedAt, row.workflow.updatedAt);
      }
      for (const row of threadRows) {
        updatedAt = maxIso(updatedAt, row.updatedAt);
      }
      for (const row of stateRows) {
        updatedAt = maxIso(updatedAt, row.updatedAt);
      }
      for (const row of messageRows) {
        updatedAt = maxIso(updatedAt, row.updatedAt);
        const threadMessages = messagesByThread.get(row.threadId) ?? [];
        threadMessages.push(toReadModelMessage(row));
        messagesByThread.set(row.threadId, threadMessages);
      }
      for (const row of proposedPlanRows) {
        updatedAt = maxIso(updatedAt, row.updatedAt);
        const threadProposedPlans = proposedPlansByThread.get(row.threadId) ?? [];
        threadProposedPlans.push(toReadModelProposedPlan(row));
        proposedPlansByThread.set(row.threadId, threadProposedPlans);
      }
      for (const row of activityRows) {
        updatedAt = maxIso(updatedAt, row.createdAt);
        const threadActivities = activitiesByThread.get(row.threadId) ?? [];
        threadActivities.push(toReadModelActivity(row));
        activitiesByThread.set(row.threadId, threadActivities);
      }
      for (const row of checkpointRows) {
        updatedAt = maxIso(updatedAt, row.completedAt);
        const threadCheckpoints = checkpointsByThread.get(row.threadId) ?? [];
        threadCheckpoints.push(toReadModelCheckpoint(row));
        checkpointsByThread.set(row.threadId, threadCheckpoints);
      }
      for (const row of latestTurnRows) {
        updatedAt = maxIso(updatedAt, row.requestedAt);
        if (row.startedAt !== null) {
          updatedAt = maxIso(updatedAt, row.startedAt);
        }
        if (row.completedAt !== null) {
          updatedAt = maxIso(updatedAt, row.completedAt);
        }
        if (latestTurnByThread.has(row.threadId)) {
          continue;
        }
        latestTurnByThread.set(row.threadId, {
          turnId: row.turnId,
          state:
            row.state === "error"
              ? "error"
              : row.state === "interrupted"
                ? "interrupted"
                : row.state === "completed"
                  ? "completed"
                  : "running",
          requestedAt: row.requestedAt,
          startedAt: row.startedAt,
          completedAt: row.completedAt,
          processingQuiescedAt: row.processingQuiescedAt,
          assistantMessageId: row.assistantMessageId,
        });
      }
      for (const row of sessionRows) {
        updatedAt = maxIso(updatedAt, row.updatedAt);
        sessionsByThread.set(row.threadId, {
          threadId: row.threadId,
          status: row.status,
          providerName: row.providerName,
          ...(row.autoCompactThreshold != null
            ? { autoCompactThreshold: row.autoCompactThreshold }
            : {}),
          runtimeMode: row.runtimeMode,
          activeTurnId: row.activeTurnId,
          lastError: row.lastError,
          lastErrorId: row.lastErrorId,
          usageLimit: row.usageLimit ?? null,
          ...(row.authFailure ? { authFailure: row.authFailure } : {}),
          providerInstanceId: row.providerInstanceId ?? null,
          lastErrorOccurredAt: row.lastErrorOccurredAt,
          lastErrorRetryability: row.lastErrorRetryability,
          ...(row.estimatedContextTokens !== null
            ? { estimatedContextTokens: row.estimatedContextTokens }
            : {}),
          ...(row.tokenUsageSource !== null ? { tokenUsageSource: row.tokenUsageSource } : {}),
          ...(row.capabilities ? { capabilities: row.capabilities } : {}),
          ...(row.extensionStatuses?.length ? { extensionStatuses: row.extensionStatuses } : {}),
          updatedAt: row.updatedAt,
        });
      }

      const planningWorkflows = planningWorkflowRows.map((row) => row.workflow);
      const codeReviewWorkflows = codeReviewWorkflowRows.map((row) => row.workflow);
      const investigationWorkflows = investigationWorkflowRows.map((row) => row.workflow);
      const inputRows = yield* sql<{
        readonly threadId: string;
        readonly payload: string;
      }>`SELECT thread_id AS "threadId", payload_json AS payload FROM projection_pending_user_inputs WHERE resolution IS NULL`.pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.pendingUserInputs:query",
            "ProjectionSnapshotQuery.pendingUserInputs:decode",
          ),
        ),
      );
      const inputsByThread = new Map<string, PendingUserInput[]>();
      for (const row of inputRows) {
        const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(PendingUserInput))(
          row.payload,
        );
        if (Option.isSome(decoded))
          inputsByThread.set(row.threadId, [
            ...(inputsByThread.get(row.threadId) ?? []),
            decoded.value,
          ]);
        else
          yield* Effect.logWarning("Skipping invalid pending user input in snapshot", {
            threadId: row.threadId,
          });
      }
      const pullRequestRows = yield* sql<{
        readonly threadId: string;
        readonly provider: string;
        readonly host: string;
        readonly repository: string;
        readonly number: number;
        readonly title: string;
        readonly url: string;
        readonly repositoryPath: string | null;
      }>`SELECT thread_id AS "threadId", provider, host, repository, number, title, url, repository_path AS "repositoryPath"
        FROM (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY thread_id ORDER BY updated_at DESC, link_id DESC
          ) AS link_rank
          FROM projection_thread_pull_requests
        )
        WHERE link_rank <= ${THREAD_PULL_REQUEST_SHELL_LIMIT}
        ORDER BY thread_id, link_rank`.pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.threadPullRequests:query",
            "ProjectionSnapshotQuery.threadPullRequests:decode",
          ),
        ),
      );
      const pullRequestsByThread = new Map<string, ThreadPullRequestLink[]>();
      for (const { threadId, repositoryPath, ...row } of pullRequestRows) {
        const decoded = Schema.decodeUnknownOption(ThreadPullRequestLink)({
          ...row,
          ...(repositoryPath ? { repositoryPath } : {}),
        });
        if (Option.isNone(decoded)) {
          yield* Effect.logWarning("Skipping invalid thread pull request link in snapshot", {
            threadId,
          });
          continue;
        }
        const links = pullRequestsByThread.get(threadId) ?? [];
        links.push(decoded.value);
        pullRequestsByThread.set(threadId, links);
      }
      const threads = threadRows.map((row) =>
        buildThreadSnapshot({
          row,
          latestTurnByThread,
          sessionsByThread,
          messagesByThread,
          proposedPlansByThread,
          activitiesByThread,
          checkpointsByThread,
          includeDetailFields: params.includeDetailFields,
          ...(params.omitArchivedPlans ? { omitArchivedPlans: true } : {}),
          ...(archivedActivitiesOmitted ? { omitArchivedActivities: true } : {}),
        }),
      );
      const draftsByThread = yield* loadRewindDrafts(null);
      const threadsWithInputs = threads.map((thread) => ({
        ...thread,
        pendingUserInputs: inputsByThread.get(thread.id) ?? [],
        rewindDrafts: draftsByThread.get(thread.id) ?? [],
        ...(pullRequestsByThread.has(thread.id)
          ? { pullRequests: pullRequestsByThread.get(thread.id)! }
          : {}),
      }));
      const unsortedProjects: Array<OrchestrationProject> = projectRows.map((row) => ({
        id: row.projectId,
        kind: row.kind,
        title: row.title,
        workspaceRoot: row.workspaceRoot,
        defaultModel: row.defaultModel,
        ...(row.defaultModelSelection !== null
          ? { defaultModelSelection: row.defaultModelSelection }
          : {}),
        defaultEnvMode: row.defaultEnvMode,
        pinned: row.pinned ?? false,
        archived: row.archived ?? false,
        icon: row.icon,
        scripts: row.scripts,
        memories: memoriesByProject.get(row.projectId) ?? [],
        skills: skillsByProject.get(row.projectId) ?? [],
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
      }));
      const projects = sortProjectsByVisibleThreadActivity(
        unsortedProjects,
        threadsWithInputs,
        planningWorkflows,
        codeReviewWorkflows,
        investigationWorkflows,
      );

      return yield* withTimedLog({
        kind: "query",
        scope: params.scope,
        name: "decodeReadModel",
        effect: decodeReadModel({
          snapshotSequence: computeSnapshotSequence(stateRows),
          pinRevision: threadPinStateRows[0]?.revision ?? 0,
          projects,
          planningWorkflows,
          codeReviewWorkflows,
          investigationWorkflows,
          threads: threadsWithInputs,
          updatedAt: updatedAt ?? new Date(0).toISOString(),
        }).pipe(
          Effect.mapError(
            toPersistenceDecodeError(`ProjectionSnapshotQuery.${params.scope}:decodeReadModel`),
          ),
        ),
      });
    });

  const readSnapshot = (params: {
    readonly scope: SnapshotScope;
    readonly historyLoadMode: SnapshotHistoryLoadMode;
    readonly includeMessages: boolean;
    readonly includeCheckpoints: boolean;
    readonly includeActivities: boolean;
    readonly includeDetailFields: boolean;
    readonly omitArchivedActivities?: boolean;
  }) =>
    readSnapshotQueries(params).pipe(
      Effect.mapError((error) => {
        if (isPersistenceError(error)) {
          return error;
        }
        return toPersistenceSqlError(`ProjectionSnapshotQuery.${params.scope}:query`)(error);
      }),
    );

  const getSnapshot: ProjectionSnapshotQueryShape["getSnapshot"] = () =>
    withTimedLog({
      kind: "request",
      scope: "getSnapshot",
      name: "total",
      effect: readSnapshot({
        scope: "getSnapshot",
        // Bounded to the same per-thread retention as the live in-memory read
        // model (see readModelRetention.ts). A "full" load materialized every
        // message/activity/checkpoint across all threads into a single object
        // graph, which could spike the backend heap by hundreds of MB to GB on
        // large databases. Older history is fetched on demand via the thread
        // tail / history-page queries instead.
        historyLoadMode: "retained",
        includeMessages: true,
        includeCheckpoints: true,
        includeActivities: true,
        includeDetailFields: true,
      }),
    });

  const getBootstrapSnapshot: ProjectionSnapshotQueryShape["getBootstrapSnapshot"] = (options) =>
    withTimedLog({
      kind: "request",
      scope: "getBootstrapSnapshot",
      name: "total",
      effect: readSnapshot({
        scope: "getBootstrapSnapshot",
        historyLoadMode: "retained",
        includeMessages: true,
        includeCheckpoints: true,
        includeActivities: true,
        includeDetailFields: true,
        ...(options?.omitArchivedActivities ? { omitArchivedActivities: true } : {}),
      }),
    });

  const getStartupSnapshot: ProjectionSnapshotQueryShape["getStartupSnapshot"] = (input) =>
    withTimedLog({
      kind: "request",
      scope: "getStartupSnapshot",
      name: "total",
      effect: Effect.gen(function* () {
        const baseSnapshot = yield* readSnapshotQueries({
          scope: "getStartupSnapshot",
          historyLoadMode: "full",
          includeMessages: false,
          includeCheckpoints: false,
          includeActivities: false,
          includeDetailFields: false,
          omitArchivedPlans: true,
        });

        const planningWorkflows = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ summary: Schema.fromJsonString(PlanningWorkflowSummary) }),
          execute: () =>
            sql`SELECT summary_json AS summary FROM projection_planning_workflows WHERE deleted_at IS NULL ORDER BY updated_at DESC, workflow_id DESC`,
        })(undefined);
        const codeReviewWorkflows = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ summary: Schema.fromJsonString(CodeReviewWorkflowSummary) }),
          execute: () =>
            sql`SELECT summary_json AS summary FROM projection_code_review_workflows WHERE deleted_at IS NULL ORDER BY updated_at DESC, workflow_id DESC`,
        })(undefined);
        const investigationWorkflows = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ summary: Schema.fromJsonString(InvestigationWorkflowSummary) }),
          execute: () =>
            sql`SELECT summary_json AS summary FROM projection_investigation_workflows WHERE deleted_at IS NULL ORDER BY updated_at DESC, workflow_id DESC`,
        })(undefined);
        const snapshot = {
          ...baseSnapshot,
          planningWorkflows: planningWorkflows.map((row) => row.summary),
          codeReviewWorkflows: codeReviewWorkflows.map((row) => row.summary),
          investigationWorkflows: investigationWorkflows.map((row) => row.summary),
        };

        snapshot.projects = sortProjectsByVisibleThreadActivity(
          snapshot.projects,
          snapshot.threads,
          snapshot.planningWorkflows,
          snapshot.codeReviewWorkflows,
          snapshot.investigationWorkflows,
        );
        snapshot.updatedAt = [
          snapshot.updatedAt,
          ...snapshot.planningWorkflows.map((run) => run.updatedAt),
          ...snapshot.codeReviewWorkflows.map((run) => run.updatedAt),
          ...snapshot.investigationWorkflows.map((run) => run.updatedAt),
        ].reduce((latest, at) => (Date.parse(at) > Date.parse(latest) ? at : latest));

        const detailThreadId = input?.detailThreadId;
        if (!detailThreadId) {
          return {
            snapshot,
            threadTailDetails: null,
          } satisfies OrchestrationGetStartupSnapshotResult;
        }

        const threadOption = yield* withTimedLog({
          kind: "query",
          scope: "getStartupSnapshot",
          name: "getThreadById",
          effect: projectionThreadRepository.getById({ threadId: detailThreadId }),
        });
        const messageResult = yield* withTimedLog({
          kind: "query",
          scope: "getStartupSnapshot",
          name: "listThreadTailMessagesById",
          effect: readThreadTailMessages({
            threadId: detailThreadId,
          }),
        });
        const checkpointResult = yield* withTimedLog({
          kind: "query",
          scope: "getStartupSnapshot",
          name: "listTailCheckpointsById",
          effect: readThreadTailCheckpoints({
            threadId: detailThreadId,
          }),
        });
        const commandExecutionResult = yield* withTimedLog({
          kind: "query",
          scope: "getStartupSnapshot",
          name: "listTailCommandExecutionsById",
          effect: readThreadTailCommandExecutions({
            threadId: detailThreadId,
          }),
        });
        const activityResult = yield* withTimedLog({
          kind: "query",
          scope: "getStartupSnapshot",
          name: "listThreadActivitiesById",
          effect: readThreadTailActivities({
            threadId: detailThreadId,
          }),
        });
        // Every plan, as the startup snapshot ships for unarchived threads: a
        // tail replaces the client's plans, so a capped list would drop old ones.
        const proposedPlanRows = yield* withTimedLog({
          kind: "query",
          scope: "getStartupSnapshot",
          name: "listProposedPlansById",
          effect: listThreadProposedPlanRows(detailThreadId),
        });

        const thread = Option.match(threadOption, {
          onNone: () => null,
          onSome: (value) => value,
        });

        if (thread === null) {
          return {
            snapshot,
            threadTailDetails: null,
          } satisfies OrchestrationGetStartupSnapshotResult;
        }

        const threadTailDetails = yield* buildThreadTailDetailsResult({
          pendingActivities: activityResult.pendingActivities,
          scope: "getStartupSnapshot",
          threadId: detailThreadId,
          thread,
          messages: messageResult.messages,
          checkpoints: checkpointResult.checkpoints,
          activities: activityResult.activities,
          commandExecutions: commandExecutionResult.commandExecutions,
          proposedPlans: proposedPlanRows.map(toReadModelProposedPlan),
          hasOlderMessages: messageResult.hasOlderMessages,
          hasOlderCheckpoints: checkpointResult.hasOlderCheckpoints,
          hasOlderActivities: activityResult.hasOlderActivities,
          hasOlderCommandExecutions: commandExecutionResult.hasOlderCommandExecutions,
          detailSequence: snapshot.snapshotSequence,
        });

        return {
          snapshot,
          threadTailDetails,
        } satisfies OrchestrationGetStartupSnapshotResult;
      }).pipe(
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getStartupSnapshot:query")(error);
        }),
      ),
    });

  const getThreadTailDetails: ProjectionSnapshotQueryShape["getThreadTailDetails"] = (input) =>
    withTimedLog({
      kind: "request",
      scope: "getThreadTailDetails",
      name: "total",
      effect: Effect.gen(function* () {
        const detailSequence = yield* withTimedLog({
          kind: "query",
          scope: "getThreadTailDetails",
          name: "minProjectionSequence",
          effect: projectionStateRepository.minLastAppliedSequence(),
        });
        const threadOption = yield* withTimedLog({
          kind: "query",
          scope: "getThreadTailDetails",
          name: "getThreadById",
          effect: projectionThreadRepository.getById({ threadId: input.threadId }),
        });
        const messageResult = yield* withTimedLog({
          kind: "query",
          scope: "getThreadTailDetails",
          name: "listTailMessages",
          effect: readThreadTailMessages(input),
        });
        const checkpointResult = yield* withTimedLog({
          kind: "query",
          scope: "getThreadTailDetails",
          name: "listTailCheckpoints",
          effect: readThreadTailCheckpoints(input),
        });
        const commandExecutionResult = yield* withTimedLog({
          kind: "query",
          scope: "getThreadTailDetails",
          name: "listTailCommandExecutions",
          effect: readThreadTailCommandExecutions(input),
        });
        const activityResult = yield* withTimedLog({
          kind: "query",
          scope: "getThreadTailDetails",
          name: "listThreadActivities",
          effect: readThreadTailActivities(input),
        });
        const proposedPlanRows = yield* withTimedLog({
          kind: "query",
          scope: "getThreadTailDetails",
          name: "listProposedPlans",
          effect: listThreadProposedPlanRows(input.threadId),
        });

        const thread = Option.match(threadOption, {
          onNone: () => null,
          onSome: (value) => value,
        });

        return yield* buildThreadTailDetailsResult({
          pendingActivities: thread === null ? [] : activityResult.pendingActivities,
          scope: "getThreadTailDetails",
          threadId: input.threadId,
          thread,
          messages: thread === null ? [] : messageResult.messages,
          checkpoints: thread === null ? [] : checkpointResult.checkpoints,
          activities: thread === null ? [] : activityResult.activities,
          commandExecutions: thread === null ? [] : commandExecutionResult.commandExecutions,
          proposedPlans: thread === null ? [] : proposedPlanRows.map(toReadModelProposedPlan),
          hasOlderMessages: thread !== null && messageResult.hasOlderMessages,
          hasOlderCheckpoints: thread !== null && checkpointResult.hasOlderCheckpoints,
          hasOlderActivities: thread !== null && activityResult.hasOlderActivities,
          hasOlderCommandExecutions:
            thread !== null && commandExecutionResult.hasOlderCommandExecutions,
          // An absent row is provisional even when other threads have projected events.
          detailSequence: thread === null ? 0 : (detailSequence ?? 0),
        });
      }).pipe(
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getThreadTailDetails:query")(error);
        }),
      ),
    });

  const getThreadHistoryPage: ProjectionSnapshotQueryShape["getThreadHistoryPage"] = (input) =>
    withTimedLog({
      kind: "request",
      scope: "getThreadHistoryPage",
      name: "total",
      effect: Effect.gen(function* () {
        const detailSequence = yield* withTimedLog({
          kind: "query",
          scope: "getThreadHistoryPage",
          name: "minProjectionSequence",
          effect: projectionStateRepository.minLastAppliedSequence(),
        });
        if (input.completedReplyForProjectId !== undefined) {
          const completedReply = yield* readCompletedReply(
            sql,
            input.threadId,
            input.completedReplyForProjectId,
            input.anchorMessageId,
          );
          return yield* decodeThreadHistoryPage({
            threadId: input.threadId,
            detailSequence: detailSequence ?? 0,
            messages: [],
            checkpoints: [],
            completedReply,
          }).pipe(
            Effect.mapError(toPersistenceDecodeError("ProjectionSnapshotQuery.completedReply")),
          );
        }
        const threadOption = yield* withTimedLog({
          kind: "query",
          scope: "getThreadHistoryPage",
          name: "getThreadById",
          effect: projectionThreadRepository.getById({ threadId: input.threadId }),
        });
        const messageResult = yield* withTimedLog({
          kind: "query",
          scope: "getThreadHistoryPage",
          name: "listHistoryMessages",
          effect: readThreadHistoryMessages(input),
        });
        const checkpointResult = yield* withTimedLog({
          kind: "query",
          scope: "getThreadHistoryPage",
          name: "listHistoryCheckpoints",
          effect: readThreadHistoryCheckpoints(input),
        });
        const activityResult = yield* withTimedLog({
          kind: "query",
          scope: "getThreadHistoryPage",
          name: "listHistoryActivities",
          effect: readThreadHistoryActivities(input),
        });
        const commandExecutionResult = yield* withTimedLog({
          kind: "query",
          scope: "getThreadHistoryPage",
          name: "listHistoryCommandExecutions",
          effect: readThreadHistoryCommandExecutions(input),
        });

        const threadExists = Option.isSome(threadOption);
        return yield* buildThreadHistoryPageResult({
          forwardMessages: input.afterMessageCursor != null,
          forwardActivities: input.afterActivityCursor != null,
          threadId: input.threadId,
          messages: threadExists ? messageResult.messages : [],
          checkpoints: threadExists ? checkpointResult.checkpoints : [],
          activities: threadExists ? activityResult.activities : [],
          commandExecutions: threadExists ? commandExecutionResult.commandExecutions : [],
          hasOlderMessages: threadExists && messageResult.hasOlderMessages,
          hasNewerMessages: threadExists && messageResult.hasNewerMessages,
          hasOlderCheckpoints: threadExists && checkpointResult.hasOlderCheckpoints,
          hasOlderActivities: threadExists && activityResult.hasOlderActivities,
          hasNewerActivities: threadExists && activityResult.hasNewerActivities,
          hasOlderCommandExecutions:
            threadExists && commandExecutionResult.hasOlderCommandExecutions,
          detailSequence: detailSequence ?? 0,
        });
      }).pipe(
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getThreadHistoryPage:query")(error);
        }),
      ),
    });

  const getThreadDetails: ProjectionSnapshotQueryShape["getThreadDetails"] = (input) =>
    withTimedLog({
      kind: "request",
      scope: "getThreadDetails",
      name: "total",
      effect: Effect.gen(function* () {
        const detailSequence = yield* withTimedLog({
          kind: "query",
          scope: "getThreadDetails",
          name: "minProjectionSequence",
          effect: projectionStateRepository.minLastAppliedSequence(),
        });
        const threadOption = yield* withTimedLog({
          kind: "query",
          scope: "getThreadDetails",
          name: "getThreadById",
          effect: projectionThreadRepository.getById(input),
        });
        const messages = yield* withTimedLog({
          kind: "query",
          scope: "getThreadDetails",
          name: "listThreadMessages",
          effect: listThreadMessageRows(input.threadId).pipe(
            Effect.map((rows) => rows.map(toProjectionThreadMessageRecord)),
          ),
        });
        const checkpoints = yield* withTimedLog({
          kind: "query",
          scope: "getThreadDetails",
          name: "listCheckpoints",
          effect: projectionCheckpointRepository.listByThreadId(input),
        });

        const thread = Option.match(threadOption, {
          onNone: () => null,
          onSome: (value) => value,
        });

        return yield* buildThreadDetailsResult({
          scope: "getThreadDetails",
          threadId: input.threadId,
          thread,
          messages,
          checkpoints,
          detailSequence: detailSequence ?? 0,
        });
      }).pipe(
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getThreadDetails:query")(error);
        }),
      ),
    });

  const getRetainedThreadDetails = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const messages = yield* listRetainedThreadMessageRows(threadId);
      const proposedPlans = yield* listRetainedThreadProposedPlanRows(threadId);
      const activities = yield* listRetainedThreadActivityRows(threadId);
      return {
        messages: messages.map(toReadModelMessage),
        proposedPlans: proposedPlans.map(toReadModelProposedPlan),
        activities: activities.map(toReadModelActivity),
      };
    }).pipe(
      Effect.mapError((error) =>
        isPersistenceError(error)
          ? error
          : toPersistenceSqlError("ProjectionSnapshotQuery.getRetainedThreadDetails")(error),
      ),
    );

  const getRetainedThreadActivities = (threadId: ThreadId) =>
    listRetainedThreadActivityRows(threadId).pipe(
      Effect.map((rows) => rows.map(toReadModelActivity)),
      Effect.mapError((error) =>
        isPersistenceError(error)
          ? error
          : toPersistenceSqlError("ProjectionSnapshotQuery.getRetainedThreadActivities")(error),
      ),
    );

  return {
    searchThread,
    getSnapshot,
    getRetainedThreadDetails,
    getRetainedThreadActivities,
    getBootstrapSnapshot,
    getStartupSnapshot,
    getThreadTailDetails,
    getRewindDrafts,
    getThreadHistoryPage,
    getThreadDetails,
  } satisfies ProjectionSnapshotQueryShape;
});

const snapshotRepositories = Layer.mergeAll(
  ProjectionThreadRepositoryLive,
  ProjectionThreadActivityRepositoryLive,
  ProjectionThreadMessageRepositoryLive,
  ProjectionCheckpointRepositoryLive,
  ProjectionStateRepositoryLive,
);

export const OrchestrationProjectionSnapshotQueryLive = Layer.effect(
  ProjectionSnapshotQuery,
  Effect.gen(function* () {
    const writer = yield* SqlClient.SqlClient;
    const clients = yield* Effect.serviceOption(SnapshotReadClients);
    const foreground = Option.isSome(clients) ? clients.value.foreground : writer;
    const background = Option.isSome(clients) ? clients.value.background : writer;
    const bind = (client: SqlClient.SqlClient) =>
      makeProjectionSnapshotQuery.pipe(
        Effect.provide(
          snapshotRepositories.pipe(Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, client))),
        ),
      );
    // Repositories capture their SQL service at construction. A separate graph
    // per reader is essential; providing a reader to writer-bound closures is not.
    const front = yield* bind(foreground);
    const back = foreground === background ? front : yield* bind(background);
    const run = <A>(
      client: SqlClient.SqlClient,
      lane: "foreground" | "background",
      scope: string,
      effect: Effect.Effect<A, ProjectionRepositoryError>,
      budgetMs = 2_000,
    ) =>
      withSnapshotRead(client, lane, effect, client !== writer, budgetMs, scope).pipe(
        Effect.mapError((error) =>
          isPersistenceError(error)
            ? error
            : toPersistenceSqlError("ProjectionSnapshotQuery.consistentRead")(error),
        ),
      );
    return {
      // Search uses its own read-only connection rather than a snapshot reader.
      searchThread: front.searchThread,
      getSnapshot: () => run(background, "background", "getSnapshot", back.getSnapshot()),
      getRetainedThreadDetails: (threadId) =>
        run(
          foreground,
          "foreground",
          "getRetainedThreadDetails",
          front.getRetainedThreadDetails(threadId),
        ),
      getRetainedThreadActivities: (threadId) =>
        run(
          foreground,
          "foreground",
          "getRetainedThreadActivities",
          front.getRetainedThreadActivities(threadId),
        ),
      // Full startup reads must finish even on databases that exceed the interactive budget.
      getBootstrapSnapshot: (options) =>
        run(
          background,
          "background",
          "getBootstrapSnapshot",
          back.getBootstrapSnapshot(options),
          Infinity,
        ),
      getStartupSnapshot: (input) =>
        run(
          background,
          "background",
          "getStartupSnapshot",
          back.getStartupSnapshot(input),
          Infinity,
        ),
      getThreadTailDetails: (input) =>
        run(foreground, "foreground", "getThreadTailDetails", front.getThreadTailDetails(input)),
      getThreadHistoryPage: (input) =>
        run(foreground, "foreground", "getThreadHistoryPage", front.getThreadHistoryPage(input)),
      getThreadDetails: (input) =>
        run(foreground, "foreground", "getThreadDetails", front.getThreadDetails(input)),
      getRewindDrafts: (input) =>
        run(foreground, "foreground", "getRewindDrafts", front.getRewindDrafts(input)),
    } satisfies ProjectionSnapshotQueryShape;
  }),
).pipe(Layer.provideMerge(snapshotRepositories));
