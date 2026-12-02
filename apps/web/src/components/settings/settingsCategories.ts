export * from "./settingsRouting";
import {
  LEGACY_SETTINGS_ITEM_ALIASES,
  SETTINGS_ITEM_ROUTES,
  SETTINGS_CATEGORY_LABELS,
  type SettingsScope,
} from "./settingsRouting";
import { ABOUT_SETTINGS_DESCRIPTORS } from "./categories/AboutSettings.descriptors";
import { ACCOUNTS_SETTINGS_DESCRIPTORS } from "./categories/AccountsSettings.descriptors";
import { APPEARANCE_SETTINGS_DESCRIPTORS } from "./categories/AppearanceSettings.descriptors";
import { ARCHIVE_SETTINGS_DESCRIPTORS } from "./categories/ArchiveSettings.descriptors";
import { BROWSER_SETTINGS_DESCRIPTORS } from "./categories/BrowserComputerSettings.descriptors";
import { CONVERSATION_SETTINGS_DESCRIPTORS } from "./categories/ConversationSettings.descriptors";
import { GENERAL_SETTINGS_DESCRIPTORS } from "./categories/GeneralSettings.descriptors";
import { GIT_SETTINGS_DESCRIPTORS } from "./categories/GitSettings.descriptors";
import { KEYBOARD_SETTINGS_DESCRIPTORS } from "./categories/KeyboardSettings.descriptors";
import { NOTIFICATIONS_SETTINGS_DESCRIPTORS } from "./categories/NotificationsSettings.descriptors";
import { PROJECT_SETTINGS_DESCRIPTORS } from "./categories/ProjectSettings.descriptors";
import { PROJECTS_SETTINGS_DESCRIPTORS } from "./categories/ProjectsSettings.descriptors";
import { PROVIDERS_SETTINGS_DESCRIPTORS } from "./categories/ProvidersSettings.descriptors";
import { STORAGE_SETTINGS_DESCRIPTORS } from "./categories/StorageSettings.descriptors";
import { PERFORMANCE_SETTINGS_DESCRIPTORS } from "./categories/PerformanceSettings.descriptors";
import { THREADS_SETTINGS_DESCRIPTORS } from "./categories/ThreadsSettings.descriptors";
import { TOOLS_SETTINGS_DESCRIPTORS } from "./categories/ToolsSettings.descriptors";
import {
  searchSettingsItems,
  settingsItemVisibleInScope,
  type SettingsItemDescriptor,
} from "./settingsSearch";

/**
 * Power-user rows: each page shows them only after "Show advanced" is switched on, or when
 * search, the palette or a link points at one. Search and the Changed filter always list
 * them. Everything not listed here is basic.
 */
export const ADVANCED_SETTINGS_ITEM_IDS: ReadonlySet<string> = new Set([
  // General
  "general.sidebar-preview",
  "general.task-sidebar",
  "general.file-tree-limit",
  "general.file-links",
  "general.window-title",
  "general.quit-shortcut",
  "threads.snooze-options",
  // Chat
  "conversation.compact-layout",
  "conversation.word-wrap",
  "conversation.work-log-detail",
  "conversation.work-log-earlier-turns",
  "conversation.workflow-expand",
  "conversation.command-output",
  "conversation.command-expand",
  "conversation.mcp-details",
  "conversation.mcp-expand",
  "conversation.reasoning",
  "conversation.collapse-work-logs",
  "conversation.prompt-cache",
  "conversation.proactive-panels",
  "conversation.inline-diffs",
  "conversation.runtime-warnings",
  "conversation.provider-metadata",
  "conversation.running-thread-sync",
  // Notifications
  "notifications.toast-position",
  // Agents
  "providers.updates",
  "providers.legacy-overrides",
  "providers.text-generators",
  "threads.resume-turns",
  "threads.usage-sampling",
  "threads.summaries",
  "threads.title-model",
  "threads.title-instructions",
  "threads.claude-subagents",
  "threads.claude-subagent-model",
  "performance.controls",
  // Tools & access
  "tools.agent-bridge",
  "browser.codex-chrome",
  "browser.profiles",
  "browser.cookie-import",
  "browser.snapshot",
  // Projects
  "projects.projects-root",
  // Git & PRs
  "git.shell-merge-requests",
  "git.merge-agent-credits",
  "git.review-guide-model",
  "git.submodules",
  "git.worktree-disposable-paths",
  "git.status-refresh",
  "git.text-model",
  "git.pr-refresh",
  "git.pr-stalled",
  "git.pr-stale",
  "git.pr-direct-teams",
  "git.pr-exclude",
  // Data & backup
  "storage.backup-credentials",
  // Account & devices
  "phone.push",
  "accounts.storage",
  // About
  "general.diagnostics",
]);

const REGISTERED_SETTINGS_ITEM_DESCRIPTORS: ReadonlyArray<SettingsItemDescriptor> = [
  {
    ...SETTINGS_ITEM_ROUTES["phone.access"],
    label: "Phone access",
    description: "Pair an iPhone over Tailscale and manage paired devices.",
    keywords: ["mobile", "pair", "qr", "ios", "tailscale", "revoke"],
    targetSelector: '[data-settings-search-target="phone.access"]',
  },
  {
    ...SETTINGS_ITEM_ROUTES["phone.push"],
    label: "Phone push notifications",
    description: "Configure APNs and send a test notification.",
    keywords: ["mobile", "apple", "apns", "push", "p8"],
    targetSelector: '[data-settings-search-target="phone.push"]',
  },
  {
    ...SETTINGS_ITEM_ROUTES["usage.monthly-budget"],
    label: "Monthly budget",
    description: "Set a monthly spending budget and see usage against it on the Usage page.",
    keywords: ["usage", "budget", "cost", "spend", "pricing", "limit", "money"],
    targetSelector: "#usage-monthly-budget",
  },
  ...GENERAL_SETTINGS_DESCRIPTORS,
  ...APPEARANCE_SETTINGS_DESCRIPTORS,
  ...CONVERSATION_SETTINGS_DESCRIPTORS,
  ...KEYBOARD_SETTINGS_DESCRIPTORS,
  ...NOTIFICATIONS_SETTINGS_DESCRIPTORS,
  ...PROVIDERS_SETTINGS_DESCRIPTORS,
  ...THREADS_SETTINGS_DESCRIPTORS,
  ...TOOLS_SETTINGS_DESCRIPTORS,
  ...BROWSER_SETTINGS_DESCRIPTORS,
  ...PROJECTS_SETTINGS_DESCRIPTORS,
  ...GIT_SETTINGS_DESCRIPTORS,
  ...ACCOUNTS_SETTINGS_DESCRIPTORS,
  ...STORAGE_SETTINGS_DESCRIPTORS,
  ...PERFORMANCE_SETTINGS_DESCRIPTORS,
  ...ARCHIVE_SETTINGS_DESCRIPTORS,
  ...ABOUT_SETTINGS_DESCRIPTORS,
  ...PROJECT_SETTINGS_DESCRIPTORS,
];

export const SETTINGS_ITEM_DESCRIPTORS: ReadonlyArray<SettingsItemDescriptor> =
  REGISTERED_SETTINGS_ITEM_DESCRIPTORS.map((descriptor) =>
    descriptor.tier || !ADVANCED_SETTINGS_ITEM_IDS.has(descriptor.id)
      ? descriptor
      : { ...descriptor, tier: "advanced" },
  );

const SETTINGS_ITEM_BY_ID = new Map<string, SettingsItemDescriptor>();
for (const descriptor of SETTINGS_ITEM_DESCRIPTORS) {
  if (SETTINGS_ITEM_BY_ID.has(descriptor.id)) {
    throw new Error(`Duplicate settings item descriptor: ${descriptor.id}`);
  }
  SETTINGS_ITEM_BY_ID.set(descriptor.id, descriptor);
}

export function getSettingsItemDescriptor(value: unknown): SettingsItemDescriptor | null {
  if (typeof value !== "string") return null;
  const canonicalId = Object.hasOwn(LEGACY_SETTINGS_ITEM_ALIASES, value)
    ? LEGACY_SETTINGS_ITEM_ALIASES[value]!
    : value;
  return SETTINGS_ITEM_BY_ID.get(canonicalId) ?? null;
}

export function isSettingsItemId(value: unknown): value is string {
  return getSettingsItemDescriptor(value) !== null;
}

export function filterSettingsItems(
  query: string,
  options: {
    readonly limit?: number;
    readonly scope?: SettingsScope;
    readonly visible?: (item: SettingsItemDescriptor) => boolean;
  } = {},
): SettingsItemDescriptor[] {
  const scope = options.scope ?? "global";
  return searchSettingsItems(
    SETTINGS_ITEM_DESCRIPTORS.filter(
      (descriptor) =>
        settingsItemVisibleInScope(descriptor, scope) && (options.visible?.(descriptor) ?? true),
    ),
    query,
    options.limit,
    SETTINGS_CATEGORY_LABELS,
  );
}
