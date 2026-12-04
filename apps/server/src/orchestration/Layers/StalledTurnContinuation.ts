/**
 * Sends "continue" to a thread whose turn stalled mid-intent, under a delivery policy. A cheap
 * text filter picks candidates; the configured helper model confirms each one. See
 * `../stalledTurn.ts` for the rules.
 */
import { CommandId, MessageId, type ThreadId, type TurnId } from "@t3tools/contracts";
import { holdsAutomaticResume } from "@t3tools/shared/pendingUserInputs";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { Cause, Effect, Layer, Schema, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TextGeneration } from "../../git/Services/TextGeneration.ts";
import { canonicalRequestHash } from "../../nextTurnQueue/canonicalRequestHash.ts";
import { NextTurnQueueDispatcher } from "../../nextTurnQueue/Services/NextTurnQueueDispatcher.ts";
import { NextTurnQueueStore } from "../../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  STALLED_CONTINUE_MESSAGE,
  STALLED_CONTINUE_PREFIX,
  stalledTurnDecision,
  stalledTurnPrompt,
  type StalledTurnMessage,
} from "../stalledTurn.ts";

const Verdict = Schema.Struct({ verdict: Schema.Literals(["unfinished", "finished", "question"]) });

export const makeStalledTurnContinuation = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const settings = yield* ServerSettingsService;
  const queue = yield* NextTurnQueueStore;
  const dispatcher = yield* NextTurnQueueDispatcher;
  const textGeneration = yield* TextGeneration;
  const sql = yield* SqlClient.SqlClient;
  // One look per turn, even when the quiesced event replays.
  const seen = new Set<string>();

  const recentMessages = (threadId: ThreadId) =>
    sql<StalledTurnMessage>`
      SELECT message_id AS "messageId", role, turn_id AS "turnId", substr(text, -800) AS text
      FROM projection_thread_messages
      WHERE thread_id = ${threadId}
      ORDER BY created_at DESC
      LIMIT 12
    `;
  const planInTurn = (threadId: ThreadId, turnId: TurnId) =>
    sql<{ found: number }>`
      SELECT 1 AS found FROM projection_thread_proposed_plans
      WHERE thread_id = ${threadId} AND turn_id = ${turnId}
      LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  const consider = (threadId: ThreadId, turnId: TurnId) =>
    Effect.gen(function* () {
      const model = yield* engine.getReadModel();
      const thread = model.threads.find((value) => value.id === threadId);
      if (!thread) return;
      const project = model.projects.find((value) => value.id === thread.projectId);
      if (!project || project.deletedAt) return;
      const global = yield* settings.getSettings;
      const policyMode = resolveProjectSettings({ global, projectId: project.id }).settings
        .shipPolicy.mode;
      const decision = stalledTurnDecision({
        turnId,
        policyMode,
        thread: {
          latestTurnId: thread.latestTurn?.turnId ?? null,
          latestTurnState: thread.latestTurn?.state ?? null,
          workflow: Boolean(
            thread.latestTurn?.workflowExecutionProfile ?? thread.session?.workflowExecutionProfile,
          ),
          interactionMode: thread.interactionMode,
          inactive: Boolean(thread.deletedAt || thread.archivedAt || thread.settledAt),
          busy: Boolean(
            thread.session?.activeTurnId ||
            thread.session?.status === "running" ||
            thread.session?.status === "starting",
          ),
          awaitingUser: Boolean(thread.pendingUserInputs?.some(holdsAutomaticResume)),
        },
        recent: yield* recentMessages(threadId),
        planInTurn: yield* planInTurn(threadId, turnId),
      });
      if (decision.kind === "skip") return;
      const { verdict } = yield* textGeneration.generateStructuredJson({
        cwd: thread.worktreePath ?? project.workspaceRoot,
        operation: "stalled-turn",
        prompt: stalledTurnPrompt(decision.tail),
        outputSchema: Verdict,
        isolation: "no-workspace",
      });
      if (verdict !== "unfinished") return;
      // The thread may have moved on while the helper model ran.
      const current = (yield* engine.getReadModel()).threads.find((value) => value.id === threadId);
      if (current?.latestTurn?.turnId !== turnId || current.session?.activeTurnId) return;
      const id = CommandId.makeUnsafe(`${STALLED_CONTINUE_PREFIX}${threadId}:${turnId}`);
      const command = {
        type: "thread.turn.start" as const,
        commandId: id,
        threadId,
        message: {
          messageId: MessageId.makeUnsafe(id),
          role: "user" as const,
          text: STALLED_CONTINUE_MESSAGE,
          attachments: [],
        },
        model: current.model,
        ...(current.modelSelection ? { modelSelection: current.modelSelection } : {}),
        runtimeMode: current.runtimeMode,
        interactionMode: current.interactionMode,
        createdAt: new Date().toISOString(),
      };
      // An ordinary automation-authored message: visible in the thread, editable while queued.
      yield* queue.insertSubmission({
        submissionId: id,
        itemId: id,
        command,
        submissionSource: "automation",
        requestHash: canonicalRequestHash(command),
        atHead: false,
      });
      yield* dispatcher.notify(threadId);
      yield* Effect.logInfo("Continued a stalled turn", { threadId, turnId });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Stalled-turn check failed", { threadId, turnId }),
      ),
    );

  const run = Stream.runForEach(engine.streamDomainEvents, (event) => {
    if (event.type !== "thread.turn-processing-quiesced") return Effect.void;
    const key = `${event.payload.threadId}:${event.payload.turnId}`;
    if (seen.has(key)) return Effect.void;
    seen.add(key);
    if (seen.size > 2_000) seen.delete(seen.values().next().value!);
    return consider(event.payload.threadId, event.payload.turnId).pipe(Effect.forkDetach);
  });
  return { consider, run };
});

export const StalledTurnContinuationLive = Layer.effectDiscard(
  makeStalledTurnContinuation.pipe(Effect.flatMap(({ run }) => Effect.forkScoped(run))),
);
