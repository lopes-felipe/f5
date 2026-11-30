import { Clock, Duration, Effect, Layer, Option, Schedule, Semaphore } from "effect";

import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ThreadBackgroundWork } from "../../orchestration/Services/ThreadBackgroundWork.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBindingWithMetadata,
} from "../Services/ProviderSessionDirectory.ts";
import {
  ProviderSessionReaper,
  type ProviderSessionReaperShape,
} from "../Services/ProviderSessionReaper.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import { readPersistedSessionGeneration } from "../sessionCapabilities.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { COARSE_RESOURCE_INTERVAL_MS, ResourceMonitor } from "../../resources/ResourceMonitor.ts";

export const DEFAULT_INACTIVITY_THRESHOLD_MS = 30 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;
const DEFAULT_STOP_TIMEOUT_MS = 10 * 1000;
const MEMORY_MIN_IDLE_MS = 5 * 60 * 1000;
const MEMORY_BACKOFF_MS = 10 * 60 * 1000;
const MEMORY_MIN_RSS = 100 * 1024 ** 2;

export interface ProviderSessionReaperLiveOptions {
  readonly inactivityThresholdMs?: number;
  readonly sweepIntervalMs?: number;
  readonly stopTimeoutMs?: number;
}

const makeProviderSessionReaper = (options?: ProviderSessionReaperLiveOptions) =>
  Effect.gen(function* () {
    const providerService = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const threadBackgroundWork = yield* ThreadBackgroundWork;
    const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
    const monitor = Option.getOrUndefined(yield* Effect.serviceOption(ResourceMonitor));
    const sweepGate = Semaphore.makeUnsafe(1);
    const memoryStops: number[] = [];
    let memoryBackoffUntil = 0;
    let pendingMemoryStop: { after: number; previousRss: number; stoppedRss: number } | undefined;

    const inactivityThresholdMs = Math.max(
      1,
      options?.inactivityThresholdMs ?? DEFAULT_INACTIVITY_THRESHOLD_MS,
    );
    const sweepIntervalMs = Math.max(1, options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    const stopTimeoutMs = Math.max(1, options?.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);

    const bindingMatches = (
      initial: ProviderRuntimeBindingWithMetadata,
      current: ProviderRuntimeBindingWithMetadata,
    ) =>
      current.provider === initial.provider &&
      current.providerInstanceId === initial.providerInstanceId &&
      current.status === initial.status &&
      current.lastSeenAt === initial.lastSeenAt &&
      readPersistedSessionGeneration(current.runtimePayload) ===
        readPersistedSessionGeneration(initial.runtimePayload);

    const isStillSafeToStop = (
      binding: ProviderRuntimeBindingWithMetadata,
      currentBinding: ProviderRuntimeBindingWithMetadata,
      idleSince: number,
      freshSince: string,
    ) =>
      Effect.gen(function* () {
        if (!bindingMatches(binding, currentBinding)) {
          yield* Effect.logDebug("provider.session.reaper.skipped-changed-binding", {
            threadId: binding.threadId,
            provider: binding.provider,
            initialStatus: binding.status ?? null,
            currentStatus: currentBinding.status ?? null,
            initialLastSeenAt: binding.lastSeenAt,
            currentLastSeenAt: currentBinding.lastSeenAt,
          });
          return false;
        }

        const latestReadModel = yield* orchestrationEngine.getReadModel();
        const latestThread = latestReadModel.threads.find(
          (thread) => thread.id === binding.threadId,
        );
        if (Date.parse(latestThread?.session?.updatedAt ?? "") > idleSince) return false;
        if (latestThread?.session?.activeTurnId != null) {
          yield* Effect.logDebug("provider.session.reaper.skipped-active-turn", {
            threadId: binding.threadId,
            activeTurnId: latestThread.session.activeTurnId,
          });
          return false;
        }

        const hasFreshBackgroundWork = yield* threadBackgroundWork.hasFreshProtectingWork({
          threadId: binding.threadId,
          freshSince,
        });
        if (hasFreshBackgroundWork) {
          yield* Effect.logDebug("provider.session.reaper.skipped-background-work-recheck", {
            threadId: binding.threadId,
          });
          return false;
        }

        return true;
      });

    const stop = (
      binding: ProviderRuntimeBindingWithMetadata,
      idleDurationMs: number,
      idleSince: number,
      freshSince: string,
      reason: "inactivity_threshold" | "memory_pressure",
      admit: Effect.Effect<boolean> = Effect.succeed(true),
    ) =>
      providerService
        .stopSessionIf(binding.threadId, (current) =>
          isStillSafeToStop(binding, current, idleSince, freshSince).pipe(
            Effect.flatMap((safe) => (safe ? admit : Effect.succeed(false))),
          ),
        )
        .pipe(
          Effect.timeoutOption(stopTimeoutMs),
          Effect.matchEffect({
            onFailure: (error) =>
              Effect.logWarning("provider.session.reaper.stop-failed", {
                threadId: binding.threadId,
                error,
              }).pipe(Effect.as(false)),
            onSuccess: (result) => {
              if (Option.isNone(result)) {
                return Effect.logWarning("provider.session.reaper.stop-timed-out", {
                  threadId: binding.threadId,
                  stopTimeoutMs,
                }).pipe(Effect.as(false));
              }
              return result.value
                ? Effect.logInfo("provider.session.reaped", {
                    threadId: binding.threadId,
                    provider: binding.provider,
                    idleDurationMs,
                    reason,
                  }).pipe(Effect.as(true))
                : Effect.succeed(false);
            },
          }),
        );

    const sweep: ProviderSessionReaperShape["sweep"] = () =>
      sweepGate.withPermits(1)(
        Effect.gen(function* () {
          const config = settings
            ? yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
          const idleMs =
            settings && !config
              ? null
              : options?.inactivityThresholdMs !== undefined || !config
                ? inactivityThresholdMs
                : config.agentIdleStopMinutes === null
                  ? null
                  : config.agentIdleStopMinutes * 60_000;
          const now = yield* Clock.currentTimeMillis;
          const freshSince = new Date(now - DEFAULT_INACTIVITY_THRESHOLD_MS).toISOString();
          yield* threadBackgroundWork.expireStale({
            freshSince,
            expiredAt: new Date(now).toISOString(),
          });
          if (idleMs === null && !config?.agentMemoryStopGiB) return;
          const bindings = yield* directory.listBindings({ excludeStopped: true });
          if (bindings.length === 0) return;
          const readModel = yield* orchestrationEngine.getReadModel();
          const threadsById = new Map(readModel.threads.map((thread) => [thread.id, thread]));
          const protectedThreadIds = yield* threadBackgroundWork.listProtectedThreadIds({
            freshSince,
          });
          let reapedCount = 0;
          const memoryCandidates: {
            binding: ProviderRuntimeBindingWithMetadata;
            idleMs: number;
          }[] = [];

          for (const binding of bindings) {
            if (binding.status === "stopped") {
              continue;
            }

            const lastSeenMs = Date.parse(binding.lastSeenAt);
            if (Number.isNaN(lastSeenMs)) {
              yield* Effect.logWarning("provider.session.reaper.invalid-last-seen", {
                threadId: binding.threadId,
                provider: binding.provider,
                lastSeenAt: binding.lastSeenAt,
              });
              continue;
            }

            const thread = threadsById.get(binding.threadId);
            const completedAt = Date.parse(thread?.session?.updatedAt ?? binding.lastSeenAt);
            const idleDurationMs =
              now - Math.max(lastSeenMs, Number.isFinite(completedAt) ? completedAt : lastSeenMs);
            if (thread?.session?.activeTurnId != null) {
              yield* Effect.logDebug("provider.session.reaper.skipped-active-turn", {
                threadId: binding.threadId,
                activeTurnId: thread.session.activeTurnId,
                idleDurationMs,
              });
              continue;
            }

            if (protectedThreadIds.has(binding.threadId)) {
              yield* Effect.logDebug("provider.session.reaper.skipped-background-work", {
                threadId: binding.threadId,
                idleDurationMs,
              });
              continue;
            }

            if (idleMs !== null && idleDurationMs >= idleMs) {
              if (
                yield* stop(
                  binding,
                  idleDurationMs,
                  now - idleMs,
                  freshSince,
                  "inactivity_threshold",
                )
              )
                reapedCount++;
            } else if (idleDurationMs >= MEMORY_MIN_IDLE_MS) {
              memoryCandidates.push({ binding, idleMs: idleDurationMs });
            }
          }

          if (reapedCount > 0) {
            yield* Effect.logInfo("provider.session.reaper.sweep-complete", {
              reapedCount,
              totalBindings: bindings.length,
            });
          }

          if (!config?.agentMemoryStopGiB || now < memoryBackoffUntil) return;
          const sample = monitor?.latestCoarse();
          if (
            !sample?.complete ||
            sample.at > now ||
            now - sample.at > COARSE_RESOURCE_INTERVAL_MS * 2
          )
            return;
          const resident = sample.groups.find((group) => group.group === "agent")?.residentBytes;
          if (resident == null) return;
          if (pendingMemoryStop) {
            if (sample.at <= pendingMemoryStop.after) return;
            const recovered =
              pendingMemoryStop.previousRss - resident >= pendingMemoryStop.stoppedRss / 2;
            pendingMemoryStop = undefined;
            if (!recovered) {
              memoryBackoffUntil = now + MEMORY_BACKOFF_MS;
              return;
            }
          }
          while (memoryStops[0] !== undefined && memoryStops[0] <= now - MEMORY_BACKOFF_MS)
            memoryStops.shift();
          if (
            reapedCount > 0 ||
            memoryStops.length >= 3 ||
            resident < config.agentMemoryStopGiB * 1024 ** 3
          )
            return;
          const candidates = memoryCandidates
            .map((entry) => ({
              ...entry,
              rss: sample.agentSubtreeRss(entry.binding.threadId) ?? 0,
            }))
            .filter((entry) => entry.rss >= MEMORY_MIN_RSS)
            .sort((a, b) => b.rss - a.rss);
          const candidate = candidates[0];
          let admitted: { resident: number; rss: number } | undefined;
          const admit = Effect.gen(function* () {
            if (!candidate || !settings) return false;
            const limit = yield* settings.getSettings.pipe(
              Effect.map((value) => value.agentMemoryStopGiB),
              Effect.orElseSucceed(() => null),
            );
            const now = yield* Clock.currentTimeMillis;
            const latest = monitor?.latestCoarse();
            if (
              !limit ||
              !latest?.complete ||
              latest.at > now ||
              now - latest.at > COARSE_RESOURCE_INTERVAL_MS * 2
            )
              return false;
            const resident = latest.groups.find((row) => row.group === "agent")?.residentBytes ?? 0;
            const rss = latest.agentSubtreeRss(candidate.binding.threadId) ?? 0;
            if (resident < limit * 1024 ** 3 || rss < MEMORY_MIN_RSS) return false;
            admitted = { resident, rss };
            return true;
          });
          if (
            candidate &&
            (yield* stop(
              candidate.binding,
              candidate.idleMs,
              now - MEMORY_MIN_IDLE_MS,
              freshSince,
              "memory_pressure",
              admit,
            )) &&
            admitted
          ) {
            const stoppedAt = yield* Clock.currentTimeMillis;
            pendingMemoryStop = {
              after: stoppedAt,
              previousRss: admitted.resident,
              stoppedRss: admitted.rss,
            };
            memoryStops.push(stoppedAt);
          }
        }),
      );

    const start: ProviderSessionReaperShape["start"] = () =>
      Effect.gen(function* () {
        yield* Effect.forkScoped(
          sweep().pipe(
            Effect.catch((error) =>
              Effect.logWarning("provider.session.reaper.sweep-failed", {
                error,
              }),
            ),
            Effect.catchDefect((defect: unknown) =>
              Effect.logWarning("provider.session.reaper.sweep-defect", {
                defect,
              }),
            ),
            Effect.repeat(Schedule.spaced(Duration.millis(sweepIntervalMs))),
          ),
        );

        yield* Effect.logInfo("provider.session.reaper.started", {
          inactivityThresholdMs,
          sweepIntervalMs,
          stopTimeoutMs,
        });
      });

    return {
      sweep,
      start,
    } satisfies ProviderSessionReaperShape;
  });

export const makeProviderSessionReaperLive = (options?: ProviderSessionReaperLiveOptions) =>
  Layer.effect(ProviderSessionReaper, makeProviderSessionReaper(options));

export const ProviderSessionReaperLive = makeProviderSessionReaperLive();
