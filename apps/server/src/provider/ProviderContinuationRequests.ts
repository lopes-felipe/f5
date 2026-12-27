import { MAX_NATIVE_CONTINUATION_REQUESTS } from "./continuationPolicy.ts";
import type {
  CommandId,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { Effect, Layer, Option, Queue, ServiceMap, PubSub, Schedule, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { workflowBackgroundWork } from "../persistence/Layers/WorkflowBackgroundWork.ts";

export interface ProviderContinuationRequest {
  readonly requestId: string;
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly generation: string;
  readonly createdAt: number;
  readonly previousTurnId: TurnId;
  readonly previousCommandId?: CommandId;
  readonly runtimeMode: RuntimeMode;
  readonly model: string | undefined;
  readonly status: Effect.Effect<"pending" | "adopted" | "closed">;
  readonly dispatchIfCurrent: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly clearIfCurrent: Effect.Effect<void>;
}
interface ProviderContinuationRequestsShape {
  readonly pendingFor: (threadId: ThreadId) => ProviderContinuationRequest | undefined;
  readonly changes: Stream.Stream<ThreadId>;
  /** Refused admission must stop the native wake; a request is never silently discarded. */
  readonly offer: (request: ProviderContinuationRequest) => Effect.Effect<boolean>;
  readonly take: Effect.Effect<ProviderContinuationRequest>;
  readonly settle: (request: ProviderContinuationRequest) => Effect.Effect<void>;
}
export class ProviderContinuationRequests extends ServiceMap.Service<
  ProviderContinuationRequests,
  ProviderContinuationRequestsShape
>()("t3/provider/ProviderContinuationRequests") {}

const makeRequests = (record?: ReturnType<typeof workflowBackgroundWork>["nativeWake"]) =>
  Effect.gen(function* () {
    const queue = yield* Queue.dropping<ProviderContinuationRequest>(
      MAX_NATIVE_CONTINUATION_REQUESTS,
    );
    const pending = new Map<ThreadId, ProviderContinuationRequest>();
    const changes = yield* PubSub.unbounded<ThreadId>();
    let closed = false;
    const reject = (request: ProviderContinuationRequest) =>
      record
        ? record(request, true).pipe(
            Effect.retry({ times: 2, schedule: Schedule.spaced("100 millis") }),
            Effect.catch((error) =>
              Effect.logError("Unable to record rejected native wake", error),
            ),
          )
        : Effect.void;
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        closed = true;
        yield* Queue.shutdown(queue);
        const requests = [...pending.values()];
        pending.clear();
        yield* Effect.forEach(
          requests,
          (request) => request.clearIfCurrent.pipe(Effect.ignoreCause),
          { concurrency: 4, discard: true },
        );
      }),
    );
    return {
      pendingFor: (id) => pending.get(id),
      changes: Stream.fromPubSub(changes),
      offer: (request) =>
        Effect.gen(function* () {
          if (closed) return false;
          const previous = pending.get(request.threadId);
          if (previous === request) return true;
          if (previous && (yield* previous.status) === "pending") return false;
          if (pending.size >= MAX_NATIVE_CONTINUATION_REQUESTS) return false;
          pending.set(request.threadId, request);
          const saved =
            !record ||
            (yield* record(request, false).pipe(
              Effect.tapError((error) => Effect.logError("Unable to persist native wake", error)),
              Effect.isSuccess,
            ));
          const accepted = saved && !closed && (yield* Queue.offer(queue, request));
          if (saved && !accepted) yield* reject(request);
          if (!accepted && pending.get(request.threadId) === request)
            pending.delete(request.threadId);
          yield* PubSub.publish(changes, request.threadId);
          return accepted;
        }),
      take: Queue.take(queue),
      settle: (request) =>
        Effect.gen(function* () {
          if (pending.get(request.threadId) === request) {
            if (record && (yield* request.status) !== "adopted") {
              yield* reject(request);
            }
            if (pending.get(request.threadId) !== request) return;
            pending.delete(request.threadId);
            yield* PubSub.publish(changes, request.threadId);
          }
        }),
    } satisfies ProviderContinuationRequestsShape;
  });
export const makeProviderContinuationRequests = makeRequests();
export const ProviderContinuationRequestsLive = Layer.effect(
  ProviderContinuationRequests,
  Effect.flatMap(SqlClient.SqlClient.asEffect(), (sql) =>
    makeRequests(workflowBackgroundWork(sql).nativeWake),
  ),
);
