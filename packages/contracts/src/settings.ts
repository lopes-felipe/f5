import { UsageModelAliases, UsageMonthlyBudget, UsagePriceOverride } from "./usage";
import { AgentBridgeSettings, AgentBridgeSettingsPatch } from "./agentBridge";
import { Effect } from "effect";
import * as Combiner from "effect/Combiner";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  IsoDateTime,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas";
import {
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
  ProviderOptionSelections,
  ModelCapabilities,
} from "./model";
import { ModelSelection, ProjectSkillScope, RuntimeMode } from "./orchestration";
import { ProviderInstanceConfig, ProviderInstanceId } from "./providerInstance";
import { ThreadEnvMode, type ThreadEnvMode as ThreadEnvModeType } from "./threadEnvMode";
import { ComputerPasswordMasking } from "./computerAutomation";
import { UpstreamPortsSettings, UpstreamPortsSettingsPatch } from "./upstreamPortsWire";
import { ShipPolicy, ShipPolicyPatch } from "./shipPolicy";
export { ThreadEnvMode };

// ── Client Settings (local-only) ───────────────────────────────

export const TimestampFormat = Schema.Literals(["locale", "12-hour", "24-hour"]);
export type TimestampFormat = typeof TimestampFormat.Type;
export const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";

export const SidebarProjectSortOrder = Schema.Literals(["updated_at", "created_at", "manual"]);
export type SidebarProjectSortOrder = typeof SidebarProjectSortOrder.Type;
export const DEFAULT_SIDEBAR_PROJECT_SORT_ORDER: SidebarProjectSortOrder = "updated_at";

export const SidebarThreadSortOrder = Schema.Literals(["updated_at", "created_at"]);
export type SidebarThreadSortOrder = typeof SidebarThreadSortOrder.Type;
export const DEFAULT_SIDEBAR_THREAD_SORT_ORDER: SidebarThreadSortOrder = "updated_at";

export const SidebarProjectGroupingMode = Schema.Literals([
  "repository",
  "repository_path",
  "separate",
]);
export type SidebarProjectGroupingMode = typeof SidebarProjectGroupingMode.Type;
export const DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE: SidebarProjectGroupingMode = "repository";

/**
 * Shared typing/defaults for settings used by schema-only consumers.
 *
 * The web application's authoritative persisted client-settings schema is
 * `apps/web/src/appSettings.ts`. Do not add web persistence fields here.
 */
export const ClientSettingsSchema = Schema.Struct({
  autoOpenPlanSidebar: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  diffWordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  // Model favorites. Historically keyed by provider kind, now
  // widened to `ProviderInstanceId` so users can favorite a specific model
  // on a custom provider instance (e.g. "Codex Personal · gpt-5") without
  // the UI collapsing it into the same bucket as the default Codex. The
  // widening is backward-compatible by construction: prior provider-kind
  // strings satisfy the `ProviderInstanceId` slug schema, so previously
  // persisted favorites decode unchanged and continue to point at the
  // default instance for their kind (because `defaultInstanceIdForDriver(kind)`
  // uses the same slug). The field name is kept as `provider` for storage
  // stability; new call sites should treat the value as an instance id.
  // `effort` optionally pins a reasoning effort, making the favorite a preset;
  // the same model may then appear more than once with different efforts.
  favorites: Schema.Array(
    Schema.Struct({
      provider: ProviderInstanceId,
      model: TrimmedNonEmptyString,
      effort: Schema.optional(TrimmedNonEmptyString),
    }),
  ).pipe(Schema.withDecodingDefault(() => [])),
  providerModelPreferences: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      hiddenModels: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(() => [])),
      modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(() => [])),
    }),
  ).pipe(Schema.withDecodingDefault(() => ({}))),
  dismissedProviderUpdateAdvisories: Schema.Record(ProviderInstanceId, Schema.String).pipe(
    Schema.withDecodingDefault(() => ({})),
  ),
  sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
    Schema.withDecodingDefault(() => DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE),
  ),
  sidebarProjectGroupingOverrides: Schema.Record(
    TrimmedNonEmptyString,
    SidebarProjectGroupingMode,
  ).pipe(Schema.withDecodingDefault(() => ({}))),
  sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
    Schema.withDecodingDefault(() => DEFAULT_SIDEBAR_PROJECT_SORT_ORDER),
  ),
  sidebarThreadSortOrder: SidebarThreadSortOrder.pipe(
    Schema.withDecodingDefault(() => DEFAULT_SIDEBAR_THREAD_SORT_ORDER),
  ),
  timestampFormat: TimestampFormat.pipe(Schema.withDecodingDefault(() => DEFAULT_TIMESTAMP_FORMAT)),
});
export type ClientSettings = typeof ClientSettingsSchema.Type;

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = Schema.decodeSync(ClientSettingsSchema)({});

// ── Server Settings (server-authoritative) ────────────────────

const makeBinaryPathSetting = (fallback: string) =>
  TrimmedString.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformOrFail({
        decode: (value) => Effect.succeed(value || fallback),
        encode: (value) => Effect.succeed(value),
      }),
    ),
    Schema.withDecodingDefault(() => fallback),
  );

export const CustomModelSetting = Schema.Union([
  Schema.String,
  Schema.Struct({
    slug: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    name: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(120))),
    capabilities: Schema.optionalKey(ModelCapabilities),
  }),
]);
export type CustomModelSetting = typeof CustomModelSetting.Type;

// Keep the legacy empty-home sentinel, but never trim a real directory name.
const CodexHomePathSetting = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformOrFail({
      decode: (value) => Effect.succeed(value.trim().length > 0 ? value : ""),
      encode: (value) => Effect.succeed(value),
    }),
  ),
  Schema.withDecodingDefault(() => ""),
);

export const CodexSettings = Schema.Struct({
  modelProvider: Schema.optionalKey(TrimmedNonEmptyString),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  binaryPath: makeBinaryPathSetting("codex"),
  homePath: CodexHomePathSetting,
  shadowHomePath: CodexHomePathSetting,
  launchArgs: Schema.String.pipe(Schema.withDecodingDefault(() => "")),
  customModels: Schema.Array(CustomModelSetting).pipe(Schema.withDecodingDefault(() => [])),
});
export type CodexSettings = typeof CodexSettings.Type;

const ClaudeAutoCompactWindow = Schema.Int.check(
  Schema.makeFilter((value) => value === 0 || (value >= 100_000 && value <= 1_000_000)),
);

export const ClaudeSettings = Schema.Struct({
  autoCompactWindow: ClaudeAutoCompactWindow.pipe(Schema.withDecodingDefault(() => 0)),
  promptSuggestions: Schema.optionalKey(Schema.Boolean),
  enableFileCheckpointing: Schema.optionalKey(Schema.Boolean),
  nativeCompaction: Schema.optionalKey(Schema.Boolean),
  resumeCompactionPrompt: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** Maps to Claude's `permissions.blockWritesOutsideWorkingDirectories` flag setting. */
  confineWritesToWorkspace: Schema.optionalKey(Schema.Boolean),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  binaryPath: makeBinaryPathSetting("claude"),
  homePath: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  customModels: Schema.Array(CustomModelSetting).pipe(Schema.withDecodingDefault(() => [])),
  launchArgs: Schema.String.pipe(Schema.withDecodingDefault(() => "")),
});
export type ClaudeSettings = typeof ClaudeSettings.Type;

/**
 * Cursor harness: `acp` runs the CLI's ACP server (`agent acp`); `sdk` runs
 * `@cursor/sdk`'s local runtime. Fixed per provider instance: moving a thread
 * between harnesses is a switch between two Cursor instances.
 */
export const CursorHarness = Schema.Literals(["acp", "sdk"]);
export type CursorHarness = typeof CursorHarness.Type;

export const CursorSettings = Schema.Struct({
  harness: CursorHarness.pipe(Schema.withDecodingDefault(() => "acp" as const)),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  binaryPath: makeBinaryPathSetting("agent"),
  apiEndpoint: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  customModels: Schema.Array(CustomModelSetting).pipe(Schema.withDecodingDefault(() => [])),
});
export type CursorSettings = typeof CursorSettings.Type;
export const OpenCodeSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  binaryPath: makeBinaryPathSetting("opencode"),
  serverUrl: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  serverPassword: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  serverPasswordRedacted: Schema.optionalKey(Schema.Boolean),
  customModels: Schema.Array(CustomModelSetting).pipe(Schema.withDecodingDefault(() => [])),
});
export type OpenCodeSettings = typeof OpenCodeSettings.Type;

export const GrokSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  binaryPath: makeBinaryPathSetting("grok"),
  customModels: Schema.Array(CustomModelSetting).pipe(Schema.withDecodingDefault(() => [])),
});
export type GrokSettings = typeof GrokSettings.Type;

/** Muse Code CLI. `META_API_KEY` travels through the instance environment. */
export const MuseSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  binaryPath: makeBinaryPathSetting("muse"),
  customModels: Schema.Array(CustomModelSetting).pipe(Schema.withDecodingDefault(() => [])),
});
export type MuseSettings = typeof MuseSettings.Type;

/** Antigravity sign-in methods, named as upstream T3 Code and the `agy` CLI name them. */
export const ANTIGRAVITY_AUTH_METHODS = [
  { value: "oauth-personal", label: "Google account" },
  { value: "oauth-business", label: "Gemini Enterprise" },
  { value: "gemini-api-key", label: "Gemini API key" },
  { value: "agent-platform", label: "Agent Platform (Vertex AI)" },
] as const;
export const AntigravityAuthMethod = Schema.Literals(
  ANTIGRAVITY_AUTH_METHODS.map((method) => method.value),
);
export type AntigravityAuthMethod = typeof AntigravityAuthMethod.Type;
/**
 * Methods F5 offers and accepts. The others decode (so settings written by a newer build or by
 * upstream round-trip) but stay unavailable until their live checks pass.
 */
export const ANTIGRAVITY_EXPOSED_AUTH_METHODS = [
  "oauth-personal",
  "gemini-api-key",
] as const satisfies ReadonlyArray<AntigravityAuthMethod>;

export const AntigravitySettings = Schema.Struct({
  // On by default like the other built-ins. Status checks only read local files, so nothing is
  // installed or started until the user clicks Install and signs in.
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  customModels: Schema.Array(CustomModelSetting).pipe(Schema.withDecodingDefault(() => [])),
  nativeCompaction: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /**
   * Read subscription limits and the AI credits balance by running the CLI's own `/usage` and
   * `/credits` commands. On by default: Antigravity's terms permit running the unmodified CLI in
   * headless mode. F5 never calls Google's quota APIs or uses the sign-in token itself.
   */
  readLimitsWithCli: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  /**
   * Let Antigravity spend Google AI credits once a quota runs out (the CLI's `useG1Credits`).
   * Off by default because credits cost money.
   */
  useAiCredits: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  authMethod: AntigravityAuthMethod.pipe(
    Schema.withDecodingDefault(() => "oauth-personal" as const),
  ),
  /** Gemini API key. Persisted only as a secret-store reference (`apiKeyRedacted`). */
  apiKey: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  apiKeyRedacted: Schema.optionalKey(Schema.Boolean),
});
export type AntigravitySettings = typeof AntigravitySettings.Type;

/**
 * The legacy `providers.antigravity` block never carries a key. Only explicit instances keep one,
 * in the secret store; a key written into the legacy block by hand is dropped on decode, so it is
 * never stored in plaintext, sent to clients or left behind by sign-out. Editing the default
 * instance in Settings moves it into `providerInstances`, where the key can be entered.
 */
export const LegacyAntigravitySettings = AntigravitySettings.mapFields(
  ({ apiKey: _apiKey, apiKeyRedacted: _apiKeyRedacted, ...fields }) => fields,
);

/** Pi is instantiated only through an explicit provider-instance entry. */
export const PiSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  binaryPath: makeBinaryPathSetting("pi"),
  launchArgs: Schema.String.check(
    Schema.isMaxLength(32 * 1024),
    Schema.makeFilter((value) => !value.includes("\0")),
  ).pipe(Schema.withDecodingDefault(() => "")),
  customModels: Schema.Array(CustomModelSetting).pipe(Schema.withDecodingDefault(() => [])),
});
export type PiSettings = typeof PiSettings.Type;

/** Local ACP commands are executed directly, with an argument vector and instance environment. */
export const AcpSettings = Schema.Struct({
  command: TrimmedNonEmptyString.check(
    Schema.isMaxLength(4096),
    Schema.makeFilter(
      (value) => !value.includes("\0") && !value.includes("\r") && !value.includes("\n"),
    ),
  ),
  args: Schema.Array(
    Schema.String.check(
      Schema.isMaxLength(16384),
      Schema.makeFilter((value) => !value.includes("\0")),
    ),
  )
    .check(Schema.isMaxLength(256))
    .pipe(Schema.withDecodingDefault(() => [])),
  env: Schema.Record(
    Schema.String.check(Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_]*$/)),
    Schema.String.check(
      Schema.isMaxLength(65536),
      Schema.makeFilter((value) => !value.includes("\0")),
    ),
  )
    .check(Schema.makeFilter((values) => Object.keys(values).length <= 128))
    .pipe(Schema.withDecodingDefault(() => ({}))),
  customModels: Schema.Array(CustomModelSetting).pipe(Schema.withDecodingDefault(() => [])),
});
export type AcpSettings = typeof AcpSettings.Type;

export const OtlpHeader = Schema.Struct({
  name: TrimmedNonEmptyString.check(
    Schema.isMaxLength(128),
    Schema.isPattern(/^[!#$%&'*+.^_`|~0-9a-z-]+$/i),
  ),
  value: Schema.String.check(Schema.isMaxLength(4096), Schema.isPattern(/^[^\r\n]*$/)),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});
export const OtlpHeaders = Schema.Array(OtlpHeader).check(
  Schema.isMaxLength(100),
  Schema.makeFilter(
    (headers) =>
      new Set(headers.map((header) => header.name.toLowerCase())).size === headers.length,
  ),
);
export const ObservabilitySettings = Schema.Struct({
  otlpTracesUrl: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  otlpMetricsUrl: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  otlpHeaders: Schema.optionalKey(OtlpHeaders),
});
export type ObservabilitySettings = typeof ObservabilitySettings.Type;

const PrHubPollIntervalSeconds = Schema.Union([
  Schema.Literal(0),
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(60)).check(Schema.isLessThanOrEqualTo(3600)),
]);

/** Days without activity before a pull request moves to the Stale section; 0 turns it off. */
export const PR_HUB_STALE_AFTER_DAYS_DEFAULT = 30;
const PrHubStaleAfterDays = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3650 }));

export const PrHubSettings = Schema.Struct({
  discoverNotifications: Schema.optional(Schema.Boolean),
  pollIntervalSeconds: PrHubPollIntervalSeconds.pipe(Schema.withDecodingDefault(() => 180)),
  excludeRepos: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(() => [])),
  staleAfterDays: PrHubStaleAfterDays.pipe(
    Schema.withDecodingDefault(() => PR_HUB_STALE_AFTER_DAYS_DEFAULT),
  ),
  /** Teams (`org/team`) whose review requests count as requests to the viewer. */
  directReviewTeams: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(() => [])),
});
export type PrHubSettings = typeof PrHubSettings.Type;

export const SourceControlWritingSettings = Schema.Struct({
  useRepositoryInstructions: Schema.optionalKey(Schema.Boolean),
  commitMessageStyle: Schema.Literals(["conventional", "plain"]).pipe(
    Schema.withDecodingDefault(() => "plain" as const),
  ),
  commitMessageIncludeBody: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  prBodyTemplate: TrimmedString.pipe(
    Schema.withDecodingDefault(() => "## Summary\n\n{{summary}}\n\n## Testing\n\n{{testing}}"),
  ),
  branchNamePrefix: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  customInstructions: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  generateCommitMessages: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  generatePrContent: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
});
export type SourceControlWritingSettings = typeof SourceControlWritingSettings.Type;

const SourceControlWritingSettingsPatch = Schema.Struct({
  useRepositoryInstructions: Schema.optionalKey(Schema.Boolean),
  commitMessageStyle: Schema.optionalKey(Schema.Literals(["conventional", "plain"])),
  commitMessageIncludeBody: Schema.optionalKey(Schema.Boolean),
  prBodyTemplate: Schema.optionalKey(Schema.String),
  branchNamePrefix: Schema.optionalKey(Schema.String),
  customInstructions: Schema.optionalKey(Schema.String),
  generateCommitMessages: Schema.optionalKey(Schema.Boolean),
  generatePrContent: Schema.optionalKey(Schema.Boolean),
});

export const WorktreeSubmodules = Schema.Literals(["none", "shallow", "recursive"]);
export type WorktreeSubmodules = typeof WorktreeSubmodules.Type;

/** Days, or null for "never". */
export const StorageRetentionDays = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 })),
);
export type StorageRetentionDays = typeof StorageRetentionDays.Type;

/** Thread title instructions beyond this are cut from the title prompt; editors stop here. */
export const THREAD_TITLE_INSTRUCTIONS_MAX_CHARS = 2_000;

export const MAX_WORKTREE_CLEANUP_MIN_IDLE_HOURS = 720;
export const DEFAULT_WORKTREE_CLEANUP_MIN_IDLE_HOURS = 24;

/** Hours a thread must be idle before `onMerge` or `unchanged` may remove its worktree. */
export const WorktreeCleanupMinIdleHours = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_WORKTREE_CLEANUP_MIN_IDLE_HOURS }),
);

/**
 * When an idle managed worktree may be removed. Removal keeps the branch and
 * the thread's worktree path, so resuming the thread recreates the checkout.
 */
export const WorktreeCleanupRules = Schema.Struct({
  onSettle: Schema.optionalKey(Schema.Boolean).pipe(Schema.withDecodingDefault(() => false)),
  /** Remove after the thread has been idle this many days. */
  afterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(() => null)),
  /** Remove once HEAD is in the default branch and the branch's PR is merged. */
  onMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** Remove once the thread is deleted. */
  onDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** Remove when HEAD has no commits beyond the default branch. */
  unchanged: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /**
   * `onMerge` and `unchanged` apply only once the thread has been idle this
   * many hours: a new worktree has no commits until the agent makes one, and a
   * restart leaves an interrupted thread without the session that would
   * otherwise claim it.
   */
  minIdleHours: WorktreeCleanupMinIdleHours.pipe(
    Schema.withDecodingDefault(() => DEFAULT_WORKTREE_CLEANUP_MIN_IDLE_HOURS),
  ),
});
export type WorktreeCleanupRules = typeof WorktreeCleanupRules.Type;

/** A project's worktree cleanup policy; absent or null inherits the global rules. */
export const WorktreeCleanup = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("off") }),
  Schema.Struct({ mode: Schema.Literal("custom"), rules: WorktreeCleanupRules }),
]);
export type WorktreeCleanup = typeof WorktreeCleanup.Type;

export const StorageDiscoverySettings = Schema.Struct({
  machineCleanupEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  repositoryRoots: Schema.Array(TrimmedNonEmptyString).pipe(Schema.withDecodingDefault(() => [])),
  /** Search project folders that are not repositories, such as a folder of clones, for repositories. */
  searchProjectFolders: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
});
export type StorageDiscoverySettings = typeof StorageDiscoverySettings.Type;

export const StorageCleanupSettings = Schema.Struct({
  /** Master switch for automatic cleanup. Off by default. */
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  worktree: WorktreeCleanupRules.pipe(Schema.withDecodingDefault(() => ({}))),
  providerLogsAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(() => null)),
  /** Desktop preview screenshots and recordings; null keeps the 7-day default. */
  previewArtifactRetentionDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(() => null)),
  /**
   * Permanently purge archived threads this many days after archiving. Needs
   * `enabled`; null (the default) keeps archived threads.
   */
  archivedThreadsPurgeAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(() => null)),
  /**
   * Purge deleted threads' rows, events, attachments and logs this many days
   * after deletion. Runs even when `enabled` is off: nothing can open a
   * deleted thread again. Null never purges.
   */
  deletedThreadsPurgeAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(() => 7)),
  /**
   * Delete per-thread provider logs of deleted threads once they have not
   * been written for this many days, even when `enabled` is off. Archived
   * threads can be unarchived, so their logs are included only when `enabled`
   * is on. Live threads keep their logs for transcript repair. Null keeps them.
   */
  terminalThreadLogsAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(() => 14)),
  /**
   * Hourly, remove clean, merged F5 worktrees that are orphaned or referenced
   * only by archived threads, and prune missing worktree registrations. Needs
   * `enabled`. Worktrees outside the F5 worktrees folder are never touched.
   */
  inactiveWorktrees: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
});
export type StorageCleanupSettings = typeof StorageCleanupSettings.Type;

const StorageCleanupSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  worktree: Schema.optionalKey(
    Schema.Struct({
      afterDays: Schema.optionalKey(StorageRetentionDays),
      onSettle: Schema.optionalKey(Schema.Boolean),
      onMerge: Schema.optionalKey(Schema.Boolean),
      onDelete: Schema.optionalKey(Schema.Boolean),
      unchanged: Schema.optionalKey(Schema.Boolean),
      minIdleHours: Schema.optionalKey(WorktreeCleanupMinIdleHours),
    }),
  ),
  providerLogsAfterDays: Schema.optionalKey(StorageRetentionDays),
  previewArtifactRetentionDays: Schema.optionalKey(StorageRetentionDays),
  archivedThreadsPurgeAfterDays: Schema.optionalKey(StorageRetentionDays),
  deletedThreadsPurgeAfterDays: Schema.optionalKey(StorageRetentionDays),
  terminalThreadLogsAfterDays: Schema.optionalKey(StorageRetentionDays),
  inactiveWorktrees: Schema.optionalKey(Schema.Boolean),
});

/** User-only allowlist of non-loopback hosts agents may open in the F5 preview. */
export const PreviewExternalHosts = Schema.Array(
  TrimmedNonEmptyString.check(Schema.isMaxLength(253 + "http://".length)),
).check(Schema.isMaxLength(200));
export type PreviewExternalHosts = typeof PreviewExternalHosts.Type;

/**
 * Repo-relative globs (`**`, `*`, `?`, trailing `/` for a directory) whose
 * uncommitted changes Storage cleanup may discard when removing a worktree.
 */
export const WorktreeDisposablePaths = Schema.Array(
  TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
).check(Schema.isMaxLength(100));
export type WorktreeDisposablePaths = typeof WorktreeDisposablePaths.Type;

export const ComputerUseExecutionMode = Schema.Literals(["foreground", "background"]);
export type ComputerUseExecutionMode = typeof ComputerUseExecutionMode.Type;

export const GitHubTransport = Schema.Literals(["http", "gh"]);
export type GitHubTransport = typeof GitHubTransport.Type;

export const AutoSettleAfterDays = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 })),
);

export const ProjectProviderOverrides = Schema.Record(
  ProviderInstanceId,
  Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean) }),
);
export type ProjectProviderOverrides = typeof ProjectProviderOverrides.Type;

export const ProjectSettingsOverrides = Schema.Struct({
  providerInstances: Schema.optionalKey(ProjectProviderOverrides),
  autoSettleOnPullRequestMerge: Schema.optionalKey(Schema.Boolean),
  autoSettleAfterDays: Schema.optionalKey(AutoSettleAfterDays),
  autoSettleKeepPullRequests: Schema.optionalKey(Schema.Boolean),
  autoResumeUsageLimitedThreads: Schema.optionalKey(Schema.Boolean),
  resumeActiveTurnsAfterRestart: Schema.optionalKey(Schema.Boolean),
  defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  defaultThreadEnvMode: Schema.optionalKey(ThreadEnvMode),
  worktreeSubmodules: Schema.optionalKey(WorktreeSubmodules),
  textGenerationModelSelection: Schema.optionalKey(ModelSelection),
  threadTitleInstructions: Schema.optionalKey(TrimmedString),
  sourceControlWriting: Schema.optionalKey(SourceControlWritingSettingsPatch),
  enableClaudePromptSuggestions: Schema.optionalKey(Schema.Boolean),
  enableAssistantStreaming: Schema.optionalKey(Schema.Boolean),
  prHubDefaultMergeMethod: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["squash", "merge", "rebase"])),
  ),
  worktreeCleanup: Schema.optionalKey(Schema.NullOr(WorktreeCleanup)),
  worktreeDisposablePaths: Schema.optionalKey(WorktreeDisposablePaths),
  enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
  previewExternalHosts: Schema.optionalKey(PreviewExternalHosts),
  enableClaudeInChrome: Schema.optionalKey(Schema.Boolean),
  enableCodexChrome: Schema.optionalKey(Schema.Boolean),
  enableAgentComputerUse: Schema.optionalKey(Schema.Boolean),
  autoPullDefaultBranch: Schema.optionalKey(Schema.Boolean),
  upstreamPorts: Schema.optionalKey(UpstreamPortsSettings),
  /** Only the fields the project sets; the rest follow the global policy. */
  shipPolicy: Schema.optionalKey(ShipPolicyPatch),
});
export type ProjectSettingsOverrides = typeof ProjectSettingsOverrides.Type;

// The rest record also visits known keys; keep the struct's decoded (or encoded) value for them.
const keepStructValue = Combiner.first<readonly [string, unknown]>();
const UnknownOverrideKeys = Schema.Record(Schema.String, Schema.Unknown, {
  keyValueCombiner: { decode: keepStructValue, encode: keepStructValue },
});

// Whole-entry writers must round-trip unknown keys; keep the type closed to catch misspellings.
export const keepUnknownOverrideKeys = <Entry extends Schema.Struct<Schema.Struct.Fields>>(
  entry: Entry,
): Schema.Codec<
  Entry["Type"],
  Entry["Encoded"],
  Entry["DecodingServices"],
  Entry["EncodingServices"]
> => Schema.StructWithRest(entry, [UnknownOverrideKeys]);

export const TextGeneratorConfig = Schema.Struct({
  kind: Schema.Literals(["openaiCompatible", "anthropic"]),
  label: TrimmedNonEmptyString,
  baseUrl: TrimmedNonEmptyString.check(
    Schema.makeFilter((value) => {
      try {
        const url = new URL(value);
        return (
          (url.protocol === "https:" ||
            (url.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) &&
          !url.username &&
          !url.password &&
          !url.hash &&
          !url.search
        );
      } catch {
        return false;
      }
    }),
  ),
  apiKey: Schema.String.pipe(Schema.withDecodingDefault(() => "")),
  apiKeyRedacted: Schema.optional(Schema.Boolean),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  models: Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(100)),
});
export type TextGeneratorConfig = typeof TextGeneratorConfig.Type;
const TextGeneratorId = ProviderInstanceId.check(Schema.isPattern(/^textgen_/));

// The current and previous 90-day comparison windows, with slack for timezone boundaries.
export const DEFAULT_USAGE_HISTORY_RETENTION_DAYS = 182;
export const UsageHistoryRetention = Schema.Union([PositiveInt, Schema.Literal("unlimited")]);
export type UsageHistoryRetention = typeof UsageHistoryRetention.Type;

const MobileAccessPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const MobileApnsConfig = Schema.Struct({
  teamId: Schema.String.pipe(Schema.withDecodingDefault(() => "")),
  keyId: Schema.String.pipe(Schema.withDecodingDefault(() => "")),
  baseBundleId: Schema.String.pipe(Schema.withDecodingDefault(() => "")),
});
const MobileAccessSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  port: Schema.NullOr(MobileAccessPort).pipe(Schema.withDecodingDefault(() => null)),
  advertisedHost: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(() => null)),
  confirmedInterface: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(() => null)),
  apns: MobileApnsConfig.pipe(
    Schema.withDecodingDefault(() => ({ teamId: "", keyId: "", baseBundleId: "" })),
  ),
});

export const THEME_CSS_MAX_LENGTH = 100_000;
export const MAX_ENVIRONMENT_THEMES = 32;
const PublishedThemeId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/));
const EnvironmentAppearanceMode = Schema.Literals(["light", "dark", "system"]);
const PublishedThemeColor = Schema.String.check(
  Schema.isPattern(/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i),
);
export const EnvironmentThemeDefinition = Schema.Struct({
  version: Schema.Literal(1),
  id: PublishedThemeId,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  parameters: Schema.Struct({
    baseHue: Schema.Finite,
    chroma: Schema.Finite,
    contrast: Schema.Finite,
  }),
  overrides: Schema.optional(
    Schema.Struct({
      light: Schema.optional(Schema.Record(Schema.String, PublishedThemeColor)),
      dark: Schema.optional(Schema.Record(Schema.String, PublishedThemeColor)),
    }),
  ),
  css: Schema.optional(Schema.String.check(Schema.isMaxLength(THEME_CSS_MAX_LENGTH))),
});
export type EnvironmentThemeDefinition = typeof EnvironmentThemeDefinition.Type;
export const EnvironmentThemeSetInput = Schema.Struct({
  remove: Schema.optionalKey(Schema.Boolean),
  theme: Schema.optionalKey(EnvironmentThemeDefinition),
  themeId: Schema.optionalKey(PublishedThemeId),
  appearance: Schema.optionalKey(EnvironmentAppearanceMode),
});
export type EnvironmentThemeSetInput = typeof EnvironmentThemeSetInput.Type;
const EnvironmentThemeSelection = Schema.Struct({
  theme: Schema.optionalKey(Schema.Struct({ value: PublishedThemeId, generation: Schema.String })),
  appearance: Schema.optionalKey(
    Schema.Struct({ value: EnvironmentAppearanceMode, generation: Schema.String }),
  ),
});
const EnvironmentThemes = Schema.Array(EnvironmentThemeDefinition).check(
  Schema.isMaxLength(MAX_ENVIRONMENT_THEMES),
  Schema.makeFilter((themes) => new Set(themes.map(({ id }) => id)).size === themes.length),
  Schema.makeFilter(
    (themes) => new TextEncoder().encode(JSON.stringify(themes)).byteLength <= 2 * 1024 * 1024,
  ),
);

const AgentProcessPriority = Schema.Literals(["normal", "below-normal"]);
const AgentIdleStopMinutes = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 1440 })),
);
const AgentMemoryStopGiB = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 256 })),
);

export const ServerSettings = Schema.Struct({
  resourceHistoryLogging: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  agentProcessPriority: AgentProcessPriority.pipe(
    Schema.withDecodingDefault(() => "below-normal" as const),
  ),
  agentIdleStopMinutes: AgentIdleStopMinutes.pipe(Schema.withDecodingDefault(() => 30)),
  agentMemoryStopGiB: AgentMemoryStopGiB.pipe(Schema.withDecodingDefault(() => null)),
  environmentThemes: EnvironmentThemes.pipe(Schema.withDecodingDefault(() => [])),
  environmentThemeSelection: EnvironmentThemeSelection.pipe(Schema.withDecodingDefault(() => ({}))),
  mobileAccess: MobileAccessSettings.pipe(
    Schema.withDecodingDefault(() => Schema.decodeSync(MobileAccessSettings)({})),
  ),
  keepAwakeWhileAgentsWork: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  textGenerators: Schema.Record(TextGeneratorId, TextGeneratorConfig).pipe(
    Schema.withDecodingDefault(() => ({})),
  ),
  removeAgentCreditsOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  autoSettleOnPullRequestMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  autoSettleAfterDays: AutoSettleAfterDays.pipe(Schema.withDecodingDefault(() => null)),
  autoSettleKeepPullRequests: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  usagePriceOverrides: Schema.Array(UsagePriceOverride).pipe(Schema.withDecodingDefault(() => [])),
  usageLocalProviderHistory: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  usageCursorAccountHistory: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  usageListPricing: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  usageModelAliases: UsageModelAliases.pipe(Schema.withDecodingDefault(() => ({}))),
  usageHistoryRetentionDays: UsageHistoryRetention.pipe(
    Schema.withDecodingDefault(() => DEFAULT_USAGE_HISTORY_RETENTION_DAYS),
  ),
  usageMonthlyBudget: Schema.NullOr(UsageMonthlyBudget).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  /** Background account-limit sampling for quota history and forecasts. */
  usageBackgroundSampling: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  /**
   * Refuse shell commands that corporate endpoint-security software tends to treat as hostile (all-process
   * listings, scanning another vendor's binary, reading other agents' or secret home folders, bulk deletes
   * outside the thread's folder). Covers Claude, Cursor, Antigravity, Grok and custom ACP agents: F5 checks each command
   * before it runs, or before it answers the agent's permission request for it. Not a sandbox.
   */
  endpointSafeCommands: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  experimentalThreadOrchestrator: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  autoResumeUsageLimitedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  resumeActiveTurnsAfterRestart: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  defaultRuntimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(() => "full-access" as const)),
  worktreeSubmodules: WorktreeSubmodules.pipe(
    Schema.withDecodingDefault(() => "recursive" as const),
  ),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    keepUnknownOverrideKeys(ProjectSettingsOverrides),
  ).pipe(Schema.withDecodingDefault(() => ({}))),
  clientSettingMigrations: Schema.Record(Schema.String, IsoDateTime).pipe(
    Schema.withDecodingDefault(() => ({})),
  ),
  gitAuthorName: Schema.String.pipe(Schema.withDecodingDefault(() => "")),
  gitAuthorEmail: Schema.String.pipe(Schema.withDecodingDefault(() => "")),
  enableClaudePromptSuggestions: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  enableAssistantStreaming: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  enableRemoteModelManifest: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** HTML pages agents show may send a confirmed message and tell the agent their state. */
  htmlRenderInteractivity: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  defaultThreadEnvMode: ThreadEnvMode.pipe(
    Schema.withDecodingDefault(() => "local" as const satisfies ThreadEnvModeType),
  ),
  addProjectBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  /** Where "New project" creates folders. Empty uses `~/f5-projects` (suffixed per profile). */
  projectsRoot: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  textGenerationModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(() => ({
      instanceId: ProviderInstanceId.make("codex"),
      model: DEFAULT_GIT_TEXT_GENERATION_MODEL,
    })),
  ),
  /** Appended to the prompt for new and regenerated thread titles. */
  threadTitleInstructions: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  reviewGuideModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  sessionNotesModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(() => ({
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.6-luna",
      options: [{ id: "reasoningEffort", value: "low" }],
    })),
  ),
  prHubDefaultMergeMethod: Schema.NullOr(Schema.Literals(["squash", "merge", "rebase"])).pipe(
    Schema.withDecodingDefault(() => null),
  ),
  sourceControlWriting: SourceControlWritingSettings.pipe(Schema.withDecodingDefault(() => ({}))),
  scheduledBackupsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** Hourly copy-on-write clones of the profile database; skipped where cloning is unsupported. */
  databaseSnapshotsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  storageCleanup: StorageCleanupSettings.pipe(Schema.withDecodingDefault(() => ({}))),
  storageDiscovery: StorageDiscoverySettings.pipe(Schema.withDecodingDefault(() => ({}))),
  /** Empty uses this profile's default worktrees folder; otherwise absolute or ~/… on this machine. */
  worktreesDirectory: TrimmedString.pipe(Schema.withDecodingDefault(() => "")),
  /** Server-maintained history keeps existing worktrees eligible for management. */
  previousWorktreesDirectories: Schema.Array(TrimmedString).pipe(
    Schema.withDecodingDefault(() => []),
  ),
  /** Project-scopable worktree cleanup policy; null uses `storageCleanup.worktree`. */
  worktreeCleanup: Schema.NullOr(WorktreeCleanup).pipe(Schema.withDecodingDefault(() => null)),
  /** Changes Storage cleanup may discard when removing a worktree. Empty discards nothing. */
  worktreeDisposablePaths: WorktreeDisposablePaths.pipe(Schema.withDecodingDefault(() => [])),
  /** Master switch for agent browser and computer tools. */
  enableAgentBrowserAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  /** Non-loopback hosts agents may open in the preview. Empty keeps the preview localhost-only. */
  previewExternalHosts: PreviewExternalHosts.pipe(Schema.withDecodingDefault(() => [])),
  /** Launch Claude sessions with Claude in Chrome. Off by default. */
  enableClaudeInChrome: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** Let Codex use Chrome through the ChatGPT extension, via F5's proxy. Off by default. */
  enableCodexChrome: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  computerUseBackend: Schema.Literals(["auto", "f5"]).pipe(
    Schema.withDecodingDefault(() => "auto" as const),
  ),
  /**
   * Global only. "background" lets agents act inside granted apps while the user works
   * elsewhere; it is the default and forces F5's native backend. Foreground keeps the
   * idle-only behaviour.
   */
  computerUseExecutionMode: ComputerUseExecutionMode.pipe(
    Schema.withDecodingDefault(() => "background" as const),
  ),
  /** Global within this profile. Fast masking can miss fields omitted by accessibility. */
  computerUsePasswordMasking: ComputerPasswordMasking.pipe(
    Schema.withDecodingDefault(() => "conservative" as const),
  ),
  /** Allow agents to request control of apps. Each app still requires approval. */
  enableAgentComputerUse: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  autoPullDefaultBranch: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** Extends existing GitHub shell PR linking to GitLab; opt-in automatic behavior. */
  autoLinkShellCreatedMergeRequests: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** Upstream tracking schedule and models. Local only; a checked-in file never sets it. */
  upstreamPorts: UpstreamPortsSettings.pipe(Schema.withDecodingDefault(() => ({}))),
  /** How far agents take approved work on their own. Local only; a checked-in file never sets it. */
  shipPolicy: ShipPolicy.pipe(Schema.withDecodingDefault(() => ({}))),
  /**
   * How GitHub API requests travel: f5's HTTP client, or `gh api` as before
   * the HTTP move. "gh" is a fallback kept for one release.
   */
  githubTransport: GitHubTransport.pipe(Schema.withDecodingDefault(() => "http" as const)),

  // Legacy single-instance-per-driver settings. Continues to be the source
  // of truth until `providerInstances` (below) lands per-driver migration
  // shims and the server starts hydrating instances from it. Driver-specific
  // schemas live here for the duration of the migration; once each driver
  // owns its config in its own package, this struct shrinks to nothing and
  // is removed entirely.
  providers: Schema.Struct({
    codex: CodexSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    claudeAgent: ClaudeSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    cursor: CursorSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    opencode: OpenCodeSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    grok: GrokSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    antigravity: LegacyAntigravitySettings.pipe(Schema.withDecodingDefault(() => ({}))),
    muse: MuseSettings.pipe(Schema.withDecodingDefault(() => ({}))),
  }).pipe(Schema.withDecodingDefault(() => ({}))),
  // New driver-agnostic instance map. Keyed by `ProviderInstanceId`; values
  // are `ProviderInstanceConfig` envelopes. The driver-specific config blob
  // is `Schema.Unknown` at this layer so envelopes with unknown drivers
  // (forks, downgrades, in-flight PR branches) round-trip without loss.
  // See providerInstance.ts for the forward/backward compatibility invariant.
  providerInstances: Schema.Record(ProviderInstanceId, ProviderInstanceConfig).pipe(
    Schema.withDecodingDefault(() => ({})),
  ),
  observability: ObservabilitySettings.pipe(Schema.withDecodingDefault(() => ({}))),
  prHub: PrHubSettings.pipe(Schema.withDecodingDefault(() => ({}))),
  scheduledTasks: Schema.Struct({
    epoch: Schema.Int.pipe(Schema.withDecodingDefault(() => 0)),
    cutoverAt: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(() => null)),
    enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
    maxConcurrentRuns: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })).pipe(
      Schema.withDecodingDefault(() => 2),
    ),
  }).pipe(Schema.withDecodingDefault(() => ({}))),
  agentBridge: AgentBridgeSettings.pipe(Schema.withDecodingDefault(() => ({}))),
}).check(
  Schema.makeFilter((settings) =>
    Object.keys(settings.textGenerators).every(
      (id) => !Object.hasOwn(settings.providerInstances, id),
    ),
  ),
);
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = Schema.decodeSync(ServerSettings)({});

export class ServerSettingsError extends Schema.TaggedErrorClass<ServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect),
  },
) {
  override get message(): string {
    return `Server settings error at ${this.settingsPath}: ${this.detail}`;
  }
}

// ── Unified type ─────────────────────────────────────────────────────

export type UnifiedSettings = ServerSettings & ClientSettings;
export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  ...DEFAULT_CLIENT_SETTINGS,
};

// ── Server Settings Patch (replace with a Schema.deepPartial if available) ──────────────────────────────────────────

const ModelSelectionPatch = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(ProviderOptionSelections),
});

const CodexSettingsPatch = Schema.Struct({
  modelProvider: Schema.optionalKey(TrimmedNonEmptyString),
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(Schema.String),
  homePath: Schema.optionalKey(Schema.String),
  shadowHomePath: Schema.optionalKey(Schema.String),
  launchArgs: Schema.optionalKey(Schema.String),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

const ClaudeSettingsPatch = Schema.Struct({
  autoCompactWindow: Schema.optionalKey(ClaudeAutoCompactWindow),
  promptSuggestions: Schema.optionalKey(Schema.Boolean),
  enableFileCheckpointing: Schema.optionalKey(Schema.Boolean),
  nativeCompaction: Schema.optionalKey(Schema.Boolean),
  resumeCompactionPrompt: Schema.optionalKey(Schema.Boolean),
  confineWritesToWorkspace: Schema.optionalKey(Schema.Boolean),
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(Schema.String),
  homePath: Schema.optionalKey(Schema.String),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
  launchArgs: Schema.optionalKey(Schema.String),
});

const CursorSettingsPatch = Schema.Struct({
  harness: Schema.optionalKey(CursorHarness),
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(Schema.String),
  apiEndpoint: Schema.optionalKey(Schema.String),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

const OpenCodeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(Schema.String),
  serverUrl: Schema.optionalKey(Schema.String),
  serverPassword: Schema.optionalKey(Schema.String),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

const GrokSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(Schema.String),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

const MuseSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(Schema.String),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

const PrHubSettingsPatch = Schema.Struct({
  discoverNotifications: Schema.optionalKey(Schema.Boolean),
  pollIntervalSeconds: Schema.optionalKey(PrHubPollIntervalSeconds),
  excludeRepos: Schema.optionalKey(Schema.Array(Schema.String)),
  staleAfterDays: Schema.optionalKey(PrHubStaleAfterDays),
  directReviewTeams: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const ServerSettingsPatch = Schema.Struct({
  resourceHistoryLogging: Schema.optionalKey(Schema.Boolean),
  agentProcessPriority: Schema.optionalKey(AgentProcessPriority),
  agentIdleStopMinutes: Schema.optionalKey(AgentIdleStopMinutes),
  agentMemoryStopGiB: Schema.optionalKey(AgentMemoryStopGiB),
  environmentThemes: Schema.optionalKey(EnvironmentThemes),
  environmentThemeSelection: Schema.optionalKey(EnvironmentThemeSelection),
  mobileAccess: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      port: Schema.optionalKey(Schema.NullOr(MobileAccessPort)),
      advertisedHost: Schema.optionalKey(Schema.NullOr(Schema.String)),
      confirmedInterface: Schema.optionalKey(Schema.NullOr(Schema.String)),
      apns: Schema.optionalKey(MobileApnsConfig),
    }),
  ),
  keepAwakeWhileAgentsWork: Schema.optionalKey(Schema.Boolean),
  htmlRenderInteractivity: Schema.optionalKey(Schema.Boolean),
  textGenerators: Schema.optionalKey(Schema.Record(TextGeneratorId, TextGeneratorConfig)),
  removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
  autoSettleOnPullRequestMerge: Schema.optionalKey(Schema.Boolean),
  autoSettleAfterDays: Schema.optionalKey(AutoSettleAfterDays),
  autoSettleKeepPullRequests: Schema.optionalKey(Schema.Boolean),
  usagePriceOverrides: Schema.optionalKey(Schema.Array(UsagePriceOverride)),
  usageLocalProviderHistory: Schema.optionalKey(Schema.Boolean),
  usageCursorAccountHistory: Schema.optionalKey(Schema.Boolean),
  usageListPricing: Schema.optionalKey(Schema.Boolean),
  /** Replaces every mapping. */
  usageModelAliases: Schema.optionalKey(UsageModelAliases),
  usageHistoryRetentionDays: Schema.optionalKey(UsageHistoryRetention),
  usageMonthlyBudget: Schema.optionalKey(Schema.NullOr(UsageMonthlyBudget)),
  usageBackgroundSampling: Schema.optionalKey(Schema.Boolean),
  endpointSafeCommands: Schema.optionalKey(Schema.Boolean),
  experimentalThreadOrchestrator: Schema.optionalKey(Schema.Boolean),
  autoResumeUsageLimitedThreads: Schema.optionalKey(Schema.Boolean),
  resumeActiveTurnsAfterRestart: Schema.optionalKey(Schema.Boolean),
  defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  worktreeSubmodules: Schema.optionalKey(WorktreeSubmodules),
  projectSettingsOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(keepUnknownOverrideKeys(ProjectSettingsOverrides))),
  ),
  gitAuthorName: Schema.optionalKey(Schema.String),
  gitAuthorEmail: Schema.optionalKey(Schema.String),
  // Server settings
  enableClaudePromptSuggestions: Schema.optionalKey(Schema.Boolean),
  enableAssistantStreaming: Schema.optionalKey(Schema.Boolean),
  enableProviderUpdateChecks: Schema.optionalKey(Schema.Boolean),
  enableRemoteModelManifest: Schema.optionalKey(Schema.Boolean),
  defaultThreadEnvMode: Schema.optionalKey(ThreadEnvMode),
  addProjectBaseDirectory: Schema.optionalKey(Schema.String),
  projectsRoot: Schema.optionalKey(Schema.String),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  threadTitleInstructions: Schema.optionalKey(TrimmedString),
  sessionNotesModelSelection: Schema.optionalKey(ModelSelectionPatch),
  reviewGuideModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  prHubDefaultMergeMethod: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["squash", "merge", "rebase"])),
  ),
  sourceControlWriting: Schema.optionalKey(SourceControlWritingSettingsPatch),
  scheduledBackupsEnabled: Schema.optionalKey(Schema.Boolean),
  databaseSnapshotsEnabled: Schema.optionalKey(Schema.Boolean),
  storageCleanup: Schema.optionalKey(StorageCleanupSettingsPatch),
  storageDiscovery: Schema.optionalKey(StorageDiscoverySettings),
  worktreesDirectory: Schema.optionalKey(TrimmedString),
  worktreeCleanup: Schema.optionalKey(Schema.NullOr(WorktreeCleanup)),
  worktreeDisposablePaths: Schema.optionalKey(WorktreeDisposablePaths),
  enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
  previewExternalHosts: Schema.optionalKey(PreviewExternalHosts),
  enableClaudeInChrome: Schema.optionalKey(Schema.Boolean),
  enableCodexChrome: Schema.optionalKey(Schema.Boolean),
  enableAgentComputerUse: Schema.optionalKey(Schema.Boolean),
  computerUseBackend: Schema.optionalKey(Schema.Literals(["auto", "f5"])),
  computerUseExecutionMode: Schema.optionalKey(ComputerUseExecutionMode),
  computerUsePasswordMasking: Schema.optionalKey(ComputerPasswordMasking),
  autoLinkShellCreatedMergeRequests: Schema.optionalKey(Schema.Boolean),
  autoPullDefaultBranch: Schema.optionalKey(Schema.Boolean),
  upstreamPorts: Schema.optionalKey(UpstreamPortsSettingsPatch),
  shipPolicy: Schema.optionalKey(ShipPolicyPatch),
  githubTransport: Schema.optionalKey(GitHubTransport),
  observability: Schema.optionalKey(
    Schema.Struct({
      otlpTracesUrl: Schema.optionalKey(Schema.String),
      otlpMetricsUrl: Schema.optionalKey(Schema.String),
      otlpHeaders: Schema.optionalKey(OtlpHeaders),
    }),
  ),
  prHub: Schema.optionalKey(PrHubSettingsPatch),
  scheduledTasks: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      maxConcurrentRuns: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
      ),
    }),
  ),
  agentBridge: Schema.optionalKey(AgentBridgeSettingsPatch),
  providers: Schema.optionalKey(
    Schema.Struct({
      codex: Schema.optionalKey(CodexSettingsPatch),
      claudeAgent: Schema.optionalKey(ClaudeSettingsPatch),
      cursor: Schema.optionalKey(CursorSettingsPatch),
      opencode: Schema.optionalKey(OpenCodeSettingsPatch),
      grok: Schema.optionalKey(GrokSettingsPatch),
      muse: Schema.optionalKey(MuseSettingsPatch),
      antigravity: Schema.optionalKey(
        Schema.Struct({
          enabled: Schema.optionalKey(Schema.Boolean),
          customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
          nativeCompaction: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  ),
  // Whole-map replacement for the new instance config. Patching individual
  // entries is intentionally out of scope: the map is small, and partial
  // patches risk leaving driver-specific config in a half-merged state.
  // The web UI sends a fully-formed map every time it edits this field.
  providerInstances: Schema.optionalKey(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

export const PROJECT_SCOPED_SERVER_SETTING_KEYS = [
  "providerInstances",
  "autoSettleOnPullRequestMerge",
  "autoSettleAfterDays",
  "autoSettleKeepPullRequests",
  "resumeActiveTurnsAfterRestart",
  "autoResumeUsageLimitedThreads",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "worktreeSubmodules",
  "textGenerationModelSelection",
  "threadTitleInstructions",
  "sourceControlWriting",
  "enableClaudePromptSuggestions",
  "enableAssistantStreaming",
  "prHubDefaultMergeMethod",
  "worktreeCleanup",
  "worktreeDisposablePaths",
  "enableAgentBrowserAccess",
  "previewExternalHosts",
  "enableClaudeInChrome",
  "enableCodexChrome",
  "enableAgentComputerUse",
  "autoPullDefaultBranch",
  "upstreamPorts",
  "shipPolicy",
] as const satisfies ReadonlyArray<keyof ServerSettings>;
export type ProjectScopedServerSettingKey = (typeof PROJECT_SCOPED_SERVER_SETTING_KEYS)[number];
export const ProjectSettingSource = Schema.Literals([
  "project",
  "legacy-project",
  "f5.json",
  "t3.json",
  "global",
  "default",
]);
export const ProjectSkillScanWarning = Schema.Struct({
  scope: ProjectSkillScope,
  commandName: Schema.String,
  path: Schema.String,
  reason: Schema.String,
});
export type ProjectSkillScanWarning = typeof ProjectSkillScanWarning.Type;
export const ProjectSettingsResult = Schema.Struct({
  ignoredCheckedIn: Schema.optional(
    Schema.Record(
      Schema.Literals(PROJECT_SCOPED_SERVER_SETTING_KEYS),
      Schema.optionalKey(
        Schema.Struct({
          requested: Schema.Unknown,
          sourceFile: Schema.Literals(["f5.json", "t3.json"]),
        }),
      ),
    ),
  ),
  skillScanWarnings: Schema.optional(Schema.Array(ProjectSkillScanWarning)),
  settings: ServerSettings,
  sources: Schema.Record(Schema.Literals(PROJECT_SCOPED_SERVER_SETTING_KEYS), ProjectSettingSource),
  overrides: keepUnknownOverrideKeys(ProjectSettingsOverrides),
});
export type ProjectSettingsResult = typeof ProjectSettingsResult.Type;
export const MigrateClientSettingInput = Schema.Union([
  Schema.Struct({ key: Schema.Literal("defaultThreadEnvMode"), value: ThreadEnvMode }),
  Schema.Struct({ key: Schema.Literal("enableAssistantStreaming"), value: Schema.Boolean }),
]);
export type MigrateClientSettingInput = typeof MigrateClientSettingInput.Type;
export const MigrateClientSettingResult = Schema.Struct({
  applied: Schema.Boolean,
  currentValue: Schema.Union([ThreadEnvMode, Schema.Boolean]),
});
export type MigrateClientSettingResult = typeof MigrateClientSettingResult.Type;
