import {
  EnvironmentId,
  FilesystemPath,
  ForwardCompatibleArray,
  NonNegativeInt,
} from "./baseSchemas";
import { Schema } from "effect";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas";
import {
  ForwardCompatibleKeybindingsConfig,
  KeybindingRule,
  ResolvedKeybindingsConfig,
} from "./keybindings";
import { EditorId } from "./editor";
import { ModelCapabilities } from "./model";
import { ProviderKind, ProviderStartOptions, RuntimeMode } from "./orchestration";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance";
import { ServerSettings } from "./settings";

const KeybindingsMalformedConfigIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.malformed-config"),
  message: TrimmedNonEmptyString,
});

const KeybindingsInvalidEntryIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.invalid-entry"),
  message: TrimmedNonEmptyString,
  index: Schema.Number,
});

export const ServerConfigIssue = Schema.Union([
  KeybindingsMalformedConfigIssue,
  KeybindingsInvalidEntryIssue,
]);
export type ServerConfigIssue = typeof ServerConfigIssue.Type;

// Issue kinds grow over time; older clients must not fail the whole config
// decode over a kind they cannot render.
const ServerConfigIssues = ForwardCompatibleArray(ServerConfigIssue);
const ServerProviderLatestVersionString = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

export const ServerProviderStatusState = Schema.Literals(["ready", "warning", "error"]);
export type ServerProviderStatusState = typeof ServerProviderStatusState.Type;

export const ServerProviderAuthStatus = Schema.Literals([
  "authenticated",
  "unauthenticated",
  "unknown",
]);
export type ServerProviderAuthStatus = typeof ServerProviderAuthStatus.Type;

export const ServerProviderStatus = Schema.Struct({
  provider: ProviderKind,
  status: ServerProviderStatusState,
  available: Schema.Boolean,
  authStatus: ServerProviderAuthStatus,
  checkedAt: IsoDateTime,
  version: Schema.optional(TrimmedNonEmptyString),
  message: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderStatus = typeof ServerProviderStatus.Type;

export const ServerProviderState = Schema.Literals(["ready", "warning", "error", "disabled"]);
export type ServerProviderState = typeof ServerProviderState.Type;

export const ServerProviderProbeOutcome = Schema.Literals([
  "loading",
  "success",
  "transient_failure",
  "disabled",
  "missing",
]);
export type ServerProviderProbeOutcome = typeof ServerProviderProbeOutcome.Type;

export const ServerProviderAuth = Schema.Struct({
  status: ServerProviderAuthStatus,
  type: Schema.optional(TrimmedNonEmptyString),
  label: Schema.optional(TrimmedNonEmptyString),
  email: Schema.optional(TrimmedNonEmptyString),
  workspaceName: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderAuth = typeof ServerProviderAuth.Type;

export const ServerProviderModel = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  shortName: Schema.optional(TrimmedNonEmptyString),
  subProvider: Schema.optional(TrimmedNonEmptyString),
  isCustom: Schema.Boolean,
  isUnlisted: Schema.optional(Schema.Boolean),
  isLegacy: Schema.optional(Schema.Boolean),
  capabilities: Schema.NullOr(ModelCapabilities),
});
export type ServerProviderModel = typeof ServerProviderModel.Type;

export const ServerProviderSlashCommandInput = Schema.Struct({
  hint: TrimmedNonEmptyString,
});
export type ServerProviderSlashCommandInput = typeof ServerProviderSlashCommandInput.Type;

export const ServerProviderSlashCommand = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  input: Schema.optional(ServerProviderSlashCommandInput),
});
export type ServerProviderSlashCommand = typeof ServerProviderSlashCommand.Type;

export const ServerProviderSkill = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  path: FilesystemPath,
  scope: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.Boolean,
  displayName: Schema.optional(TrimmedNonEmptyString),
  shortDescription: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderSkill = typeof ServerProviderSkill.Type;

export const ServerProviderAvailability = Schema.Literals(["available", "unavailable"]);
export type ServerProviderAvailability = typeof ServerProviderAvailability.Type;

export const ServerProviderContinuation = Schema.Struct({
  groupKey: TrimmedNonEmptyString,
});
export type ServerProviderContinuation = typeof ServerProviderContinuation.Type;

export const ServerProviderVersionAdvisoryStatus = Schema.Literals([
  "unknown",
  "current",
  "behind_latest",
  "bundled",
  "check_failed",
  "manual",
]);
export type ServerProviderVersionAdvisoryStatus = typeof ServerProviderVersionAdvisoryStatus.Type;

export const ServerProviderUpdateCommand = Schema.Struct({
  executable: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(() => [])),
  channel: Schema.Literals(["npm", "homebrew", "mise", "self-update"]),
  shell: Schema.optional(Schema.Literals(["posix", "powershell"])),
  pathPrepend: Schema.optional(FilesystemPath),
  cwd: Schema.optional(FilesystemPath),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type ServerProviderUpdateCommand = typeof ServerProviderUpdateCommand.Type;

export const ServerProviderVersionAdvisory = Schema.Struct({
  installChannel: Schema.optional(
    Schema.Literals(["bundled", "npm", "homebrew", "mise", "self-update", "unmanaged", "remote"]),
  ),
  executablePath: Schema.optional(Schema.String),
  installKey: Schema.optional(Schema.String),
  canRunUpdate: Schema.optional(Schema.Boolean),
  updateAvailable: Schema.optional(Schema.Boolean),
  blockedReason: Schema.optional(
    Schema.Literals([
      "windows",
      "isolated_profile",
      "unsupported_source",
      "custom_registry",
      "registry_unverified",
      "permissions",
      "remote",
    ]),
  ),
  sharedWith: Schema.optional(Schema.Array(ProviderInstanceId)),
  activeUpdate: Schema.optional(
    Schema.NullOr(Schema.Struct({ startedAt: IsoDateTime, targetVersion: Schema.String })),
  ),
  retryAt: Schema.optional(IsoDateTime),
  failedAt: Schema.optional(IsoDateTime),
  status: ServerProviderVersionAdvisoryStatus,
  currentVersion: Schema.NullOr(TrimmedNonEmptyString),
  latestVersion: Schema.NullOr(ServerProviderLatestVersionString),
  updateCommand: Schema.NullOr(ServerProviderUpdateCommand),
  checkedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
});
export type ServerProviderVersionAdvisory = typeof ServerProviderVersionAdvisory.Type;

export const ProviderRuntimeCapabilities = Schema.Struct({
  nativeReview: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  nativeCompaction: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  nativeFork: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  nativeGoals: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  nativeAttachments: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  childTaskInspection: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  childTaskStop: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  fileCheckpointing: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  turnSteering: Schema.Boolean,
  conversationRollback: Schema.Boolean,
  rollbackAffectsFiles: Schema.Boolean,
  rollbackReadback: Schema.Boolean,
  asyncQuestions: Schema.Boolean,
  maxImagesPerTurn: Schema.Int,
  // Release 2 facts. Older snapshots and caches decode them as unsupported.
  /** The executable reports per-model capabilities that override built-in metadata. */
  reportedModels: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** Live sessions publish their native command catalog (replacement snapshots). */
  sessionCommandCatalog: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** The instance can list its hooks, plugins, connectors and agent definitions. */
  instanceInventory: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** Deleting an F5 thread also removes the native transcript from the instance store. */
  nativeSessionCleanup: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** The runtime can be confined to read-only tools for workflow review turns. */
  readOnlyWorkflowTurns: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
});
export type ProviderRuntimeCapabilities = typeof ProviderRuntimeCapabilities.Type;

export const ServerProvider = Schema.Struct({
  runtimeCapabilities: Schema.optional(ProviderRuntimeCapabilities),
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  /**
   * Harness of a driver with more than one (Cursor `acp` or `sdk`). Absent
   * means the driver's legacy harness, which for Cursor is ACP.
   */
  harnessVariant: Schema.optional(Schema.Literals(["acp", "sdk"])),
  /** Version of the harness runtime when it differs from the CLI `version`. */
  harnessVersion: Schema.optional(TrimmedNonEmptyString),
  displayName: Schema.optional(TrimmedNonEmptyString),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  badgeLabel: Schema.optional(TrimmedNonEmptyString),
  continuation: Schema.optional(ServerProviderContinuation),
  showInteractionModeToggle: Schema.optional(Schema.Boolean),
  /**
   * Runtime modes this instance supports, when it narrows or widens the per-driver default
   * (for example native Auto, offered only once a session advertised it). Enforced server-side.
   */
  availableRuntimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  version: Schema.NullOr(TrimmedNonEmptyString),
  status: ServerProviderState,
  auth: ServerProviderAuth,
  checkedAt: IsoDateTime,
  probeOutcome: Schema.optional(ServerProviderProbeOutcome),
  probeOutcomeStartedAt: Schema.optional(IsoDateTime),
  configurationFingerprint: Schema.optional(TrimmedNonEmptyString),
  message: Schema.optional(TrimmedNonEmptyString),
  availability: Schema.optional(ServerProviderAvailability),
  unavailableReason: Schema.optional(TrimmedNonEmptyString),
  versionAdvisory: Schema.optional(ServerProviderVersionAdvisory),
  modelCatalog: Schema.optional(
    Schema.Struct({
      status: Schema.Literals(["complete", "menu", "partial", "failed"]),
      lastSuccessAt: Schema.optional(IsoDateTime),
      firstPartialAt: Schema.optional(IsoDateTime),
    }),
  ),
  /**
   * Provider health lines shown on the instance card (runtime source, catalog freshness,
   * redacted failure classes). Values never carry credentials or raw error text.
   */
  healthDetails: Schema.optional(
    Schema.Array(
      Schema.Struct({
        label: TrimmedNonEmptyString,
        value: TrimmedNonEmptyString,
        /** When the value was observed, shown in the viewer's local time. */
        at: Schema.optional(IsoDateTime),
      }),
    ),
  ),
  models: Schema.Array(ServerProviderModel),
  updateRequiredModels: Schema.optional(
    Schema.Array(
      Schema.Struct({
        slug: TrimmedNonEmptyString,
        name: TrimmedNonEmptyString,
        minVersion: TrimmedNonEmptyString,
      }),
    ),
  ),
  slashCommands: Schema.Array(ServerProviderSlashCommand).pipe(
    Schema.withDecodingDefault(() => []),
  ),
  skills: Schema.Array(ServerProviderSkill).pipe(Schema.withDecodingDefault(() => [])),
});
export type ServerProvider = typeof ServerProvider.Type;

/**
 * Whether `providerAccount.*` sign-in, sign-out and status work for this instance: the CLI
 * logins of Codex, Claude and Cursor's ACP harness, and Antigravity. Every other driver keeps
 * its credentials in its own settings and has no account commands.
 */
export function providerSupportsAccountActions(
  provider: Pick<ServerProvider, "driver" | "harnessVariant">,
): boolean {
  switch (provider.driver) {
    case "codex":
    case "claudeAgent":
    case "antigravity":
      return true;
    case "cursor":
      return provider.harnessVariant !== "sdk";
    default:
      return false;
  }
}

export const ServerProviders = Schema.Array(ServerProvider);
export type ServerProviders = typeof ServerProviders.Type;

export const isProviderAvailable = (snapshot: ServerProvider): boolean =>
  snapshot.availability !== "unavailable";

export const ServerProviderUpdatedPayload = Schema.Struct({
  providers: ServerProviders,
});
export type ServerProviderUpdatedPayload = typeof ServerProviderUpdatedPayload.Type;

export const ServerProviderAdvisoryEntry = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  versionAdvisory: ServerProviderVersionAdvisory,
});
export type ServerProviderAdvisoryEntry = typeof ServerProviderAdvisoryEntry.Type;

export const ServerProviderAdvisoriesUpdatedPayload = Schema.Struct({
  advisories: Schema.Array(ServerProviderAdvisoryEntry),
});
export type ServerProviderAdvisoriesUpdatedPayload =
  typeof ServerProviderAdvisoriesUpdatedPayload.Type;

export const HarnessValidationFailureKind = Schema.Literals([
  "notInstalled",
  "unsupportedVersion",
  "versionProbeFailed",
  "versionProbeTimeout",
  "unauthenticated",
  "preflight",
  "connectivity",
]);
export type HarnessValidationFailureKind = typeof HarnessValidationFailureKind.Type;

export const ServerHarnessValidationResult = Schema.Struct({
  provider: ProviderKind,
  status: Schema.Literals(["ready", "error"]),
  installed: Schema.Boolean,
  authStatus: ServerProviderAuthStatus,
  failureKind: Schema.optional(HarnessValidationFailureKind),
  checkedAt: IsoDateTime,
  version: Schema.optional(TrimmedNonEmptyString),
  message: Schema.optional(TrimmedNonEmptyString),
});
export type ServerHarnessValidationResult = typeof ServerHarnessValidationResult.Type;

export const ServerValidateHarnessesInput = Schema.Struct({
  providerOptions: Schema.optional(ProviderStartOptions),
});
export type ServerValidateHarnessesInput = typeof ServerValidateHarnessesInput.Type;

export const ServerValidateHarnessesResult = Schema.Struct({
  results: Schema.Array(ServerHarnessValidationResult),
});
export type ServerValidateHarnessesResult = typeof ServerValidateHarnessesResult.Type;

const DiagnosticsSignal = Schema.Struct({
  endpoint: Schema.NullOr(Schema.String),
  source: Schema.Literals(["disabled", "settings", "environment", "unset", "secret-unavailable"]),
  protocol: Schema.Literals(["http/json", "http/protobuf"]),
});
export const DiagnosticsConfiguration = Schema.Struct({
  traces: DiagnosticsSignal,
  metrics: DiagnosticsSignal,
});
// Older servers omit customized rules; newer ones may echo commands this build
// does not know.
const ServerCustomKeybindings = ForwardCompatibleKeybindingsConfig.pipe(
  Schema.withDecodingDefault(() => []),
);

export const ServerConfig = Schema.Struct({
  environmentId: Schema.optionalKey(EnvironmentId),
  cwd: FilesystemPath,
  keybindingsConfigPath: TrimmedNonEmptyString,
  keybindings: ResolvedKeybindingsConfig,
  customKeybindings: ServerCustomKeybindings,
  issues: ServerConfigIssues,
  providers: ServerProviders,
  // Editor ids grow over time; drop ones this build does not know rather than
  // failing the whole config decode.
  availableEditors: ForwardCompatibleArray(EditorId),
  settings: Schema.optional(ServerSettings),
  themeBackgrounds: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  diagnostics: Schema.optionalKey(DiagnosticsConfiguration),
  /**
   * Whether this host can run the Cursor SDK harness, so Add provider can offer
   * or disable it before any SDK instance exists. Absent on older servers.
   */
  cursorSdkHarness: Schema.optionalKey(
    Schema.Struct({
      available: Schema.Boolean,
      reason: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  /**
   * Privacy switches read from the server's environment. `doNotTrack` mirrors
   * `DO_NOT_TRACK`; clients then skip their own background requests (remote file
   * icons). Absent on older servers, which means false.
   */
  privacy: Schema.optionalKey(
    Schema.Struct({
      doNotTrack: Schema.Boolean,
    }),
  ),
});
export type ServerConfig = typeof ServerConfig.Type;

/**
 * The `ServerConfig` arrays whose element unions grow over time. Clients
 * decode these from `server.getConfig` so values a newer server sends but this
 * build cannot represent are dropped before they reach the UI. The other fields
 * are left as sent, so decoding never rejects a config the client used to accept.
 */
export const ServerConfigForwardCompatibleFields = Schema.Struct({
  keybindings: ServerConfig.fields.keybindings,
  customKeybindings: ServerConfig.fields.customKeybindings,
  issues: ServerConfig.fields.issues,
  availableEditors: ServerConfig.fields.availableEditors,
});

export const ServerUpsertKeybindingInput = KeybindingRule;
export type ServerUpsertKeybindingInput = typeof ServerUpsertKeybindingInput.Type;

export const ServerUpsertKeybindingResult = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  customKeybindings: ServerCustomKeybindings,
  issues: ServerConfigIssues,
});
export type ServerUpsertKeybindingResult = typeof ServerUpsertKeybindingResult.Type;

export const ServerAddKeybindingInput = Schema.Struct({
  rule: KeybindingRule,
});
export type ServerAddKeybindingInput = typeof ServerAddKeybindingInput.Type;

export const ServerUpdateKeybindingInput = Schema.Struct({
  target: KeybindingRule,
  rule: KeybindingRule,
});
export type ServerUpdateKeybindingInput = typeof ServerUpdateKeybindingInput.Type;

export const ServerRemoveKeybindingInput = Schema.Struct({
  target: KeybindingRule,
});
export type ServerRemoveKeybindingInput = typeof ServerRemoveKeybindingInput.Type;

export const ServerResetKeybindingsInput = Schema.Struct({});
export type ServerResetKeybindingsInput = typeof ServerResetKeybindingsInput.Type;

export const ServerKeybindingMutationResult = ServerUpsertKeybindingResult;
export type ServerKeybindingMutationResult = typeof ServerKeybindingMutationResult.Type;

export const ServerConfigUpdatedPayload = Schema.Struct({
  source: Schema.optionalKey(Schema.Literals(["keybindings", "settings", "providers"])),
  issues: ServerConfigIssues,
  providers: ServerProviders,
  settings: Schema.optional(ServerSettings),
  themeBackgrounds: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type ServerConfigUpdatedPayload = typeof ServerConfigUpdatedPayload.Type;

export const ServerConfigProviderStatusesPayload = Schema.Struct({
  providers: ServerProviders,
});
export type ServerConfigProviderStatusesPayload = typeof ServerConfigProviderStatusesPayload.Type;

export const ServerConfigSettingsUpdatedPayload = Schema.Struct({
  settings: ServerSettings,
});
export type ServerConfigSettingsUpdatedPayload = typeof ServerConfigSettingsUpdatedPayload.Type;

export const ServerCheckProviderUpdatesInput = Schema.Struct({
  instanceId: Schema.optional(ProviderInstanceId),
});
export type ServerCheckProviderUpdatesInput = typeof ServerCheckProviderUpdatesInput.Type;
export const ServerRefreshProvidersInput = Schema.Struct({
  instanceId: Schema.optional(ProviderInstanceId),
  /**
   * The user asked for a full refresh from Settings: drivers with an expensive catalog discovery
   * (Antigravity) run it. Health checks, session restarts and update checks leave it unset.
   */
  discoverModels: Schema.optional(Schema.Boolean),
});
export type ServerRefreshProvidersInput = typeof ServerRefreshProvidersInput.Type;
export const ServerRunProviderUpdateInput = Schema.Struct({ instanceId: ProviderInstanceId });
export type ServerRunProviderUpdateInput = typeof ServerRunProviderUpdateInput.Type;
export const ServerRunProviderUpdateResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  outcome: Schema.Literals(["updated", "unchanged", "unexpected_version", "unverified", "failed"]),
  previousVersion: Schema.NullOr(Schema.String),
  currentVersion: Schema.NullOr(Schema.String),
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  output: Schema.String,
  outputTruncated: Schema.Boolean,
  providers: ServerProviders,
});
export type ServerRunProviderUpdateResult = typeof ServerRunProviderUpdateResult.Type;

export const ClientDiagnosticsCounters = Schema.Struct({
  snapshotSyncs: NonNegativeInt,
  gapRecoveries: NonNegativeInt,
  bufferOverflows: NonNegativeInt,
  poisonBatches: NonNegativeInt,
  connectedMs: NonNegativeInt,
});
export type ClientDiagnosticsCounters = typeof ClientDiagnosticsCounters.Type;
/** Transport scheduling outcomes, cumulative per page session. */
export const ClientRpcDiagnosticsCounters = Schema.Struct({
  rpcBusy: NonNegativeInt,
  rpcServerStarting: NonNegativeInt,
  rpcTimeouts: NonNegativeInt,
  rpcQueueExpired: NonNegativeInt,
  rpcBackgroundShed: NonNegativeInt,
  rpcOrphanReleased: NonNegativeInt,
  rpcConnectionNotReady: NonNegativeInt,
});
export type ClientRpcDiagnosticsCounters = typeof ClientRpcDiagnosticsCounters.Type;
export const ReportClientDiagnosticsInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  reportSeq: NonNegativeInt,
  clientKind: Schema.Literals(["desktop", "web"]),
  counters: ClientDiagnosticsCounters,
  applyBatchBuckets: Schema.Array(NonNegativeInt).check(
    Schema.isMinLength(9),
    Schema.isMaxLength(9),
  ),
  rpcCounters: Schema.optional(ClientRpcDiagnosticsCounters),
  /** Send wait buckets with lower edges 0, 50, 100, 250, 500, 1k, 2.5k, 10k and 30k ms. */
  rpcQueueWaitBuckets: Schema.optional(
    Schema.Array(NonNegativeInt).check(Schema.isMinLength(9), Schema.isMaxLength(9)),
  ),
});
export type ReportClientDiagnosticsInput = typeof ReportClientDiagnosticsInput.Type;

/** One slow RPC route or SQL statement shape, totalled since the server started. */
export const ServerHealthSlowOperation = Schema.Struct({
  /** The RPC method, or the statement text without bound values. */
  name: Schema.String,
  count: NonNegativeInt,
  totalMs: NonNegativeInt,
  maxMs: NonNegativeInt,
  lastAt: IsoDateTime,
});
export type ServerHealthSlowOperation = typeof ServerHealthSlowOperation.Type;

/** What `server.getHealth` returns. Everything is counted since the server process started. */
export const ServerHealth = Schema.Struct({
  startedAt: IsoDateTime,
  uptimeMs: NonNegativeInt,
  rssBytes: NonNegativeInt,
  heapUsedBytes: NonNegativeInt,
  /** How late the server's event loop ran; null when it is not being sampled. */
  eventLoopDelay: Schema.NullOr(
    Schema.Struct({ p50Ms: NonNegativeInt, p99Ms: NonNegativeInt, maxMs: NonNegativeInt }),
  ),
  slowRouteThresholdMs: NonNegativeInt,
  slowStatementThresholdMs: NonNegativeInt,
  /** Largest total time first. Requests that are long by design are left out. */
  slowRoutes: Schema.Array(ServerHealthSlowOperation),
  /** False when this server's SQLite driver does not time statements (under Bun). */
  slowStatementsCollected: Schema.Boolean,
  slowStatements: Schema.Array(ServerHealthSlowOperation),
});
export type ServerHealth = typeof ServerHealth.Type;

export const DoctorCheckStatus = Schema.Literals(["ok", "warn", "error"]);
export type DoctorCheckStatus = typeof DoctorCheckStatus.Type;

export const DoctorCheckCategory = Schema.Literals([
  "environment",
  "database",
  "providers",
  "storage",
]);
export type DoctorCheckCategory = typeof DoctorCheckCategory.Type;

export const DoctorCheck = Schema.Struct({
  id: Schema.String,
  category: DoctorCheckCategory,
  title: Schema.String,
  status: DoctorCheckStatus,
  summary: Schema.String,
  detail: Schema.optional(Schema.String),
  hint: Schema.optional(Schema.String),
});
export type DoctorCheck = typeof DoctorCheck.Type;

export const DoctorProviderSummary = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  status: Schema.Literals(["ready", "warning", "error", "missing", "disabled"]),
  version: Schema.NullOr(Schema.String),
  summary: Schema.String,
});
export type DoctorProviderSummary = typeof DoctorProviderSummary.Type;

/**
 * Point-in-time diagnostic report returned by `f5 doctor` and `server.getDoctorReport`.
 * Scrubs common credentials, tokens, emails, and user home paths; review before sharing publicly.
 */
export const ServerDoctorReport = Schema.Struct({
  generatedAt: IsoDateTime,
  overallStatus: DoctorCheckStatus,
  runtime: Schema.Struct({
    appVersion: Schema.String,
    platform: Schema.String,
    arch: Schema.String,
    runtimeKind: Schema.Literals(["node", "bun"]),
    runtimeVersion: Schema.String,
    profileSlug: Schema.String,
    profileName: Schema.String,
    isDefaultProfile: Schema.Boolean,
    mode: Schema.Literals(["web", "desktop", "cli"]),
  }),
  counts: Schema.Struct({
    ok: NonNegativeInt,
    warn: NonNegativeInt,
    error: NonNegativeInt,
  }),
  providers: Schema.Array(DoctorProviderSummary),
  checks: Schema.Array(DoctorCheck),
});
export type ServerDoctorReport = typeof ServerDoctorReport.Type;
