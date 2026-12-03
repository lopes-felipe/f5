import { ProjectId } from "@t3tools/contracts";
export const SETTINGS_CATEGORIES = [
  "general",
  "appearance",
  "chat",
  "notifications",
  "keyboard",
  "agents",
  "tools",
  "projects",
  "environments",
  "git",
  "data",
  "accounts",
  "about",
  // Only exists while a project scope is selected.
  "project",
] as const;

export type SettingsCategory = (typeof SETTINGS_CATEGORIES)[number];

export type SettingsScope = "global" | "project";

/** Categories rendered in global scope, in navigation order. */
export const GLOBAL_SETTINGS_CATEGORIES = SETTINGS_CATEGORIES.filter(
  (category): category is Exclude<SettingsCategory, "project"> => category !== "project",
);

/** Categories that have project content, in project-scope navigation order. */
export const PROJECT_SETTINGS_CATEGORIES = [
  "project",
  "agents",
  "tools",
  "git",
] as const satisfies ReadonlyArray<SettingsCategory>;

export type ProjectSettingsCategory = (typeof PROJECT_SETTINGS_CATEGORIES)[number];

export interface SettingsCategoryGroup {
  readonly id: "interface" | "agents" | "workspace" | "account" | "about" | "project" | "overrides";
  /** null renders the group without a heading (About stands alone). */
  readonly label: string | null;
  readonly categories: ReadonlyArray<SettingsCategory>;
}

/** Global-scope navigation groups, in `GLOBAL_SETTINGS_CATEGORIES` order. */
export const SETTINGS_CATEGORY_GROUPS: ReadonlyArray<SettingsCategoryGroup> = [
  {
    id: "interface",
    label: "Interface",
    categories: ["general", "appearance", "chat", "notifications", "keyboard"],
  },
  { id: "agents", label: "Agents", categories: ["agents", "tools"] },
  { id: "workspace", label: "Workspace", categories: ["projects", "environments", "git", "data"] },
  { id: "account", label: "Account", categories: ["accounts", "about"] },
];

/** Project-scope navigation groups, in `PROJECT_SETTINGS_CATEGORIES` order. */
export const PROJECT_SETTINGS_CATEGORY_GROUPS: ReadonlyArray<SettingsCategoryGroup> = [
  { id: "project", label: null, categories: ["project"] },
  { id: "overrides", label: "Overrides", categories: ["agents", "tools", "git"] },
];

export function settingsCategoryGroupsForScope(
  scope: SettingsScope,
): ReadonlyArray<SettingsCategoryGroup> {
  return scope === "project" ? PROJECT_SETTINGS_CATEGORY_GROUPS : SETTINGS_CATEGORY_GROUPS;
}

export function settingsCategoriesForScope(scope: SettingsScope): ReadonlyArray<SettingsCategory> {
  return scope === "project" ? PROJECT_SETTINGS_CATEGORIES : GLOBAL_SETTINGS_CATEGORIES;
}

export function isProjectSettingsCategory(
  category: SettingsCategory,
): category is ProjectSettingsCategory {
  return (PROJECT_SETTINGS_CATEGORIES as readonly string[]).includes(category);
}

export const SETTINGS_CATEGORY_LABELS = {
  general: "General",
  appearance: "Appearance",
  chat: "Chat",
  notifications: "Notifications",
  keyboard: "Keyboard",
  agents: "Agents",
  tools: "Tools & access",
  projects: "Projects",
  environments: "Environments",
  git: "Git & PRs",
  data: "Data & backup",
  accounts: "Account & devices",
  about: "About",
  project: "Project",
} as const satisfies Record<SettingsCategory, string>;

/** Category names from before the settings reorganization, kept so old deep links resolve. */
export const LEGACY_SETTINGS_CATEGORY_ALIASES: Readonly<Record<string, SettingsCategory>> = {
  display: "chat",
  integrations: "tools",
  profiles: "accounts",
  // Pages merged in the 12-page reorganization.
  conversation: "chat",
  providers: "agents",
  threads: "agents",
  browser: "tools",
  phone: "accounts",
  storage: "data",
};

/** Pages that left Settings: old links to them redirect to their new home. */
export const EXTERNAL_SETTINGS_CATEGORY_DESTINATIONS: Readonly<
  Record<string, SettingsItemDestination>
> = {
  performance: { to: "/system", search: { tab: "performance" } },
  archive: { to: "/archive" },
  // Usage and cleanup moved to System status; storage items with a Settings home (backup,
  // automation, worktree location) still resolve to Data & backup through their item ids.
  storage: { to: "/system", search: { tab: "storage" } },
};

/** Where items that moved out of Settings now live, as shown in search and the palette. */
export const SETTINGS_DESTINATION_LABELS: Readonly<Record<SettingsItemDestination["to"], string>> =
  {
    "/system": "System status",
    "/archive": "Archive",
    "/usage": "Usage",
  };

/** The page an item belongs to: its Settings page, or where it lives outside Settings. */
export function settingsItemPageLabel(item: {
  readonly category: SettingsCategory;
  readonly destination?: SettingsItemDestination | undefined;
}): string {
  return item.destination
    ? SETTINGS_DESTINATION_LABELS[item.destination.to]
    : SETTINGS_CATEGORY_LABELS[item.category];
}

/** Item IDs from before the settings reorganization, kept so old deep links resolve. */
export const LEGACY_SETTINGS_ITEM_ALIASES: Readonly<Record<string, string>> = {
  "general.theme": "appearance.theme",
  // General
  "general.composer-collapse": "conversation.composer-collapse",
  "general.composer-editor": "conversation.composer-editor",
  "general.send-shortcut": "conversation.send-shortcut",
  "general.pr-merge-method": "git.merge-method",
  "general.default-worktree": "threads.default-workspace",
  "general.server-health": "performance.server-health",
  // Display
  "display.diff-default": "conversation.diff-default",
  "display.diff-colors": "appearance.diff-colors",
  "display.streaming": "conversation.streaming",
  "display.file-links": "general.file-links",
  "display.word-wrap": "conversation.word-wrap",
  "display.file-tree-limit": "general.file-tree-limit",
  "display.work-log-detail": "conversation.work-log-detail",
  "display.work-log-category": "conversation.work-log-category",
  "display.workflow-expand": "conversation.workflow-expand",
  "display.command-output": "conversation.command-output",
  "display.command-expand": "conversation.command-expand",
  "display.mcp-details": "conversation.mcp-details",
  "display.mcp-expand": "conversation.mcp-expand",
  "display.reasoning": "conversation.reasoning",
  "display.inline-diffs": "conversation.inline-diffs",
  "display.runtime-warnings": "conversation.runtime-warnings",
  "display.provider-metadata": "conversation.provider-metadata",
  "display.sidebar-preview": "general.sidebar-preview",
  // Notifications
  "notifications.git-refresh": "git.status-refresh",
  "notifications.git-refresh-interval": "git.status-refresh-interval",
  "notifications.pr-refresh": "git.pr-refresh",
  "notifications.pr-refresh-interval": "git.pr-refresh-interval",
  "notifications.pr-stalled": "git.pr-stalled",
  "notifications.pr-discovery": "git.pr-discovery",
  // Providers & Models
  "providers.session-notes": "threads.summaries",
  "providers.codex-binary": "providers.instances",
  "providers.codex-home": "providers.instances",
  "providers.claude-binary": "providers.instances",
  "providers.claude-args": "providers.instances",
  "providers.custom-models": "providers.instances",
  "providers.git-model": "git.text-model",
  "providers.source-control-writing": "git.writing",
  // Integrations
  "integrations.browser": "browser.agent-access",
  "integrations.github": "accounts.github",
  "integrations.keybindings": "keyboard.keybindings",
  "integrations.search-keybindings": "keyboard.search",
  "integrations.mcp": "tools.mcp",
  "integrations.agent-bridge": "tools.agent-bridge",
  // Projects
  "projects.active-project": "projects.list",
  "projects.default-env-mode": "threads.default-workspace",
  "projects.icon": "project.icon",
  "projects.memory": "project.memory",
  "projects.claude-subagents": "threads.claude-subagents",
  "projects.claude-subagent-model": "threads.claude-subagent-model",
  // Profiles
  "profiles.manage": "accounts.profiles",
  "profiles.accounts": "accounts.providers",
  "profiles.storage": "accounts.storage",
  // Storage
  "storage.auto-pull": "git.auto-pull",
};

export function isSettingsCategory(value: unknown): value is SettingsCategory {
  return typeof value === "string" && (SETTINGS_CATEGORIES as readonly string[]).includes(value);
}

/** Canonical category for a current or legacy category name, or null. */
export function resolveSettingsCategoryAlias(value: unknown): SettingsCategory | null {
  if (isSettingsCategory(value)) return value;
  if (typeof value !== "string") return null;
  return Object.hasOwn(LEGACY_SETTINGS_CATEGORY_ALIASES, value)
    ? LEGACY_SETTINGS_CATEGORY_ALIASES[value]!
    : null;
}

export interface SettingsItemDestination {
  readonly to: "/system" | "/archive" | "/usage";
  readonly search?: Readonly<Record<string, string>>;
}

export interface SettingsItemRoute {
  readonly id: string;
  readonly category: SettingsCategory;
  readonly scope?: "global" | "project" | "both";
  /** Set for items that live outside Settings: links to them redirect there. */
  readonly destination?: SettingsItemDestination;
}
function defineItemRoutes<const T extends Record<string, Omit<SettingsItemRoute, "id">>>(
  input: T,
): { readonly [K in keyof T]: T[K] & { readonly id: K } } {
  return Object.fromEntries(Object.entries(input).map(([id, value]) => [id, { ...value, id }])) as {
    readonly [K in keyof T]: T[K] & { readonly id: K };
  };
}
/** Route identity and scope are shared with the full descriptors; descriptive search text loads with Settings. */
export const SETTINGS_ITEM_ROUTES = defineItemRoutes({
  "about.cli": {
    category: "about",
  },
  "about.updates": {
    category: "about",
  },
  "about.betaUpdates": {
    category: "about",
  },
  "about.version": {
    category: "about",
  },
  "about.onboarding": {
    category: "about",
  },
  "accounts.profiles": {
    category: "accounts",
  },
  "accounts.providers": {
    category: "accounts",
  },
  "accounts.github": {
    category: "accounts",
  },
  "accounts.forges": {
    category: "accounts",
  },
  "accounts.storage": {
    category: "accounts",
  },
  "appearance.theme": {
    category: "appearance",
  },
  "appearance.math": {
    category: "chat",
  },
  "appearance.palette": {
    category: "appearance",
  },
  "appearance.app-icon": {
    category: "appearance",
  },
  "appearance.diff-colors": {
    category: "appearance",
  },
  "appearance.chat-width": {
    category: "appearance",
  },
  "appearance.wide-gutters": {
    category: "appearance",
  },
  "appearance.auto-dock": {
    category: "appearance",
  },
  "appearance.ui-font": {
    category: "appearance",
  },
  "appearance.ui-size": {
    category: "appearance",
  },
  "appearance.chat-font": {
    category: "appearance",
  },
  "appearance.chat-size": {
    category: "appearance",
  },
  "appearance.mono-font": {
    category: "appearance",
  },
  "appearance.terminal-size": {
    category: "appearance",
  },
  "archive.items": {
    category: "about",
    destination: { to: "/archive" },
  },
  "archive.search": {
    category: "about",
    destination: { to: "/archive" },
  },
  "browser.pr-links": {
    category: "general",
  },
  "browser.links": {
    category: "general",
  },
  "browser.agent-access": {
    category: "tools",
    scope: "both",
  },
  "browser.allowed-sites": {
    category: "tools",
    scope: "both",
  },
  "browser.chrome": {
    category: "tools",
    scope: "both",
  },
  "browser.codex-chrome": {
    category: "tools",
    scope: "both",
  },
  "browser.computer-use": {
    category: "tools",
    scope: "both",
  },
  "browser.profiles": {
    category: "tools",
  },
  "browser.cookie-import": {
    category: "tools",
  },
  "browser.snapshot": {
    category: "tools",
  },
  "conversation.send-shortcut": {
    category: "chat",
  },
  "conversation.persistent-usage-limits": {
    category: "chat",
  },
  "conversation.composer-editor": {
    category: "chat",
  },
  "conversation.composer-collapse": {
    category: "chat",
  },
  "conversation.compact-layout": {
    category: "chat",
  },
  "conversation.streaming": {
    category: "chat",
  },
  "conversation.follow-motion": {
    category: "appearance",
  },
  "conversation.remote-images": {
    category: "chat",
  },
  "conversation.interactive-html-pages": {
    category: "chat",
  },
  "conversation.word-wrap": {
    category: "chat",
  },
  "conversation.diff-default": {
    category: "chat",
  },
  "conversation.work-log-detail": {
    category: "chat",
  },
  "conversation.screen-reader-announcements": {
    category: "appearance",
  },
  "conversation.work-log-category": {
    category: "chat",
  },
  "conversation.work-log-earlier-turns": {
    category: "chat",
  },
  "conversation.workflow-expand": {
    category: "chat",
  },
  "conversation.command-output": {
    category: "chat",
  },
  "conversation.command-expand": {
    category: "chat",
  },
  "conversation.mcp-details": {
    category: "chat",
  },
  "conversation.mcp-expand": {
    category: "chat",
  },
  "conversation.reasoning": {
    category: "chat",
  },
  "conversation.collapse-work-logs": {
    category: "chat",
  },
  "conversation.prompt-cache": {
    category: "chat",
  },
  "conversation.proactive-panels": { category: "chat" },
  "conversation.running-thread-sync": { category: "chat" },
  "conversation.inline-diffs": {
    category: "chat",
  },
  "conversation.runtime-warnings": {
    category: "chat",
  },
  "conversation.provider-metadata": {
    category: "chat",
  },
  "conversation.display-density": {
    category: "chat",
  },
  "general.diagnostics": {
    category: "about",
  },
  "general.doctor": {
    category: "about",
    destination: { to: "/system", search: { tab: "health" } },
  },
  "performance.overview": {
    category: "about",
    destination: { to: "/system", search: { tab: "performance" } },
  },
  "performance.groups": {
    category: "about",
    destination: { to: "/system", search: { tab: "performance" } },
  },
  "performance.threads": {
    category: "about",
    destination: { to: "/system", search: { tab: "performance" } },
  },
  "performance.processes": {
    category: "about",
    destination: { to: "/system", search: { tab: "performance" } },
  },
  "performance.activity": {
    category: "about",
    destination: { to: "/system", search: { tab: "performance" } },
  },
  "performance.server-health": {
    category: "about",
    destination: { to: "/system", search: { tab: "health" } },
  },
  "performance.diagnose": {
    category: "about",
    destination: { to: "/system", search: { tab: "performance" } },
  },
  "performance.controls": { category: "agents" },
  "general.sidebar-preview": {
    category: "general",
  },
  "general.sidebar-older-threads": {
    category: "general",
  },
  "general.task-sidebar": {
    category: "general",
  },
  "general.file-tree-limit": {
    category: "general",
  },
  "general.file-links": {
    category: "general",
  },
  "general.timestamp-format": {
    category: "general",
  },
  "general.window-title": {
    category: "general",
  },
  "general.quit-shortcut": {
    category: "general",
  },
  "general.keep-awake": { category: "agents" },
  "general.confirm-delete": {
    category: "general",
  },
  "git.merge-agent-credits": {
    category: "git",
  },
  "git.review-guide-model": {
    category: "git",
  },
  "git.manage-worktrees": {
    category: "git",
  },
  "git.submodules": {
    category: "git",
    scope: "both",
  },
  "git.worktree-cleanup": {
    category: "git",
    scope: "both",
  },
  "git.worktree-disposable-paths": {
    category: "git",
    scope: "both",
  },
  "git.status-refresh": {
    category: "git",
  },
  "git.status-refresh-interval": {
    category: "git",
  },
  "git.auto-pull": {
    category: "git",
    scope: "both",
  },
  "git.settlement": {
    category: "git",
  },
  "git.shell-merge-requests": {
    category: "git",
  },
  "git.text-model": {
    category: "git",
    scope: "both",
  },
  "git.writing": {
    category: "git",
    scope: "both",
  },
  "git.merge-method": {
    category: "git",
    scope: "both",
  },
  "git.pr-refresh": {
    category: "git",
  },
  "git.pr-refresh-interval": {
    category: "git",
  },
  "git.pr-discovery": {
    category: "notifications",
  },
  "git.pr-stalled": {
    category: "git",
  },
  "git.pr-stale": {
    category: "git",
  },
  "git.pr-direct-teams": {
    category: "git",
  },
  "git.pr-exclude": {
    category: "git",
  },
  "keyboard.keybindings": {
    category: "keyboard",
  },
  "keyboard.search": {
    category: "keyboard",
  },
  "notifications.in-app": {
    category: "notifications",
  },
  "notifications.attention-badge": {
    category: "notifications",
  },
  "notifications.thread-status": {
    category: "notifications",
  },
  "notifications.pr-attention": {
    category: "notifications",
  },
  "notifications.do-not-disturb": {
    category: "notifications",
  },
  "notifications.toast-position": {
    category: "notifications",
  },
  "project.providers": {
    category: "project",
    scope: "project",
  },
  "project.actions": {
    category: "project",
    scope: "project",
  },
  "project.icon": {
    category: "project",
    scope: "project",
  },
  "project.memory": {
    category: "project",
    scope: "project",
  },
  "project.checked-in": {
    category: "project",
    scope: "project",
  },
  "project.reset": {
    category: "project",
    scope: "project",
  },
  "projects.base-directory": {
    category: "projects",
  },
  "projects.projects-root": {
    category: "projects",
  },
  "projects.list": {
    category: "projects",
  },
  "providers.instances": {
    category: "agents",
  },
  "providers.updates": {
    category: "agents",
  },
  "providers.legacy-overrides": {
    category: "agents",
  },
  "providers.text-generators": {
    category: "agents",
  },
  "storage.attachments": {
    category: "about",
    destination: { to: "/system", search: { tab: "storage" } },
  },
  "storage.automation": {
    category: "data",
  },
  "storage.worktree-location": {
    category: "data",
  },
  "storage.backup": {
    category: "data",
  },
  "storage.backup-credentials": {
    category: "data",
  },
  "storage.overview": {
    category: "about",
    destination: { to: "/system", search: { tab: "storage" } },
  },
  "threads.default-permissions": {
    category: "agents",
    scope: "both",
  },
  "threads.default-workspace": {
    category: "agents",
    scope: "both",
  },
  "threads.follow-up": {
    category: "chat",
  },
  "threads.snooze-options": {
    category: "general",
  },
  "threads.resume-turns": {
    category: "agents",
    scope: "both",
  },
  "threads.keep-awake": { category: "agents" },
  "phone.access": { category: "accounts" },
  "phone.push": { category: "accounts" },
  "threads.auto-continue": {
    category: "agents",
    scope: "both",
  },
  "threads.usage-sampling": {
    category: "agents",
  },
  "threads.prompt-suggestions": {
    category: "agents",
    scope: "project",
  },
  "threads.summaries": {
    category: "agents",
  },
  "threads.title-model": {
    category: "agents",
  },
  "threads.title-instructions": {
    category: "agents",
    scope: "both",
  },
  "threads.claude-subagents": {
    category: "agents",
    scope: "both",
  },
  "threads.claude-subagent-model": {
    category: "agents",
    scope: "both",
  },
  "tools.agent-bridge": {
    category: "tools",
    scope: "global",
  },
  "usage.monthly-budget": {
    category: "about",
    destination: { to: "/usage", search: { tab: "pricing" } },
  },
  "tools.mcp": {
    category: "tools",
    scope: "both",
  },
});
const SETTINGS_ROUTE_BY_ID: ReadonlyMap<string, SettingsItemRoute> = new Map(
  Object.values(SETTINGS_ITEM_ROUTES).map((route) => [route.id, route]),
);
export function getSettingsItemRoute(value: unknown): SettingsItemRoute | null {
  if (typeof value !== "string") return null;
  const canonicalId = Object.hasOwn(LEGACY_SETTINGS_ITEM_ALIASES, value)
    ? LEGACY_SETTINGS_ITEM_ALIASES[value]!
    : value;
  return SETTINGS_ROUTE_BY_ID.get(canonicalId) ?? null;
}
/** Reads the project scope, accepting the pre-reorganization `projectId` param as well. */
export function resolveSettingsProjectIdFromSearch(search: unknown): ProjectId | undefined {
  const rawSearch = search as { project?: unknown; projectId?: unknown } | null | undefined;
  for (const raw of [rawSearch?.project, rawSearch?.projectId]) {
    if (typeof raw === "string" && raw.length > 0 && raw.length <= 256) {
      return ProjectId.makeUnsafe(raw);
    }
  }
  return undefined;
}

export interface SettingsSearch {
  readonly category: SettingsCategory;
  readonly item?: string;
  readonly project?: ProjectId;
  /** With item `providers.instances`: the provider instance to open at its hooks. */
  readonly instance?: string;
  /** With `instance`: the project whose project-scoped hooks the inventory lists first. */
  readonly instanceProject?: string;
  /** With item `tools.mcp`: the MCP server whose detail panel opens. */
  readonly server?: string;
}

const PROVIDER_INSTANCES_ITEM = "providers.instances";
const MCP_SERVERS_ITEM = "tools.mcp";

function boundedSearchString(search: unknown, field: "instance" | "instanceProject" | "server") {
  const raw = (search as Record<string, unknown> | null | undefined)?.[field];
  return typeof raw === "string" && raw.length > 0 && raw.length <= 256 ? raw : undefined;
}

/**
 * Canonical settings search for any raw search object. Resolves legacy category
 * and item names, and keeps the project scope only when the destination exists
 * in project scope.
 */
export function resolveSettingsSearch(search: unknown): SettingsSearch {
  const rawSearch = search as { category?: unknown; item?: unknown } | null | undefined;
  const project = resolveSettingsProjectIdFromSearch(search);
  const route = getSettingsItemRoute(rawSearch?.item);
  // Items that left Settings redirect before this runs (see `resolveSettingsExternalRedirect`).
  const item = route?.destination ? null : route;
  if (item) {
    const itemScope = item.scope ?? "global";
    if (itemScope === "project" && !project) return { category: "projects" };
    const instance =
      item.id === PROVIDER_INSTANCES_ITEM ? boundedSearchString(search, "instance") : undefined;
    const instanceProject = instance ? boundedSearchString(search, "instanceProject") : undefined;
    const server = item.id === MCP_SERVERS_ITEM ? boundedSearchString(search, "server") : undefined;
    return {
      category: item.category,
      item: item.id,
      ...(project && itemScope !== "global" ? { project } : {}),
      ...(instance ? { instance } : {}),
      ...(instanceProject ? { instanceProject } : {}),
      ...(server ? { server } : {}),
    };
  }

  const category = resolveSettingsCategoryAlias(rawSearch?.category);
  if (project) {
    if (category === null || category === "projects") return { category: "project", project };
    if (isProjectSettingsCategory(category)) return { category, project };
    return { category };
  }
  if (category === null) return { category: "general" };
  if (category === "project") return { category: "projects" };
  return { category };
}

/**
 * Where a settings link goes when its item or page moved out of Settings (System status,
 * Archive, Usage), or null when it stays in Settings.
 */
export function resolveSettingsExternalRedirect(search: unknown): SettingsItemDestination | null {
  const rawSearch = search as { category?: unknown; item?: unknown } | null | undefined;
  const route = getSettingsItemRoute(rawSearch?.item);
  if (route) return route.destination ?? null;
  const category = rawSearch?.category;
  return typeof category === "string" &&
    Object.hasOwn(EXTERNAL_SETTINGS_CATEGORY_DESTINATIONS, category)
    ? EXTERNAL_SETTINGS_CATEGORY_DESTINATIONS[category]!
    : null;
}

export function resolveSettingsCategoryFromSearch(search: unknown): SettingsCategory {
  return resolveSettingsSearch(search).category;
}

export function resolveSettingsNavigationSearch(input: {
  readonly pathname: string;
  readonly search: unknown;
}): SettingsSearch {
  if (input.pathname === "/settings") return resolveSettingsSearch(input.search);
  return { category: "general" };
}
