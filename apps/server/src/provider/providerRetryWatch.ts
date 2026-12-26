import {
  EventId,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import { Cause, Clock, Effect, Fiber, type Scope } from "effect";

type RetryWatch = {
  readonly instanceId: ProviderInstanceId;
  readonly generation: number;
  readonly turnId: TurnId;
  readonly message: string;
  readonly windowMs: number;
  deadline: number;
  interrupting: boolean;
  timer?: Fiber.Fiber<void> | undefined;
};

function confirmsRetryRecovery(event: ProviderRuntimeEvent): boolean {
  if (event.type === "request.opened" || event.type === "user-input.requested") return true;
  // Claude and Pi report recovery from their native stream. Other runtimes
  // prove recovery by starting a new item or delivering model output.
  if (event.provider === "claudeAgent" || event.provider === "pi") return false;
  switch (event.type) {
    case "content.delta":
      return (
        event.payload.streamKind === "assistant_text" ||
        event.payload.streamKind === "reasoning_text" ||
        event.payload.streamKind === "reasoning_summary_text"
      );
    case "item.started":
    case "turn.plan.updated":
    case "turn.proposed.delta":
    case "turn.proposed.completed":
      return true;
    case "item.completed":
      return event.payload.itemType === "assistant_message";
    default:
      return false;
  }
}

/** Follow announced retries in the same order as the provider event pump. */
export function makeProviderRetryWatch<E>(
  scope: Scope.Scope,
  interrupt: (
    target: Pick<RetryWatch, "generation" | "instanceId" | "turnId"> & {
      readonly threadId: ThreadId;
    },
    beginInterrupt: () => boolean,
    stillInterrupting: () => boolean,
  ) => Effect.Effect<void, E>,
) {
  const watches = new Map<ThreadId, RetryWatch>();
  const clear = (threadId: ThreadId, watch: RetryWatch) => {
    watches.delete(threadId);
    return watch.timer && !watch.interrupting ? Fiber.interrupt(watch.timer) : Effect.void;
  };

  return Effect.fnUntraced(function* (event: ProviderRuntimeEvent) {
    const { threadId, providerInstanceId, sessionGeneration, turnId, providerRetry } = event;
    if (providerInstanceId === undefined || sessionGeneration === undefined) return event;

    let watch = watches.get(threadId);
    if (
      watch &&
      (watch.instanceId !== providerInstanceId || watch.generation !== sessionGeneration)
    ) {
      if (sessionGeneration < watch.generation) return event;
      yield* clear(threadId, watch);
      watch = undefined;
    }
    if (watch && event.type === "session.exited") {
      yield* clear(threadId, watch);
      if (watch.interrupting)
        return {
          ...event,
          type: "turn.completed" as const,
          eventId: EventId.makeUnsafe(`${event.eventId}:retry-stall`),
          turnId: watch.turnId,
          payload: { state: "failed" as const, errorMessage: watch.message },
        };
      return event;
    }
    if (watch && event.type === "turn.started" && turnId !== watch.turnId) {
      yield* clear(threadId, watch);
      watch = undefined;
    }
    if (watch && turnId === watch.turnId) {
      if (event.type === "turn.completed" || event.type === "turn.aborted") {
        yield* clear(threadId, watch);
        if (
          watch.interrupting &&
          (event.type === "turn.aborted" ||
            event.payload?.state === "interrupted" ||
            event.payload?.state === "cancelled")
        ) {
          return {
            ...event,
            type: "turn.completed" as const,
            payload: {
              ...(event.type === "turn.completed" ? event.payload : {}),
              state: "failed" as const,
              errorMessage: watch.message,
            },
          };
        }
        return event;
      }
      if (watch.interrupting) return event;
      if (
        providerRetry?.status === "settled" ||
        (providerRetry === undefined && confirmsRetryRecovery(event))
      ) {
        yield* clear(threadId, watch);
        return event;
      }
    }

    if (providerRetry?.status === "running" && turnId !== undefined) {
      if (watch) yield* clear(threadId, watch);
      const windowMs = 15 * 60_000 + providerRetry.delayMs;
      const next: RetryWatch = {
        instanceId: providerInstanceId,
        generation: sessionGeneration,
        turnId,
        message: providerRetry.message,
        windowMs,
        deadline: (yield* Clock.currentTimeMillis) + windowMs,
        interrupting: false,
      };
      watches.set(threadId, next);
      next.timer = yield* Effect.gen(function* () {
        while (watches.get(threadId) === next) {
          const deadline = next.deadline;
          const remaining = deadline - (yield* Clock.currentTimeMillis);
          if (remaining > 0) {
            yield* Effect.sleep(Math.min(remaining, 2 ** 31 - 1));
            continue;
          }
          yield* interrupt(
            { threadId, instanceId: next.instanceId, generation: next.generation, turnId },
            () => {
              if (watches.get(threadId) !== next || next.deadline !== deadline) return false;
              next.interrupting = true;
              return true;
            },
            () => watches.get(threadId) === next && next.interrupting,
          ).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Provider retry stall interruption failed", {
                    threadId,
                    turnId,
                    cause,
                  }),
            ),
          );
          if (!next.interrupting && next.deadline !== deadline) continue;
          if (!next.interrupting && watches.get(threadId) === next) watches.delete(threadId);
          return;
        }
      }).pipe(Effect.forkIn(scope));
    } else if (watch && !watch.interrupting) {
      // Activity from the same session can postpone a stall, even when the
      // provider cannot attribute it to a particular turn.
      watch.deadline = (yield* Clock.currentTimeMillis) + watch.windowMs;
    }
    return event;
  });
}
