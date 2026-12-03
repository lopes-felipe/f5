/**
 * Top-level F5 pages that are not tied to a thread, workflow or settings category. The tab
 * switcher (Ctrl+Tab) offers each available page once it has been visited.
 *
 * `/bots` (a redirect) and `/new` (it creates a draft) are deliberately absent.
 */
export interface AppPageAvailability {
  /** Mirrors the sidebar: Upstream shows only when a project has an `upstream` block. */
  readonly upstreamVisible: boolean;
}

interface AppPageDefinition {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  /** Short label shown next to the title in the tab switcher. */
  readonly badge: string;
  /** Secondary line in the tab switcher. */
  readonly subtitle?: string;
  /** A page without this check is always available. */
  readonly isAvailable?: (context: AppPageAvailability) => boolean;
  /**
   * Search keys that open something on top of the page rather than describe its state;
   * Ctrl+Tab restores the rest of the last search but never these.
   */
  readonly transientSearchKeys?: ReadonlyArray<string>;
}

export const APP_PAGES = [
  { id: "home", path: "/", title: "Home", badge: "Home" },
  {
    id: "pullRequests",
    path: "/pull-requests",
    title: "Pull Requests",
    badge: "PRs",
    subtitle: "GitHub",
    // `url` opens (and tracks) one PR under the account selected when it opens, so coming
    // back restores only the queue filters.
    transientSearchKeys: ["url"],
  },
  { id: "usage", path: "/usage", title: "Usage", badge: "Usage" },
  {
    id: "upstream",
    path: "/upstream",
    title: "Upstream",
    badge: "Upstream",
    isAvailable: (context: AppPageAvailability) => context.upstreamVisible,
  },
  { id: "scheduled", path: "/scheduled", title: "Scheduled", badge: "Scheduled" },
  { id: "worktrees", path: "/worktrees", title: "Worktrees", badge: "Worktrees" },
] as const satisfies ReadonlyArray<AppPageDefinition>;

export type AppPageId = (typeof APP_PAGES)[number]["id"];
export type AppPagePath = (typeof APP_PAGES)[number]["path"];

export interface AppPage extends AppPageDefinition {
  readonly id: AppPageId;
  readonly path: AppPagePath;
}

const APP_PAGES_BY_ID = Object.fromEntries(
  APP_PAGES.map((appPage) => [appPage.id, appPage]),
) as unknown as Readonly<Record<AppPageId, AppPage>>;
const APP_PAGES_BY_PATH = new Map<string, AppPage>(
  APP_PAGES.map((appPage) => [appPage.path, appPage]),
);

export function getAppPage(id: AppPageId): AppPage {
  return APP_PAGES_BY_ID[id];
}

export function isAppPageId(value: string): value is AppPageId {
  return Object.hasOwn(APP_PAGES_BY_ID, value);
}

/** The page at `pathname` (a trailing slash is ignored), if any. */
export function appPageForPathname(pathname: string): AppPage | null {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") || "/" : pathname;
  return APP_PAGES_BY_PATH.get(normalized) ?? null;
}

/** The part of a page's search that Ctrl+Tab brings back. */
export function restorableAppPageSearch(id: AppPageId, search: unknown): Record<string, unknown> {
  if (typeof search !== "object" || search === null) return {};
  const transient = getAppPage(id).transientSearchKeys ?? [];
  return Object.fromEntries(
    Object.entries(search).filter(([key]) => !transient.includes(key)),
  );
}

export function availableAppPages(context: AppPageAvailability): ReadonlyArray<AppPage> {
  return (APP_PAGES as ReadonlyArray<AppPage>).filter(
    (appPage) => appPage.isAvailable?.(context) ?? true,
  );
}
