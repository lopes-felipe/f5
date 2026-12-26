import {
  type FilesystemBrowseEntry,
  type KeybindingCommand,
  type ProjectEntry,
} from "@t3tools/contracts";
import { type ReactNode } from "react";
import { compareThreadsByActivity, isSnoozedThread } from "../lib/threadOrdering";
import { pillForStatus, type ThreadStatus, type ThreadStatusPill } from "../threadStatus";
import type { Project, ThreadListItem } from "../types";
import { projectChoices } from "../lib/projectChoices";
import { isScratchProject, withoutScratchProjects } from "@t3tools/shared/scratchProject";

export const RECENT_THREAD_LIMIT = 12;
export const ITEM_ICON_CLASS = "size-4 text-muted-foreground";
export const ADDON_ICON_CLASS = "size-4";

export interface CommandPaletteItem {
  readonly kind: "action" | "submenu";
  readonly value: string;
  readonly searchTerms: ReadonlyArray<string>;
  readonly title: ReactNode;
  readonly description?: string;
  /**
   * ISO time shown as "5m ago". Kept raw so building, sorting and filtering
   * items never depend on the clock; the row renders a live label.
   */
  readonly timestampAt?: string;
  readonly statusPill?: ThreadStatusPill | null;
  readonly icon: ReactNode;
  readonly shortcutCommand?: KeybindingCommand;
  /** A secondary button at the end of the row, such as "Open in Settings". */
  readonly trailingAction?: { readonly label: string; readonly run: () => void };
}

export interface CommandPaletteActionItem extends CommandPaletteItem {
  readonly kind: "action";
  readonly keepOpen?: boolean;
  readonly run: () => Promise<void>;
}

export interface CommandPaletteSubmenuItem extends CommandPaletteItem {
  readonly kind: "submenu";
  readonly addonIcon: ReactNode;
  readonly groups: ReadonlyArray<CommandPaletteGroup>;
  readonly initialQuery?: string;
  /**
   * Keep this submenu's options out of root search. For submenus that list the same
   * threads as the Threads group, where a "<stem> <title>" row would outrank navigation.
   */
  readonly excludeFromNestedSearch?: boolean;
}

export interface CommandPaletteGroup {
  readonly value: string;
  readonly label: string;
  readonly items: ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem>;
}

export interface CommandPaletteView {
  readonly addonIcon: ReactNode;
  readonly groups: ReadonlyArray<CommandPaletteGroup>;
  readonly initialQuery?: string;
}

export type CommandPaletteRow =
  | {
      readonly kind: "label";
      readonly key: string;
      readonly label: string;
      readonly first: boolean;
    }
  | {
      readonly kind: "item";
      readonly key: string;
      readonly item: CommandPaletteActionItem | CommandPaletteSubmenuItem;
      /** Position in the highlightable item order. */
      readonly itemIndex: number;
    };

/**
 * Flattens groups into the rows a virtualized list renders. `itemValues` is the
 * highlightable item order Base UI navigates; `rowIndexByItemIndex` maps a
 * highlight back to its row for scrolling.
 */
export function buildCommandPaletteRows(groups: ReadonlyArray<CommandPaletteGroup>) {
  const rows: CommandPaletteRow[] = [];
  const itemValues: string[] = [];
  const rowIndexByItemIndex: number[] = [];
  for (const group of groups) {
    if (group.label) {
      rows.push({
        kind: "label",
        key: `group:${group.value}`,
        label: group.label,
        first: rows.length === 0,
      });
    }
    for (const item of group.items) {
      const itemIndex = itemValues.length;
      itemValues.push(item.value);
      rowIndexByItemIndex.push(rows.length);
      rows.push({ kind: "item", key: `${group.value}:${item.value}`, item, itemIndex });
    }
  }
  return { rows, itemValues, rowIndexByItemIndex };
}

/** The item Enter should run for a highlight, whether or not its row is mounted. */
export function findHighlightedCommandPaletteItem(
  groups: ReadonlyArray<CommandPaletteGroup>,
  highlightedItemValue: string | null,
): CommandPaletteActionItem | CommandPaletteSubmenuItem | null {
  if (highlightedItemValue === null) return null;
  for (const group of groups) {
    for (const item of group.items) {
      if (item.value === highlightedItemValue) return item;
    }
  }
  return null;
}

export type CommandPaletteFilterMode = "all" | "files" | "content";

export type CommandPaletteMode = "root" | "root-browse" | "submenu" | "submenu-browse";

export function filterBrowseEntries(input: {
  browseEntries: ReadonlyArray<FilesystemBrowseEntry>;
  browseFilterQuery: string;
  highlightedItemValue: string | null;
}): {
  filteredEntries: FilesystemBrowseEntry[];
  highlightedEntry: FilesystemBrowseEntry | null;
  exactEntry: FilesystemBrowseEntry | null;
} {
  const lowerFilter = input.browseFilterQuery.toLowerCase();
  const showHidden = input.browseFilterQuery.startsWith(".");

  const filteredEntries = input.browseEntries.filter(
    (entry) =>
      entry.name.toLowerCase().startsWith(lowerFilter) &&
      (showHidden || !entry.name.startsWith(".")),
  );

  let highlightedEntry: FilesystemBrowseEntry | null = null;
  if (input.highlightedItemValue?.startsWith("browse:")) {
    const highlightedPath = input.highlightedItemValue.slice("browse:".length);
    highlightedEntry = filteredEntries.find((entry) => entry.fullPath === highlightedPath) ?? null;
  }

  const exactEntry =
    input.browseFilterQuery.length > 0
      ? (filteredEntries.find((entry) => entry.name === input.browseFilterQuery) ?? null)
      : null;

  return { filteredEntries, highlightedEntry, exactEntry };
}

export function normalizeSearchText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function buildProjectActionItems(input: {
  projects: ReadonlyArray<Project>;
  valuePrefix: string;
  icon: (project: Project) => ReactNode;
  runProject: (project: Project) => Promise<void>;
}): CommandPaletteActionItem[] {
  return input.projects.map((project) => ({
    kind: "action",
    value: `${input.valuePrefix}:${project.id}`,
    searchTerms: [project.name, project.cwd],
    title: project.name,
    description: project.cwd,
    icon: input.icon(project),
    run: async () => {
      await input.runProject(project);
    },
  }));
}

/** Keep Enter aimed at the current project while preserving the remaining sidebar order. */
export function buildNewThreadInProjectItems(input: {
  projects: ReadonlyArray<Project>;
  currentProjectId: Project["id"] | null;
  noProjectItem: CommandPaletteActionItem;
  icon: (project: Project) => ReactNode;
  runProject: (project: Project) => Promise<void>;
}): CommandPaletteActionItem[] {
  const available = projectChoices(input.projects);
  const current = available.find((project) => project.id === input.currentProjectId);
  const projects = withoutScratchProjects(available);
  const ordered = projectChoices(
    current && !isScratchProject(current)
      ? [current, ...projects.filter((project) => project.id !== current.id)]
      : projects,
  );
  const items = buildProjectActionItems({
    projects: ordered,
    valuePrefix: "new-thread-in",
    icon: input.icon,
    runProject: input.runProject,
  }).map((item, index) =>
    ordered[index]?.id === input.currentProjectId
      ? { ...item, description: "Current · " + item.description }
      : item,
  );
  const currentIsScratch = isScratchProject(current);
  const noProjectItem = currentIsScratch
    ? { ...input.noProjectItem, description: "Current" }
    : input.noProjectItem;
  items.splice(
    current && !currentIsScratch
      ? ordered.findIndex((project) => project.id === current.id) + 1
      : 0,
    0,
    noProjectItem,
  );
  return items;
}

/** A palette thread; summaries carry their status, plain list items show none. */
export type CommandPaletteThread = ThreadListItem & { readonly status?: ThreadStatus };

export function buildThreadActionItems(input: {
  threads: ReadonlyArray<CommandPaletteThread>;
  activeThreadId?: ThreadListItem["id"];
  projectTitleById: ReadonlyMap<Project["id"], string>;
  icon: ReactNode;
  runThread: (thread: ThreadListItem) => Promise<void>;
  queuedCountByThreadId?: ReadonlyMap<ThreadListItem["id"], number>;
  /** Live activity time for the label; summaries only carry an ordering key. */
  activityAtOf?: (thread: ThreadListItem) => string | null | undefined;
  limit?: number;
}): CommandPaletteActionItem[] {
  const sortedThreads = input.threads
    .filter((thread) => thread.archivedAt === null)
    .toSorted(compareThreadsByActivity);
  const visibleThreads =
    input.limit === undefined ? sortedThreads : sortedThreads.slice(0, input.limit);

  return visibleThreads.map((thread) => {
    const projectTitle = input.projectTitleById.get(thread.projectId);
    const descriptionParts: string[] = [];

    if (projectTitle) {
      descriptionParts.push(projectTitle);
    }
    if (thread.branch) {
      descriptionParts.push(`#${thread.branch}`);
    }
    if (thread.id === input.activeThreadId) {
      descriptionParts.push("Current thread");
    }
    const queuedCount = input.queuedCountByThreadId?.get(thread.id) ?? 0;
    if (queuedCount > 0) {
      descriptionParts.push(`${queuedCount} queued`);
    }
    if (isSnoozedThread(thread)) {
      descriptionParts.push("Snoozed");
    }

    return {
      kind: "action",
      value: `thread:${thread.id}`,
      searchTerms: [thread.title, thread.id, projectTitle ?? "", thread.branch ?? ""],
      title: thread.title,
      description: descriptionParts.join(" · "),
      timestampAt: input.activityAtOf?.(thread) ?? thread.lastInteractionAt ?? thread.createdAt,
      statusPill: pillForStatus(thread.status ?? "none"),
      icon: input.icon,
      run: async () => {
        await input.runThread(thread);
      },
    };
  });
}

function basenameOfPath(input: string): string {
  const separatorIndex = input.lastIndexOf("/");
  return separatorIndex === -1 ? input : input.slice(separatorIndex + 1);
}

function parentPathOf(input: string): string | undefined {
  const separatorIndex = input.lastIndexOf("/");
  return separatorIndex === -1 ? undefined : input.slice(0, separatorIndex);
}

export function buildFileSearchActionItems(input: {
  entries: ReadonlyArray<ProjectEntry>;
  icon: ReactNode;
  runFile: (relativePath: string) => Promise<void>;
}): CommandPaletteActionItem[] {
  return input.entries.flatMap((entry) => {
    if (entry.kind !== "file") {
      return [];
    }
    const basename = basenameOfPath(entry.path);
    const parentPath = entry.parentPath ?? parentPathOf(entry.path);
    return [
      {
        kind: "action",
        value: `file:${entry.path}`,
        searchTerms: [entry.path, basename],
        title: basename,
        ...(parentPath ? { description: parentPath } : {}),
        icon: input.icon,
        run: async () => {
          await input.runFile(entry.path);
        },
      },
    ];
  });
}

function rankSearchFieldMatch(field: string, normalizedQuery: string): number {
  const normalizedField = normalizeSearchText(field);
  if (normalizedField.length === 0 || !normalizedField.includes(normalizedQuery)) {
    return Number.NEGATIVE_INFINITY;
  }
  if (normalizedField === normalizedQuery) {
    return 3;
  }
  if (normalizedField.startsWith(normalizedQuery)) {
    return 2;
  }
  return 1;
}

function rankCommandPaletteItemMatch(
  item: CommandPaletteActionItem | CommandPaletteSubmenuItem,
  normalizedQuery: string,
): number {
  if (item.value.startsWith("thread:")) {
    const title = normalizeSearchText(item.searchTerms[0] ?? "");
    if (title === normalizedQuery) return 2000;
    // All other title matches retain the existing most-recent-first order.
    if (title.includes(normalizedQuery)) return 1000;
  }
  const terms = item.searchTerms.filter((term) => term.length > 0);
  if (terms.length === 0) {
    return 0;
  }

  for (const [index, field] of terms.entries()) {
    const fieldRank = rankSearchFieldMatch(field, normalizedQuery);
    if (fieldRank !== Number.NEGATIVE_INFINITY) {
      return 1_000 - index * 100 + fieldRank;
    }
  }

  return 0;
}

/** Rows a root search shows from submenu options, after the root's own matches. */
export const NESTED_SEARCH_LIMIT = 3;

export function filterCommandPaletteGroups(input: {
  activeGroups: ReadonlyArray<CommandPaletteGroup>;
  query: string;
  isInSubmenu: boolean;
  /** Submenu options join the root search, and a submenu with no match falls back to it. */
  allOptions?: {
    readonly rootGroups: ReadonlyArray<CommandPaletteGroup>;
    readonly nestedItems: ReadonlyArray<CommandPaletteActionItem>;
  };
  fileSearchItems?: ReadonlyArray<CommandPaletteActionItem>;
  contentSearchItems?: ReadonlyArray<CommandPaletteActionItem>;
  searchMode?: CommandPaletteFilterMode;
  projectSearchItems: ReadonlyArray<CommandPaletteActionItem>;
  threadSearchItems: ReadonlyArray<CommandPaletteActionItem>;
}): CommandPaletteGroup[] {
  if (input.allOptions && input.isInSubmenu) {
    const { allOptions, ...submenuInput } = input;
    const scoped = filterCommandPaletteGroups(submenuInput);
    if (scoped.length > 0 || normalizeSearchText(input.query).length === 0) return scoped;
    return filterCommandPaletteGroups({
      ...input,
      activeGroups: allOptions.rootGroups,
      isInSubmenu: false,
    });
  }
  const searchMode = input.searchMode ?? "all";
  if (searchMode === "files") {
    return input.fileSearchItems?.length
      ? [{ value: "files-search", label: "Files", items: input.fileSearchItems }]
      : [];
  }
  if (searchMode === "content") {
    return input.contentSearchItems?.length
      ? [
          {
            value: "project-content-search",
            label: "Project content",
            items: input.contentSearchItems,
          },
        ]
      : [];
  }
  const isActionsFilter = input.query.startsWith(">");
  const searchQuery = isActionsFilter ? input.query.slice(1) : input.query;
  const normalizedQuery = normalizeSearchText(searchQuery);

  if (normalizedQuery.length === 0) {
    if (isActionsFilter) {
      return input.activeGroups.filter((group) => group.value === "actions");
    }
    return [...input.activeGroups];
  }

  let baseGroups = [...input.activeGroups];
  if (isActionsFilter) {
    baseGroups = baseGroups.filter((group) => group.value === "actions");
  } else if (!input.isInSubmenu) {
    baseGroups = baseGroups.filter((group) => group.value !== "recent-threads");
  }

  const searchableGroups = [...baseGroups];
  if (!input.isInSubmenu && input.allOptions && input.allOptions.nestedItems.length > 0) {
    searchableGroups.push({
      value: "nested-search",
      label: "Suggestions",
      items: input.allOptions.nestedItems,
    });
  }
  if (!input.isInSubmenu && !isActionsFilter) {
    if (input.projectSearchItems.length > 0) {
      searchableGroups.push({
        value: "projects-search",
        label: "Projects",
        items: input.projectSearchItems,
      });
    }
    if (input.threadSearchItems.length > 0) {
      searchableGroups.push({
        value: "threads-search",
        label: "Threads",
        items: input.threadSearchItems,
      });
    }
  }

  const filteredGroups = searchableGroups.flatMap((group) => {
    const items = group.items
      .map((item, index) => {
        const haystack = normalizeSearchText(item.searchTerms.join(" "));
        if (!haystack.includes(normalizedQuery)) {
          return null;
        }

        return {
          item,
          index,
          rank: rankCommandPaletteItemMatch(item, normalizedQuery),
        };
      })
      .filter(
        (entry): entry is { item: (typeof group.items)[number]; index: number; rank: number } =>
          entry !== null,
      )
      .toSorted((left, right) => right.rank - left.rank || left.index - right.index)
      .slice(0, group.value === "nested-search" ? NESTED_SEARCH_LIMIT : undefined)
      .map((entry) => entry.item);

    if (items.length === 0) {
      return [];
    }

    return [{ value: group.value, label: group.label, items }];
  });

  if (!input.isInSubmenu && !isActionsFilter && input.fileSearchItems?.length) {
    const filesGroup: CommandPaletteGroup = {
      value: "files-search",
      label: "Files",
      items: input.fileSearchItems,
    };
    const actionsIndex = filteredGroups.findIndex((group) => group.value === "actions");
    if (actionsIndex >= 0) {
      return [
        ...filteredGroups.slice(0, actionsIndex + 1),
        filesGroup,
        ...filteredGroups.slice(actionsIndex + 1),
      ];
    }
    return [filesGroup, ...filteredGroups];
  }

  return filteredGroups;
}

/** Every option inside a submenu as one row, e.g. "New thread in web" or "Choose theme: Dracula". */
export function buildNestedSearchItems(
  items: ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem>,
  query: string,
): CommandPaletteActionItem[] {
  const topLevelTitles = new Set(
    items.flatMap((item) => (typeof item.title === "string" ? [item.title] : [])),
  );
  const normalizedQuery = normalizeSearchText(query);
  return items.flatMap((parent) => {
    if (parent.kind !== "submenu" || typeof parent.title !== "string") return [];
    if (parent.excludeFromNestedSearch) return [];
    const stem = parent.title.replace(/(\.\.\.|…)$/u, "");
    // A query that only names the submenu ("new thread in") wants the submenu row itself.
    if (normalizeSearchText(stem).startsWith(normalizedQuery)) return [];
    const prefix = stem === parent.title ? `${stem}: ` : `${stem.trimEnd()} `;
    return parent.groups.flatMap((group) =>
      group.items.flatMap((child) => {
        if (child.kind !== "action" || typeof child.title !== "string") return [];
        const title = `${prefix}${child.title}`;
        if (topLevelTitles.has(title)) return [];
        // Only the combined title: child keywords like a project path would list every project.
        return [{ ...child, title, searchTerms: [title] }];
      }),
    );
  });
}

export function buildBrowseGroups(input: {
  browseEntries: ReadonlyArray<FilesystemBrowseEntry>;
  browseQuery: string;
  canBrowseUp: boolean;
  upIcon: ReactNode;
  directoryIcon: ReactNode;
  browseUp: () => void;
  browseTo: (name: string) => void;
}): CommandPaletteGroup[] {
  const items: CommandPaletteActionItem[] = [];

  if (input.canBrowseUp) {
    items.push({
      kind: "action",
      value: "browse:up",
      searchTerms: [input.browseQuery, ".."],
      title: "..",
      icon: input.upIcon,
      keepOpen: true,
      run: async () => {
        input.browseUp();
      },
    });
  }

  for (const entry of input.browseEntries) {
    items.push({
      kind: "action",
      value: `browse:${entry.fullPath}`,
      searchTerms: [input.browseQuery, entry.fullPath, entry.name],
      title: entry.name,
      icon: input.directoryIcon,
      keepOpen: true,
      run: async () => {
        input.browseTo(entry.name);
      },
    });
  }

  return [{ value: "directories", label: "Directories", items }];
}

export function getCommandPaletteMode(input: {
  currentView: CommandPaletteView | null;
  isBrowsing: boolean;
}): CommandPaletteMode {
  if (input.currentView) {
    return input.isBrowsing ? "submenu-browse" : "submenu";
  }
  return input.isBrowsing ? "root-browse" : "root";
}

export function buildRootGroups(input: {
  actionItems: ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem>;
  recentThreadItems: ReadonlyArray<CommandPaletteActionItem>;
}): CommandPaletteGroup[] {
  const groups: CommandPaletteGroup[] = [];
  if (input.actionItems.length > 0) {
    groups.push({ value: "actions", label: "Actions", items: input.actionItems });
  }
  if (input.recentThreadItems.length > 0) {
    groups.push({
      value: "recent-threads",
      label: "Recent Threads",
      items: input.recentThreadItems,
    });
  }
  return groups;
}

export function getCommandPaletteInputPlaceholder(mode: CommandPaletteMode): string {
  switch (mode) {
    case "root":
      return "Search commands, threads, messages, workflows, and files...";
    case "root-browse":
      return "Enter project path (e.g. ~/projects/my-app)";
    case "submenu":
      return "Search...";
    case "submenu-browse":
      return "Enter path (e.g. ~/projects/my-app)";
  }
}
