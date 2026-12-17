import type { MobileShell } from "@t3tools/contracts/mobile/v1";
import { compareThreadsByActivity } from "@t3tools/shared/threadOrdering";
import { threadState, type Thread, type ThreadState, type Visits } from "../threads/status";

export type ConversationFilter = "active" | "settled" | "snoozed" | "archived";

export interface BrowseItem {
  readonly thread: Thread;
  readonly state: ThreadState;
}

export interface ProjectGroup {
  readonly key: string;
  readonly title: string;
  readonly total: number;
  readonly data: readonly BrowseItem[];
}

export function matchesFilter(thread: Thread, filter: ConversationFilter, now: number) {
  if (thread.isSideChat) return false;
  const snoozed = !!thread.snoozedUntil && Date.parse(thread.snoozedUntil) > now;
  switch (filter) {
    case "archived":
      return !!thread.archivedAt;
    case "settled":
      return !thread.archivedAt && !!thread.settledAt;
    case "snoozed":
      return !thread.archivedAt && !thread.settledAt && snoozed;
    case "active":
      return !thread.archivedAt && !thread.settledAt && !snoozed;
  }
}

/** Case- and accent-insensitive match on title, project and branch. */
const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();

/** Every word of the query appears in one of the fields, ignoring case and accents. */
export function matchesTerms(query: string, fields: readonly string[]) {
  const terms = fold(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const haystack = fold(fields.join(" "));
  return terms.every((term) => haystack.includes(term));
}

export function matchesQuery(thread: Thread, projectName: string | undefined, query: string) {
  return matchesTerms(query, [thread.title, projectName ?? "", thread.branch ?? ""]);
}

/**
 * Conversations grouped by project, newest activity first. Groups follow their most recent
 * conversation; threads without a project come last. Collapsed groups keep their count.
 */
export function groupConversations(
  shell: typeof MobileShell.Type | null,
  threads: readonly Thread[],
  options: {
    filter: ConversationFilter;
    query: string;
    visits: Visits;
    now: number;
    collapsed: ReadonlySet<string>;
  },
): ProjectGroup[] {
  const names = new Map(shell?.projects.map((project) => [project.id, project.name]));
  const groups = new Map<string, BrowseItem[]>();
  const sorted = threads
    .filter(
      (thread) =>
        (options.filter === "archived" || matchesFilter(thread, options.filter, options.now)) &&
        matchesQuery(
          thread,
          thread.projectId ? names.get(thread.projectId) : undefined,
          options.query,
        ),
    )
    .map((thread) => ({ ...thread, lastInteractionAt: thread.latestActivityAt }))
    .sort(compareThreadsByActivity);
  for (const thread of sorted) {
    const key = thread.projectId && names.has(thread.projectId) ? thread.projectId : "";
    const group = groups.get(key) ?? [];
    group.push({ thread, state: threadState(thread, options.visits) });
    groups.set(key, group);
  }
  return [...groups]
    .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : 0))
    .map(([key, data]) => ({
      key,
      title: key ? (names.get(key) ?? "Project") : "No project",
      total: data.length,
      data: options.collapsed.has(key) && !options.query ? [] : data,
    }));
}
