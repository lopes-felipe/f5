/**
 * Top-level F5 pages that are not tied to a thread, workflow or settings category. The tab
 * switcher (Ctrl+Tab) offers each available page once it has been visited.
 *
 * `/bots` (a redirect) and `/new` (it creates a draft) are deliberately absent.
 */
export type AppPageId = "home" | "pullRequests" | "usage" | "upstream" | "scheduled" | "worktrees";

export type AppPagePath =
  | "/"
  | "/pull-requests"
  | "/usage"
  | "/upstream"
  | "/scheduled"
  | "/worktrees";

export interface AppPage {
  readonly id: AppPageId;
  readonly path: AppPagePath;
  readonly title: string;
  /** Short label shown next to the title in the tab switcher. */
  readonly badge: string;
  /** Secondary line in the tab switcher. */
  readonly subtitle?: string;
  /** A page without this check is always available. */
  readonly isAvailable?: (context: AppPageAvailability) => boolean;
}

export interface AppPageAvailability {
  /** Mirrors the sidebar: Upstream shows only when a project has an `upstream` block. */
  readonly upstreamVisible: boolean;
}

export const APP_PAGES: ReadonlyArray<AppPage> = [
  { id: "home", path: "/", title: "Home", badge: "Home" },
  {
    id: "pullRequests",
    path: "/pull-requests",
    title: "Pull Requests",
    badge: "PRs",
    subtitle: "GitHub",
  },
  { id: "usage", path: "/usage", title: "Usage", badge: "Usage" },
  {
    id: "upstream",
    path: "/upstream",
    title: "Upstream",
    badge: "Upstream",
    isAvailable: (context) => context.upstreamVisible,
  },
  { id: "scheduled", path: "/scheduled", title: "Scheduled", badge: "Scheduled" },
  { id: "worktrees", path: "/worktrees", title: "Worktrees", badge: "Worktrees" },
];

const APP_PAGES_BY_ID = new Map(APP_PAGES.map((appPage) => [appPage.id, appPage] as const));
const APP_PAGES_BY_PATH = new Map(APP_PAGES.map((appPage) => [appPage.path, appPage] as const));

export function getAppPage(id: AppPageId): AppPage {
  return APP_PAGES_BY_ID.get(id)!;
}

export function isAppPageId(value: string): value is AppPageId {
  return APP_PAGES_BY_ID.has(value as AppPageId);
}

/** The page whose path is exactly `pathname`, if any. */
export function appPageForPathname(pathname: string): AppPage | null {
  return APP_PAGES_BY_PATH.get(pathname as AppPagePath) ?? null;
}

export function availableAppPages(context: AppPageAvailability): ReadonlyArray<AppPage> {
  return APP_PAGES.filter((appPage) => appPage.isAvailable?.(context) ?? true);
}
