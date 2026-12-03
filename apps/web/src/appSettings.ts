import { useCallback, useMemo, useSyncExternalStore } from "react";
import { Effect, Option, Schema, SchemaTransformation } from "effect";
import {
  AppIconId,
  CLAUDE_SUBAGENT_EFFORT_OPTIONS,
  type ClaudeSubagentEffort,
  DEFAULT_APP_ICON_ID,
  DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER,
  isKnownProviderKind,
  PROJECT_LIST_ENTRIES_DEFAULT_LIMIT,
  PROJECT_LIST_ENTRIES_MAX_LIMIT,
  ProviderInstanceId,
  ProviderKind as ProviderKindSchema,
  TrimmedNonEmptyString,
  type ProviderKind,
} from "@t3tools/contracts";
import { getDefaultModel, getModelOptions, normalizeModelSlug } from "@t3tools/shared/model";
import { replaceEqualDeep } from "@tanstack/react-query";
import {
  dispatchLocalStorageChange,
  readLocalStorageRawItem,
  setLocalStorageItem,
  subscribeLocalStorageKey,
  useLocalStorage,
} from "./hooks/useLocalStorage";
import {
  CHAT_FONT_SIZE_DEFAULT,
  CHAT_FONT_SIZE_MAX,
  CHAT_FONT_SIZE_MIN,
  FONT_FAMILY_PREFERENCE_MAX_LENGTH,
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  UI_FONT_SIZE_DEFAULT,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  CHAT_CONTENT_WIDTH_DEFAULT,
  CHAT_CONTENT_WIDTH_OPTIONS,
  type ChatContentWidth,
  clampFontSize,
  normalizeAppearanceSettings,
  normalizeChatContentWidth,
  normalizeFontFamilyPreference,
} from "./appearanceSettings";
import { DEFAULT_THEME_ID } from "./themePalette";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  deriveNotificationPreferences,
  normalizeNotificationPreferences,
  NotificationPreferencesSchema,
  TOAST_POSITIONS,
} from "./notificationCenter/preferences";
import {
  DEFAULT_SNOOZE_PRESETS,
  MAX_SNOOZE_PRESETS,
  normalizeSnoozePresets,
  SnoozePresetSettingSchema,
} from "./lib/snoozePresets";
import {
  MAX_PR_SAVED_VIEWS,
  normalizePrSavedViews,
  PrSavedViewSettingSchema,
} from "./lib/prSavedViews";

export const APP_SETTINGS_STORAGE_KEY = "t3code:app-settings:v1";
const CURRENT_THEME_PALETTE_VERSION = 2 as const;
const MAX_CUSTOM_MODEL_COUNT = 32;
export const MAX_CUSTOM_MODEL_LENGTH = 256;
export const CLAUDE_SUBAGENT_MODEL_INHERIT = "inherit";
export const TIMESTAMP_FORMAT_OPTIONS = ["locale", "12-hour", "24-hour"] as const;
export type TimestampFormat = (typeof TIMESTAMP_FORMAT_OPTIONS)[number];
export const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";
export const RUNTIME_WARNING_VISIBILITY_OPTIONS = ["hidden", "summarized", "full"] as const;
export type RuntimeWarningVisibility = (typeof RUNTIME_WARNING_VISIBILITY_OPTIONS)[number];
export const WORK_LOG_MODE_OPTIONS = ["essential", "diagnostics"] as const;
export const SCREEN_READER_ANNOUNCEMENT_OPTIONS = ["status", "messages", "everything"] as const;
export type ScreenReaderAnnouncements = (typeof SCREEN_READER_ANNOUNCEMENT_OPTIONS)[number];
export type WorkLogMode = (typeof WORK_LOG_MODE_OPTIONS)[number];
export const WORK_LOG_FILTER_OPTIONS = ["all", "tools", "hooks", "issues"] as const;
export type WorkLogFilter = (typeof WORK_LOG_FILTER_OPTIONS)[number];
/** How the timeline follows new content at the end. Reduced motion always jumps. */
export const TIMELINE_FOLLOW_MOTION_OPTIONS = ["smooth", "instant"] as const;
export type TimelineFollowMotion = (typeof TIMELINE_FOLLOW_MOTION_OPTIONS)[number];
export const ONBOARDING_LITE_STATUS_OPTIONS = [
  "eligible",
  "dismissed",
  "completed",
  "reopened",
] as const;
export type OnboardingLiteStatus = (typeof ONBOARDING_LITE_STATUS_OPTIONS)[number];
export interface FavoriteModel {
  providerKind: ProviderKind;
  modelId: string;
}

// Excluded intentionally: keys whose preset value stays the same across every
// named profile should not force the UI into Custom when toggled.
export const DISPLAY_PROFILE_KEYS = [
  "expandWorkflowThreadsByDefault",
  "showAgentCommandTranscripts",
  "alwaysExpandAgentCommandTranscripts",
  "expandMcpToolCalls",
  "expandMcpToolCallCardsByDefault",
  "showFileChangeDiffsInline",
  "showReasoningExpanded",
  "runtimeWarningVisibility",
  "showProviderRuntimeMetadata",
  "collapseCompletedWorkLogs",
] as const;
export type DisplayProfileKey = (typeof DISPLAY_PROFILE_KEYS)[number];
export const DISPLAY_PROFILE_NAMES = ["minimal", "balanced", "detailed"] as const;
export type DisplayProfileName = (typeof DISPLAY_PROFILE_NAMES)[number];
export type DisplayProfile = DisplayProfileName | "custom";
export const DISPLAY_PROFILE_LABELS: Record<DisplayProfileName, string> = {
  minimal: "Minimal",
  balanced: "Balanced",
  detailed: "Detailed",
};
export const DISPLAY_PROFILE_DESCRIPTIONS: Record<DisplayProfile, string> = {
  minimal: "Condense the chat view to the least amount of inline detail.",
  balanced: "Keep a balance between compact logs and useful detail.",
  detailed: "Show the fullest inline view of transcripts, diffs, warnings, and metadata.",
  custom: "A manual mix of display settings.",
};
export const DISPLAY_PROFILE_CUSTOM_WARNING =
  "Selecting a preset will overwrite your custom display settings.";
const DEFAULT_SHOW_REASONING_EXPANDED = false;
const DEFAULT_RUNTIME_WARNING_VISIBILITY: RuntimeWarningVisibility = "summarized";
export const SIDEBAR_THREAD_PREVIEW_COUNT_MIN = 1;
export const SIDEBAR_THREAD_PREVIEW_COUNT_MAX = 15;
export const SIDEBAR_THREAD_PREVIEW_COUNT_DEFAULT = 6;
/** Days without activity before a sidebar thread folds into "N older"; 0 turns folding off. */
export const SIDEBAR_OLDER_THREAD_DAYS_OPTIONS = [0, 3, 7, 14, 30] as const;
export type SidebarOlderThreadDays = (typeof SIDEBAR_OLDER_THREAD_DAYS_OPTIONS)[number];
export const SIDEBAR_OLDER_THREAD_DAYS_DEFAULT: SidebarOlderThreadDays = 7;
export const WORKSPACE_FILE_TREE_ENTRY_LIMIT_MIN = 5_000;
export const WORKSPACE_FILE_TREE_ENTRY_LIMIT_DEFAULT = PROJECT_LIST_ENTRIES_DEFAULT_LIMIT;
export const WORKSPACE_FILE_TREE_ENTRY_LIMIT_MAX = PROJECT_LIST_ENTRIES_MAX_LIMIT;
export const WORKSPACE_FILE_TREE_ENTRY_LIMIT_OPTIONS = [
  5_000, 10_000, 25_000, 50_000, 100_000,
] as const;
export const GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_DEFAULT = 60;
export const GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_MIN = 0;
export const GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_ENABLED_MIN = 5;
export const GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_MAX = 3600;
const BUILT_IN_MODEL_SLUGS_BY_PROVIDER: Record<ProviderKind, ReadonlySet<string>> = {
  codex: new Set(getModelOptions("codex").map((option) => option.slug)),
  claudeAgent: new Set(getModelOptions("claudeAgent").map((option) => option.slug)),
  cursor: new Set(getModelOptions("cursor").map((option) => option.slug)),
  opencode: new Set(getModelOptions("opencode").map((option) => option.slug)),
  grok: new Set(getModelOptions("grok").map((option) => option.slug)),
  antigravity: new Set(getModelOptions("antigravity").map((option) => option.slug)),
  muse: new Set(getModelOptions("muse").map((option) => option.slug)),
  acp: new Set(getModelOptions("acp").map((option) => option.slug)),
  pi: new Set(getModelOptions("pi").map((option) => option.slug)),
};

type PersistedAppSettingsValue = Record<string, unknown> & {
  readonly showClaudeRuntimeMetadata?: boolean;
  readonly showProviderRuntimeMetadata?: boolean;
  readonly onboardingLiteStatus?: unknown;
  readonly favoriteModels?: unknown;
  readonly favorites?: unknown;
  readonly recentModels?: unknown;
  readonly providerModelPreferences?: unknown;
  readonly enableGitStatusAutoRefresh?: unknown;
  readonly gitStatusAutoRefreshIntervalSeconds?: unknown;
  readonly enablePrAttentionNotifications?: unknown;
  readonly workspaceFileTreeEntryLimit?: unknown;
  readonly uiFontFamily?: unknown;
  readonly uiFontSize?: unknown;
  readonly chatFontFamily?: unknown;
  readonly chatFontSize?: unknown;
  readonly monoFontFamily?: unknown;
  readonly terminalFontSize?: unknown;
  readonly themeId?: unknown;
  readonly themePaletteVersion?: unknown;
  readonly chatContentWidth?: unknown;
  readonly chatContentWidthAutoMigrated?: unknown;
  readonly customThemes?: unknown;
  collapseCompletedWorkLogs?: unknown;
};

const ClaudeProjectSettingsSchema = Schema.Struct({
  subagentsEnabled: Schema.Boolean.pipe(Schema.withConstructorDefault(() => Option.some(true))),
  subagentModel: Schema.String.check(Schema.isMaxLength(MAX_CUSTOM_MODEL_LENGTH)).pipe(
    Schema.withConstructorDefault(() => Option.some(CLAUDE_SUBAGENT_MODEL_INHERIT)),
  ),
  /** Absent keeps Claude's default (a sub-agent on another model uses that model's effort). */
  subagentEffort: Schema.optionalKey(Schema.Literals(CLAUDE_SUBAGENT_EFFORT_OPTIONS)),
});
export type ClaudeProjectSettings = typeof ClaudeProjectSettingsSchema.Type;
/** A sub-agent settings change; `subagentEffort: undefined` returns to Claude's default. */
export interface ClaudeSubagentSettingsPatch {
  readonly subagentsEnabled?: boolean;
  readonly subagentModel?: string;
  readonly subagentEffort?: ClaudeSubagentEffort | undefined;
}

const FavoriteModelSchema = Schema.Struct({
  providerKind: ProviderKindSchema,
  modelId: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_CUSTOM_MODEL_LENGTH)),
});

const SidebarThreadPreviewCountSchema = Schema.Union([Schema.Number, Schema.String]).pipe(
  Schema.decodeTo(
    Schema.Number,
    SchemaTransformation.transformOrFail({
      decode: (value) => {
        const numberValue = typeof value === "string" ? Number(value) : value;
        if (!Number.isFinite(numberValue)) {
          return Effect.succeed(SIDEBAR_THREAD_PREVIEW_COUNT_DEFAULT);
        }
        return Effect.succeed(
          Math.max(
            SIDEBAR_THREAD_PREVIEW_COUNT_MIN,
            Math.min(SIDEBAR_THREAD_PREVIEW_COUNT_MAX, Math.round(numberValue)),
          ),
        );
      },
      encode: (value) => Effect.succeed(value),
    }),
  ),
  Schema.withConstructorDefault(() => Option.some(SIDEBAR_THREAD_PREVIEW_COUNT_DEFAULT)),
  Schema.withDecodingDefault(() => SIDEBAR_THREAD_PREVIEW_COUNT_DEFAULT),
);

const GitStatusAutoRefreshIntervalSecondsSchema = Schema.Union([
  Schema.Number,
  Schema.String,
  Schema.Boolean,
]).pipe(
  Schema.decodeTo(
    Schema.Number,
    SchemaTransformation.transformOrFail({
      decode: (value) => {
        return Effect.succeed(normalizeGitStatusAutoRefreshIntervalSeconds(value));
      },
      encode: (value) => Effect.succeed(value),
    }),
  ),
  Schema.withConstructorDefault(() =>
    Option.some(GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_DEFAULT),
  ),
  Schema.withDecodingDefault(() => GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_DEFAULT),
);

const WorkspaceFileTreeEntryLimitSchema = Schema.Union([Schema.Number, Schema.String]).pipe(
  Schema.decodeTo(
    Schema.Number,
    SchemaTransformation.transformOrFail({
      decode: (value) => {
        return Effect.succeed(normalizeWorkspaceFileTreeEntryLimit(value));
      },
      encode: (value) => Effect.succeed(value),
    }),
  ),
  Schema.withConstructorDefault(() => Option.some(WORKSPACE_FILE_TREE_ENTRY_LIMIT_DEFAULT)),
  Schema.withDecodingDefault(() => WORKSPACE_FILE_TREE_ENTRY_LIMIT_DEFAULT),
);

function appearanceFontSizeSchema(minimum: number, maximum: number, fallback: number) {
  return Schema.Union([Schema.Number, Schema.String]).pipe(
    Schema.decodeTo(
      Schema.Number,
      SchemaTransformation.transformOrFail({
        decode: (value) => Effect.succeed(clampFontSize(value, minimum, maximum, fallback)),
        encode: (value) => Effect.succeed(value),
      }),
    ),
    Schema.withConstructorDefault(() => Option.some(fallback)),
    Schema.withDecodingDefault(() => fallback),
  );
}

const FontFamilyPreferenceSchema = Schema.String.check(
  Schema.isMaxLength(FONT_FAMILY_PREFERENCE_MAX_LENGTH),
).pipe(
  Schema.withConstructorDefault(() => Option.some("")),
  Schema.withDecodingDefault(() => ""),
);

const UiFontSizeSchema = appearanceFontSizeSchema(
  UI_FONT_SIZE_MIN,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_DEFAULT,
);
const ChatFontSizeSchema = appearanceFontSizeSchema(
  CHAT_FONT_SIZE_MIN,
  CHAT_FONT_SIZE_MAX,
  CHAT_FONT_SIZE_DEFAULT,
);
const TerminalFontSizeSchema = appearanceFontSizeSchema(
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_DEFAULT,
);

function normalizeRuntimeWarningVisibility(value: unknown): RuntimeWarningVisibility {
  if (value === "hidden" || value === "summarized" || value === "full") {
    return value;
  }
  return DEFAULT_RUNTIME_WARNING_VISIBILITY;
}

function normalizeSidebarOlderThreadDays(value: unknown): SidebarOlderThreadDays {
  return (
    SIDEBAR_OLDER_THREAD_DAYS_OPTIONS.find((option) => option === value) ??
    SIDEBAR_OLDER_THREAD_DAYS_DEFAULT
  );
}

function normalizeGitStatusAutoRefreshIntervalSeconds(value: unknown): number {
  if (typeof value === "boolean") {
    return value ? GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_DEFAULT : 0;
  }

  const numberValue = typeof value === "string" ? Number(value) : value;
  if (typeof numberValue !== "number" || !Number.isFinite(numberValue)) {
    return GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_DEFAULT;
  }

  const rounded = Math.round(numberValue);
  if (rounded <= GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_MIN) {
    return 0;
  }

  return Math.max(
    GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_ENABLED_MIN,
    Math.min(GIT_STATUS_AUTO_REFRESH_INTERVAL_SECONDS_MAX, rounded),
  );
}

function normalizeWorkspaceFileTreeEntryLimit(value: unknown): number {
  const numberValue = typeof value === "string" ? Number(value) : value;
  if (typeof numberValue !== "number" || !Number.isFinite(numberValue)) {
    return WORKSPACE_FILE_TREE_ENTRY_LIMIT_DEFAULT;
  }

  return Math.max(
    WORKSPACE_FILE_TREE_ENTRY_LIMIT_MIN,
    Math.min(WORKSPACE_FILE_TREE_ENTRY_LIMIT_MAX, Math.round(numberValue)),
  );
}

function normalizeOnboardingLiteStatus(value: unknown): OnboardingLiteStatus {
  if (
    value === "eligible" ||
    value === "dismissed" ||
    value === "completed" ||
    value === "reopened"
  ) {
    return value;
  }
  return "eligible";
}

export const WINDOW_TITLE_DETAIL_OPTIONS = ["project", "thread"] as const;
export type WindowTitleDetail = (typeof WINDOW_TITLE_DETAIL_OPTIONS)[number];

export const AppSettingsSchema = Schema.Struct({
  pullRequestLinksOpenInApp: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
    Schema.withDecodingDefault(() => true),
  ),
  linkOpenTarget: Schema.Literals(["system", "preview"]).pipe(
    Schema.withConstructorDefault(() => Option.some("system" as const)),
    Schema.withDecodingDefault(() => "system" as const),
  ),
  previewDefaults: Schema.Struct({
    zoomFactor: Schema.Number.check(Schema.isBetween({ minimum: 0.25, maximum: 3 })),
    muted: Schema.Boolean,
    colorScheme: Schema.Literals(["system", "light", "dark"]),
  }).pipe(
    Schema.withConstructorDefault(() =>
      Option.some({ zoomFactor: 1, muted: false, colorScheme: "system" as const }),
    ),
    Schema.withDecodingDefault(() => ({
      zoomFactor: 1,
      muted: false,
      colorScheme: "system" as const,
    })),
  ),
  snapShotEnabled: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  snapShotShortcut: Schema.String.check(Schema.isMaxLength(100)).pipe(
    Schema.withConstructorDefault(() => Option.some("Alt+Shift+Command+S")),
    Schema.withDecodingDefault(() => "Alt+Shift+Command+S"),
  ),
  prHubAccountId: Schema.NullOr(Schema.String).pipe(
    Schema.withConstructorDefault(() => Option.some(null)),
    Schema.withDecodingDefault(() => null),
  ),
  usageTab: Schema.Literals(["activity", "limits", "pricing"]).pipe(
    Schema.withConstructorDefault(() => Option.some("activity" as const)),
    Schema.withDecodingDefault(() => "activity" as const),
  ),
  persistentUsageLimits: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  usageRange: Schema.Literals(["24h", "7d", "30d", "90d"]).pipe(
    Schema.withConstructorDefault(() => Option.some("7d" as const)),
    Schema.withDecodingDefault(() => "7d" as const),
  ),
  // Stored as the hidden set so providers added later show by default.
  usageHiddenProviders: Schema.Array(Schema.String).pipe(
    Schema.withConstructorDefault(() => Option.some([])),
    Schema.withDecodingDefault(() => []),
  ),
  composerCollapseOnScroll: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
    Schema.withDecodingDefault(() => true),
  ),
  composerRichTextEnabled: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
    Schema.withDecodingDefault(() => true),
  ),
  followUpBehavior: Schema.Literals(["queue", "steer"]).pipe(
    Schema.withConstructorDefault(() => Option.some("queue" as const)),
    Schema.withDecodingDefault(() => "queue" as const),
  ),
  sendShortcut: Schema.Literals(["enter", "mod-enter-multiline", "mod-enter"]).pipe(
    Schema.withConstructorDefault(() => Option.some("enter")),
    Schema.withDecodingDefault(() => "enter" as const),
  ),
  codexBinaryPath: Schema.String.check(Schema.isMaxLength(4096)).pipe(
    Schema.withConstructorDefault(() => Option.some("")),
  ),
  codexHomePath: Schema.String.check(Schema.isMaxLength(4096)).pipe(
    Schema.withConstructorDefault(() => Option.some("")),
  ),
  claudeBinaryPath: Schema.String.check(Schema.isMaxLength(4096)).pipe(
    Schema.withConstructorDefault(() => Option.some("")),
  ),
  uiFontFamily: FontFamilyPreferenceSchema,
  uiFontSize: UiFontSizeSchema,
  chatFontFamily: FontFamilyPreferenceSchema,
  chatFontSize: ChatFontSizeSchema,
  monoFontFamily: FontFamilyPreferenceSchema,
  terminalFontSize: TerminalFontSizeSchema,
  chatContentWidth: Schema.Literals(CHAT_CONTENT_WIDTH_OPTIONS).pipe(
    Schema.withConstructorDefault(() => Option.some(CHAT_CONTENT_WIDTH_DEFAULT)),
    Schema.withDecodingDefault(() => CHAT_CONTENT_WIDTH_DEFAULT),
  ),
  // Wide panes put the turn outline and status cards in the space beside the column.
  wideScreenGutters: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
    Schema.withDecodingDefault(() => true),
  ),
  // Windows at least 2400px wide dock Plan or the latest changes when no panel is open.
  autoDockPanels: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
    Schema.withDecodingDefault(() => true),
  ),
  // Set once the old implicit default (Comfortable) has moved to Auto, so a
  // later explicit Comfortable choice is kept. parsePersistedAppSettings owns it.
  chatContentWidthAutoMigrated: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
    Schema.withDecodingDefault(() => true),
  ),
  // Browsers only: the desktop app keeps one choice for every profile (see `appIcon.ts`).
  appIcon: AppIconId.pipe(
    Schema.withConstructorDefault(() => Option.some(DEFAULT_APP_ICON_ID)),
    Schema.withDecodingDefault(() => DEFAULT_APP_ICON_ID),
  ),
  themeId: Schema.String.check(Schema.isMaxLength(74)).pipe(
    Schema.withConstructorDefault(() => Option.some(DEFAULT_THEME_ID)),
    Schema.withDecodingDefault(() => DEFAULT_THEME_ID),
  ),
  themePaletteVersion: Schema.Literal(CURRENT_THEME_PALETTE_VERSION).pipe(
    Schema.withConstructorDefault(() => Option.some(CURRENT_THEME_PALETTE_VERSION)),
    Schema.withDecodingDefault(() => CURRENT_THEME_PALETTE_VERSION),
  ),
  // Custom definitions stay opaque here so invalid imported data can fall back
  // without being deleted. themePalette.ts owns the strict, versioned parser.
  customThemes: Schema.Array(Schema.Unknown).pipe(
    Schema.withConstructorDefault(() => Option.some([])),
    Schema.withDecodingDefault(() => []),
  ),
  tasksPanelAutoOpen: Schema.Boolean.pipe(Schema.withConstructorDefault(() => Option.some(false))),
  expandWorkflowThreadsByDefault: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
  ),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withConstructorDefault(() => Option.some(true))),
  /** The choices every snooze menu offers, listed soonest first. */
  snoozePresets: Schema.Array(SnoozePresetSettingSchema)
    .check(Schema.isMaxLength(MAX_SNOOZE_PRESETS))
    .pipe(
      Schema.withConstructorDefault(() => Option.some(DEFAULT_SNOOZE_PRESETS)),
      Schema.withDecodingDefault(() => DEFAULT_SNOOZE_PRESETS),
    ),
  // Legacy persisted flag. The interval is the source of truth; normalizeAppSettings derives this.
  loadRemoteImagesInChat: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  enableGitStatusAutoRefresh: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
  ),
  gitStatusAutoRefreshIntervalSeconds: GitStatusAutoRefreshIntervalSecondsSchema,
  prHubLastMergeMethods: Schema.Record(
    Schema.String,
    Schema.Literals(["squash", "merge", "rebase"]),
  ).pipe(
    Schema.withConstructorDefault(() => Option.some({})),
    Schema.withDecodingDefault(() => ({})),
  ),
  /** Searches and filters of the Pull requests queue kept as tabs. */
  prHubSavedViews: Schema.Array(PrSavedViewSettingSchema)
    .check(Schema.isMaxLength(MAX_PR_SAVED_VIEWS))
    .pipe(
      Schema.withConstructorDefault(() => Option.some([])),
      Schema.withDecodingDefault(() => []),
    ),
  prHubShowBotComments: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  prHubShowResolvedComments: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  prHubStalledAfterHours: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: 720 }),
  ).pipe(
    Schema.withConstructorDefault(() => Option.some(24)),
    Schema.withDecodingDefault(() => 24),
  ),
  quitShortcutMode: Schema.Literals(["hold", "double-click", "direct"]).pipe(
    Schema.withConstructorDefault(() => Option.some("hold" as const)),
  ),
  notificationMode: Schema.Literals(["off", "system", "sound", "system-and-sound"]).pipe(
    Schema.withConstructorDefault(() => Option.some("system" as const)),
  ),
  inAppThreadNotifications: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
  ),
  showAttentionBadge: Schema.Boolean.pipe(Schema.withConstructorDefault(() => Option.some(false))),
  enableThreadStatusNotifications: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
  ),
  enablePrAttentionNotifications: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
    Schema.withDecodingDefault(() => true),
  ),
  // Per-source delivery. Replaces notificationMode, inAppThreadNotifications and
  // enablePrAttentionNotifications, which stay readable for the migration only.
  notificationPreferences: NotificationPreferencesSchema.pipe(
    Schema.withConstructorDefault(() => Option.some(DEFAULT_NOTIFICATION_PREFERENCES)),
    Schema.withDecodingDefault(() => DEFAULT_NOTIFICATION_PREFERENCES),
  ),
  /** An ISO time, "forever", or null when Do Not Disturb is off. */
  doNotDisturbUntil: Schema.NullOr(Schema.String).pipe(
    Schema.withConstructorDefault(() => Option.some(null)),
    Schema.withDecodingDefault(() => null),
  ),
  /** Approvals and input requests still come through during Do Not Disturb. */
  dndAllowUrgent: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
    Schema.withDecodingDefault(() => true),
  ),
  toastPosition: Schema.Literals(TOAST_POSITIONS).pipe(
    Schema.withConstructorDefault(() => Option.some("top-right" as const)),
    Schema.withDecodingDefault(() => "top-right" as const),
  ),
  timelineFollowMotion: Schema.Literals(TIMELINE_FOLLOW_MOTION_OPTIONS).pipe(
    Schema.withConstructorDefault(() => Option.some("smooth" as const)),
    Schema.withDecodingDefault(() => "smooth" as const),
  ),
  showAgentCommandTranscripts: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
  ),
  alwaysExpandAgentCommandTranscripts: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
  ),
  expandMcpToolCalls: Schema.Boolean.pipe(Schema.withConstructorDefault(() => Option.some(true))),
  expandMcpToolCallCardsByDefault: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
  ),
  showFileChangeDiffsInline: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
  ),
  diffIgnoreWhitespace: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  diffHideTestFiles: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  mathRenderingEnabled: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  diffWordWrap: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  diffFileTreeOrder: Schema.Literals(["folders", "path"]).pipe(
    Schema.withConstructorDefault(() => Option.some("folders")),
    Schema.withDecodingDefault(() => "folders" as const),
  ),
  rightPanelWidths: Schema.Record(Schema.String, Schema.Finite).pipe(
    Schema.withConstructorDefault(() => Option.some({})),
    Schema.withDecodingDefault(() => ({})),
  ),
  diffCollapsedFolders: Schema.Record(Schema.String, Schema.Array(Schema.String)).pipe(
    Schema.withConstructorDefault(() => Option.some({})),
    Schema.withDecodingDefault(() => ({})),
  ),
  diffFileDefaultState: Schema.Literals(["auto", "expanded", "collapsed"]).pipe(
    Schema.withConstructorDefault(() => Option.some("auto")),
    Schema.withDecodingDefault(() => "auto" as const),
  ),
  diffColorPalette: Schema.Literals(["red-green", "blue-orange"]).pipe(
    Schema.withConstructorDefault(() => Option.some("red-green")),
    Schema.withDecodingDefault(() => "red-green" as const),
  ),
  diffRenderMode: Schema.Literals(["stacked", "split"]).pipe(
    Schema.withConstructorDefault(() => Option.some("stacked")),
    Schema.withDecodingDefault(() => "stacked" as const),
  ),
  sidebarThreadPreviewCount: SidebarThreadPreviewCountSchema,
  sidebarOlderThreadDays: Schema.Literals(SIDEBAR_OLDER_THREAD_DAYS_OPTIONS).pipe(
    Schema.withConstructorDefault(() => Option.some(SIDEBAR_OLDER_THREAD_DAYS_DEFAULT)),
    Schema.withDecodingDefault(() => SIDEBAR_OLDER_THREAD_DAYS_DEFAULT),
  ),
  showReasoningExpanded: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(DEFAULT_SHOW_REASONING_EXPANDED)),
  ),
  runtimeWarningVisibility: Schema.Literals(["hidden", "summarized", "full"]).pipe(
    Schema.withConstructorDefault(() => Option.some(DEFAULT_RUNTIME_WARNING_VISIBILITY)),
  ),
  // Collapse a finished turn's work log to a one-line summary once the next
  // user message arrives. The latest turn never collapses under the reader.
  collapseCompletedWorkLogs: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
    Schema.withDecodingDefault(() => true),
  ),
  // Flag turns that missed the provider's prompt cache, and show the thread's
  // cache history in the context meter tooltip.
  showPromptCacheIndicator: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(true)),
    Schema.withDecodingDefault(() => true),
  ),
  proactivePanelsEnabled: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  keepRunningThreadsSynced: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  screenReaderAnnouncements: Schema.Literals(SCREEN_READER_ANNOUNCEMENT_OPTIONS).pipe(
    Schema.withConstructorDefault(() => Option.some("status" as const)),
    Schema.withDecodingDefault(() => "status" as const),
  ),
  workLogMode: Schema.Literals(WORK_LOG_MODE_OPTIONS).pipe(
    Schema.withConstructorDefault(() => Option.some("essential" as const)),
    Schema.withDecodingDefault(() => "essential" as const),
  ),
  workLogFilter: Schema.Literals(WORK_LOG_FILTER_OPTIONS).pipe(
    Schema.withConstructorDefault(() => Option.some("all" as const)),
    Schema.withDecodingDefault(() => "all" as const),
  ),
  // Keep reads, searches and other tool calls of finished turns in the work log instead of
  // only their edits, MCP calls, automation runs and answered questions.
  keepEarlierTurnWork: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
    Schema.withDecodingDefault(() => false),
  ),
  showProviderRuntimeMetadata: Schema.Boolean.pipe(
    Schema.withConstructorDefault(() => Option.some(false)),
  ),
  // Layout only, so it is not one of the display profile keys.
  compactChatLayout: Schema.Boolean.pipe(Schema.withConstructorDefault(() => Option.some(true))),
  onboardingLiteStatus: Schema.Literals(["eligible", "dismissed", "completed", "reopened"]).pipe(
    Schema.withConstructorDefault(() => Option.some("eligible" as const)),
    Schema.withDecodingDefault(() => "eligible" as const),
  ),
  openFileLinksInPanel: Schema.Boolean.pipe(Schema.withConstructorDefault(() => Option.some(true))),
  workspaceFileTreeEntryLimit: WorkspaceFileTreeEntryLimitSchema,
  timestampFormat: Schema.Literals(["locale", "12-hour", "24-hour"]).pipe(
    Schema.withConstructorDefault(() => Option.some(DEFAULT_TIMESTAMP_FORMAT)),
  ),
  /** Window and tab titles show the project by default so thread titles stay out of screen shares. */
  windowTitleDetail: Schema.Literals(WINDOW_TITLE_DETAIL_OPTIONS).pipe(
    Schema.withConstructorDefault(() => Option.some("project" as const)),
    Schema.withDecodingDefault(() => "project" as const),
  ),
  favoriteModels: Schema.Array(FavoriteModelSchema).pipe(
    Schema.withConstructorDefault(() => Option.some([])),
    Schema.withDecodingDefault(() => []),
  ),
  favorites: Schema.Array(
    Schema.Struct({
      provider: ProviderInstanceId,
      model: TrimmedNonEmptyString,
      /** Pinned reasoning effort; makes the favorite a model + effort preset. */
      effort: Schema.optional(TrimmedNonEmptyString),
    }),
  ).pipe(
    Schema.withConstructorDefault(() => Option.some([])),
    Schema.withDecodingDefault(() => []),
  ),
  /** The last few models picked in the model picker, most recent first. */
  recentModels: Schema.Array(
    Schema.Struct({
      provider: ProviderInstanceId,
      model: TrimmedNonEmptyString,
    }),
  ).pipe(
    Schema.withConstructorDefault(() => Option.some([])),
    Schema.withDecodingDefault(() => []),
  ),
  providerModelPreferences: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      hiddenModels: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(() => [])),
      modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(() => [])),
    }),
  ).pipe(
    Schema.withConstructorDefault(() => Option.some({})),
    Schema.withDecodingDefault(() => ({})),
  ),
  dismissedProviderUpdateAdvisories: Schema.Record(
    ProviderInstanceId,
    Schema.String.check(Schema.isMaxLength(64)),
  ).pipe(
    Schema.withConstructorDefault(() => Option.some({})),
    Schema.withDecodingDefault(() => ({})),
  ),
  customCodexModels: Schema.Array(Schema.String).pipe(
    Schema.withConstructorDefault(() => Option.some([])),
  ),
  customClaudeModels: Schema.Array(Schema.String).pipe(
    Schema.withConstructorDefault(() => Option.some([])),
  ),
  customGrokModels: Schema.Array(Schema.String).pipe(
    Schema.withConstructorDefault(() => Option.some([])),
  ),
  /** Sub-agent defaults for every project without its own `claudeProjectSettings` entry. */
  claudeSubagentDefaults: ClaudeProjectSettingsSchema.pipe(
    Schema.withConstructorDefault(() => Option.some(ClaudeProjectSettingsSchema.makeUnsafe({}))),
  ),
  claudeProjectSettings: Schema.Record(Schema.String, ClaudeProjectSettingsSchema).pipe(
    Schema.withConstructorDefault(() => Option.some({})),
  ),
  codexThreadTitleModel: Schema.String.check(Schema.isMaxLength(MAX_CUSTOM_MODEL_LENGTH)).pipe(
    Schema.withConstructorDefault(() => Option.some(DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex)),
  ),
  claudeLaunchArgs: Schema.String.check(Schema.isMaxLength(4096)).pipe(
    Schema.withConstructorDefault(() => Option.some("")),
    Schema.withDecodingDefault(() => ""),
  ),
  addProjectBaseDirectory: Schema.String.check(Schema.isMaxLength(4096)).pipe(
    Schema.withConstructorDefault(() => Option.some("")),
    Schema.withDecodingDefault(() => ""),
  ),
  textGenerationModel: Schema.optional(TrimmedNonEmptyString),
});
export type AppSettings = typeof AppSettingsSchema.Type;
export interface AppModelOption {
  slug: string;
  name: string;
  isCustom: boolean;
  shortName?: string | undefined;
  subProvider?: string | undefined;
}
export type DisplayProfilePatch = Pick<AppSettings, DisplayProfileKey>;

export function buildAppSettingsPatch<K extends keyof AppSettings>(
  keys: readonly K[],
  source: Pick<AppSettings, K>,
): Pick<AppSettings, K> {
  const patch = {} as Pick<AppSettings, K>;
  for (const key of keys) {
    patch[key] = source[key];
  }
  return patch;
}

const DEFAULT_APP_SETTINGS = AppSettingsSchema.makeUnsafe({});
export const DEFAULT_CLAUDE_PROJECT_SETTINGS = ClaudeProjectSettingsSchema.makeUnsafe({});

export function pickDisplayProfileValues(
  settings: Pick<AppSettings, DisplayProfileKey>,
): DisplayProfilePatch {
  return buildAppSettingsPatch(DISPLAY_PROFILE_KEYS, settings);
}

export function buildDisplayProfilePresets(
  defaults: AppSettings,
): Record<DisplayProfileName, DisplayProfilePatch> {
  return {
    minimal: {
      expandWorkflowThreadsByDefault: false,
      showAgentCommandTranscripts: false,
      alwaysExpandAgentCommandTranscripts: false,
      expandMcpToolCalls: false,
      expandMcpToolCallCardsByDefault: false,
      showFileChangeDiffsInline: false,
      showReasoningExpanded: false,
      runtimeWarningVisibility: "hidden",
      showProviderRuntimeMetadata: false,
      collapseCompletedWorkLogs: true,
    },
    balanced: pickDisplayProfileValues(defaults),
    detailed: {
      expandWorkflowThreadsByDefault: true,
      showAgentCommandTranscripts: true,
      alwaysExpandAgentCommandTranscripts: true,
      expandMcpToolCalls: true,
      expandMcpToolCallCardsByDefault: true,
      showFileChangeDiffsInline: true,
      showReasoningExpanded: true,
      runtimeWarningVisibility: "full",
      showProviderRuntimeMetadata: true,
      collapseCompletedWorkLogs: false,
    },
  };
}

/**
 * Settings saved before `collapseCompletedWorkLogs` existed: users already on
 * the Detailed profile keep every work log expanded, so the new default does
 * not silently move them to Custom.
 */
function migrateCollapseCompletedWorkLogs(parsed: PersistedAppSettingsValue): boolean | undefined {
  if (typeof parsed.collapseCompletedWorkLogs === "boolean") {
    return parsed.collapseCompletedWorkLogs;
  }
  const detailed = buildDisplayProfilePresets(DEFAULT_APP_SETTINGS).detailed;
  // Compare after defaults: older payloads omit keys that were added later, and
  // the decoder fills those with their defaults.
  const effective = { ...DEFAULT_APP_SETTINGS, ...parsed };
  const wasDetailed = DISPLAY_PROFILE_KEYS.every(
    (key) => key === "collapseCompletedWorkLogs" || effective[key] === detailed[key],
  );
  return wasDetailed ? false : undefined;
}

const RETIRED_BUNDLED_FONT_FAMILIES = new Set(["dm sans", "dm sans variable"]);

/**
 * DM Sans used to be the bundled default and the first curated choice. It is
 * no longer bundled, so a saved "DM Sans" would quietly render as Inter (or
 * whatever is installed). Settings saved before `collapseCompletedWorkLogs`
 * existed predate the change: reset that value to the default once, and leave
 * later explicit choices alone.
 */
function migrateRetiredFontFamily(parsed: PersistedAppSettingsValue, value: unknown): unknown {
  if (parsed.collapseCompletedWorkLogs !== undefined) return value;
  if (typeof value !== "string") return value;
  return RETIRED_BUNDLED_FONT_FAMILIES.has(value.trim().toLowerCase()) ? "" : value;
}

function normalizeClaudeSubagentModel(value: string | null | undefined): string {
  if (typeof value !== "string") {
    return CLAUDE_SUBAGENT_MODEL_INHERIT;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_CUSTOM_MODEL_LENGTH) {
    return CLAUDE_SUBAGENT_MODEL_INHERIT;
  }
  return trimmed;
}

function claudeSubagentEffortEntry(value: unknown): { subagentEffort?: ClaudeSubagentEffort } {
  return (CLAUDE_SUBAGENT_EFFORT_OPTIONS as ReadonlyArray<unknown>).includes(value)
    ? { subagentEffort: value as ClaudeSubagentEffort }
    : {};
}

function normalizeClaudeProjectSettingsRecord(
  value: Record<string, ClaudeProjectSettings>,
): Record<string, ClaudeProjectSettings> {
  return Object.fromEntries(
    Object.entries(value)
      .map(([projectId, projectSettings]) => {
        const normalizedProjectId = projectId.trim();
        if (!normalizedProjectId) {
          return null;
        }
        return [
          normalizedProjectId,
          {
            subagentsEnabled: projectSettings.subagentsEnabled !== false,
            subagentModel: normalizeClaudeSubagentModel(projectSettings.subagentModel),
            ...claudeSubagentEffortEntry(projectSettings.subagentEffort),
          } satisfies ClaudeProjectSettings,
        ] as const;
      })
      .filter((entry): entry is readonly [string, ClaudeProjectSettings] => entry !== null),
  );
}

function normalizeFavoriteProviderKind(value: unknown): ProviderKind | null {
  return isKnownProviderKind(value) ? value : null;
}

export function normalizeFavoriteModels(value: unknown): FavoriteModel[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const normalizedModels: FavoriteModel[] = [];
  const seen = new Set<string>();

  for (const entry of value) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const candidate = entry as Record<string, unknown>;
    const providerKind = normalizeFavoriteProviderKind(candidate.providerKind);
    if (!providerKind) {
      continue;
    }
    const modelId = normalizeModelSlug(
      typeof candidate.modelId === "string" ? candidate.modelId : null,
      providerKind,
    );
    if (!modelId || modelId.length > MAX_CUSTOM_MODEL_LENGTH) {
      continue;
    }

    const key = `${providerKind}:${modelId}`;
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    normalizedModels.push({ providerKind, modelId });
  }

  return normalizedModels;
}

function normalizeAppSettings(settings: AppSettings): AppSettings {
  const gitStatusAutoRefreshIntervalSeconds = normalizeGitStatusAutoRefreshIntervalSeconds(
    settings.gitStatusAutoRefreshIntervalSeconds,
  );
  const appearance = normalizeAppearanceSettings(settings);
  return {
    ...settings,
    ...appearance,
    gitStatusAutoRefreshIntervalSeconds,
    enableGitStatusAutoRefresh: gitStatusAutoRefreshIntervalSeconds > 0,
    favoriteModels: normalizeFavoriteModels(settings.favoriteModels),
    customCodexModels: normalizeCustomModelSlugs(settings.customCodexModels, "codex"),
    customClaudeModels: normalizeCustomModelSlugs(settings.customClaudeModels, "claudeAgent"),
    customGrokModels: normalizeCustomModelSlugs(settings.customGrokModels, "grok"),
    claudeProjectSettings: normalizeClaudeProjectSettingsRecord(settings.claudeProjectSettings),
    workspaceFileTreeEntryLimit: normalizeWorkspaceFileTreeEntryLimit(
      settings.workspaceFileTreeEntryLimit,
    ),
  };
}

/**
 * Comfortable used to be the default, so a stored Comfortable (or no value)
 * moves to Auto exactly once. Unknown values fall back on their own instead
 * of failing the whole decode.
 */
function migrateChatContentWidth(parsed: PersistedAppSettingsValue): ChatContentWidth {
  if (
    parsed.chatContentWidthAutoMigrated !== true &&
    (parsed.chatContentWidth === undefined || parsed.chatContentWidth === "comfortable")
  ) {
    return "auto";
  }
  return normalizeChatContentWidth(parsed.chatContentWidth);
}

export function parsePersistedAppSettings(value: string | null): AppSettings {
  if (!value) {
    return DEFAULT_APP_SETTINGS;
  }

  try {
    const parsed = JSON.parse(value) as PersistedAppSettingsValue;
    const runtimeMetadataMigrated =
      parsed.showProviderRuntimeMetadata === undefined &&
      typeof parsed.showClaudeRuntimeMetadata === "boolean"
        ? {
            ...parsed,
            showProviderRuntimeMetadata: parsed.showClaudeRuntimeMetadata,
          }
        : parsed;
    const migrated: PersistedAppSettingsValue = {
      ...runtimeMetadataMigrated,
      notificationMode:
        runtimeMetadataMigrated.notificationMode ??
        (runtimeMetadataMigrated.enableThreadStatusNotifications === false ? "off" : "system"),
      notificationPreferences:
        normalizeNotificationPreferences(runtimeMetadataMigrated.notificationPreferences) ??
        deriveNotificationPreferences(runtimeMetadataMigrated),
      toastPosition: TOAST_POSITIONS.includes(
        runtimeMetadataMigrated.toastPosition as (typeof TOAST_POSITIONS)[number],
      )
        ? runtimeMetadataMigrated.toastPosition
        : "top-right",
      // An unknown value (say, from a newer build) falls back on its own
      // instead of failing the whole decode and resetting every setting.
      timelineFollowMotion: TIMELINE_FOLLOW_MOTION_OPTIONS.includes(
        runtimeMetadataMigrated.timelineFollowMotion as TimelineFollowMotion,
      )
        ? runtimeMetadataMigrated.timelineFollowMotion
        : "smooth",
      composerRichTextEnabled: runtimeMetadataMigrated.composerRichTextEnabled ?? false,
      // The first palette release used `f5-default` for the blue palette.
      // Move that implicit default to the restored black palette exactly once;
      // after v2 is persisted, explicitly selecting F5 Blue remains stable.
      themeId:
        parsed.themePaletteVersion === undefined && parsed.themeId === "f5-default"
          ? DEFAULT_THEME_ID
          : runtimeMetadataMigrated.themeId,
      themePaletteVersion: CURRENT_THEME_PALETTE_VERSION,
      chatContentWidth: migrateChatContentWidth(parsed),
      chatContentWidthAutoMigrated: true,
    };
    const collapseCompletedWorkLogs = migrateCollapseCompletedWorkLogs(runtimeMetadataMigrated);
    if (collapseCompletedWorkLogs !== undefined) {
      migrated.collapseCompletedWorkLogs = collapseCompletedWorkLogs;
    }
    return normalizeAppSettings(
      Schema.decodeUnknownSync(AppSettingsSchema)({
        ...DEFAULT_APP_SETTINGS,
        ...migrated,
        onboardingLiteStatus: normalizeOnboardingLiteStatus(migrated.onboardingLiteStatus),
        runtimeWarningVisibility: normalizeRuntimeWarningVisibility(
          migrated.runtimeWarningVisibility,
        ),
        favoriteModels: normalizeFavoriteModels(migrated.favoriteModels),
        sidebarOlderThreadDays: normalizeSidebarOlderThreadDays(migrated.sidebarOlderThreadDays),
        // One bad stored option must not reset every other setting.
        snoozePresets: normalizeSnoozePresets(migrated.snoozePresets ?? DEFAULT_SNOOZE_PRESETS),
        prHubSavedViews: normalizePrSavedViews(migrated.prHubSavedViews),
        uiFontFamily: normalizeFontFamilyPreference(
          migrateRetiredFontFamily(runtimeMetadataMigrated, migrated.uiFontFamily),
        ),
        chatFontFamily: normalizeFontFamilyPreference(
          migrateRetiredFontFamily(runtimeMetadataMigrated, migrated.chatFontFamily),
        ),
        monoFontFamily: normalizeFontFamilyPreference(migrated.monoFontFamily),
        gitStatusAutoRefreshIntervalSeconds:
          migrated.gitStatusAutoRefreshIntervalSeconds ??
          migrated.enableGitStatusAutoRefresh ??
          DEFAULT_APP_SETTINGS.gitStatusAutoRefreshIntervalSeconds,
      }),
    );
  } catch {
    return DEFAULT_APP_SETTINGS;
  }
}

export const DISPLAY_PROFILE_PRESETS = buildDisplayProfilePresets(parsePersistedAppSettings(null));

export function normalizeDisplayProfileValues(values: DisplayProfilePatch): DisplayProfilePatch {
  const next = { ...values };
  if (!next.showAgentCommandTranscripts) {
    next.alwaysExpandAgentCommandTranscripts = false;
  }
  if (!next.expandMcpToolCalls) {
    next.expandMcpToolCallCardsByDefault = false;
  }
  return next;
}

export function getDisplayProfile(settings: Pick<AppSettings, DisplayProfileKey>): DisplayProfile {
  const current = normalizeDisplayProfileValues(pickDisplayProfileValues(settings));
  for (const name of DISPLAY_PROFILE_NAMES) {
    const preset = normalizeDisplayProfileValues(DISPLAY_PROFILE_PRESETS[name]);
    if (DISPLAY_PROFILE_KEYS.every((key) => current[key] === preset[key])) {
      return name;
    }
  }
  return "custom";
}

export function displayProfilePatchFor(name: DisplayProfileName): DisplayProfilePatch {
  return { ...DISPLAY_PROFILE_PRESETS[name] };
}

export function normalizeCustomModelSlugs(
  models: Iterable<string | null | undefined>,
  provider: ProviderKind = "codex",
): string[] {
  const normalizedModels: string[] = [];
  const seen = new Set<string>();
  const builtInModelSlugs = BUILT_IN_MODEL_SLUGS_BY_PROVIDER[provider];

  for (const candidate of models) {
    const normalized = normalizeModelSlug(candidate, provider);
    if (
      !normalized ||
      normalized.length > MAX_CUSTOM_MODEL_LENGTH ||
      builtInModelSlugs.has(normalized) ||
      seen.has(normalized)
    ) {
      continue;
    }

    seen.add(normalized);
    normalizedModels.push(normalized);
    if (normalizedModels.length >= MAX_CUSTOM_MODEL_COUNT) {
      break;
    }
  }

  return normalizedModels;
}

const CUSTOM_MODEL_SUB_PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  cerebras: "Cerebras",
  deepseek: "DeepSeek",
  fireworks: "Fireworks",
  google: "Google",
  groq: "Groq",
  meta: "Meta",
  mistral: "Mistral",
  openai: "OpenAI",
  qwen: "Qwen",
  xai: "xAI",
};

function getBuiltInModelShortName(provider: ProviderKind, name: string): string | undefined {
  if (provider === "claudeAgent" && name.startsWith("Claude ")) {
    return name.slice("Claude ".length);
  }
  if (provider === "codex" && name.startsWith("GPT-")) {
    return name.slice("GPT-".length);
  }
  return undefined;
}

function getCustomModelDisplayMetadata(slug: string): {
  name: string;
  subProvider?: string | undefined;
} {
  const separatorIndex = slug.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === slug.length - 1) {
    return { name: slug };
  }

  const prefix = slug.slice(0, separatorIndex).toLowerCase();
  const subProvider = CUSTOM_MODEL_SUB_PROVIDER_LABELS[prefix];
  if (!subProvider) {
    return { name: slug };
  }

  return {
    name: slug.slice(separatorIndex + 1),
    subProvider,
  };
}

function buildAppModelOption(input: {
  provider: ProviderKind;
  slug: string;
  name: string;
  isCustom: boolean;
}): AppModelOption {
  if (input.isCustom) {
    return {
      slug: input.slug,
      isCustom: true,
      ...getCustomModelDisplayMetadata(input.slug),
    };
  }

  return {
    slug: input.slug,
    name: input.name,
    isCustom: false,
    shortName: getBuiltInModelShortName(input.provider, input.name),
  };
}

export function getAppModelOptions(
  provider: ProviderKind,
  customModels: readonly string[],
  selectedModel?: string | null,
): AppModelOption[] {
  const options: AppModelOption[] = getModelOptions(provider).map(({ slug, name }) =>
    buildAppModelOption({
      provider,
      slug,
      name,
      isCustom: false,
    }),
  );
  const seen = new Set(options.map((option) => option.slug));

  for (const slug of normalizeCustomModelSlugs(customModels, provider)) {
    if (seen.has(slug)) {
      continue;
    }

    seen.add(slug);
    options.push(
      buildAppModelOption({
        provider,
        slug,
        isCustom: true,
        name: slug,
      }),
    );
  }

  const normalizedSelectedModel = normalizeModelSlug(selectedModel, provider);
  if (normalizedSelectedModel && !seen.has(normalizedSelectedModel)) {
    options.push(
      buildAppModelOption({
        provider,
        slug: normalizedSelectedModel,
        isCustom: true,
        name: normalizedSelectedModel,
      }),
    );
  }

  return options;
}

export function resolveAppModelSelection(
  provider: ProviderKind,
  customModels: readonly string[],
  selectedModel: string | null | undefined,
): string {
  const options = getAppModelOptions(provider, customModels, selectedModel);
  const trimmedSelectedModel = selectedModel?.trim();
  if (trimmedSelectedModel) {
    const direct = options.find((option) => option.slug === trimmedSelectedModel);
    if (direct) {
      return direct.slug;
    }

    const byName = options.find(
      (option) => option.name.toLowerCase() === trimmedSelectedModel.toLowerCase(),
    );
    if (byName) {
      return byName.slug;
    }
  }

  const normalizedSelectedModel = normalizeModelSlug(selectedModel, provider);
  if (!normalizedSelectedModel) {
    return getDefaultModel(provider);
  }

  return (
    options.find((option) => option.slug === normalizedSelectedModel)?.slug ??
    getDefaultModel(provider)
  );
}

export function resolveAuxiliaryAppModelSelection(
  provider: ProviderKind,
  customModels: readonly string[],
  selectedModel: string | null | undefined,
  fallbackModel: string,
): string {
  const options = getAppModelOptions(provider, customModels);
  const normalizedFallback =
    normalizeModelSlug(fallbackModel, provider) ?? getDefaultModel(provider);
  const trimmedSelectedModel = selectedModel?.trim();
  if (trimmedSelectedModel) {
    const direct = options.find((option) => option.slug === trimmedSelectedModel);
    if (direct) {
      return direct.slug;
    }

    const byName = options.find(
      (option) => option.name.toLowerCase() === trimmedSelectedModel.toLowerCase(),
    );
    if (byName) {
      return byName.slug;
    }
  }

  const normalizedSelectedModel = normalizeModelSlug(selectedModel, provider);
  if (!normalizedSelectedModel) {
    return normalizedFallback;
  }

  return (
    options.find((option) => option.slug === normalizedSelectedModel)?.slug ?? normalizedFallback
  );
}

export function resolveThreadTitleModel(
  settings: Pick<AppSettings, "customCodexModels" | "codexThreadTitleModel">,
): string {
  return resolveAuxiliaryAppModelSelection(
    "codex",
    settings.customCodexModels,
    settings.codexThreadTitleModel,
    DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex,
  );
}

export function getSlashModelOptions(
  provider: ProviderKind,
  customModels: readonly string[],
  query: string,
  selectedModel?: string | null,
): AppModelOption[] {
  const normalizedQuery = query.trim().toLowerCase();
  const options = getAppModelOptions(provider, customModels, selectedModel);
  if (!normalizedQuery) {
    return options;
  }

  return options.filter((option) => {
    const searchSlug = option.slug.toLowerCase();
    const searchName = option.name.toLowerCase();
    return searchSlug.includes(normalizedQuery) || searchName.includes(normalizedQuery);
  });
}

/** The global sub-agent defaults, normalized. */
export function getClaudeSubagentDefaults(
  settings: Partial<Pick<AppSettings, "claudeSubagentDefaults">>,
): ClaudeProjectSettings {
  const defaults = settings.claudeSubagentDefaults;
  if (!defaults) return DEFAULT_CLAUDE_PROJECT_SETTINGS;
  return {
    subagentsEnabled: defaults.subagentsEnabled !== false,
    subagentModel: normalizeClaudeSubagentModel(defaults.subagentModel),
    ...claudeSubagentEffortEntry(defaults.subagentEffort),
  };
}

/** A project's own sub-agent settings, falling back to the global defaults. */
export function getClaudeProjectSettings(
  settings: Pick<AppSettings, "claudeProjectSettings"> &
    Partial<Pick<AppSettings, "claudeSubagentDefaults">>,
  projectId: string | null | undefined,
): ClaudeProjectSettings {
  const projectSettings = projectId ? settings.claudeProjectSettings[projectId] : undefined;
  if (!projectSettings) {
    return getClaudeSubagentDefaults(settings);
  }

  return {
    subagentsEnabled: projectSettings.subagentsEnabled !== false,
    subagentModel: normalizeClaudeSubagentModel(projectSettings.subagentModel),
    ...claudeSubagentEffortEntry(projectSettings.subagentEffort),
  };
}

function applyAppSettingsPatch(prev: AppSettings, patch: Partial<AppSettings>): AppSettings {
  return normalizeAppSettings({
    ...prev,
    ...patch,
    ...(patch.notificationMode === undefined && patch.enableThreadStatusNotifications !== undefined
      ? {
          notificationMode: patch.enableThreadStatusNotifications
            ? ("system" as const)
            : ("off" as const),
        }
      : {}),
  });
}

/**
 * Writes a settings patch without subscribing the caller to settings changes, for
 * components that update settings but do not render from them.
 */
export function updateAppSettings(patch: Partial<AppSettings>): void {
  try {
    setLocalStorageItem(
      APP_SETTINGS_STORAGE_KEY,
      applyAppSettingsPatch(readAppSettingsSnapshot(), patch),
      AppSettingsSchema,
    );
    dispatchLocalStorageChange(APP_SETTINGS_STORAGE_KEY);
  } catch (error) {
    console.error("[LOCALSTORAGE] Error:", error);
  }
}

export function useAppSettings() {
  const [settings, setSettings] = useLocalStorage(
    APP_SETTINGS_STORAGE_KEY,
    DEFAULT_APP_SETTINGS,
    AppSettingsSchema,
    parsePersistedAppSettings,
  );

  const updateSettings = useCallback(
    (patch: Partial<AppSettings>) => {
      setSettings((prev) => applyAppSettingsPatch(prev, patch));
    },
    [setSettings],
  );

  const resetSettings = useCallback(() => {
    setSettings(DEFAULT_APP_SETTINGS);
  }, [setSettings]);

  return {
    settings,
    updateSettings,
    resetSettings,
    defaults: DEFAULT_APP_SETTINGS,
  } as const;
}

let appSettingsSnapshot: { raw: string | null; settings: AppSettings } | null = null;

/**
 * The persisted app settings, parsed once per stored value. The same object is
 * returned until storage changes, so it can back `useSyncExternalStore`.
 */
export function readAppSettingsSnapshot(): AppSettings {
  const raw = readLocalStorageRawItem(APP_SETTINGS_STORAGE_KEY);
  if (appSettingsSnapshot?.raw !== raw) {
    appSettingsSnapshot = { raw, settings: parsePersistedAppSettings(raw) };
  }
  return appSettingsSnapshot.settings;
}

export function subscribeAppSettings(listener: () => void): () => void {
  return subscribeLocalStorageKey(APP_SETTINGS_STORAGE_KEY, listener);
}

/**
 * App settings narrowed by `selector`. The component re-renders only when the selected
 * value changes, compared structurally, so a write to an unrelated setting is free.
 * Inline selectors re-run each render; structural sharing keeps their result stable.
 */
export function useAppSettingsSelector<T>(selector: (settings: AppSettings) => T): T {
  const getSnapshot = useMemo(() => {
    let selected: { settings: AppSettings; selector: unknown; value: T } | null = null;
    return (activeSelector: (settings: AppSettings) => T): T => {
      const settings = readAppSettingsSnapshot();
      if (selected && selected.settings === settings && selected.selector === activeSelector) {
        return selected.value;
      }
      const next = activeSelector(settings);
      const value = selected ? replaceEqualDeep(selected.value, next) : next;
      selected = { settings, selector: activeSelector, value };
      return value;
    };
  }, []);
  const getSelectedSnapshot = () => getSnapshot(selector);
  return useSyncExternalStore(subscribeAppSettings, getSelectedSnapshot, getSelectedSnapshot);
}

/** Primitive selector for hot rendering paths; unrelated setting writes keep the same snapshot. */
export function useDiffWordWrap(): boolean {
  const getSnapshot = useCallback(() => readAppSettingsSnapshot().diffWordWrap, []);
  return useSyncExternalStore(
    subscribeAppSettings,
    getSnapshot,
    () => DEFAULT_APP_SETTINGS.diffWordWrap,
  );
}

/** Primitive selector so title updates ignore unrelated setting writes. */
export function useWindowTitleDetail(): WindowTitleDetail {
  const getSnapshot = useCallback(() => readAppSettingsSnapshot().windowTitleDetail, []);
  return useSyncExternalStore(
    subscribeAppSettings,
    getSnapshot,
    () => DEFAULT_APP_SETTINGS.windowTitleDetail,
  );
}
