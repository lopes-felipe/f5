/**
 * Sends "continue" to a thread whose turn stalled mid-intent, under a delivery policy. A cheap
 * text filter picks candidates; the configured helper model confirms each one. See
 * `../stalledTurn.ts` for the rules.
 */
import { tmpdir } from "node:os";
import { CommandId, MessageId, type ThreadId, type TurnId } from "@t3tools/contracts";
import { holdsAutomaticResume } from "@t3tools/shared/pendingUserInputs";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import { Cause, Effect, Layer, Schema, Semaphore, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TextGeneration } from "../../git/Services/TextGeneration.ts";
import { canonicalRequestHash } from "../../nextTurnQueue/canonicalRequestHash.ts";
import { NextTurnQueueDispatcher } from "../../nextTurnQueue/Services/NextTurnQueueDispatcher.ts";
import { NextTurnQueueStore } from "../../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  MAX_CONSECUTIVE_STALLED_CONTINUES,
  STALLED_CONTINUE_MESSAGE,
  STALLED_CONTINUE_PREFIX,
  stalledTurnDecision,
  stalledTurnPrompt,
} from "../stalledTurn.ts";

const Verdict = Schema.Struct({ verdict: Schema.Literals(["unfinished", "finished", "question"]) });

export const makeStalledTurnContinuation = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const settings = yield* ServerSettingsService;
  const queue = yield* NextTurnQueueStore;
  const dispatcher = yield* NextTurnQueueDispatcher;
  const textGeneration = yield* TextGeneration;
  const sql = yield* SqlClient.SqlClient;
  // Checks run in this layer's scope, a few at a time, and stop with it.
  const scope = yield* Effect.scope;
  const permits = yield* Semaphore.make(2);
  // One look per turn, even when the quiesced event replays. A skipped or failed look is not
  // retried: missing a "continue" is safe, sending an unwanted one is not.
  const seen = new Set<string>();

  // User and assistant messages are read apart: a long turn stores dozens of assistant rows,
  // which would push the user messages that carry the streak out of a shared window.
  const recentUserMessageIds = (threadId: ThreadId) =>
    sql<{ messageId: string }>`
      SELECT message_id AS "messageId"
      FROM projection_thread_messages
      WHERE thread_id = ${threadId} AND role = 'user'
      ORDER BY created_at DESC, message_id DESC
      LIMIT ${MAX_CONSECUTIVE_STALLED_CONTINUES + 1}
    `.pipe(Effect.map((rows) => rows.map((row) => row.messageId)));
  const finalText = (threadId: ThreadId, turnId: TurnId) =>
    sql<{ text: string }>`
      SELECT substr(text, -800) AS text
      FROM projection_thread_messages
      WHERE thread_id = ${threadId} AND turn_id = ${turnId} AND role = 'assistant'
      ORDER BY created_at DESC, message_id DESC
      LIMIT 1
    `.pipe(Effect.map((rows) => rows[0]?.text ?? null));
  const planInTurn = (threadId: ThreadId, turnId: TurnId) =>
    sql<{ found: number }>`
      SELECT 1 AS found FROM projection_thread_proposed_plans
      WHERE thread_id = ${threadId} AND turn_id = ${turnId}
      LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  /** The decision on the current read model, policy and messages. */
  const decide = (threadId: ThreadId, turnId: TurnId) =>
    Effect.gen(function* () {
      const model = yield* engine.getReadModel();
      const thread = model.threads.find((value) => value.id === threadId);
      if (!thread) return null;
      const project = model.projects.find((value) => value.id === thread.projectId);
      // Scratch threads never hear about a delivery policy, so they never get one either.
      if (!project || project.deletedAt || isScratchProject(project)) return null;
      const global = yield* settings.getSettings;
      const resolved = resolveProjectSettings({ global, projectId: project.id }).settings;
      const decision = stalledTurnDecision({
        turnId,
        policyMode: resolved.shipPolicy.mode,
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
        recentUserMessageIds: yield* recentUserMessageIds(threadId),
        finalText: yield* finalText(threadId, turnId),
        planInTurn: yield* planInTurn(threadId, turnId),
      });
      return { thread, project, resolved, decision };
    });

  const consider = (threadId: ThreadId, turnId: TurnId) =>
    Effect.gen(function* () {
      const first = yield* decide(threadId, turnId);
      if (!first || first.decision.kind === "skip") return;
      // Something the user queued runs next; "continue" behind it would answer stale context.
      if ((yield* queue.listByThread(threadId)).items.length > 0) return;
      const { verdict } = yield* textGeneration.generateStructuredJson({
        // The helper runs isolated, so the folder only has to exist.
        cwd: threadWorkspaceCwd(first.thread, first.project) ?? tmpdir(),
        operation: "stalled-turn",
        prompt: stalledTurnPrompt(first.decision.tail),
        outputSchema: Verdict,
        // The project's helper, not the router's Codex default, which cannot run isolated.
        ...(first.resolved.textGenerationModelSelection
          ? { modelSelection: first.resolved.textGenerationModelSelection }
          : {}),
        isolation: "no-workspace",
      });
      if (verdict !== "unfinished") return;
      const id = CommandId.makeUnsafe(`${STALLED_CONTINUE_PREFIX}${threadId}:${turnId}`);
      // The user may have archived, switched mode, queued a message or turned the policy off
      // while the helper ran: decide again on fresh state, and insert only if nothing is queued.
      const inserted = yield* sql.withTransaction(
        Effect.gen(function* () {
          const again = yield* decide(threadId, turnId);
          if (!again || again.decision.kind === "skip") return false;
          if ((yield* queue.listByThread(threadId)).items.length > 0) return false;
          const current = again.thread;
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
            // A continuation runs with the thread's live model and modes at dispatch, never
            // the ones saved here, so a later permission change always wins.
            presentation: "continuation" as const,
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
          return true;
        }),
      );
      if (!inserted) return;
      yield* dispatcher.notify(threadId);
      yield* Effect.logInfo("Continued a stalled turn", { threadId, turnId });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Stalled-turn check failed", {
              threadId,
              turnId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const run = Stream.runForEach(engine.streamDomainEvents, (event) => {
    if (event.type !== "thread.turn-processing-quiesced") return Effect.void;
    const key = `${event.payload.threadId}:${event.payload.turnId}`;
    if (seen.has(key)) return Effect.void;
    seen.add(key);
    if (seen.size > 2_000) seen.delete(seen.values().next().value!);
    return permits
      .withPermits(1)(consider(event.payload.threadId, event.payload.turnId))
      .pipe(Effect.forkIn(scope), Effect.asVoid);
  });
  return { consider, run };
});

export const StalledTurnContinuationLive = Layer.effectDiscard(
  makeStalledTurnContinuation.pipe(Effect.flatMap(({ run }) => Effect.forkScoped(run))),
);
