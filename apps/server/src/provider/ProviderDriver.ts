/**
 * ProviderDriver / ProviderInstance — driver SPI as plain values.
 *
 * `ProviderDriver` is a record, not a Context.Service. The thing it produces
 * (`ProviderInstance`) is also a record — three core captured closures and an optional account usage capability
 * (`snapshot`, `adapter`, `textGeneration`), an id, and a driver kind. There
 * are intentionally no per-driver Context tags because tags are
 * singleton-per-runtime and we need many instances of the same driver.
 *
 * The only Effect service involved is `ProviderInstanceRegistry`, which
 * owns the live `Map<InstanceId, ProviderInstance>` and is itself a
 * singleton.
 *
 * Driver factories are functions of `(typed config, env)` where:
 *   - `typed config` is decoded once by the registry via `configSchema`,
 *     so drivers never deal with raw `unknown`.
 *   - `env` flows through Effect's R channel. Each driver declares the
 *     subset of infrastructure services it needs (FileSystem,
 *     ChildProcessSpawner, …) on its `create` return type; the registry
 *     layer's R is the union of those, and the runtime layer satisfies it.
 *
 * @module provider/ProviderDriver
 */
import type {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
  ServerProviderModel,
} from "@t3tools/contracts";
import type { Effect, Schema, Scope } from "effect";

import type { AccountUsageCapability } from "../usage/accountUsage.ts";
import type { TextGenerationShape } from "../git/Services/TextGeneration.ts";
import type { ProviderInstallTarget } from "./providerInstallChannel.ts";
import type { ProviderAdapterError, ProviderDriverError } from "./Errors.ts";
import type { ProviderAdapterShape } from "./Services/ProviderAdapter.ts";
import type { ServerProviderShape } from "./Services/ServerProvider.ts";

/**
 * Static metadata advertised by a driver. Used for default presentation
 * and (later) settings UI. Doesn't need to be Effect-typed because nothing
 * about it is dynamic — drivers are registered at startup.
 */
export interface ProviderDriverMetadata {
  /** Human-readable name for the driver itself (e.g. "Codex"). */
  readonly displayName: string;
  /**
   * Whether the driver may be instantiated more than once concurrently.
   * Defaults to `true`. Set to `false` for drivers that wrap a global
   * resource (e.g. a single desktop app socket) — the registry then
   * rejects multi-instance configurations with a clear error.
   */
  readonly supportsMultipleInstances?: boolean;
}

/**
 * One materialized provider instance. Held by the registry, looked up by
 * `instanceId`, torn down by closing the scope it was created in.
 *
 * The three core "shape" fields are captured closures owned by this instance —
 * stopping one instance cannot affect another, and starting a second
 * instance of the same driver does not reach into the first instance's
 * state.
 */
export interface ProviderInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly continuationIdentity: ProviderContinuationIdentity;
  /** Opaque server-side identity for executable, argv, and environment defaults. */
  readonly launchIdentity?: string;
  readonly resolveInstallTarget?: () => Promise<ProviderInstallTarget | null>;
  /** Stable identity for the complete decoded provider-instance configuration. */
  readonly configurationFingerprint?: string;
  readonly displayName: string | undefined;
  readonly accentColor?: string | undefined;
  readonly enabled: boolean;
  readonly snapshot: ServerProviderShape;
  readonly adapter: ProviderAdapterShape<ProviderAdapterError>;
  readonly textGeneration: TextGenerationShape;
  /** Fourth, optional capability, consumed only by account usage; owned by this instance scope. */
  readonly resetCreditIdentity?: string;
  readonly consumeResetCredit?: (
    idempotencyKey: string,
    /** Claude only: the limit-reset grant to claim. Codex ignores it. */
    grantId?: string,
  ) => Effect.Effect<
    import("@t3tools/contracts").UsageConsumeResetCreditResult,
    ProviderDriverError
  >;
  readonly accountUsage?: AccountUsageCapability;
  /** Native history not already represented by this instance's F5 usage facts. */
  readonly usageHistory?: import("../usage/nativeHistory.ts").NativeHistoryCapability;
  /** Claude only: on-demand local usage scan, sharing the account-probe permits. */
  readonly analyzeClaudeUsage?: (
    permits: import("effect/Semaphore").Semaphore,
  ) => Effect.Effect<
    import("@t3tools/contracts").ClaudeUsageAnalysis,
    import("../usage/accountUsageErrors.ts").AccountUsageReadError
  >;
  readonly invalidateAccountStatus?: Effect.Effect<void>;
  readonly invalidateModelCatalog?: Effect.Effect<void>;
  /**
   * Explicit user refresh only (Settings → Providers → Refresh, which sends `discoverModels`):
   * run an expensive catalog discovery on the next status check. Never called by startup,
   * periodic refreshes, health banners or session restarts.
   */
  readonly requestModelDiscovery?: Effect.Effect<void>;
  readonly updateModelCatalog?: (models: ReadonlyArray<ServerProviderModel>) => Effect.Effect<void>;
  /**
   * Boot only: the models from this instance's cached status snapshot, offered before the first
   * live probe is published, so a restart can restore a catalog the live probe cannot rebuild.
   * At boot the snapshot may come from a cache rejected only for its configuration fingerprint
   * (same instance and driver), so the driver must check the models still belong to its current
   * account and runtime itself.
   */
  readonly hydrateModelCatalog?: (
    models: ReadonlyArray<ServerProviderModel>,
  ) => Effect.Effect<void>;
  /**
   * Read-only hooks/plugins/connectors/agents inventory for this instance.
   * `projectRoot` is resolved by the server from a project id, never taken
   * from the browser. Instance-private entries come from this instance's own
   * home/config dir only.
   */
  readonly inventory?: (input: {
    readonly projectRoot?: string | undefined;
  }) => Effect.Effect<ProviderInstanceInventoryEntries, ProviderDriverError>;
  /**
   * Approve the named hooks through the provider's own API, each only while
   * the inventory token it carries still matches its current contents. Keys
   * that are unknown, managed or already trusted are skipped.
   */
  readonly trustHooks?: (input: {
    readonly projectRoot?: string | undefined;
    readonly hooks: ReadonlyArray<{ readonly key: string; readonly token: string }>;
  }) => Effect.Effect<
    import("@t3tools/contracts").ServerTrustProviderHooksResult,
    ProviderDriverError
  >;
  readonly saveFeedback?: () => Effect.Effect<{ path: string }, ProviderDriverError>;
  readonly codexConfiguration?: (
    action: import("@t3tools/contracts").CodexConfigurationAction,
  ) => Effect.Effect<import("@t3tools/contracts").CodexConfigurationResult, ProviderDriverError>;
  /**
   * Remove a native session's local transcript from this instance's own
   * store (never the server-global home). Best-effort; callers log failures.
   */
  readonly deleteNativeSession?: (
    sessionId: string,
  ) => Effect.Effect<{ readonly removed: ReadonlyArray<string> }, ProviderDriverError>;
}

/** Inventory body; the registry stamps instance id, driver and timestamps. */
export type ProviderInstanceInventoryEntries = Pick<
  import("@t3tools/contracts").ProviderInstanceInventory,
  | "hooks"
  | "plugins"
  | "connectors"
  | "agents"
  | "warnings"
  | "accountWorkspaces"
  | "feedbackSupported"
  | "account"
>;

export interface ProviderContinuationIdentity {
  readonly driverKind: ProviderDriverKind;
  readonly continuationKey: string;
}

export function defaultProviderContinuationIdentity(input: {
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
}): ProviderContinuationIdentity {
  return {
    driverKind: input.driverKind,
    continuationKey: `${input.driverKind}:instance:${input.instanceId}`,
  };
}

/**
 * Inputs the registry passes to a driver's `create` function.
 *
 * `config` is the typed payload — already decoded by the registry through
 * `driver.configSchema`. Drivers never decode their own raw envelope.
 */
export interface ProviderDriverCreateInput<Config> {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string | undefined;
  readonly accentColor?: string | undefined;
  readonly environment: ProviderInstanceEnvironment;
  readonly enabled: boolean;
  readonly config: Config;
}

/**
 * Driver SPI — registered as a plain value, not a Layer.
 *
 * `Config` is whatever the driver decoded from
 * `ProviderInstanceConfig.config`. `R` is the union of infrastructure
 * services the driver depends on; the registry layer aggregates `R` across
 * all registered drivers and the runtime supplies them.
 *
 * `create` is responsible for *all* per-instance state — process handles,
 * pubsub topics, refs, file watchers — and must release them when its
 * scope closes. Two calls to `create` with different `instanceId` /
 * `config` MUST yield instances with no shared mutable state.
 */
export interface ProviderDriver<Config, R = never> {
  readonly driverKind: ProviderDriverKind;
  readonly metadata: ProviderDriverMetadata;
  /**
   * Decoder for the opaque `ProviderInstanceConfig.config` envelope. The
   * registry runs this exactly once per (re)load of an instance; a decode
   * failure is surfaced as `ProviderDriverError` and downgraded to an
   * unavailable shadow snapshot.
   *
   * The `Encoded` parameter is intentionally left as `unknown` (not
   * `Config`) so schemas with `withDecodingDefault` / transformations — where
   * the encoded shape differs from the decoded shape — satisfy the SPI
   * without casts. The registry only ever decodes `unknown` envelopes here,
   * so the precise encoded type is irrelevant at this boundary.
   *
   * Using `Codec` rather than `Schema` pins `DecodingServices = never` — if
   * we used `Schema<Config>`, the erased `any` in `AnyProviderDriver` would
   * widen `DecodingServices` to `unknown` and poison the R channel of every
   * caller of `decodeUnknownEffect`.
   */
  readonly configSchema: Schema.Codec<Config, unknown>;
  /**
   * Default config payload used when the legacy
   * `ServerSettings.providers.<kind>` entry is empty or when the driver
   * is auto-bootstrapped without user configuration. Returning a typed
   * default keeps the migration path simple — no special-casing needed
   * to construct a "blank" instance.
   */
  readonly defaultConfig: () => Config;
  /**
   * Materialize one instance. The returned effect runs in a scope owned
   * by the registry; closing that scope releases every resource the
   * driver opened. Failures become unavailable shadow snapshots — the
   * driver MUST NOT throw defects.
   */
  readonly create: (
    input: ProviderDriverCreateInput<Config>,
  ) => Effect.Effect<ProviderInstance, ProviderDriverError, R | Scope.Scope>;
}

/**
 * Heterogeneous-array convenience: the registry stores drivers as
 * `ReadonlyArray<AnyProviderDriver<R>>` where `R` is the union of all
 * registered drivers' env requirements.
 */
// `any` here intentionally erases the per-driver Config; the registry
// already decoded it before invoking `create`, so downstream code never
// needs the original `Config` type. Using `unknown` instead would force
// `create` callers into casts since `unknown` is not assignable to a
// concrete `Config` from inside the driver body.
export type AnyProviderDriver<R = never> = ProviderDriver<any, R>;
