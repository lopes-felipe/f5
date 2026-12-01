import { projectProviderSnapshots } from "@t3tools/shared/serverSettings";
import { isDoNotTrackSet } from "@t3tools/shared/doNotTrack";
import { withUpdateRequiredModels } from "../updateRequiredModels.ts";
import {
  BUNDLED_MODEL_MANIFEST,
  classifyModelManifest,
  makeModelManifest,
} from "../ModelManifest.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
/**
 * ProviderRegistryLive — aggregates per-instance snapshot streams into a
 * single materialized list.
 *
 * Historically this Layer composed four per-kind Live Layers
 * (`CodexProviderLive`, `ClaudeProviderLive`, …) that each exposed a
 * `ServerProviderShape`. Those Lives were deleted during the driver /
 * instance refactor — every driver now carries its `snapshot: ServerProviderShape`
 * bundled onto the `ProviderInstance` the registry produces.
 *
 * Each configured instance (including multi-instance setups like
 * `codex_personal` + `codex_work`) contributes one `ProviderSnapshotSource`,
 * keyed by `instanceId`. Instances whose driver is unavailable or whose
 * config failed to decode are merged from `instanceRegistry.listUnavailable`
 * as shadow snapshots so the UI can render their exact unavailable reason.
 *
 * Cache paths on disk are now keyed by `instanceId`. Because
 * `defaultInstanceIdForDriver(kind) === kind` for built-in kinds, existing
 * `<kind>.json` files remain the on-disk location for that driver's default
 * instance. Identity-less legacy cache contents are ignored and replaced by
 * the first live refresh.
 *
 * @module ProviderRegistryLive
 */
import * as NodeOs from "node:os";
import { providerRuntimeCapabilities } from "@t3tools/shared/providerRuntimeCapabilities";
import { runtimeBuildTarget } from "@t3tools/shared/workflowProviders";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderProbeOutcome,
} from "@t3tools/contracts";
import { Cause, Effect, Equal, FileSystem, Layer, Option, Path, PubSub, Ref, Stream } from "effect";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../../config.ts";
import { ProviderInstanceRegistry } from "../Services/ProviderInstanceRegistry.ts";
import { ProviderRegistry, type ProviderRegistryShape } from "../Services/ProviderRegistry.ts";
import {
  isReportedModel,
  orderProviderSnapshots,
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "../providerStatusCache.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import type { ProviderSnapshotSource } from "../builtInProviderCatalog.ts";

const hasModelCapabilities = (model: ServerProvider["models"][number]): boolean =>
  (model.capabilities?.optionDescriptors?.length ?? 0) > 0;

const TRANSIENT_MODEL_RETENTION_MS = 30_000;

function probeOutcome(provider: ServerProvider): ServerProviderProbeOutcome {
  if (provider.probeOutcome) {
    return provider.probeOutcome;
  }
  if (!provider.enabled || provider.status === "disabled") {
    return "disabled";
  }
  if (!provider.installed) {
    return provider.status === "error" ? "missing" : "loading";
  }
  return provider.status === "error" ? "transient_failure" : "success";
}

function probeOutcomeStartedAt(
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
  outcome: ServerProviderProbeOutcome,
): string {
  return probeOutcome(previousProvider) === outcome
    ? (previousProvider.probeOutcomeStartedAt ?? previousProvider.checkedAt)
    : nextProvider.checkedAt;
}

function shouldRetainMissingModels(input: {
  readonly provider: ServerProvider;
  readonly outcome: ServerProviderProbeOutcome;
  readonly outcomeStartedAt: string;
}): boolean {
  if (input.outcome === "loading") {
    return true;
  }
  if (input.outcome !== "transient_failure") {
    return false;
  }
  const checkedAt = Date.parse(input.provider.checkedAt);
  const startedAt = Date.parse(input.outcomeStartedAt);
  return (
    Number.isFinite(checkedAt) &&
    Number.isFinite(startedAt) &&
    checkedAt >= startedAt &&
    checkedAt - startedAt <= TRANSIENT_MODEL_RETENTION_MS
  );
}

const mergeProviderModels = (
  retainMissingModels: boolean,
  previousModels: ReadonlyArray<ServerProvider["models"][number]>,
  nextModels: ReadonlyArray<ServerProvider["models"][number]>,
  catalogAware = false,
): ReadonlyArray<ServerProvider["models"][number]> => {
  // Custom models are authoritative settings data, not probe-discovered inventory.
  const retainablePrevious = previousModels.filter((model) => !model.isCustom);
  if (retainMissingModels && nextModels.length === 0 && retainablePrevious.length > 0) {
    return retainablePrevious;
  }

  const previousBySlug = new Map(previousModels.map((model) => [model.slug, model] as const));
  const mergedModels = nextModels.map((model) => {
    if (catalogAware && model.isCustom) return model;
    const previousModel = previousBySlug.get(model.slug);
    // A probe that could not read the executable's catalog falls back to
    // built-ins; keep the capabilities the executable reported earlier.
    if (
      previousModel &&
      !model.isCustom &&
      isReportedModel(previousModel) &&
      !isReportedModel(model) &&
      retainMissingModels
    ) {
      return { ...model, capabilities: previousModel.capabilities };
    }
    if (
      !previousModel ||
      model.capabilities?.source === "reported" ||
      hasModelCapabilities(model) ||
      (catalogAware && !retainMissingModels && isReportedModel(previousModel)) ||
      !hasModelCapabilities(previousModel)
    ) {
      return model;
    }
    return {
      ...model,
      capabilities: previousModel.capabilities,
    };
  });
  const nextSlugs = new Set(nextModels.map((model) => model.slug));
  return retainMissingModels
    ? [...mergedModels, ...retainablePrevious.filter((model) => !nextSlugs.has(model.slug))]
    : mergedModels;
};

export const mergeProviderSnapshot = (
  previousProvider: ServerProvider | undefined,
  nextProvider: ServerProvider,
): ServerProvider => {
  if (!previousProvider) {
    return nextProvider;
  }
  if (nextProvider.modelCatalog) {
    const catalog = nextProvider.modelCatalog;
    const compatible =
      previousProvider.instanceId === nextProvider.instanceId &&
      previousProvider.driver === nextProvider.driver &&
      previousProvider.version === nextProvider.version &&
      previousProvider.configurationFingerprint === nextProvider.configurationFingerprint &&
      nextProvider.enabled &&
      nextProvider.availability !== "unavailable";
    const prior = compatible ? previousProvider.modelCatalog : undefined;
    const success = catalog.status === "complete" || catalog.status === "menu";
    const lastSuccessAt = success ? catalog.lastSuccessAt : prior?.lastSuccessAt;
    const firstPartialAt = success ? undefined : (prior?.firstPartialAt ?? catalog.firstPartialAt);
    const start = lastSuccessAt ?? firstPartialAt;
    const age = start ? Date.parse(nextProvider.checkedAt) - Date.parse(start) : Infinity;
    const retain = compatible && !success && age >= 0 && age < 24 * 60 * 60 * 1000;
    const incomingBySlug = new Map(nextProvider.models.map((model) => [model.slug, model]));
    const models = mergeProviderModels(
      retain,
      previousProvider.models,
      nextProvider.models,
      true,
    ).map((model) => {
      const previous = previousProvider.models.find((row) => row.slug === model.slug);
      return retain &&
        !model.isCustom &&
        incomingBySlug.get(model.slug)?.capabilities?.source !== "reported" &&
        previous
        ? {
            ...model,
            ...(previous.isUnlisted !== undefined ? { isUnlisted: previous.isUnlisted } : {}),
            capabilities: previous.capabilities,
          }
        : model;
    });
    return {
      ...nextProvider,
      models,
      modelCatalog: {
        status: catalog.status,
        ...(lastSuccessAt ? { lastSuccessAt } : {}),
        ...(firstPartialAt ? { firstPartialAt } : {}),
      },
    };
  }
  const outcome = probeOutcome(nextProvider);
  const outcomeStartedAt = probeOutcomeStartedAt(previousProvider, nextProvider, outcome);
  return {
    ...nextProvider,
    probeOutcome: outcome,
    probeOutcomeStartedAt: outcomeStartedAt,
    models: mergeProviderModels(
      shouldRetainMissingModels({
        provider: nextProvider,
        outcome,
        outcomeStartedAt,
      }),
      previousProvider.models,
      nextProvider.models,
    ),
  };
};

export const haveProvidersChanged = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): boolean => !Equal.equals(previousProviders, nextProviders);

const correlateSnapshotWithSource = (
  source: ProviderSnapshotSource,
  snapshot: ServerProvider,
): Effect.Effect<ServerProvider> => {
  if (snapshot.instanceId !== source.instanceId) {
    return Effect.die(
      new Error(
        `Provider snapshot instance mismatch: source '${source.instanceId}' emitted '${snapshot.instanceId}'.`,
      ),
    );
  }
  if (snapshot.driver !== source.driverKind) {
    return Effect.die(
      new Error(
        `Provider snapshot driver mismatch for instance '${source.instanceId}': source '${source.driverKind}' emitted '${snapshot.driver}'.`,
      ),
    );
  }
  // Every fresh source probe needs an explicit outcome, including catalog-aware drivers
  // whose merge path can retain models independently of the executable health check.
  return Effect.succeed({
    ...snapshot,
    probeOutcome: probeOutcome(snapshot),
    probeOutcomeStartedAt: snapshot.probeOutcomeStartedAt ?? snapshot.checkedAt,
    ...(source.configurationFingerprint
      ? { configurationFingerprint: source.configurationFingerprint }
      : {}),
  });
};

/**
 * Key a snapshot for aggregation and persistence. Snapshot sources
 * must be correlated by instance id before reaching this map; missing
 * identities are defects, not runtime routing fallbacks.
 */
const snapshotInstanceKey = (provider: ServerProvider): ProviderInstanceId => {
  return provider.instanceId;
};

// Project a live `ProviderInstance` into the aggregator's consumption
// shape. Each call re-captures the instance's `snapshot` closures, so
// after `ProviderInstanceRegistry` rebuilds an instance (e.g. because
// its settings changed), a fresh source rides the new PubSub instead
// of a closed one.
const buildSnapshotSource = (instance: ProviderInstance): ProviderSnapshotSource => ({
  instanceId: instance.instanceId,
  driverKind: instance.driverKind,
  ...(instance.configurationFingerprint
    ? { configurationFingerprint: instance.configurationFingerprint }
    : {}),
  getSnapshot: instance.snapshot.getSnapshot,
  refresh: (instance.invalidateAccountStatus ?? Effect.void).pipe(
    Effect.andThen(instance.invalidateModelCatalog ?? Effect.void),
    Effect.andThen(instance.snapshot.refresh),
  ),
  streamChanges: instance.snapshot.streamChanges,
});

export const ProviderRegistryLive = Layer.effect(
  ProviderRegistry,
  Effect.gen(function* () {
    const instanceRegistry = yield* ProviderInstanceRegistry;
    const config = yield* ServerConfig;
    const path = yield* Path.Path;
    const manifest = yield* Effect.acquireRelease(
      Effect.promise(() =>
        makeModelManifest({ cachePath: path.join(config.stateDir, "model-manifest.json") }),
      ),
      (service) => Effect.promise(service.close),
    );
    const settingsService = yield* Effect.serviceOption(ServerSettingsService);
    const globalSnapshots = (snapshots: ReadonlyArray<ServerProvider>) =>
      Option.isSome(settingsService)
        ? settingsService.value.getSettings.pipe(
            Effect.map((settings) => {
              manifest.refreshInBackground(
                !config.quietNetwork &&
                  settings.enableRemoteModelManifest &&
                  !isDoNotTrackSet(process.env),
              );
              return projectProviderSnapshots(
                snapshots.map((provider) =>
                  classifyModelManifest(
                    provider,
                    settings.enableRemoteModelManifest
                      ? manifest.current()
                      : BUNDLED_MODEL_MANIFEST,
                  ),
                ),
                settings,
              );
            }),
            Effect.catch(() =>
              Effect.succeed(snapshots.map((provider) => ({ ...provider, enabled: false }))),
            ),
          )
        : Effect.succeed(
            snapshots.map((provider) => classifyModelManifest(provider, BUNDLED_MODEL_MANIFEST)),
          );
    const fileSystem = yield* FileSystem.FileSystem;
    const providerStatusCacheDir =
      config.providerStatusCacheDir ?? path.join(config.stateDir, "provider-status-cache");

    // Aggregator PubSub — consumers (WS gateway, etc.) subscribe here for
    // coalesced updates across every instance.
    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ReadonlyArray<ServerProvider>>(),
      PubSub.shutdown,
    );

    // Boot-only: seed `providersRef` from the on-disk per-instance cache
    // before the first live sync. This intentionally avoids calling
    // `getSnapshot` here; `syncLiveSources` performs the initial refresh
    // once below.
    const bootInstances = yield* instanceRegistry.listInstances;
    const bootSources = bootInstances.map(buildSnapshotSource);
    // Snapshots rejected only for their configuration fingerprint (same instance and driver).
    // They are never published, but their models are still offered once to `hydrateModelCatalog`:
    // a new defaulted setting changes every fingerprint, and a driver whose catalog cannot be
    // rebuilt by a probe validates the models against its own account and runtime identity.
    const bootHydrationCandidates = new Map<ProviderInstanceId, ServerProvider>();
    const cachedProviders = yield* Effect.forEach(
      bootSources,
      (source) =>
        Effect.gen(function* () {
          // One cache file per configured instance. For the default
          // instance of a built-in kind the path equals `<kind>.json` —
          // identical to the legacy filename. We still require the cache
          // payload to carry matching instance id + driver kind; old
          // identity-less payloads are discarded and the awaited refresh
          // below repopulates the cache.
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: providerStatusCacheDir,
            instanceId: source.instanceId,
          }).pipe(Effect.provideService(Path.Path, path));
          return yield* readProviderStatusCache(filePath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.flatMap((cachedProvider) => {
              if (cachedProvider === undefined) {
                return Effect.void.pipe(Effect.as(undefined as ServerProvider | undefined));
              }
              if (
                cachedProvider.instanceId !== source.instanceId ||
                cachedProvider.driver !== source.driverKind ||
                cachedProvider.configurationFingerprint !== source.configurationFingerprint
              ) {
                if (
                  cachedProvider.instanceId === source.instanceId &&
                  cachedProvider.driver === source.driverKind
                )
                  bootHydrationCandidates.set(source.instanceId, cachedProvider);
                return Effect.logWarning("provider status cache identity mismatch, ignoring", {
                  path: filePath,
                  instanceId: source.instanceId,
                  cachedInstanceId: cachedProvider.instanceId ?? null,
                  driver: source.driverKind,
                  cachedDriver: cachedProvider.driver ?? null,
                  configurationFingerprint: source.configurationFingerprint ?? null,
                  cachedConfigurationFingerprint: cachedProvider.configurationFingerprint ?? null,
                }).pipe(Effect.as(undefined as ServerProvider | undefined));
              }
              return Effect.succeed(cachedProvider);
            }),
          );
        }),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((providers) =>
        orderProviderSnapshots(
          providers.filter((provider): provider is ServerProvider => provider !== undefined),
        ),
      ),
    );
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(cachedProviders);
    // Publish through the same channel as probes. Register for the layer's
    // lifetime so accepting a fetch never depends on a consumer pulling a stream.
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        manifest.subscribe(() => {
          PubSub.publishUnsafe(changesPubSub, Ref.getUnsafe(providersRef));
        }),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );

    // Live-source registry — the dynamic counterpart to the boot-time
    // `bootSources`. Keyed by `instanceId`; the stored `ProviderInstance`
    // reference is used for identity equality so "no-op" reconciles
    // (settings unchanged) skip re-subscribing + re-probing.
    const liveSubsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ProviderInstance>>(
      new Map(),
    );
    // Serialize `syncLiveSources` so a rapid burst of reconciles doesn't
    // interleave two passes clobbering each other's fiber bookkeeping.
    const syncSemaphore = yield* Semaphore.make(1);

    const getLiveInstances: Effect.Effect<ReadonlyArray<ProviderInstance>> = Ref.get(
      liveSubsRef,
    ).pipe(Effect.map((map) => Array.from(map.values())));

    const persistProvider = (provider: ServerProvider) =>
      Effect.gen(function* () {
        // Persist every instance — the file name is the instance id, so
        // multi-instance setups (e.g. `codex_personal`, `codex_work`) each
        // get their own cache. We resolve the path fresh so snapshots
        // produced by newly-added instances post-boot still land on disk
        // without the aggregator holding a stale `cachePathByInstance`
        // entry.
        const key = snapshotInstanceKey(provider);
        const filePath = yield* resolveProviderStatusCachePath({
          cacheDir: providerStatusCacheDir,
          instanceId: key,
        }).pipe(Effect.provideService(Path.Path, path));
        yield* writeProviderStatusCache({ filePath, provider }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.tapError(Effect.logError),
          Effect.ignore,
        );
      });

    const catalogUpdateLock = yield* Semaphore.make(1);
    const upsertProvidersUnlocked = Effect.fn("upsertProviders")(function* (
      nextProviders: ReadonlyArray<ServerProvider>,
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
        readonly replace?: boolean;
      },
    ) {
      const [previousProviders, providers, providersToPersist] = yield* Ref.modify(
        providersRef,
        (previousProviders) => {
          const mergedProviders = new Map(
            previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
          );

          const updatedKeys = new Set<ProviderInstanceId>();
          for (const rawProvider of nextProviders) {
            const provider = {
              ...rawProvider,
              runtimeCapabilities: providerRuntimeCapabilities(
                rawProvider.driver,
                rawProvider.version,
                rawProvider.harnessVariant,
                runtimeBuildTarget(),
                NodeOs.release(),
              ),
            };
            const key = snapshotInstanceKey(provider);
            updatedKeys.add(key);
            mergedProviders.set(
              key,
              withUpdateRequiredModels(
                options?.replace === true
                  ? provider
                  : mergeProviderSnapshot(mergedProviders.get(key), provider),
              ),
            );
          }

          const providers = orderProviderSnapshots([...mergedProviders.values()]);
          const providersToPersist = providers.filter((provider) =>
            updatedKeys.has(snapshotInstanceKey(provider)),
          );
          return [[previousProviders, providers, providersToPersist] as const, providers];
        },
      );

      for (const provider of providersToPersist) {
        const instance = yield* instanceRegistry.getInstance(provider.instanceId);
        if (instance?.updateModelCatalog) yield* instance.updateModelCatalog(provider.models);
      }
      if (haveProvidersChanged(previousProviders, providers)) {
        if (options?.persist !== false) {
          yield* Effect.forEach(providersToPersist, persistProvider, {
            concurrency: "unbounded",
            discard: true,
          });
        }
        if (options?.publish !== false) {
          // Instance removal can commit while cache persistence is suspended.
          yield* PubSub.publish(changesPubSub, yield* Ref.get(providersRef));
        }
      }

      return providers;
    });

    const upsertProviders = (...args: Parameters<typeof upsertProvidersUnlocked>) =>
      upsertProvidersUnlocked(...args).pipe(catalogUpdateLock.withPermits(1));

    const syncProvider = Effect.fn("syncProvider")(function* (
      provider: ServerProvider,
      options?: {
        readonly publish?: boolean;
      },
    ) {
      return yield* upsertProviders([provider], options);
    });

    const refreshOneSource = Effect.fn("refreshOneSource")(function* (instance: ProviderInstance) {
      const providerSource = buildSnapshotSource(instance);
      const probe = yield* providerSource.refresh.pipe(
        Effect.andThen(providerSource.getSnapshot),
        Effect.exit,
      );
      return yield* Effect.gen(function* () {
        // Check after acquiring the publication lock: a rebuild may have retired
        // this instance while its probe or a preceding publication was running.
        if ((yield* instanceRegistry.getInstance(instance.instanceId)) !== instance) {
          return yield* Ref.get(providersRef);
        }
        const nextProvider = yield* probe;
        return yield* correlateSnapshotWithSource(providerSource, nextProvider).pipe(
          Effect.flatMap((provider) => upsertProvidersUnlocked([provider])),
        );
      }).pipe(catalogUpdateLock.withPermits(1));
    });

    const refreshAll = Effect.fn("refreshAll")(function* () {
      const instances = yield* getLiveInstances;
      return yield* Effect.forEach(instances, (instance) => refreshOneSource(instance), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.andThen(Ref.get(providersRef)));
    });

    const refresh = Effect.fn("refresh")(function* (provider?: ProviderDriverKind) {
      if (provider === undefined) {
        return yield* refreshAll();
      }
      // Kind-scoped refreshes target the default instance for that driver.
      const defaultInstanceId = defaultInstanceIdForDriver(provider);
      const instances = yield* getLiveInstances;
      const instance = instances.find((candidate) => candidate.instanceId === defaultInstanceId);
      if (!instance) {
        return yield* Ref.get(providersRef);
      }
      return yield* refreshOneSource(instance);
    });

    const refreshInstance = Effect.fn("refreshInstance")(function* (
      instanceId: ProviderInstanceId,
    ) {
      const instances = yield* getLiveInstances;
      const instance = instances.find((candidate) => candidate.instanceId === instanceId);
      if (!instance) {
        return yield* Ref.get(providersRef);
      }
      return yield* refreshOneSource(instance);
    });

    /**
     * Diff the aggregator's live-source set against the current
     * `ProviderInstanceRegistry` and:
     *   - subscribe to each newly-added or rebuilt instance's
     *     `streamChanges` (so periodic + enrichment refreshes land in
     *     `providersRef`);
     *   - force-refresh each newly-added/rebuilt instance and feed the
     *     result directly into `providersRef`, bypassing the PubSub
     *     attachment race that otherwise drops the initial probe;
     *   - prune `providersRef` of instances that no longer exist.
     *
     * Initial refreshes are awaited in parallel rather than forked, so
     * callers (layer build; `streamChanges` watcher) see fully-probed
     * state on return. This matters for layer build in particular:
     * consumers reading `getProviders` immediately after layer build
     * expect the probe to have already landed.
     *
     * Per-instance subscription fibers are not tracked explicitly. When
     * a rebuilt instance's old child scope closes, its PubSub shuts
     * down and our `Stream.runForEach` fiber exits naturally.
     */
    const syncLiveSources = syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* instanceRegistry.listInstances;
        const unavailableProviders = yield* instanceRegistry.listUnavailable;
        const nextByInstance = new Map<ProviderInstanceId, ProviderInstance>(
          instances.map((instance) => [instance.instanceId, instance] as const),
        );
        const knownInstanceIds = new Set<ProviderInstanceId>(nextByInstance.keys());
        for (const provider of unavailableProviders) {
          knownInstanceIds.add(snapshotInstanceKey(provider));
        }
        const previousSubs = yield* Ref.get(liveSubsRef);

        // Carry over subscriptions for instances whose identity is
        // unchanged (reconcile treated them as no-op). Instances that
        // disappeared, or were rebuilt with a different reference,
        // fall through to the "newly-added" branch below.
        const carriedOver = new Map<ProviderInstanceId, ProviderInstance>();
        for (const [instanceId, previousInstance] of previousSubs) {
          const nextInstance = nextByInstance.get(instanceId);
          if (nextInstance !== undefined && nextInstance === previousInstance) {
            carriedOver.set(instanceId, previousInstance);
          }
        }

        // Collect new/rebuilt instances in `nextByInstance` insertion
        // order (which preserves settings-author order).
        const newlyAdded: Array<readonly [ProviderInstanceId, ProviderInstance]> = [];
        for (const [instanceId, instance] of nextByInstance) {
          if (carriedOver.has(instanceId)) {
            continue;
          }
          newlyAdded.push([instanceId, instance] as const);
        }

        // Before a new or rebuilt instance's first probe is published, offer it the models of
        // its current snapshot (the identity-checked cache at boot), so a driver that cannot
        // rebuild its catalog from a probe restores it instead of losing it.
        const knownProviders = yield* Ref.get(providersRef);
        for (const [instanceId, instance] of newlyAdded) {
          // Same driver only: an ID reused for another driver must not inherit its models.
          // A boot candidate is offered once, to the first build of its instance.
          const candidate = bootHydrationCandidates.get(instanceId);
          bootHydrationCandidates.delete(instanceId);
          const known =
            knownProviders.find(
              (provider) =>
                snapshotInstanceKey(provider) === instanceId &&
                provider.driver === instance.driverKind,
            ) ?? (candidate?.driver === instance.driverKind ? candidate : undefined);
          if (known && instance.hydrateModelCatalog)
            yield* instance.hydrateModelCatalog(known.models);
        }

        // Fork long-lived subscriptions to each new/rebuilt instance's
        // change stream BEFORE kicking off refreshes — if the driver's
        // own initial probe (line 140 in `makeManagedServerProvider`)
        // wins the refreshSemaphore race, its PubSub publish must land
        // in an active subscriber or the result is dropped.
        for (const [, instance] of newlyAdded) {
          const source = buildSnapshotSource(instance);
          yield* Stream.runForEach(source.streamChanges, (provider) =>
            correlateSnapshotWithSource(source, provider).pipe(Effect.flatMap(syncProvider)),
          ).pipe(Effect.forkScoped);
        }

        // Force-refresh every new/rebuilt instance in parallel and wait
        // for them all to complete. The refresh's result is piped
        // directly into `syncProvider`, so `providersRef` is populated
        // deterministically by the time this block returns — regardless
        // of PubSub subscription timing. Failures are logged and
        // swallowed so one bad driver can't wedge the whole registry.
        yield* Effect.forEach(
          newlyAdded,
          ([, instance]) => refreshOneSource(instance).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        yield* upsertProviders(unavailableProviders, {
          persist: false,
          replace: true,
        });

        const nextSubs = new Map(carriedOver);
        for (const [instanceId, instance] of newlyAdded) {
          nextSubs.set(instanceId, instance);
        }
        yield* Ref.set(liveSubsRef, nextSubs);

        // Drop aggregator state for instances that have disappeared —
        // otherwise the UI would keep rendering ghosts.
        const [previousProviders, providers] = yield* Ref.modify(
          providersRef,
          (previousProviders) => {
            const providers = orderProviderSnapshots(
              previousProviders.filter((provider) =>
                knownInstanceIds.has(snapshotInstanceKey(provider)),
              ),
            );
            return [[previousProviders, providers] as const, providers];
          },
        );
        if (haveProvidersChanged(previousProviders, providers)) {
          yield* PubSub.publish(changesPubSub, providers);
        }
      }),
    );
    const syncLiveSourcesAndContinue = syncLiveSources.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logError(
          "provider registry instance sync failed; keeping subscription alive",
          {
            cause: Cause.pretty(cause),
          },
        );
      }),
    );

    // Subscribe to registry mutations BEFORE running the initial sync.
    // `subscribeChanges` acquires the dequeue synchronously in this
    // fibre; the subscription is active the instant this `yield*`
    // returns. Forking the consumer loop later cannot lose a publish
    // because no publish can reach a not-yet-subscribed dequeue.
    //
    // (Contrast with the pre-fix code that did
    // `Stream.runForEach(instanceRegistry.streamChanges, …).pipe(Effect.forkScoped)`.
    // `Stream.fromPubSub` defers `PubSub.subscribe` to stream start,
    // and `forkScoped` only schedules the fibre — so a reconcile that
    // published between "fibre scheduled" and "fibre starts running"
    // was dropped, which made any settings change that replaced an
    // instance never propagate to the aggregator's `providersRef`.)
    // Subscribe to registry mutations BEFORE running the initial sync.
    // `subscribeChanges` acquires the `PubSub.Subscription` synchronously
    // in this fibre; the subscription is registered with the PubSub the
    // instant this `yield*` returns, so any subsequent publish is
    // buffered in the subscription regardless of when the consumer
    // fibre below actually starts running.
    //
    // (Contrast with the pre-fix code that did
    // `Stream.runForEach(instanceRegistry.streamChanges, …).pipe(Effect.forkScoped)`.
    // `instanceRegistry.streamChanges` is `Stream.fromPubSub(changes)`,
    // which defers `PubSub.subscribe` to stream start. `forkScoped` only
    // schedules the consumer fibre — so a reconcile that published
    // between "fibre scheduled" and "fibre starts running + subscribes"
    // was dropped, which made any settings change that replaced an
    // instance never propagate to the aggregator's `providersRef`.)
    const instanceChanges = yield* instanceRegistry.subscribeChanges;
    // Initial sync: subscribe + kick off refreshes for every instance
    // present at boot. Run synchronously so consumers pulling immediately
    // after the layer build see the correct aggregator state.
    yield* syncLiveSources;
    // React to registry mutations — instance added / removed / rebuilt.
    // `Stream.fromSubscription` builds a stream over the pre-acquired
    // subscription rather than subscribing on stream start, which is
    // what closes the race.
    yield* Stream.runForEach(
      Stream.fromSubscription(instanceChanges),
      () => syncLiveSourcesAndContinue,
    ).pipe(Effect.forkScoped);

    const recoverRefreshFailure = Effect.fn("recoverRefreshFailure")(function* (
      cause: Cause.Cause<unknown>,
    ) {
      if (Cause.hasInterruptsOnly(cause)) {
        return yield* Effect.interrupt;
      }
      yield* Effect.logError("provider registry refresh failed; preserving cached providers", {
        cause: Cause.pretty(cause),
      });
      return yield* Ref.get(providersRef);
    });

    return {
      getProviders: Ref.get(providersRef).pipe(Effect.flatMap(globalSnapshots)),
      refresh: (provider?: ProviderDriverKind) =>
        refresh(provider).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(globalSnapshots),
        ),
      refreshInstance: (instanceId: ProviderInstanceId) =>
        refreshInstance(instanceId).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(globalSnapshots),
        ),
      get streamChanges() {
        const changes = Stream.fromPubSub(changesPubSub);
        return (
          Option.isSome(settingsService)
            ? Stream.merge(
                changes,
                settingsService.value.streamChanges.pipe(
                  Stream.mapEffect(() => Ref.get(providersRef)),
                ),
              )
            : changes
        ).pipe(Stream.mapEffect(globalSnapshots));
      },
    } satisfies ProviderRegistryShape;
  }),
);
