import { SETTINGS_CATEGORY_ICONS } from "./settingsCategoryIcons";
import { useServerCapability } from "../../protocolState";
import { isElectron } from "../../env";
import { SearchIcon, XIcon } from "lucide-react";
import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { useReducedMotion } from "../../hooks/useReducedMotion";
import { AppTitlebar } from "../AppTitlebar";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SidebarInset } from "../ui/sidebar";
import { SurfaceErrorBoundary, SurfaceErrorFallback } from "../ui/SurfaceErrorBoundary";
import { lazySettingsCategory, preloadSettingsCategory } from "./settingsCategoryLoaders";
import { useSettingsItemVisibility } from "./settingsItemVisibility";
import { SettingsPanelActiveContext } from "./settingsPanelActive";
import {
  ProjectBrowserOverrides,
  ProjectGitOverrides,
  ProjectScopeGate,
  ProjectScopeProvider,
  ProjectThreadsOverrides,
  ProjectToolsOverrides,
} from "./ProjectSettingsScope";
import type { ProjectId } from "@t3tools/contracts";
import { requestIdle } from "../../lib/requestIdle";
import { cn } from "../../lib/utils";
import { SectionLabel } from "../ui/section-label";
import { resolveSettingsSearchShortcut } from "./settingsSearchShortcut";
import { settingsItemPageLabel } from "./settingsRouting";
import {
  SETTINGS_CATEGORY_LABELS,
  SETTINGS_ITEM_DESCRIPTORS,
  filterSettingsItems,
  getSettingsItemDescriptor,
  settingsCategoriesForScope,
  settingsCategoryGroupsForScope,
  type SettingsCategory,
  type SettingsScope,
} from "./settingsCategories";
import {
  settingsItemTier,
  settingsItemVisibleInScope,
  type SettingsItemDescriptor,
} from "./settingsSearch";
import { modifiedSettingIds } from "./settingBinding";
import { ModifiedDot, ResetButton } from "./SettingBindingAdornments";
import { type SettingsRegistry, SettingsRegistryContext } from "./settingsRegistryContext";
import { SettingsAdvancedToggle } from "./SettingsAdvancedToggle";
import { type UnifiedWebSettings, useSettings } from "../../hooks/useSettings";

interface SettingsLayoutProps {
  readonly scopeHeader?: ReactNode;
  /** Set when a project scope is selected; the layout then shows only project pages. */
  readonly projectId?: ProjectId | undefined;
  readonly projectName?: string | null | undefined;
  /** The scoped project was deleted or never existed. */
  readonly projectUnavailable?: boolean;
  readonly category: SettingsCategory;
  readonly onCategoryChange: (category: SettingsCategory) => void;
  readonly item?: string | undefined;
  readonly onItemChange?: (item: string) => void;
}

/** Pages that poll or open live connections, so they render only while they are shown. */
// Data & backup stays mounted like other pages so its form drafts survive page switches.
// Its storage status reads share the app-wide cache, and cleanup work only starts from
// System status.
/** Rows that only render in the desktop app. */
const DESKTOP_ONLY_ITEM_IDS: ReadonlySet<string> = new Set([
  "general.quit-shortcut",
  "browser.profiles",
  "browser.cookie-import",
  "browser.snapshot",
]);

const ACTIVE_ONLY_CATEGORIES: ReadonlySet<SettingsCategory> = new Set([
  "environments",
  "accounts",
]);

/** Global items bound to a setting: the ones the Changed filter and nav badges count. */
const BOUND_GLOBAL_DESCRIPTORS = SETTINGS_ITEM_DESCRIPTORS.filter(
  (descriptor) => descriptor.binding && settingsItemVisibleInScope(descriptor, "global"),
);

function selectModifiedSettingIds(settings: UnifiedWebSettings): string[] {
  return modifiedSettingIds(settings, BOUND_GLOBAL_DESCRIPTORS);
}

function getRegistryDescriptor(id: string): SettingsItemDescriptor | null {
  return getSettingsItemDescriptor(id);
}

/** The heading a result is listed under: its page, or where it lives outside Settings. */
function resultGroupKey(item: SettingsItemDescriptor): string {
  return item.destination?.to ?? item.category;
}

function resultGroupLabel(item: SettingsItemDescriptor): string {
  return settingsItemPageLabel(item);
}

/**
 * Keeps each page's results together, pages ordered by their best result, so the grouped
 * list and arrow-key order agree.
 */
function orderByCategory(results: ReadonlyArray<SettingsItemDescriptor>): SettingsItemDescriptor[] {
  const groupRank = new Map<string, number>();
  results.forEach((item) => {
    const key = resultGroupKey(item);
    if (!groupRank.has(key)) groupRank.set(key, groupRank.size);
  });
  return results.toSorted(
    (left, right) => groupRank.get(resultGroupKey(left))! - groupRank.get(resultGroupKey(right))!,
  );
}

/** Search and Changed results under their page headings, with each row's flat index. */
function groupResultsByCategory(results: ReadonlyArray<SettingsItemDescriptor>): Array<{
  key: string;
  label: string;
  items: Array<{ item: SettingsItemDescriptor; index: number }>;
}> {
  const groups = new Map<
    string,
    { label: string; items: Array<{ item: SettingsItemDescriptor; index: number }> }
  >();
  results.forEach((item, index) => {
    const key = resultGroupKey(item);
    const group = groups.get(key) ?? { label: resultGroupLabel(item), items: [] };
    group.items.push({ item, index });
    groups.set(key, group);
  });
  return [...groups].map(([key, group]) => ({ key, ...group }));
}

/**
 * One page's registry: advanced rows hide themselves until the page's "Show advanced" is
 * on. Each page gets its own value, so flipping one page's switch re-renders only it.
 */
function CategoryRegistryProvider({
  routedItemId,
  advancedOpen,
  children,
}: {
  readonly routedItemId: string | null;
  readonly advancedOpen: boolean;
  readonly children: ReactNode;
}) {
  const registry = useMemo<SettingsRegistry>(
    () => ({
      getDescriptor: getRegistryDescriptor,
      descriptors: SETTINGS_ITEM_DESCRIPTORS,
      routedItemId,
      isHiddenAsAdvanced: (id) => {
        if (advancedOpen) return false;
        const descriptor = getRegistryDescriptor(id);
        return descriptor !== null && settingsItemTier(descriptor) === "advanced";
      },
      ModifiedDot,
      ResetButton,
    }),
    [routedItemId, advancedOpen],
  );
  return (
    <SettingsRegistryContext.Provider value={registry}>{children}</SettingsRegistryContext.Provider>
  );
}

/** Delay before a loading page shows its skeleton, so cached pages never flash one. */
const SKELETON_DELAY_MS = 150;
/** How long a search jump waits for its target row to appear before giving up. */
const SEARCH_TARGET_TIMEOUT_MS = 3_000;

function SettingsPageSkeleton() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timeout = window.setTimeout(() => setVisible(true), SKELETON_DELAY_MS);
    return () => window.clearTimeout(timeout);
  }, []);
  if (!visible) return null;
  return (
    <div
      role="status"
      aria-label="Loading settings"
      className="rounded-xl border border-border bg-card p-5"
      data-settings-page-skeleton
    >
      <div className="mb-5 h-4 w-40 animate-pulse rounded bg-muted" />
      {[0, 1, 2].map((row) => (
        <div
          key={row}
          className="flex items-center justify-between gap-4 border-b border-border py-3 last:border-b-0"
        >
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="h-3.5 w-1/3 animate-pulse rounded bg-muted" />
            <div className="h-3 w-2/3 animate-pulse rounded bg-muted/70" />
          </div>
          <div className="h-5 w-9 animate-pulse rounded-full bg-muted" />
        </div>
      ))}
    </div>
  );
}

/**
 * One settings page. Memoized on its primitive props so typing in the search box or
 * switching pages does not re-render pages that stay mounted in the background.
 */
const LazyCategoryContent = memo(function LazyCategoryContent({
  category,
  active,
}: {
  readonly category: SettingsCategory;
  readonly active: boolean;
}) {
  // Bumped by "Try again" so a page whose chunk failed to load gets a fresh lazy
  // component (the loader evicts failed ones) instead of rethrowing the cached error.
  const [attempt, setAttempt] = useState(0);
  if (ACTIVE_ONLY_CATEGORIES.has(category) && !active) return null;
  const Page = lazySettingsCategory(category);
  if (!Page) return null;
  return (
    <SurfaceErrorBoundary
      name={`settings:${category}`}
      resetKeys={[attempt]}
      fallback={({ error }) => (
        <SurfaceErrorFallback
          name={`settings:${category}`}
          title="This settings page could not be loaded."
          error={error}
          reset={() => setAttempt((value) => value + 1)}
        />
      )}
    >
      <Suspense fallback={<SettingsPageSkeleton />}>
        <SettingsPanelActiveContext.Provider value={active}>
          <Page key={attempt} />
        </SettingsPanelActiveContext.Provider>
      </Suspense>
    </SurfaceErrorBoundary>
  );
});

const ProjectCategoryContent = memo(function ProjectCategoryContent({
  category,
}: {
  readonly category: SettingsCategory;
}) {
  switch (category) {
    case "project":
      return <LazyCategoryContent category="project" active />;
    case "agents":
      return (
        <ProjectScopeGate>
          <ProjectThreadsOverrides />
        </ProjectScopeGate>
      );
    case "tools":
      return (
        <ProjectScopeGate>
          <ProjectToolsOverrides />
          <ProjectBrowserOverrides />
        </ProjectScopeGate>
      );
    case "git":
      return (
        <ProjectScopeGate>
          <ProjectGitOverrides />
        </ProjectScopeGate>
      );
    default:
      return null;
  }
});

const SETTINGS_HIGHLIGHT_CLASSES = [
  "ring-2",
  "ring-primary/50",
  "ring-offset-2",
  "ring-offset-background",
] as const;

function isNativelyFocusable(element: HTMLElement): boolean {
  return element.matches('a[href], button, input, select, textarea, [contenteditable="true"]');
}

export function SettingsLayout({
  scopeHeader,
  projectId,
  projectName,
  projectUnavailable = false,
  category,
  onCategoryChange,
  item,
  onItemChange,
}: SettingsLayoutProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [activeSearchResultIndex, setActiveSearchResultIndex] = useState(0);
  const [selectionNonce, setSelectionNonce] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchContainerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const remoteEnvironments = useServerCapability("remote-environments");
  const scope: SettingsScope = projectId ? "project" : "global";
  const categoryGroups = settingsCategoryGroupsForScope(scope).map((group) => ({
    ...group,
    categories: group.categories.filter(
      (candidate) => remoteEnvironments || candidate !== "environments",
    ),
  }));
  const scopeCategories = settingsCategoriesForScope(scope).filter(
    (candidate) => remoteEnvironments || candidate !== "environments",
  );
  // Pages mount the first time they are opened and then stay mounted (hidden), so
  // unsaved drafts survive switching pages without rendering every page up front.
  // Tracked per scope: switching projects starts over, so a project's pages don't
  // mount another project's visited set.
  const scopeKey = projectId ?? "global";
  const [visited, setVisited] = useState<{
    readonly scopeKey: string;
    readonly categories: ReadonlySet<SettingsCategory>;
  }>(() => ({ scopeKey, categories: new Set([category]) }));
  if (visited.scopeKey !== scopeKey) {
    setVisited({ scopeKey, categories: new Set([category]) });
  } else if (!visited.categories.has(category)) {
    setVisited({ scopeKey, categories: new Set(visited.categories).add(category) });
  }
  const visitedCategories =
    visited.scopeKey === scopeKey ? visited.categories : new Set<SettingsCategory>([category]);

  // Once the first page has painted, fetch the other pages' code (without rendering
  // them) so switching pages later does not wait for a download.
  useEffect(() => {
    return requestIdle(() => {
      for (const candidate of settingsCategoriesForScope(scope)) {
        if (candidate === "environments" && !remoteEnvironments) continue;
        // Project-scope override pages render eagerly from ProjectSettingsScope; only the
        // project page itself is code-split there.
        if (scope === "project" && candidate !== "project") continue;
        void preloadSettingsCategory(candidate);
      }
    });
  }, [remoteEnvironments, scope]);
  const isItemVisible = useSettingsItemVisibility();
  // Pages whose advanced rows are shown. A link, search pick or palette jump to an advanced
  // item shows them for its page (adjusted during render, so the row exists on first paint).
  const [advancedOpenCategories, setAdvancedOpenCategories] = useState<
    ReadonlySet<SettingsCategory>
  >(() => new Set());
  const routedDescriptor = getSettingsItemDescriptor(item);
  const [advancedOpenedFor, setAdvancedOpenedFor] = useState<string | null>(null);
  if (
    routedDescriptor &&
    settingsItemTier(routedDescriptor) === "advanced" &&
    advancedOpenedFor !== routedDescriptor.id
  ) {
    setAdvancedOpenedFor(routedDescriptor.id);
    setAdvancedOpenCategories((previous) => new Set(previous).add(routedDescriptor.category));
  } else if (!routedDescriptor && advancedOpenedFor !== null) {
    // Leaving the item lets a later link to the same item open its rows again.
    setAdvancedOpenedFor(null);
  }
  const setAdvancedOpen = useCallback((target: SettingsCategory, open: boolean) => {
    setAdvancedOpenCategories((previous) => {
      const next = new Set(previous);
      if (open) next.add(target);
      else next.delete(target);
      return next;
    });
  }, []);
  const advancedCountByCategory = useMemo(() => {
    const counts = new Map<SettingsCategory, number>();
    for (const descriptor of SETTINGS_ITEM_DESCRIPTORS) {
      if ((descriptor.scope ?? "global") === "project" || descriptor.destination) continue;
      if (settingsItemTier(descriptor) !== "advanced" || !isItemVisible(descriptor)) continue;
      // Desktop-only rows don't render on the web, so they shouldn't count there.
      if (!isElectron && DESKTOP_ONLY_ITEM_IDS.has(descriptor.id)) continue;
      counts.set(descriptor.category, (counts.get(descriptor.category) ?? 0) + 1);
    }
    return counts;
  }, [isItemVisible]);
  // Project pages show override state their own way, so only global scope counts changes.
  const allModifiedIds = useSettings(selectModifiedSettingIds);
  const modifiedItems = useMemo(
    () =>
      scope === "global"
        ? allModifiedIds.flatMap((id) => {
            const descriptor = getSettingsItemDescriptor(id);
            return descriptor && isItemVisible(descriptor) ? [descriptor] : [];
          })
        : [],
    [allModifiedIds, isItemVisible, scope],
  );
  const modifiedCountByCategory = useMemo(() => {
    const counts = new Map<SettingsCategory, number>();
    for (const descriptor of modifiedItems) {
      // Items that live outside Settings have no page here to badge.
      if (descriptor.destination) continue;
      counts.set(descriptor.category, (counts.get(descriptor.category) ?? 0) + 1);
    }
    return counts;
  }, [modifiedItems]);
  const [changedOnly, setChangedOnly] = useState(false);
  const showChangedOnly = changedOnly && scope === "global";
  const searchResults = useMemo(() => {
    if (!showChangedOnly) {
      return orderByCategory(filterSettingsItems(searchQuery, { scope, visible: isItemVisible }));
    }
    if (!searchQuery.trim()) return orderByCategory(modifiedItems);
    // Filter before ranking, so a changed setting below the result limit still shows.
    const modifiedIds = new Set(modifiedItems.map((descriptor) => descriptor.id));
    return orderByCategory(
      filterSettingsItems(searchQuery, {
        scope,
        visible: (descriptor) => modifiedIds.has(descriptor.id) && isItemVisible(descriptor),
      }),
    );
  }, [searchQuery, scope, isItemVisible, showChangedOnly, modifiedItems]);
  const groupedSearchResults = useMemo(
    () => groupResultsByCategory(searchResults),
    [searchResults],
  );
  const isSearching = searchQuery.trim().length > 0 || showChangedOnly;
  const routedItemId = routedDescriptor?.id ?? null;

  const clearSearch = useCallback(() => {
    setSearchQuery("");
    setChangedOnly(false);
    setActiveSearchResultIndex(0);
  }, []);

  const selectSearchResult = useCallback(
    (resultId: string) => {
      clearSearch();
      setSelectionNonce((value) => value + 1);
      // Picking the item that is already routed doesn't change the route, so show its page's
      // advanced rows here too (the user may have turned them off since).
      const picked = getSettingsItemDescriptor(resultId);
      if (picked && settingsItemTier(picked) === "advanced") setAdvancedOpen(picked.category, true);
      onItemChange?.(resultId);
    },
    [clearSearch, onItemChange, setAdvancedOpen],
  );

  useEffect(() => {
    setActiveSearchResultIndex((index) =>
      searchResults.length === 0 ? 0 : Math.min(index, searchResults.length - 1),
    );
  }, [searchResults.length]);

  useEffect(() => {
    const activeResult = searchResults[activeSearchResultIndex];
    if (!activeResult) return;
    document
      .getElementById(`settings-search-result-${activeResult.id}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeSearchResultIndex, searchResults]);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      const shortcut = resolveSettingsSearchShortcut(event);
      if (!shortcut) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        ((shortcut === "slash" &&
          (target.matches("input, textarea") || target.isContentEditable)) ||
          // Keep focus inside open dialogs and popups instead of escaping their focus trap.
          target.closest('[role="dialog"], [aria-modal="true"], [data-slot$="popup"]'))
      ) {
        return;
      }
      event.preventDefault();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);

  useEffect(() => {
    if (!isSearching) return;
    const dismissOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !searchContainerRef.current?.contains(event.target)) {
        clearSearch();
      }
    };
    document.addEventListener("pointerdown", dismissOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", dismissOnOutsidePointer);
  }, [clearSearch, isSearching]);

  useEffect(() => {
    const descriptor = getSettingsItemDescriptor(item);
    if (!descriptor || descriptor.category !== category) return;

    let animationFrame = 0;
    let highlightTimeout = 0;
    let giveUpTimeout = 0;
    let observer: MutationObserver | null = null;
    let target: HTMLElement | null = null;
    let addedTabIndex = false;

    const stopWatching = () => {
      observer?.disconnect();
      observer = null;
      window.clearTimeout(giveUpTimeout);
    };

    const findTarget = (): HTMLElement | null => {
      const panel = contentRef.current?.querySelector<HTMLElement>(
        `[data-settings-category-panel="${category}"]`,
      );
      return panel?.querySelector<HTMLElement>(descriptor.targetSelector) ?? null;
    };

    const focusTarget = () => {
      target = findTarget();
      if (!target) {
        // The page may still be downloading or loading its data: watch for the row to
        // appear instead of polling a fixed number of frames.
        if (!observer && contentRef.current) {
          observer = new MutationObserver(() => {
            if (!findTarget()) return;
            stopWatching();
            animationFrame = window.requestAnimationFrame(focusTarget);
          });
          observer.observe(contentRef.current, { childList: true, subtree: true });
          giveUpTimeout = window.setTimeout(stopWatching, SEARCH_TARGET_TIMEOUT_MS);
        }
        return;
      }
      stopWatching();

      target.scrollIntoView({
        behavior: reducedMotion ? "auto" : "smooth",
        block: "center",
      });
      if (!isNativelyFocusable(target) && !target.hasAttribute("tabindex")) {
        target.setAttribute("tabindex", "-1");
        addedTabIndex = true;
      }
      target.focus({ preventScroll: true });
      target.dataset.settingsSearchHighlighted = "true";
      target.classList.add(...SETTINGS_HIGHLIGHT_CLASSES);
      highlightTimeout = window.setTimeout(() => {
        target?.classList.remove(...SETTINGS_HIGHLIGHT_CLASSES);
        target?.removeAttribute("data-settings-search-highlighted");
        if (addedTabIndex) target?.removeAttribute("tabindex");
      }, 1_800);
    };

    animationFrame = window.requestAnimationFrame(focusTarget);
    return () => {
      stopWatching();
      window.cancelAnimationFrame(animationFrame);
      window.clearTimeout(highlightTimeout);
      target?.classList.remove(...SETTINGS_HIGHLIGHT_CLASSES);
      target?.removeAttribute("data-settings-search-highlighted");
      if (addedTabIndex) target?.removeAttribute("tabindex");
    };
  }, [category, item, reducedMotion, selectionNonce]);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground isolate">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
        <AppTitlebar webVisibility="mobile-only" />

        {scopeHeader}
        {/* Below lg the nav stacks above the content, so the whole page scrolls; at lg and up
            the nav stays put and only the content column scrolls. */}
        <div className="min-h-0 flex-1 overflow-y-auto p-6 lg:overflow-hidden">
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 lg:h-full">
            <header className="space-y-1">
              <h1 className="text-xl font-semibold tracking-tight text-foreground">Settings</h1>
              <p className="text-ui text-muted-foreground">
                {!projectId
                  ? "Settings for this profile."
                  : projectUnavailable
                    ? "This project is unavailable or was deleted. Switch to Global or another project."
                    : `Overrides for ${projectName ?? "this project"}. Anything not overridden uses the global settings.`}
              </p>
            </header>

            <div className="flex flex-col gap-6 lg:min-h-0 lg:flex-1 lg:flex-row lg:gap-8">
              <nav
                aria-label="Settings categories"
                className="lg:flex lg:min-h-0 lg:w-56 lg:shrink-0 lg:flex-col"
              >
                <div className="contents">
                  <div
                    ref={searchContainerRef}
                    className="relative mb-3 flex flex-col gap-2 lg:shrink-0"
                  >
                    <div className="relative">
                      <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        ref={searchInputRef}
                        nativeInput
                        type="search"
                        size="sm"
                        value={searchQuery}
                        onChange={(event) => {
                          setSearchQuery(event.currentTarget.value);
                          setActiveSearchResultIndex(0);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Escape" && isSearching) {
                            event.preventDefault();
                            clearSearch();
                            return;
                          }
                          if (searchResults.length === 0) return;
                          if (event.key === "ArrowDown") {
                            event.preventDefault();
                            setActiveSearchResultIndex(
                              (index) => (index + 1) % searchResults.length,
                            );
                            return;
                          }
                          if (event.key === "ArrowUp") {
                            event.preventDefault();
                            setActiveSearchResultIndex(
                              (index) => (index - 1 + searchResults.length) % searchResults.length,
                            );
                            return;
                          }
                          if (event.key === "Enter") {
                            const result = searchResults[activeSearchResultIndex];
                            if (!result) return;
                            event.preventDefault();
                            selectSearchResult(result.id);
                          }
                        }}
                        aria-label="Search settings"
                        placeholder="Search settings"
                        role="combobox"
                        aria-autocomplete="list"
                        aria-expanded={isSearching && searchResults.length > 0}
                        aria-controls={
                          isSearching && searchResults.length > 0
                            ? "settings-search-results"
                            : undefined
                        }
                        aria-activedescendant={
                          isSearching && searchResults[activeSearchResultIndex]
                            ? `settings-search-result-${searchResults[activeSearchResultIndex].id}`
                            : undefined
                        }
                        className="[&_input]:px-8"
                      />
                      {isSearching ? (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label="Clear settings search"
                          className="absolute top-1/2 right-1 z-10 size-5 -translate-y-1/2"
                          onClick={() => {
                            clearSearch();
                            searchInputRef.current?.focus();
                          }}
                        >
                          <XIcon className="size-3" />
                        </Button>
                      ) : (
                        <kbd
                          aria-hidden="true"
                          className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded border border-border bg-muted px-1 py-0.5 font-mono text-2xs leading-none text-muted-foreground"
                        >
                          /
                        </kbd>
                      )}
                    </div>
                    {scope === "global" && (modifiedItems.length > 0 || changedOnly) ? (
                      <div>
                        <Button
                          type="button"
                          size="xs"
                          variant={changedOnly ? "secondary" : "outline"}
                          aria-pressed={changedOnly}
                          onClick={() => {
                            setChangedOnly((value) => !value);
                            setActiveSearchResultIndex(0);
                          }}
                        >
                          Changed
                          <span className="tabular-nums text-muted-foreground">
                            {modifiedItems.length}
                          </span>
                        </Button>
                      </div>
                    ) : null}
                    <span className="sr-only" aria-live="polite" role="status">
                      {isSearching
                        ? searchResults.length > 0
                          ? `${searchResults.length} setting${searchResults.length === 1 ? "" : "s"} found`
                          : showChangedOnly && !searchQuery.trim()
                            ? "No changed settings"
                            : "No settings found"
                        : ""}
                    </span>
                    {isSearching ? (
                      <div
                        id="settings-search-results"
                        role="listbox"
                        aria-label="Settings search results"
                        className="absolute top-full right-0 left-0 z-20 mt-1 max-h-80 overflow-y-auto rounded-xl border border-border bg-popover p-1 shadow-lg"
                      >
                        {searchResults.length > 0 ? (
                          groupedSearchResults.map((group) => (
                            <div key={group.key} role="group" aria-label={group.label}>
                              <SectionLabel as="div" className="px-2.5 pt-2 pb-1">
                                {group.label}
                              </SectionLabel>
                              {group.items.map(({ item: result, index }) => (
                                <button
                                  key={result.id}
                                  id={`settings-search-result-${result.id}`}
                                  type="button"
                                  role="option"
                                  aria-selected={index === activeSearchResultIndex}
                                  tabIndex={-1}
                                  className={cn(
                                    "flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none",
                                    index === activeSearchResultIndex && "bg-accent",
                                  )}
                                  onMouseMove={() => setActiveSearchResultIndex(index)}
                                  onClick={() => selectSearchResult(result.id)}
                                >
                                  <span className="flex items-baseline justify-between gap-2">
                                    <span className="text-ui font-medium text-foreground">
                                      {result.label}
                                    </span>
                                    {settingsItemTier(result) === "advanced" ? (
                                      <span className="shrink-0 rounded border border-border px-1 text-2xs text-muted-foreground">
                                        Advanced
                                      </span>
                                    ) : null}
                                  </span>
                                  <span className="line-clamp-1 text-2xs text-muted-foreground">
                                    {result.description}
                                  </span>
                                </button>
                              ))}
                            </div>
                          ))
                        ) : (
                          <p className="px-2.5 py-2 text-ui text-muted-foreground">
                            {showChangedOnly && !searchQuery.trim()
                              ? "No settings changed from their defaults."
                              : "No settings found."}
                          </p>
                        )}
                      </div>
                    ) : null}
                  </div>
                  {/* Scrolls on its own so short desktop windows can reach every page. */}
                  <div
                    className="flex flex-col gap-3 lg:min-h-0 lg:overflow-y-auto"
                    onKeyDown={(event) => {
                      if (
                        event.key !== "ArrowDown" &&
                        event.key !== "ArrowUp" &&
                        event.key !== "Home" &&
                        event.key !== "End"
                      ) {
                        return;
                      }
                      const buttons = Array.from(
                        event.currentTarget.querySelectorAll<HTMLButtonElement>(
                          "button[data-settings-category-button]",
                        ),
                      );
                      const currentIndex = buttons.indexOf(
                        document.activeElement as HTMLButtonElement,
                      );
                      if (currentIndex < 0 || buttons.length === 0) return;
                      event.preventDefault();
                      const nextIndex =
                        event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? buttons.length - 1
                            : event.key === "ArrowDown"
                              ? (currentIndex + 1) % buttons.length
                              : (currentIndex - 1 + buttons.length) % buttons.length;
                      buttons[nextIndex]?.focus();
                    }}
                  >
                    {categoryGroups.map((group) => (
                      <div
                        key={group.id}
                        role="group"
                        aria-label={
                          group.label ?? SETTINGS_CATEGORY_LABELS[group.categories[0] ?? "about"]
                        }
                        className="flex flex-col gap-0.5"
                      >
                        {group.label ? (
                          <SectionLabel as="div" className="px-2">
                            {group.label}
                          </SectionLabel>
                        ) : null}
                        {group.categories.map((candidate) => {
                          const selected = candidate === category;
                          const Icon = SETTINGS_CATEGORY_ICONS[candidate];
                          return (
                            <button
                              key={candidate}
                              type="button"
                              data-settings-category-button={candidate}
                              aria-current={selected ? "page" : undefined}
                              className={cn(
                                "flex h-8 items-center gap-2 rounded-md px-2 text-left text-ui outline-none transition-colors duration-(--duration-fast) focus-visible:ring-2 focus-visible:ring-ring",
                                selected
                                  ? "bg-accent font-medium text-foreground"
                                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                              )}
                              onPointerEnter={() => void preloadSettingsCategory(candidate)}
                              onFocus={() => void preloadSettingsCategory(candidate)}
                              onClick={() => {
                                clearSearch();
                                onCategoryChange(candidate);
                              }}
                            >
                              <Icon
                                aria-hidden="true"
                                className={cn(
                                  "size-4 shrink-0",
                                  selected ? "text-foreground" : "text-faint-foreground",
                                )}
                              />
                              <span className="min-w-0 flex-1 truncate">
                                {SETTINGS_CATEGORY_LABELS[candidate]}
                              </span>
                              {modifiedCountByCategory.get(candidate) ? (
                                <span
                                  className="shrink-0 text-2xs tabular-nums text-muted-foreground"
                                  aria-label={`${modifiedCountByCategory.get(candidate)} changed`}
                                  data-settings-category-changed-count
                                >
                                  {modifiedCountByCategory.get(candidate)}
                                </span>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              </nav>

              <div
                ref={contentRef}
                className="min-w-0 pr-1 lg:min-h-0 lg:flex-1 lg:overflow-y-auto"
              >
                <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
                  {projectId ? (
                    <ProjectScopeProvider key={projectId} projectId={projectId}>
                      {scopeCategories
                        .filter((candidate) => visitedCategories.has(candidate))
                        .map((candidate) => (
                          <div
                            key={candidate}
                            data-settings-category-panel={candidate}
                            className="flex flex-col gap-8"
                            hidden={candidate !== category}
                            aria-hidden={candidate !== category}
                          >
                            <ProjectCategoryContent category={candidate} />
                          </div>
                        ))}
                    </ProjectScopeProvider>
                  ) : (
                    scopeCategories
                      .filter((candidate) => visitedCategories.has(candidate))
                      .map((candidate) => {
                        const selected = candidate === category;
                        const advancedOpen = advancedOpenCategories.has(candidate);
                        return (
                          // Visited pages stay mounted so draft/edit state survives page switches.
                          <div
                            key={candidate}
                            data-settings-category-panel={candidate}
                            className="flex flex-col gap-8"
                            hidden={!selected}
                            aria-hidden={!selected}
                          >
                            <CategoryRegistryProvider
                              routedItemId={routedItemId}
                              advancedOpen={advancedOpen}
                            >
                              <SettingsAdvancedToggle
                                count={advancedCountByCategory.get(candidate) ?? 0}
                                open={advancedOpen}
                                onOpenChange={(open) => setAdvancedOpen(candidate, open)}
                              />
                              <LazyCategoryContent category={candidate} active={selected} />
                            </CategoryRegistryProvider>
                          </div>
                        );
                      })
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
