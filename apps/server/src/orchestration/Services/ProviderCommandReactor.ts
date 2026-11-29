import type { WorkerAdmissionError } from "@t3tools/shared/DrainableWorker";
/**
 * ProviderCommandReactor - Provider command reaction service interface.
 *
 * Owns background workers that react to orchestration intent events and
 * dispatch provider-side command execution.
 *
 * @module ProviderCommandReactor
 */
import { ServiceMap } from "effect";
import type { Effect, Scope } from "effect";
import type {
  McpApplyToLiveSessionsRequest,
  McpApplyToLiveSessionsResult,
  OrchestrationEvent,
  ProviderTurnStartResult,
  ThreadId,
} from "@t3tools/contracts";

export type ProviderTurnStartRequestedEvent = Extract<
  OrchestrationEvent,
  { type: "thread.turn-start-requested" | "thread.turn-steer-requested" }
>;

/**
 * ProviderCommandReactorShape - Service API for provider command reactors.
 */
export interface ProviderCommandReactorShape {
  /**
   * Start reacting to provider-intent orchestration domain events.
   *
   * The returned effect must be run in a scope so all worker fibers can be
   * finalized on shutdown.
   *
   * Filters orchestration domain events to provider-intent types before
   * processing.
   */
  readonly start: Effect.Effect<void, never, Scope.Scope>;

  /**
   * Resolves when the internal processing queue is empty and idle.
   * Intended for test use to replace timing-sensitive sleeps.
   */
  readonly drain: Effect.Effect<void, WorkerAdmissionError>;

  readonly deliverTurnStart: (
    event: ProviderTurnStartRequestedEvent,
  ) => Effect.Effect<ProviderTurnStartResult | undefined, Error, Scope.Scope>;

  readonly recordTurnStartFailure: (
    event: ProviderTurnStartRequestedEvent,
    detail: string,
  ) => Effect.Effect<void, Error>;

  readonly applyMcpConfigToLiveSessions: (
    input: McpApplyToLiveSessionsRequest,
  ) => Effect.Effect<McpApplyToLiveSessionsResult, Error>;

  /**
   * Resumes an idle or unloaded thread's provider session so its MCP apps can call tools,
   * without sending a turn. Refuses archived threads and providers that cannot host apps.
   */
  readonly resumeSessionForApps: (input: {
    readonly threadId: ThreadId;
    /** The provider the app was captured on; the thread's session must still use it. */
    readonly provider: string;
  }) => Effect.Effect<void, Error>;
}

/**
 * ProviderCommandReactor - Service tag for provider command reaction workers.
 */
export class ProviderCommandReactor extends ServiceMap.Service<
  ProviderCommandReactor,
  ProviderCommandReactorShape
>()("t3/orchestration/Services/ProviderCommandReactor") {}
