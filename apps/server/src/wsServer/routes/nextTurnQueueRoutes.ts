import {
  WS_METHODS,
  type ThreadId,
  type NextTurnQueueSnapshot,
  type NextTurnQueueSubmitInput,
  type TurnSubmissionResult,
} from "@t3tools/contracts";
import { Effect, Struct } from "effect";
import type { NextTurnQueueError } from "../../nextTurnQueue/Errors.ts";
import type { NextTurnQueueStoreShape } from "../../nextTurnQueue/Services/NextTurnQueueStore.ts";
import type { NextTurnQueueDispatcherShape } from "../../nextTurnQueue/Services/NextTurnQueueDispatcher.ts";
import type { OrchestrationEngineShape } from "../../orchestration/Services/OrchestrationEngine.ts";
import type { ProviderTurnDeliveryWorkerShape } from "../../orchestration/Services/ProviderTurnDeliveryWorker.ts";
import type { ProviderServiceShape } from "../../provider/Services/ProviderService.ts";
import { RouteRequestError, mapNextTurnQueueRouteError } from "../../turnSubmissionErrors.ts";
import type { RouteTable } from "./routeTable.ts";

type NextTurnQueueMethod =
  | typeof WS_METHODS.nextTurnQueueList
  | typeof WS_METHODS.nextTurnQueueSummary
  | typeof WS_METHODS.nextTurnQueueSubmit
  | typeof WS_METHODS.nextTurnQueueUpdate
  | typeof WS_METHODS.nextTurnQueueCancel
  | typeof WS_METHODS.nextTurnQueueReorder
  | typeof WS_METHODS.nextTurnQueueRetry
  | typeof WS_METHODS.nextTurnQueueSteer
  | typeof WS_METHODS.nextTurnQueuePromote
  | typeof WS_METHODS.nextTurnQueueScheduleUsageLimitResume
  | typeof WS_METHODS.nextTurnQueueResendAuthFailedTurn
  | typeof WS_METHODS.nextTurnQueueCancelUsageLimitResume
  | typeof WS_METHODS.nextTurnQueueRefreshUsageLimitResume
  | typeof WS_METHODS.nextTurnQueueSetPaused
  | typeof WS_METHODS.nextTurnQueueDuplicate
  | typeof WS_METHODS.nextTurnQueueRefreshGate
  | typeof WS_METHODS.nextTurnQueueDiagnostics
  | typeof WS_METHODS.nextTurnQueueSetSendCondition
  | typeof WS_METHODS.nextTurnQueueClear
  | typeof WS_METHODS.nextTurnQueueRestore
  | typeof WS_METHODS.nextTurnQueueRecheckDelivery
  | typeof WS_METHODS.nextTurnQueueRetryDelivery
  | typeof WS_METHODS.nextTurnQueueDiscardDelivery;

export interface NextTurnQueueRouteDependencies<R> {
  readonly sql: import("effect/unstable/sql/SqlClient").SqlClient;
  readonly runtime: Effect.Effect<
    {
      readonly nextTurnQueueDispatcher: NextTurnQueueDispatcherShape;
      readonly providerTurnDeliveryWorker: ProviderTurnDeliveryWorkerShape;
      readonly orchestrationEngine: OrchestrationEngineShape;
    },
    RouteRequestError
  >;
  readonly nextTurnQueueStore: NextTurnQueueStoreShape;
  readonly providerService: Pick<ProviderServiceShape, "assertSessionAction">;
  readonly getNextTurnQueueSnapshot: (
    threadId: ThreadId,
  ) => Effect.Effect<NextTurnQueueSnapshot, NextTurnQueueError>;
  readonly submitTurnSubmission: (
    input: NextTurnQueueSubmitInput,
    options: { readonly submissionSource: "human" },
  ) => Effect.Effect<TurnSubmissionResult, RouteRequestError, R>;
}

const stripRequestTag = <Body extends { readonly _tag: string }>(body: Body) =>
  Struct.omit(body, ["_tag"]);

const toDeliveryRecoveryError = (error: Error) =>
  new RouteRequestError({ code: "NextTurnQueueDeliveryRecoveryError", message: error.message });

export function nextTurnQueueRoutes<R>({
  sql,
  runtime: awaitOrchestrationRuntimeForRoute,
  nextTurnQueueStore,
  providerService,
  getNextTurnQueueSnapshot,
  submitTurnSubmission,
}: NextTurnQueueRouteDependencies<R>): RouteTable<NextTurnQueueMethod, R, RouteRequestError> {
  return {
    [WS_METHODS.nextTurnQueueSetSendCondition]: (request) =>
      Effect.gen(function* () {
        yield* nextTurnQueueStore
          .setSendCondition(stripRequestTag(request))
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        yield* nextTurnQueueDispatcher.notify(request.threadId);
        return yield* nextTurnQueueDispatcher
          .getSnapshot(request.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),
    [WS_METHODS.nextTurnQueueList]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        return yield* getNextTurnQueueSnapshot(body.threadId).pipe(
          Effect.mapError(mapNextTurnQueueRouteError),
        );
      }),

    [WS_METHODS.nextTurnQueueSummary]: () =>
      Effect.gen(function* () {
        return yield* nextTurnQueueStore.summary.pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueSubmit]: (request) =>
      Effect.gen(function* () {
        return yield* submitTurnSubmission(stripRequestTag(request), {
          submissionSource: "human",
        });
      }),

    [WS_METHODS.nextTurnQueueUpdate]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const item = yield* nextTurnQueueStore
          .updateCommand({
            itemId: body.itemId,
            expectedUpdatedAt: body.expectedUpdatedAt,
            update: (command) => {
              const { skillCall: currentSkillCall, ...messageWithoutSkillCall } = command.message;
              return {
                ...command,
                ...(body.provider !== undefined ? { provider: body.provider } : {}),
                ...(body.model !== undefined ? { model: body.model } : {}),
                ...(body.modelSelection !== undefined
                  ? { modelSelection: body.modelSelection }
                  : {}),
                ...(body.modelOptions !== undefined ? { modelOptions: body.modelOptions } : {}),
                ...(body.runtimeMode !== undefined ? { runtimeMode: body.runtimeMode } : {}),
                ...(body.interactionMode !== undefined
                  ? { interactionMode: body.interactionMode }
                  : {}),
                message: {
                  ...messageWithoutSkillCall,
                  ...(body.text !== undefined ? { text: body.text } : {}),
                  ...(body.skillCall === undefined
                    ? currentSkillCall === undefined
                      ? {}
                      : { skillCall: currentSkillCall }
                    : body.skillCall === null
                      ? {}
                      : { skillCall: body.skillCall }),
                },
              };
            },
          })
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        yield* (yield* awaitOrchestrationRuntimeForRoute).nextTurnQueueDispatcher.notify(
          item.threadId,
        );
        return yield* getNextTurnQueueSnapshot(item.threadId).pipe(
          Effect.mapError(mapNextTurnQueueRouteError),
        );
      }),

    [WS_METHODS.nextTurnQueueCancel]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const removed = yield* nextTurnQueueStore
          .softDelete(body)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        yield* nextTurnQueueDispatcher.notify(removed.threadId);
        return {
          snapshot: yield* nextTurnQueueDispatcher
            .getSnapshot(removed.threadId)
            .pipe(Effect.mapError(mapNextTurnQueueRouteError)),
          removed: [removed],
        };
      }),

    [WS_METHODS.nextTurnQueueReorder]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        yield* nextTurnQueueStore
          .replacePositions(body)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        yield* nextTurnQueueDispatcher.notify(body.threadId);
        return yield* nextTurnQueueDispatcher
          .getSnapshot(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueRetry]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const item = yield* nextTurnQueueStore
          .retry(body)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        yield* nextTurnQueueDispatcher.notify(item.threadId);
        return yield* nextTurnQueueDispatcher
          .getSnapshot(item.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueSteer]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const item = yield* nextTurnQueueStore
          .getItem(body.itemId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        if (!item)
          return yield* new RouteRequestError({ message: "That queued turn no longer exists." });
        const runtime = yield* awaitOrchestrationRuntimeForRoute;
        const thread = (yield* runtime.orchestrationEngine.getReadModel()).threads.find(
          (entry) => entry.id === item.threadId,
        );
        if (
          !thread?.session?.activeTurnId ||
          thread.runtimeMode !== item.command.runtimeMode ||
          thread.interactionMode !== item.command.interactionMode
        )
          return yield* new RouteRequestError({
            message:
              "Steering requires an active turn with the same Build/Plan and permission modes.",
          });
        // Re-check the routed session generation and executable support; a
        // restart later changes the active turn id, which dispatch rejects.
        yield* providerService
          .assertSessionAction({
            threadId: item.threadId,
            action: "steer",
            ...(body.expectedSessionGeneration !== undefined
              ? { expectedGeneration: body.expectedSessionGeneration }
              : {}),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new RouteRequestError({
                  message:
                    error._tag === "ProviderSessionActionUnavailableError"
                      ? error.reason.message
                      : error.message,
                }),
            ),
          );
        yield* nextTurnQueueStore
          .setSteer(item.itemId, body.expectedRevision, thread.session.activeTurnId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        yield* runtime.nextTurnQueueDispatcher.notify(item.threadId);
        return yield* runtime.nextTurnQueueDispatcher
          .getSnapshot(item.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueuePromote]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        return yield* nextTurnQueueDispatcher
          .promote(body)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueScheduleUsageLimitResume]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        return yield* nextTurnQueueDispatcher
          .scheduleUsageLimitResume({ ...body, source: "manual" })
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueResendAuthFailedTurn]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        return yield* nextTurnQueueDispatcher
          .resendAuthFailedTurn(body)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueCancelUsageLimitResume]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        return yield* nextTurnQueueDispatcher
          .cancelUsageLimitResume(body)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueRefreshUsageLimitResume]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        return yield* nextTurnQueueDispatcher
          .refreshUsageLimitResume(body)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueSetPaused]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const mutation = {
          threadId: body.threadId,
          expectedRevision: body.expectedRevision,
          actor: "user",
        };
        if (body.paused)
          yield* nextTurnQueueStore
            .placeHold({
              ...mutation,
              kind: "user",
              reasonCode: "manual_pause",
            })
            .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        else if (body.userOnly)
          yield* nextTurnQueueStore
            .releaseHold({ ...mutation, kind: "user" })
            .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        else
          yield* nextTurnQueueStore
            .resume(mutation)
            .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        yield* nextTurnQueueDispatcher.notify(body.threadId);
        return yield* nextTurnQueueDispatcher
          .getSnapshot(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueDuplicate]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const item = yield* nextTurnQueueStore
          .duplicate(body)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        yield* nextTurnQueueDispatcher.notify(item.threadId);
        return yield* nextTurnQueueDispatcher
          .getSnapshot(item.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueRefreshGate]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        return yield* nextTurnQueueDispatcher
          .refreshGate(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueDiagnostics]: (request) =>
      Effect.gen(function* () {
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        return yield* nextTurnQueueDispatcher
          .diagnostics(request.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueClear]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const removed = yield* nextTurnQueueStore
          .clear(body)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        yield* nextTurnQueueDispatcher.notify(body.threadId);
        return {
          snapshot: yield* nextTurnQueueDispatcher
            .getSnapshot(body.threadId)
            .pipe(Effect.mapError(mapNextTurnQueueRouteError)),
          removed: [...removed],
        };
      }),

    [WS_METHODS.nextTurnQueueRestore]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const restored = yield* nextTurnQueueStore
          .restore(body)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        const { nextTurnQueueDispatcher } = yield* awaitOrchestrationRuntimeForRoute;
        yield* nextTurnQueueDispatcher.notify(body.threadId);
        return {
          snapshot: yield* nextTurnQueueDispatcher
            .getSnapshot(body.threadId)
            .pipe(Effect.mapError(mapNextTurnQueueRouteError)),
          removed: [...restored],
        };
      }),

    [WS_METHODS.nextTurnQueueRecheckDelivery]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const { providerTurnDeliveryWorker, nextTurnQueueDispatcher } =
          yield* awaitOrchestrationRuntimeForRoute;
        // Recheck the delivery that paused the queue, not the thread's latest
        // delivery: a newer accepted send can supersede the paused one.
        const blocking = yield* nextTurnQueueDispatcher
          .getBlockingDelivery(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        const rechecked = blocking
          ? yield* providerTurnDeliveryWorker
              .recheckWithReason(body.threadId, blocking.deliveryId)
              .pipe(Effect.mapError(toDeliveryRecoveryError))
          : null;
        const delivery = rechecked?.delivery ?? null;
        if (delivery?.state === "accepted") {
          yield* nextTurnQueueDispatcher
            .handleDeliveryOutcome({
              deliveryId: delivery.deliveryId,
              commandId: delivery.commandId,
              threadId: delivery.threadId,
              state: "accepted",
              detail: null,
            })
            .pipe(Effect.mapError(mapNextTurnQueueRouteError));
          yield* providerTurnDeliveryWorker
            .acknowledgeOutcome(delivery.deliveryId)
            .pipe(Effect.mapError(toDeliveryRecoveryError));
        }
        yield* nextTurnQueueDispatcher
          .reconcileDeliveryPause(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        // Otherwise Recheck looks like it did nothing while history is unreadable.
        if (delivery?.state === "ambiguous" && rechecked?.historyError)
          return yield* new RouteRequestError({
            code: "NextTurnQueueDeliveryRecoveryError",
            message: `Couldn't read provider history: ${rechecked.historyError}`,
          });
        return yield* nextTurnQueueDispatcher
          .getSnapshot(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueRetryDelivery]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const { providerTurnDeliveryWorker, nextTurnQueueDispatcher } =
          yield* awaitOrchestrationRuntimeForRoute;
        const blocking = yield* nextTurnQueueDispatcher
          .getBlockingDelivery(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        if (blocking) {
          const delivery = yield* providerTurnDeliveryWorker
            .retry({ ...body, deliveryId: blocking.deliveryId })
            .pipe(Effect.mapError(toDeliveryRecoveryError));
          yield* nextTurnQueueStore
            .retryDelivery({ commandId: delivery.commandId })
            .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        }
        yield* nextTurnQueueDispatcher
          .reconcileDeliveryPause(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        yield* nextTurnQueueDispatcher.notify(body.threadId);
        return yield* nextTurnQueueDispatcher
          .getSnapshot(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),

    [WS_METHODS.nextTurnQueueDiscardDelivery]: (request) =>
      Effect.gen(function* () {
        const body = stripRequestTag(request);
        const { providerTurnDeliveryWorker, nextTurnQueueDispatcher } =
          yield* awaitOrchestrationRuntimeForRoute;
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const blocking = yield* nextTurnQueueDispatcher
                .getBlockingDelivery(body.threadId)
                .pipe(Effect.mapError(mapNextTurnQueueRouteError));
              if (!blocking) return;
              const delivery = yield* providerTurnDeliveryWorker
                .discard(body.threadId, blocking.deliveryId)
                .pipe(Effect.mapError(toDeliveryRecoveryError));
              yield* nextTurnQueueStore
                .discardDelivery({ commandId: delivery.commandId })
                .pipe(Effect.mapError(mapNextTurnQueueRouteError));
              const remaining = yield* nextTurnQueueDispatcher
                .getBlockingDelivery(body.threadId)
                .pipe(Effect.mapError(mapNextTurnQueueRouteError));
              if (remaining) {
                yield* nextTurnQueueStore
                  .placeHold({
                    threadId: body.threadId,
                    kind: "delivery",
                    actor: "delivery-recovery",
                    token: remaining.commandId,
                    reasonCode:
                      remaining.state === "ambiguous" ? "delivery_ambiguous" : "delivery_rejected",
                    detail: remaining.errorDetail ?? "The provider did not confirm this turn.",
                  })
                  .pipe(Effect.mapError(mapNextTurnQueueRouteError));
              } else {
                const queue = yield* nextTurnQueueStore
                  .listByThread(body.threadId)
                  .pipe(Effect.mapError(mapNextTurnQueueRouteError));
                if (queue.items.length > 0) {
                  yield* nextTurnQueueStore
                    .placeHold({
                      threadId: body.threadId,
                      kind: "user",
                      reasonCode: "manual_pause",
                      actor: "user",
                    })
                    .pipe(Effect.mapError(mapNextTurnQueueRouteError));
                }
              }
            }),
          )
          .pipe(
            Effect.catchTag("SqlError", (error) => Effect.fail(toDeliveryRecoveryError(error))),
          );
        yield* nextTurnQueueDispatcher
          .reconcileDeliveryPause(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
        yield* nextTurnQueueDispatcher.notify(body.threadId);
        return yield* nextTurnQueueDispatcher
          .getSnapshot(body.threadId)
          .pipe(Effect.mapError(mapNextTurnQueueRouteError));
      }),
  };
}
