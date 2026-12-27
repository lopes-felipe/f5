"use client";
import { projectChoices } from "../lib/projectChoices";
import { updateProjectVisibility } from "./ProjectPinButton";

import { resolvePastedPath } from "@t3tools/shared/path";

import { openProjectCloneDialog } from "./ProjectCloneController";
import {
  copyPromptLink,
  promptLinkFor,
  promptLinkRepositoryOf,
} from "./promptLinks/copyPromptLink";
import { useComposerDraftStore } from "../composerDraftStore";
import { openProjectCreateNewDialog } from "./ProjectCreateNewController";
import { useTheme } from "../hooks/useTheme";
import { getThemePalettes } from "../themePalette";
import { serverConfigQueryOptions } from "../lib/serverReactQuery";

import {
  type FilesystemBrowseResult,
  type ProjectContentMatch,
  type ProjectId,
  type ProjectEntry,
  WS_METHODS,
  type RemoteEnvironmentView,
} from "@t3tools/contracts";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { resolveDefaultProviderModelSelection } from "../providerInstances";
import { MODEL_FAVORITE_SAVE_EVENT } from "../favoritePresets";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { preloadAppRoute } from "../hooks/usePreloadRouteOnIntent";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  ActivityIcon,
  ArchiveIcon,
  Columns2Icon,
  CornerLeftUpIcon,
  DownloadIcon,
  FileIcon,
  FolderIcon,
  FolderPlusIcon,
  HomeIcon,
  KeyboardIcon,
  LinkIcon,
  ListOrderedIcon,
  MessageSquareIcon,
  PauseCircleIcon,
  RocketIcon,
  RotateCcwIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  SquarePenIcon,
  StarIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { LegendListRef } from "@legendapp/list/react";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { useShortcutsDialogStore } from "../shortcutsDialogStore";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useOpenGlobalSearchResult } from "../hooks/useOpenGlobalSearchResult";
import { type AppSettings, updateAppSettings, useAppSettingsSelector } from "../appSettings";
import { ensureNativeApi, readNativeApi } from "../nativeApi";
import { isTerminalFocused } from "../lib/terminalFocus";
import {
  compareThreadsByActivity,
  getMostRecentProject,
  getMostRecentThreadForProject,
} from "../lib/threadOrdering";
import {
  appendBrowsePathSegment,
  canNavigateUp,
  ensureBrowseDirectoryPath,
  findProjectByPath,
  getBrowseDirectoryPath,
  getBrowseLeafPathSegment,
  getBrowseParentPath,
  hasTrailingPathSeparator,
  inferProjectTitleFromPath,
  isExplicitRelativeProjectPath,
  isFilesystemBrowseQuery,
  isUnsupportedWindowsProjectPath,
  resolveProjectPathForDispatch,
} from "../lib/projectPaths";
import { cn, isMacPlatform, newCommandId, newProjectId } from "../lib/utils";
import {
  filesystemBrowseQueryOptions,
  projectSearchContentsQueryOptions,
  projectSearchEntriesQueryOptions,
} from "../lib/projectReactQuery";
import { resolveShortcutCommand, useServerKeybindings } from "../keybindings";
import { openFileRightPanelSurface, setSearchParamsForSurface } from "../rightPanelNavigation";
import { canOpenThreadBeside, openThreadBeside } from "../lib/splitThreads";
import { buildGlobalSearchQueryInput, parseGlobalSearchQuery } from "../lib/globalSearchQuery";
import { useStore } from "../store";
import { liveThreadActivityAt, selectThreadById, useThreadSummaries } from "../threadSelectors";
import { selectThreadTerminalState, useTerminalStateStore } from "../terminalStateStore";
import { useWorkflowCreateDialogStore } from "../workflowCreateDialogStore";
import {
  ADDON_ICON_CLASS,
  buildBrowseGroups,
  buildCommandPaletteRows,
  buildFileSearchActionItems,
  buildNestedSearchItems,
  buildNewThreadInProjectItems,
  buildProjectActionItems,
  buildRootGroups,
  buildThreadActionItems,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
  type CommandPaletteView,
  filterBrowseEntries,
  filterCommandPaletteGroups,
  findHighlightedCommandPaletteItem,
  getCommandPaletteInputPlaceholder,
  getCommandPaletteMode,
  ITEM_ICON_CLASS,
  normalizeSearchText,
  RECENT_THREAD_LIMIT,
} from "./CommandPalette.logic";
import { CommandPaletteResults, scrollCommandPaletteRowIntoView } from "./CommandPaletteResults";
import { openCoordinator, useCoordinatorEnabled } from "./chat/ThreadOrchestrator";
import { environmentForThreadId } from "../environmentCapabilities";
import { useSettingsTransferRequest } from "./settings/settingsTransferRequest";
import { useCommandPaletteSettingsItems } from "./useCommandPaletteSettingsItems";
import { resolveSettingsNavigationSearch } from "./settings/settingsRouting";
import { resolvePrimaryNewThreadProjectId } from "./Sidebar.logic";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandFooter,
  CommandInput,
  CommandPanel,
} from "./ui/command";
import { Button } from "./ui/button";
import { Kbd, KbdGroup } from "./ui/kbd";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { toastManager } from "./ui/toast";
import { remoteEnvironmentRequest, useRemoteEnvironments } from "../remoteEnvironments";
import {
  remoteEnvironmentPaletteActions,
  runRemoteEnvironmentPaletteAction,
} from "../remoteEnvironmentStatus";
import { openAddRemoteDialog } from "./RemoteEnvironmentDialogHost";
import { useNextTurnQueueStore } from "../nextTurnQueueStore";
import { HighlightedText } from "./HighlightedText";
import { ProjectIcon } from "./ProjectIcon";
import { isScratchProject, withoutScratchProjects } from "@t3tools/shared/scratchProject";
import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import { useStartScratchThread } from "../hooks/useStartScratchThread";
const EMPTY_BROWSE_ENTRIES: FilesystemBrowseResult["entries"] = [];
const EMPTY_PROJECT_ENTRIES: ProjectEntry[] = [];
const BROWSE_STALE_TIME_MS = 30_000;
const FILE_SEARCH_DEBOUNCE_MS = 180;
const CONTENT_SEARCH_DEBOUNCE_MS = 180;
const FILE_SEARCH_LIMIT = 100;

const ShortcutsDialog = lazy(() => import("./ShortcutsDialog"));

/** Resolves a frame after the palette leaves the DOM, or after `timeoutMs`. */
function afterPaletteCloses(timeoutMs = 1_000): Promise<void> {
  const startedAt = performance.now();
  return new Promise((resolve) => {
    const check = () => {
      if (
        document.querySelector("[data-palette-mode]") === null ||
        performance.now() - startedAt > timeoutMs
      ) {
        requestAnimationFrame(() => resolve());
        return;
      }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  });
}

function getLocalFileManagerName(platform: string): string {
  if (isMacPlatform(platform)) {
    return "Finder";
  }
  if (platform.startsWith("Win")) {
    return "Explorer";
  }
  return "Files";
}

export function CommandPalette({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const open = useCommandPaletteStore((store) => store.open);
  const setOpen = useCommandPaletteStore((store) => store.setOpen);
  const toggleOpen = useCommandPaletteStore((store) => store.toggleOpen);
  const toggleMode = useCommandPaletteStore((store) => store.toggleMode);
  const keybindings = useServerKeybindings();
  const shortcutsOpen = useShortcutsDialogStore((store) => store.open);
  const toggleShortcuts = useShortcutsDialogStore((store) => store.toggleOpen);
  // Mount the lazily loaded shortcuts dialog on first open, then keep it
  // mounted so its close animation can play.
  const [shortcutsRequested, setShortcutsRequested] = useState(false);
  if (shortcutsOpen && !shortcutsRequested) {
    setShortcutsRequested(true);
  }
  const routeThreadId = useHandleNewThread().routeThreadId;
  const terminalOpen = useTerminalStateStore((state) =>
    routeThreadId
      ? selectThreadTerminalState(state.terminalStateByThreadId, routeThreadId).terminalOpen
      : false,
  );

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const command = resolveShortcutCommand(event, keybindings, {
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen,
        },
      });
      switch (command) {
        case "commandPalette.toggle":
          event.preventDefault();
          event.stopPropagation();
          toggleOpen();
          return;
        case "help.shortcuts":
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          toggleShortcuts();
          return;
        case "palette.files":
          event.preventDefault();
          event.stopPropagation();
          toggleMode("files");
          return;
        case "projectContentSearch.toggle":
          event.preventDefault();
          event.stopPropagation();
          toggleMode("content");
          return;
        case "usage.open":
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          void navigate({ to: "/usage" });
          return;
        case "home.open":
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          void navigate({ to: "/" });
          return;
        default:
          return;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keybindings, navigate, setOpen, terminalOpen, toggleMode, toggleOpen, toggleShortcuts]);

  // Close the palette when this container unmounts (e.g. on route change).
  // Hoisted here so the cleanup fires once at unmount rather than every time
  // the conditionally-rendered dialog opens and closes.
  useEffect(() => {
    return () => {
      setOpen(false);
    };
  }, [setOpen]);

  // The palette's Dialog.Root is kept as a sibling of `children` rather than
  // wrapping them. Base UI treats any Dialog mounted inside another Dialog's
  // Root as a nested dialog, and `DialogBackdrop` suppresses its own backdrop
  // when `nested` is true (unless `forceRender` is passed). Wrapping the app
  // here therefore silently disabled the dim + backdrop-blur on every other
  // dialog in the app (e.g. the New Workflow modal). Keeping the palette root
  // as a sibling preserves the palette's open/close semantics while leaving
  // other dialogs as non-nested, so their backdrops render normally.
  return (
    <>
      {children}
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandPaletteDialog />
      </CommandDialog>
      {shortcutsRequested ? (
        <Suspense fallback={null}>
          <ShortcutsDialog />
        </Suspense>
      ) : null}
    </>
  );
}

function selectCommandPaletteSettings(settings: AppSettings) {
  return {
    addProjectBaseDirectory: settings.addProjectBaseDirectory,
    customThemes: settings.customThemes,
  };
}

function CommandPaletteDialog() {
  const open = useCommandPaletteStore((store) => store.open);
  const mode = useCommandPaletteStore((store) => store.mode);

  if (!open) {
    return null;
  }

  return <OpenCommandPaletteDialog key={mode} surfaceMode={mode} />;
}

function OpenCommandPaletteDialog(props: {
  readonly surfaceMode: "command" | "files" | "content";
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const router = useRouter();
  const setOpen = useCommandPaletteStore((store) => store.setOpen);
  const openIntent = useCommandPaletteStore((store) => store.openIntent);
  const clearOpenIntent = useCommandPaletteStore((store) => store.clearOpenIntent);
  const openWorkflowCreateDialog = useWorkflowCreateDialogStore((store) => store.open);
  const remoteEnvironments = useRemoteEnvironments();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const isContentPrefix = props.surfaceMode === "command" && deferredQuery.startsWith("?");
  const searchMode =
    props.surfaceMode === "files"
      ? "files"
      : props.surfaceMode === "content" || isContentPrefix
        ? "content"
        : "all";
  const effectiveQuery = isContentPrefix ? deferredQuery.slice(1) : deferredQuery;
  const isActionsOnly = searchMode === "all" && deferredQuery.startsWith(">");
  const queryClient = useQueryClient();
  const [highlightedItemValue, setHighlightedItemValue] = useState<string | null>(null);
  const resultListRef = useRef<LegendListRef | null>(null);
  const settings = useAppSettingsSelector(selectCommandPaletteSettings);
  const { data: environmentThemes } = useQuery({
    ...serverConfigQueryOptions(),
    select: (config) => config.settings?.environmentThemes,
  });
  const { theme, setTheme } = useTheme();
  const { activeDraftThread, activeThread, handleNewThread, routeThreadId } = useHandleNewThread();
  const projects = useStore((store) => store.projects);
  const listedProjects = useMemo(
    () => projectChoices(withoutScratchProjects(projects)),
    [projects],
  );
  const startScratchThread = useStartScratchThread();
  const threads = useThreadSummaries();
  const planningWorkflows = useStore((store) => store.planningWorkflows);
  const codeReviewWorkflows = useStore((store) => store.codeReviewWorkflows);
  const investigationWorkflows = useStore((store) => store.investigationWorkflows);
  const queueSummary = useNextTurnQueueStore((store) => store.summary);
  const activeSession = useStore((store) =>
    activeThread ? (selectThreadById(store, activeThread.id)?.session ?? null) : null,
  );
  const retryCheckpointTurnId = useStore((store) => {
    const thread = activeThread ? selectThreadById(store, activeThread.id) : null;
    const latest = thread?.latestTurn;
    if (!thread || !latest?.processingQuiescedAt || thread.session?.activeTurnId) return null;
    const lastCapture = thread.activities.findLast(
      (activity) =>
        activity.turnId === latest.turnId &&
        (activity.kind === "checkpoint.capture.failed" || activity.kind === "checkpoint.captured"),
    );
    return lastCapture?.kind === "checkpoint.capture.failed" && lastCapture.tone === "error"
      ? latest.turnId
      : null;
  });
  const activeQueueSnapshot = useNextTurnQueueStore((store) =>
    activeThread ? (store.byThreadId[activeThread.id]?.snapshot ?? null) : null,
  );
  const keybindings = useServerKeybindings();
  const [viewStack, setViewStack] = useState<CommandPaletteView[]>([]);
  const currentView = viewStack.at(-1) ?? null;
  const [browseGeneration, setBrowseGeneration] = useState(0);
  const [isPickingProjectFolder, setIsPickingProjectFolder] = useState(false);
  const [contentSearchOptions, setContentSearchOptions] = useState({
    caseSensitive: false,
    wholeWord: false,
    useRegex: false,
  });

  const browsePlatform = typeof navigator === "undefined" ? "" : navigator.platform;
  const isBrowsing =
    props.surfaceMode === "command" &&
    !query.startsWith("?") &&
    isFilesystemBrowseQuery(query, browsePlatform);
  const paletteMode = getCommandPaletteMode({ currentView, isBrowsing });
  const getAddProjectInitialQuery = useCallback((): string => {
    const baseDirectory = settings.addProjectBaseDirectory?.trim() ?? "";
    if (baseDirectory.length === 0) {
      return "~/";
    }
    // Guard against a configured base directory that isn't a valid filesystem
    // browse query on this platform (e.g. a Windows path saved while running
    // on macOS). Without this fallback the palette would open in a non-
    // browsing state with a Windows-looking query and no entries, which is
    // confusing; revert to the home directory instead.
    const normalized = ensureBrowseDirectoryPath(baseDirectory);
    if (!isFilesystemBrowseQuery(normalized, browsePlatform)) {
      return "~/";
    }
    return normalized;
  }, [browsePlatform, settings.addProjectBaseDirectory]);

  const projectCwdById = useMemo(
    () => new Map<ProjectId, string>(projects.map((project) => [project.id, project.cwd])),
    [projects],
  );
  const projectTitleById = useMemo(
    () => new Map<ProjectId, string>(projects.map((project) => [project.id, project.name])),
    [projects],
  );

  const activeThreadId = activeThread?.id;
  const currentProjectId = activeThread?.projectId ?? activeDraftThread?.projectId ?? null;
  // Off a thread (Home, settings, PR hub) "New thread in ..." and "New
  // workflow in ..." still target a concrete project, the same one the
  // sidebar's New thread and New workflow buttons use.
  const newThreadProjectId = useMemo(
    () =>
      resolvePrimaryNewThreadProjectId({
        projects,
        activeThreadProjectId: activeThread?.projectId,
        activeDraftProjectId: activeDraftThread?.projectId,
        mostRecentProjectId:
          getMostRecentProject(
            listedProjects,
            threads,
            planningWorkflows,
            codeReviewWorkflows,
            investigationWorkflows,
          )?.id ?? null,
        firstProjectId: listedProjects[0]?.id ?? null,
      }),
    [
      activeDraftThread?.projectId,
      activeThread?.projectId,
      codeReviewWorkflows,
      investigationWorkflows,
      listedProjects,
      planningWorkflows,
      projects,
      threads,
    ],
  );
  const newThreadProjectIsScratch = isScratchProject(
    projects.find((project) => project.id === newThreadProjectId),
  );
  const workflowProjectId = newThreadProjectIsScratch ? null : newThreadProjectId;
  const [requestedSearchProjectId, setRequestedSearchProjectId] = useState<ProjectId | null>(null);
  const currentProjectCwd = currentProjectId
    ? (projectCwdById.get(currentProjectId) ?? null)
    : null;
  const searchProject =
    (requestedSearchProjectId
      ? projects.find((project) => project.id === requestedSearchProjectId)
      : null) ??
    (currentProjectId ? projects.find((project) => project.id === currentProjectId) : null) ??
    listedProjects[0] ??
    null;
  const activeThreadInSearchProject =
    activeThread?.projectId === searchProject?.id ? activeThread : null;
  const activeDraftThreadInSearchProject =
    activeDraftThread?.projectId === searchProject?.id ? activeDraftThread : null;
  const searchTargetThreadId =
    activeThreadInSearchProject?.id ?? (activeDraftThreadInSearchProject ? routeThreadId : null);
  const searchWorkspaceCwd =
    threadWorkspaceCwd(
      activeThreadInSearchProject ?? activeDraftThreadInSearchProject,
      searchProject,
    ) ?? null;
  const relativePathNeedsActiveProject =
    isExplicitRelativeProjectPath(query.trim()) && currentProjectCwd === null;
  const trimmedQuery = effectiveQuery.trim();
  const canSearchFiles =
    currentView === null &&
    !isBrowsing &&
    searchWorkspaceCwd !== null &&
    (searchMode === "files" ||
      (searchMode === "all" && trimmedQuery.length > 0 && !trimmedQuery.startsWith(">")));
  const [debouncedFileSearchQuery] = useDebouncedValue(trimmedQuery, {
    wait: FILE_SEARCH_DEBOUNCE_MS,
  });
  const activeFileSearchQuery = canSearchFiles ? debouncedFileSearchQuery : "";
  const fileSearchQuery = useQuery(
    projectSearchEntriesQueryOptions({
      cwd: searchWorkspaceCwd,
      environmentId: searchProject?.environmentId,
      query: activeFileSearchQuery,
      enabled: canSearchFiles && (searchMode === "files" || activeFileSearchQuery.length > 0),
      limit: FILE_SEARCH_LIMIT,
    }),
  );
  const fileSearchResultsMatchInput = canSearchFiles && activeFileSearchQuery === trimmedQuery;
  const fileSearchEntries = fileSearchResultsMatchInput
    ? (fileSearchQuery.data?.entries ?? EMPTY_PROJECT_ENTRIES)
    : EMPTY_PROJECT_ENTRIES;
  const parsedGlobalSearch = useMemo(
    () => parseGlobalSearchQuery(debouncedFileSearchQuery),
    [debouncedFileSearchQuery],
  );
  const globalSearchInput = useMemo(() => {
    if (
      searchMode !== "all" ||
      currentView !== null ||
      isBrowsing ||
      isActionsOnly ||
      parsedGlobalSearch.text.length < 2
    ) {
      return null;
    }
    return buildGlobalSearchQueryInput({ parsed: parsedGlobalSearch, projects });
  }, [currentView, isActionsOnly, isBrowsing, parsedGlobalSearch, projects, searchMode]);

  const contentSearchInput = searchMode === "content" ? effectiveQuery : "";
  const [debouncedContentSearchQuery] = useDebouncedValue(contentSearchInput, {
    wait: CONTENT_SEARCH_DEBOUNCE_MS,
  });
  const contentSearchQuery = useQuery(
    projectSearchContentsQueryOptions({
      projectId: searchProject?.id ?? null,
      threadId: searchTargetThreadId,
      query: debouncedContentSearchQuery,
      caseSensitive: contentSearchOptions.caseSensitive,
      wholeWord: contentSearchOptions.wholeWord,
      useRegex: contentSearchOptions.useRegex,
      enabled: searchMode === "content" && debouncedContentSearchQuery.trim().length > 0,
    }),
  );
  const contentSearchResultsMatchInput =
    searchMode === "content" && debouncedContentSearchQuery === contentSearchInput;
  const contentSearchMatches = contentSearchResultsMatchInput
    ? (contentSearchQuery.data?.matches ?? [])
    : [];
  const globalSearchQuery = useQuery({
    queryKey: ["globalSearch", globalSearchInput],
    enabled: globalSearchInput !== null,
    staleTime: 5_000,
    queryFn: async () => {
      if (!globalSearchInput) return { results: [] };
      return ensureNativeApi().globalSearch.query(globalSearchInput);
    },
  });
  // Normally we strip the leaf segment from the query before hitting the server
  // so that many keystrokes in the same directory share a cache entry and the
  // client does the incremental filtering. But the server only returns
  // dot-directories when the submitted prefix itself starts with ".", so when
  // the leaf is a hidden-directory prefix we have to send the full query
  // (including the leaf) to the server — otherwise hidden directories are
  // silently filtered out of the browse results.
  const browseLeaf =
    isBrowsing && !hasTrailingPathSeparator(query) ? getBrowseLeafPathSegment(query) : "";
  const browseLeafIsHidden = browseLeaf.startsWith(".");
  const browseDirectoryPath = isBrowsing
    ? browseLeafIsHidden
      ? query
      : getBrowseDirectoryPath(query)
    : "";
  const browseFilterQuery = browseLeafIsHidden ? "" : browseLeaf;

  const { data: browseResult, isPending: isBrowsePending } = useQuery({
    ...filesystemBrowseQueryOptions({
      partialPath: browseDirectoryPath,
      cwd: currentProjectCwd,
      enabled: isBrowsing && browseDirectoryPath.length > 0 && !relativePathNeedsActiveProject,
      staleTime: BROWSE_STALE_TIME_MS,
    }),
  });
  const browseEntries = browseResult?.entries ?? EMPTY_BROWSE_ENTRIES;
  const {
    filteredEntries: filteredBrowseEntries,
    highlightedEntry: highlightedBrowseEntry,
    exactEntry: exactBrowseEntry,
  } = useMemo(
    () => filterBrowseEntries({ browseEntries, browseFilterQuery, highlightedItemValue }),
    [browseEntries, browseFilterQuery, highlightedItemValue],
  );

  const prefetchBrowsePath = useCallback(
    (partialPath: string) => {
      void queryClient.prefetchQuery(
        filesystemBrowseQueryOptions({
          partialPath,
          cwd: currentProjectCwd,
          staleTime: BROWSE_STALE_TIME_MS,
        }),
      );
    },
    [currentProjectCwd, queryClient],
  );

  // Prefetch the parent and the most likely next child so browse navigation
  // stays warm without scanning every child directory in large trees.
  useEffect(() => {
    if (!isBrowsing || filteredBrowseEntries.length === 0) return;

    if (canNavigateUp(query)) {
      prefetchBrowsePath(getBrowseParentPath(query)!);
    }

    const nextChild = highlightedBrowseEntry ?? exactBrowseEntry;
    if (nextChild) {
      prefetchBrowsePath(appendBrowsePathSegment(query, nextChild.name));
    }
  }, [
    exactBrowseEntry,
    filteredBrowseEntries.length,
    highlightedBrowseEntry,
    isBrowsing,
    prefetchBrowsePath,
    query,
  ]);

  const openProjectFromSearch = useMemo(
    () => async (project: (typeof projects)[number]) => {
      const latestThread = getMostRecentThreadForProject(
        project.id,
        threads,
        planningWorkflows,
        codeReviewWorkflows,
        investigationWorkflows,
      );
      if (latestThread) {
        await navigate({
          to: "/$threadId",
          params: { threadId: latestThread.id },
        });
        return;
      }

      await handleNewThread(project.id);
    },
    [
      codeReviewWorkflows,
      investigationWorkflows,
      handleNewThread,
      navigate,
      planningWorkflows,
      threads,
    ],
  );

  const projectIcon = useCallback(
    (project: (typeof projects)[number]) => (
      <ProjectIcon
        projectId={project.id}
        kind={project.kind}
        name={project.name}
        icon={project.icon}
        className={ITEM_ICON_CLASS}
      />
    ),
    [],
  );

  const projectSearchItems = useMemo(
    () =>
      buildProjectActionItems({
        projects: listedProjects,
        valuePrefix: "project",
        icon: projectIcon,
        runProject: openProjectFromSearch,
      }),
    [listedProjects, openProjectFromSearch, projectIcon],
  );

  const projectThreadItems = useMemo(
    () =>
      buildNewThreadInProjectItems({
        projects: projectChoices(projects),
        currentProjectId,
        noProjectItem: {
          kind: "action" as const,
          value: "new-thread-in:no-project",
          searchTerms: ["no project", "scratch", "without a project"],
          title: "No project",
          icon: <FolderIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            await startScratchThread();
          },
        },
        icon: projectIcon,
        runProject: async (project) => {
          await handleNewThread(project.id);
        },
      }),
    [currentProjectId, handleNewThread, projects, projectIcon, startScratchThread],
  );

  const sortedActiveThreads = useMemo(
    () => threads.filter((thread) => thread.archivedAt === null).toSorted(compareThreadsByActivity),
    [threads],
  );
  const queuedCountByThreadId = useMemo(
    () =>
      new Map(
        (queueSummary?.threads ?? []).map((entry) => [
          entry.threadId,
          entry.queuedCount + entry.dispatchingCount + entry.failedCount,
        ]),
      ),
    [queueSummary],
  );

  const allThreadItems = useMemo(
    () =>
      buildThreadActionItems({
        threads: sortedActiveThreads,
        ...(activeThreadId ? { activeThreadId } : {}),
        projectTitleById,
        queuedCountByThreadId,
        activityAtOf: liveThreadActivityAt,
        icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
        runThread: async (thread) => {
          await navigate({
            to: "/$threadId",
            params: { threadId: thread.id },
          });
        },
      }),
    [activeThreadId, navigate, projectTitleById, queuedCountByThreadId, sortedActiveThreads],
  );
  const recentThreadItems = allThreadItems.slice(0, RECENT_THREAD_LIMIT);

  const openFileFromSearch = useCallback(
    async (
      relativePath: string,
      position?: { readonly line: number; readonly column?: number },
    ) => {
      let targetThreadId = searchTargetThreadId;
      if (!targetThreadId) {
        if (!searchProject) return;
        const created = await handleNewThread(searchProject.id);
        if (!created) return;
        targetThreadId = created.threadId;
      }
      const surface = openFileRightPanelSurface(targetThreadId, {
        relativePath,
        ...(position ? { line: position.line } : {}),
        ...(position?.column ? { column: position.column } : {}),
      });
      await navigate({
        to: "/$threadId",
        params: { threadId: targetThreadId },
        replace: true,
        search: (previous) => setSearchParamsForSurface(previous, surface),
      });
    },
    [handleNewThread, navigate, searchProject, searchTargetThreadId],
  );

  const fileSearchItems = useMemo(
    () =>
      buildFileSearchActionItems({
        entries: fileSearchEntries,
        icon: <FileIcon className={ITEM_ICON_CLASS} />,
        runFile: openFileFromSearch,
      }),
    [fileSearchEntries, openFileFromSearch],
  );

  const contentSearchItems = useMemo<CommandPaletteActionItem[]>(
    () =>
      contentSearchMatches.map((match: ProjectContentMatch, index: number) => ({
        kind: "action",
        value: `content:${match.path}:${match.lineNumber}:${index}`,
        searchTerms: [match.path, match.lineContent],
        title: (
          <span className="font-mono whitespace-pre">
            <HighlightedText text={match.lineContent} ranges={match.matchRanges} />
          </span>
        ),
        description: `${match.path}:${match.lineNumber}`,
        icon: <SearchIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          await openFileFromSearch(match.path, {
            line: match.lineNumber,
            ...(match.matchRanges[0] ? { column: match.matchRanges[0].start + 1 } : {}),
          });
        },
      })),
    [contentSearchMatches, openFileFromSearch],
  );

  const openGlobalSearchResult = useOpenGlobalSearchResult();
  const closePalette = useCallback(() => setOpen(false), [setOpen]);
  const settingsItems = useCommandPaletteSettingsItems({
    query: effectiveQuery,
    enabled: searchMode === "all" && currentView === null && !isActionsOnly,
    onClose: closePalette,
  });

  const globalSearchItems = useMemo<CommandPaletteActionItem[]>(
    () =>
      (globalSearchQuery.data?.results ?? []).map((result) => ({
        kind: "action",
        value: `global-search:${result.documentKey}`,
        searchTerms: [result.title, result.snippet, result.path ?? ""],
        title: result.title,
        description: [
          result.projectTitle,
          result.role ? `${result.role} message` : null,
          result.snippet || null,
        ]
          .filter((part): part is string => Boolean(part))
          .join(" · "),
        timestampAt: result.createdAt,
        icon:
          result.kind === "fileChange" ? (
            <FileIcon className={ITEM_ICON_CLASS} />
          ) : result.kind === "activity" ? (
            <ActivityIcon className={ITEM_ICON_CLASS} />
          ) : result.kind.startsWith("workflow.") ? (
            <RocketIcon className={ITEM_ICON_CLASS} />
          ) : (
            <MessageSquareIcon className={ITEM_ICON_CLASS} />
          ),
        run: () => openGlobalSearchResult(result),
      })),
    [globalSearchQuery.data?.results, openGlobalSearchResult],
  );

  function pushPaletteView(view: CommandPaletteView): void {
    setViewStack((previousViews) => [
      ...previousViews,
      {
        addonIcon: view.addonIcon,
        groups: view.groups,
        ...(view.initialQuery ? { initialQuery: view.initialQuery } : {}),
      },
    ]);
    setHighlightedItemValue(null);
    setQuery(view.initialQuery ?? "");
  }

  function pushView(item: CommandPaletteSubmenuItem): void {
    pushPaletteView({
      addonIcon: item.addonIcon,
      groups: item.groups,
      ...(item.initialQuery ? { initialQuery: item.initialQuery } : {}),
    });
  }

  function popView(): void {
    setViewStack((previousViews) => previousViews.slice(0, -1));
    setHighlightedItemValue(null);
    setQuery("");
  }

  function handleQueryChange(nextQuery: string): void {
    setHighlightedItemValue(null);
    setQuery(
      props.surfaceMode === "command" && !nextQuery.startsWith("?") && !nextQuery.startsWith(">")
        ? resolvePastedPath(query, nextQuery)
        : nextQuery,
    );
    if (nextQuery === "" && currentView?.initialQuery) {
      popView();
    }
  }

  const openAddProjectFlow = useCallback(() => {
    pushPaletteView({
      addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
      groups: [],
      initialQuery: getAddProjectInitialQuery(),
    });
  }, [getAddProjectInitialQuery]);

  useEffect(() => {
    if (openIntent?.kind !== "add-project") {
      return;
    }
    clearOpenIntent();
    openAddProjectFlow();
  }, [clearOpenIntent, openAddProjectFlow, openIntent]);

  const actionItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [];
  const coordinatorEnabled = useCoordinatorEnabled();
  if (activeThread && coordinatorEnabled && environmentForThreadId(activeThread.id) === "local")
    actionItems.push({
      kind: "action",
      value: "action:start-orchestrator",
      searchTerms: ["coordinate", "orchestrator", "delegate"],
      title: "Start orchestrator…",
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => openCoordinator(activeThread.id),
    });
  if (activeThread)
    actionItems.push({
      kind: "action",
      value: "action:find-thread",
      searchTerms: ["find", "search", "messages", "plans", "thread"],
      title: "Find in thread",
      icon: <SearchIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "chat.find",
      run: async () => {
        window.dispatchEvent(new CustomEvent("f5:find-thread", { detail: activeThread.id }));
      },
    });
  const composerThreadId = activeThread?.id ?? (activeDraftThread ? routeThreadId : null);
  if (composerThreadId)
    actionItems.push({
      kind: "action",
      value: "action:save-favorite-model",
      searchTerms: ["favorite", "model", "effort", "preset", "star", "save"],
      title: "Save current model and effort as favorite",
      icon: <StarIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "model.favorite.saveCurrent",
      run: async () => {
        window.dispatchEvent(
          new CustomEvent(MODEL_FAVORITE_SAVE_EVENT, { detail: composerThreadId }),
        );
      },
    });
  // Only an idle process: stopping keeps the conversation, and the next message
  // resumes it in a fresh process that loads newly added skills, plugins and MCP servers.
  const restartableSession = activeSession?.status === "ready" ? activeSession : null;
  if (activeThread && restartableSession)
    actionItems.push({
      kind: "action",
      value: "action:restart-agent-session",
      searchTerms: ["restart", "agent", "session", "reload", "skills", "plugins", "mcp"],
      title: "Restart agent session",
      icon: <RotateCcwIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        const api = ensureNativeApi();
        await api.orchestration.dispatchCommand({
          type: "thread.session.stop",
          commandId: newCommandId(),
          threadId: activeThread.id,
          createdAt: new Date().toISOString(),
        });
        // Rescan the provider so the composer's skill menus update right away.
        await api.server.refreshProviders(
          restartableSession.providerInstanceId
            ? { instanceId: restartableSession.providerInstanceId }
            : undefined,
        );
      },
    });

  if (projects.length > 0) {
    for (const project of listedProjects) {
      actionItems.push(
        {
          kind: "action",
          value: `project-pin:${project.id}`,
          title: `${project.pinned ? "Unpin" : "Pin"} project ${project.name}`,
          searchTerms: ["project", "pin", "favorite", project.name],
          icon: <FolderIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            await updateProjectVisibility(project.id, { pinned: !project.pinned });
          },
        },
        {
          kind: "action",
          value: `project-archive:${project.id}`,
          title: `Archive project ${project.name}`,
          searchTerms: ["project", "archive", project.name],
          icon: <FolderIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            await updateProjectVisibility(project.id, { archived: true });
          },
        },
      );
    }
    const activeProjectTitle = newThreadProjectId
      ? (projectTitleById.get(newThreadProjectId) ?? null)
      : null;
    const workflowProjectTitle = workflowProjectId
      ? (projectTitleById.get(workflowProjectId) ?? null)
      : null;

    if (activeProjectTitle) {
      actionItems.push({
        kind: "action",
        value: "action:new-thread",
        searchTerms: ["new thread", "chat", "create", "draft"],
        title: newThreadProjectIsScratch ? (
          "New thread without a project"
        ) : (
          <>
            New thread in <span className="font-semibold">{activeProjectTitle}</span>
          </>
        ),
        icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "chat.new",
        run: async () => {
          if (!newThreadProjectId) return;
          await handleNewThread(newThreadProjectId, {
            branch: activeThread?.branch ?? activeDraftThread?.branch ?? null,
            worktreePath: activeThread?.worktreePath ?? activeDraftThread?.worktreePath ?? null,
          });
        },
      });
    }

    if (workflowProjectId && workflowProjectTitle) {
      actionItems.push({
        kind: "action",
        value: "action:new-workflow",
        searchTerms: [
          "document",
          "rfc",
          "one-pager",
          "adr",
          "prd",
          "new workflow",
          "workflow",
          "planning",
          "code review",
          "investigation",
          "feature",
        ],
        title: (
          <>
            New workflow in <span className="font-semibold">{workflowProjectTitle}</span>
          </>
        ),
        icon: <RocketIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "workflow.new",
        run: async () => {
          openWorkflowCreateDialog(workflowProjectId);
        },
      });
    }

    actionItems.push({
      kind: "submenu",
      value: "action:new-thread-in",
      searchTerms: ["new thread", "project", "pick", "choose", "select"],
      title: "New thread in...",
      icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <SquarePenIcon className={ADDON_ICON_CLASS} />,
      groups: [{ value: "projects", label: "Projects", items: projectThreadItems }],
    });
  }

  if (activeThreadId) {
    // Split view: the same rule as the sidebar and drag to split.
    const besideThreads = sortedActiveThreads.filter((thread) =>
      canOpenThreadBeside(activeThreadId, thread.id),
    );
    if (besideThreads.length > 0) {
      actionItems.push({
        kind: "submenu",
        value: "action:open-thread-beside",
        searchTerms: ["open beside", "split", "side by side", "thread", "compare"],
        title: "Open thread beside...",
        icon: <Columns2Icon className={ITEM_ICON_CLASS} />,
        addonIcon: <Columns2Icon className={ADDON_ICON_CLASS} />,
        // Typing a thread title must keep navigating to it, not split it in first.
        excludeFromNestedSearch: true,
        groups: [
          {
            value: "beside-threads",
            label: "Threads",
            items: buildThreadActionItems({
              threads: besideThreads,
              projectTitleById,
              icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
              runThread: async (thread) => {
                openThreadBeside(activeThreadId, thread.id);
              },
            }).map((item) => ({ ...item, value: `beside:${item.value}` })),
          },
        ],
      });
    }
  }

  if (!newThreadProjectIsScratch)
    actionItems.push({
      kind: "action",
      value: "action:new-scratch-thread",
      searchTerms: ["new thread", "no project", "without a project", "scratch"],
      title: "New thread without a project",
      icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: newThreadProjectId === null ? "chat.new" : "chat.newScratch",
      run: async () => {
        await startScratchThread();
      },
    });

  if (routeThreadId)
    actionItems.push({
      kind: "action",
      value: "action:copy-prompt-link",
      searchTerms: ["copy", "prompt", "link", "share", "url"],
      title: "Copy prompt link",
      icon: <LinkIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        const prompt =
          useComposerDraftStore.getState().draftsByThreadId[routeThreadId]?.prompt ?? "";
        const project = projects.find((entry) => entry.id === currentProjectId);
        const cwd = isScratchProject(project)
          ? null
          : threadWorkspaceCwd(activeThread ?? activeDraftThread, project);
        const status = cwd
          ? await ensureNativeApi()
              .git.status({
                cwd,
                environmentId: project?.environmentId ?? "local",
                includeRemote: false,
              })
              .catch(() => null)
          : null;
        await copyPromptLink(
          promptLinkFor(prompt, { repository: promptLinkRepositoryOf(status?.sourceControl) }),
        );
      },
    });

  actionItems.push({
    kind: "action",
    value: "action:add-project",
    searchTerms: ["add project", "folder", "directory", "browse"],
    title: "Add project",
    icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    run: async () => {
      openAddProjectFlow();
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:clone-project",
    title: "Clone repository",
    searchTerms: ["clone", "repository", "github", "download", "project"],
    icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      openProjectCloneDialog(currentProjectCwd ?? "");
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:new-project",
    title: "New project",
    searchTerms: ["new project", "create project", "empty", "repository", "git init"],
    icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      openProjectCreateNewDialog();
    },
  });

  if (remoteEnvironments.enabled)
    for (const action of remoteEnvironmentPaletteActions(remoteEnvironments.rows))
      actionItems.push({
        kind: "action",
        value: action.value,
        title: action.title,
        searchTerms: action.searchTerms,
        icon:
          action.kind === "settings" ? (
            <SettingsIcon className={ITEM_ICON_CLASS} />
          ) : (
            <ServerIcon className={ITEM_ICON_CLASS} />
          ),
        run: () =>
          runRemoteEnvironmentPaletteAction(action, {
            connect: (id) =>
              remoteEnvironmentRequest<readonly RemoteEnvironmentView[]>(
                WS_METHODS.environmentsConnect,
                { id },
              ),
            disconnect: (id) => remoteEnvironmentRequest(WS_METHODS.environmentsDisconnect, { id }),
            openSettings: () => navigate({ to: "/settings", search: { category: "environments" } }),
            openAddRemote: () => openAddRemoteDialog(),
            toastError: (title, description) =>
              toastManager.add({
                type: "error",
                title,
                ...(description ? { description } : {}),
              }),
          }),
      });

  if (activeThread && activeQueueSnapshot && activeQueueSnapshot.items.length > 0) {
    actionItems.push(
      {
        kind: "action",
        value: "action:queue-toggle-pause",
        searchTerms: ["queue", "pause", "resume", "next turns"],
        title: activeQueueSnapshot.paused ? "Resume queued turns" : "Pause queued turns",
        icon: <PauseCircleIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          const snapshot = await ensureNativeApi().nextTurnQueue.setPaused({
            threadId: activeThread.id,
            paused: !activeQueueSnapshot.paused,
            expectedRevision: activeQueueSnapshot.revision,
          });
          useNextTurnQueueStore.getState().applySnapshot(snapshot);
        },
      },
      {
        kind: "action",
        value: "action:queue-cancel-all",
        searchTerms: ["queue", "cancel", "clear", "next turns"],
        title: "Cancel all queued turns",
        icon: <Trash2Icon className={ITEM_ICON_CLASS} />,
        run: async () => {
          const result = await ensureNativeApi().nextTurnQueue.clear({
            threadId: activeThread.id,
            scope: "all",
            expectedRevision: activeQueueSnapshot.revision,
          });
          useNextTurnQueueStore.getState().applySnapshot(result.snapshot);
        },
      },
      {
        kind: "action",
        value: "action:queue-focus",
        searchTerms: ["queue", "focus", "show", "next turns"],
        title: "Focus queued turns",
        icon: <ListOrderedIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          const panel = document.getElementById("next-turn-queue-panel");
          if (!panel) {
            // The compact chat layout keeps the queue behind a status chip.
            // Open it once the palette has closed and restored focus, so that
            // restore does not dismiss the popover.
            await afterPaletteCloses();
            document.querySelector<HTMLElement>('[data-status-chip="queue"]')?.click();
            return;
          }
          panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
          panel.focus();
        },
      },
    );
  }

  if (activeThread && retryCheckpointTurnId) {
    actionItems.push({
      kind: "action",
      value: "action:retry-checkpoint",
      title: "Retry checkpoint capture from current files",
      searchTerms: ["checkpoint", "save files", "retry", "rewind"],
      icon: <RotateCcwIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await ensureNativeApi().orchestration.retryCheckpointCapture({
          threadId: activeThread.id,
          turnId: retryCheckpointTurnId,
        });
        toastManager.add({ type: "success", title: "Checkpoint saved" });
      },
    });
  }
  actionItems.push({
    kind: "action",
    value: "action:queued-turns",
    searchTerms: ["queue", "held turns", "resume"],
    title: "View queued turns",
    icon: <HomeIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/", hash: "queued-turns" });
      document.getElementById("queued-turns")?.focus();
    },
  });

  if (location.pathname !== "/") {
    actionItems.push({
      kind: "action",
      value: "action:go-home",
      searchTerms: ["home", "dashboard", "mission control", "start", "triage", "queue"],
      title: "Go to Home",
      shortcutCommand: "home.open",
      icon: <HomeIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/" });
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:shortcuts",
    searchTerms: ["keyboard", "shortcuts", "hotkeys", "help", "cheatsheet"],
    title: "Show keyboard shortcuts",
    icon: <KeyboardIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "help.shortcuts",
    run: async () => {
      useShortcutsDialogStore.getState().setOpen(true);
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:settings",
    searchTerms: ["settings", "preferences", "configuration", "keybindings"],
    title: "Open settings",
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({
        to: "/settings",
        search: resolveSettingsNavigationSearch(location),
      });
    },
  });
  actionItems.push({
    kind: "action",
    value: "action:project-settings",
    searchTerms: ["project", "settings", "scripts", "model", "rename", "checkout"],
    title: "Project settings",
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({
        to: "/settings",
        search: {
          category: "projects",
          ...(currentProjectId ? { project: currentProjectId } : {}),
        },
      });
    },
  });

  for (const [value, title] of [
    ["switch-profile", "Switch profile..."],
    ["new-profile", "New profile..."],
  ] as const)
    actionItems.push({
      kind: "action",
      value: `action:${value}`,
      searchTerms: ["profile", "account", "work", "personal"],
      title,
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({
          to: "/settings",
          search: { ...resolveSettingsNavigationSearch(location), category: "accounts" },
        });
      },
    });

  actionItems.push(
    {
      kind: "action",
      value: "action:pull-requests",
      title: "Open Pull Requests",
      searchTerms: ["pull requests", "PR hub", "review"],
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/pull-requests" });
      },
    },
    {
      kind: "action",
      value: "action:worktrees",
      title: "Open worktrees",
      searchTerms: ["worktrees", "branches", "workspace"],
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/worktrees" });
      },
    },
    {
      kind: "action",
      value: "action:usage",
      title: "Open Usage",
      searchTerms: ["usage", "cost", "tokens", "limits"],
      shortcutCommand: "usage.open",
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/usage" });
      },
    },
    {
      kind: "action",
      value: "action:system",
      title: "Open system status",
      searchTerms: [
        "system",
        "status",
        "performance",
        "storage",
        "disk",
        "health",
        "memory",
        "cpu",
      ],
      icon: <ActivityIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/system" });
      },
    },
    {
      kind: "action",
      value: "action:export-settings",
      title: "Export settings",
      searchTerms: ["export", "settings", "backup", "transfer", "json"],
      icon: <DownloadIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        const request = useSettingsTransferRequest.getState();
        request.requestExport();
        try {
          await navigate({
            to: "/settings",
            search: { category: "data", item: "storage.transfer" },
          });
        } catch (error) {
          request.clear();
          throw error;
        }
      },
    },
    {
      kind: "action",
      value: "action:import-settings",
      title: "Import settings",
      searchTerms: ["import", "settings", "restore", "transfer", "copy", "profile"],
      icon: <UploadIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/settings", search: { category: "data", item: "storage.transfer" } });
      },
    },
    {
      kind: "action",
      value: "action:archive",
      title: "Open archive",
      searchTerms: ["archive", "archived", "restore", "threads"],
      icon: <ArchiveIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/archive" });
      },
    },
    {
      kind: "action",
      value: "action:keybindings",
      title: "Edit keybindings",
      searchTerms: ["keyboard", "shortcuts", "keybindings"],
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({
          to: "/settings",
          search: {
            ...resolveSettingsNavigationSearch(location),
            category: "keyboard",
            item: "keyboard.keybindings",
          },
        });
      },
    },
    {
      kind: "action",
      value: "action:appearance-cycle",
      title: "Cycle appearance",
      searchTerms: ["theme", "appearance", "light", "dark", "system"],
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        setTheme(theme === "system" ? "light" : theme === "light" ? "dark" : "system");
      },
    },
  );
  actionItems.push({
    kind: "submenu",
    value: "action:theme-picker",
    title: "Choose theme",
    searchTerms: ["theme", "colors", "appearance"],
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    groups: [
      {
        value: "themes",
        label: "Themes",
        items: getThemePalettes(settings.customThemes, environmentThemes).map((palette) => ({
          kind: "action" as const,
          value: `theme:${palette.id}`,
          title: palette.name,
          searchTerms: [palette.name],
          icon: (
            <span
              aria-hidden="true"
              className="flex size-4 overflow-hidden rounded-full border border-border"
            >
              {[palette.dark.background, palette.dark.primary, palette.dark.accent].map(
                (color, index) => (
                  <span key={index} className="flex-1" style={{ backgroundColor: color }} />
                ),
              )}
            </span>
          ),
          run: async () => {
            updateAppSettings({ themeId: palette.id });
          },
        })),
      },
    ],
  });

  const rootGroups = buildRootGroups({ actionItems, recentThreadItems });
  const activeGroups = currentView ? currentView.groups : rootGroups;

  const filteredGroups = filterCommandPaletteGroups({
    activeGroups,
    query: effectiveQuery,
    isInSubmenu: currentView !== null,
    ...(searchMode === "all" && normalizeSearchText(effectiveQuery).length > 0
      ? {
          allOptions: {
            rootGroups,
            nestedItems: buildNestedSearchItems(actionItems, effectiveQuery),
          },
        }
      : {}),
    fileSearchItems,
    contentSearchItems,
    searchMode,
    projectSearchItems: projectSearchItems,
    threadSearchItems: allThreadItems,
  });

  const handleAddProject = useCallback(
    async (rawCwd: string) => {
      const api = readNativeApi();
      if (!api) return;

      if (isUnsupportedWindowsProjectPath(rawCwd.trim(), browsePlatform)) {
        toastManager.add({
          type: "error",
          title: "Failed to add project",
          description: "Windows-style paths are only supported on Windows.",
        });
        return;
      }

      if (isExplicitRelativeProjectPath(rawCwd.trim()) && !currentProjectCwd) {
        toastManager.add({
          type: "error",
          title: "Failed to add project",
          description: "Relative paths require an active project.",
        });
        return;
      }

      const cwd = resolveProjectPathForDispatch(rawCwd, currentProjectCwd);
      if (cwd.length === 0) return;

      const existing = findProjectByPath(projects, cwd);
      if (existing) {
        const latestThread = getMostRecentThreadForProject(
          existing.id,
          threads,
          planningWorkflows,
          codeReviewWorkflows,
          investigationWorkflows,
        );
        if (latestThread) {
          await navigate({
            to: "/$threadId",
            params: { threadId: latestThread.id },
          });
        } else {
          await handleNewThread(existing.id).catch(() => undefined);
        }
        setOpen(false);
        return;
      }

      try {
        const projectId = newProjectId();
        const config = await api.server.getConfig().catch(() => undefined);
        const defaultModelSelection = resolveDefaultProviderModelSelection(
          config?.providers ?? [],
          null,
        );
        await api.orchestration.dispatchCommand({
          type: "project.create",
          commandId: newCommandId(),
          projectId,
          title: inferProjectTitleFromPath(cwd),
          workspaceRoot: cwd,
          ...(defaultModelSelection ? { defaultModelSelection } : {}),
          createdAt: new Date().toISOString(),
        });
        await handleNewThread(projectId).catch(() => undefined);
        setOpen(false);
      } catch (error) {
        toastManager.add({
          type: "error",
          title: "Failed to add project",
          description: error instanceof Error ? error.message : "An error occurred.",
        });
      }
    },
    [
      browsePlatform,
      codeReviewWorkflows,
      currentProjectCwd,
      investigationWorkflows,
      handleNewThread,
      navigate,
      planningWorkflows,
      projects,
      setOpen,
      threads,
    ],
  );

  function browseTo(name: string): void {
    const nextQuery = appendBrowsePathSegment(query, name);
    setHighlightedItemValue(null);
    setQuery(nextQuery);
    setBrowseGeneration((generation) => generation + 1);
  }

  function browseUp(): void {
    const parentPath = getBrowseParentPath(query);
    if (parentPath === null) {
      return;
    }

    setHighlightedItemValue(null);
    setQuery(parentPath);
    setBrowseGeneration((generation) => generation + 1);
  }

  // Resolve the add-project path from browse data when available. When the
  // query has a trailing separator (e.g. "~/projects/foo/"), parentPath is the
  // directory itself. Otherwise the user typed a partial leaf name, so we need
  // the exact browse entry's fullPath. As a fallback we combine the server's
  // resolved parentPath (absolute, `~` already expanded) with the typed leaf —
  // this keeps project dedupe correct for paths like `~/repo` that don't match
  // any existing browse entry: without this, dedupe compares the unexpanded
  // `~/repo` against stored absolute cwd values, misses, and the server then
  // creates a duplicate project at the same canonical location.
  const canonicalPendingLeafPath =
    !hasTrailingPathSeparator(query) && browseResult && browseLeaf.length > 0
      ? appendBrowsePathSegment(browseResult.parentPath, browseLeaf)
      : null;
  const resolvedAddProjectPath = hasTrailingPathSeparator(query)
    ? (browseResult?.parentPath ?? query.trim())
    : (exactBrowseEntry?.fullPath ?? canonicalPendingLeafPath ?? query.trim());

  const canBrowseUp =
    isBrowsing && !relativePathNeedsActiveProject && canNavigateUp(browseDirectoryPath);

  const browseGroups = buildBrowseGroups({
    browseEntries: filteredBrowseEntries,
    browseQuery: query,
    canBrowseUp,
    upIcon: <CornerLeftUpIcon className={ITEM_ICON_CLASS} />,
    directoryIcon: <FolderIcon className={ITEM_ICON_CLASS} />,
    browseUp,
    browseTo,
  });

  let displayedGroups = filteredGroups;
  if (searchMode === "content" && displayedGroups[0]) {
    const resultCount = contentSearchMatches.length;
    displayedGroups = [
      {
        ...displayedGroups[0],
        label: `${searchProject?.name ?? "Project"} · ${resultCount.toLocaleString()}${contentSearchQuery.data?.truncated ? "+" : ""} matches${contentSearchQuery.data?.indexTruncated ? " · first 25,000 files" : ""}${contentSearchQuery.data?.regexFallbackError ? " · regex fallback" : ""}`,
      },
    ];
  }
  if (searchMode === "all" && settingsItems.length > 0) {
    displayedGroups = [
      ...displayedGroups,
      { value: "settings", label: "Settings", items: settingsItems },
    ];
  }
  if (searchMode === "all" && globalSearchInput && globalSearchItems.length > 0) {
    displayedGroups = [
      ...displayedGroups,
      { value: "global-search", label: "Messages and workflows", items: globalSearchItems },
    ];
  }
  if (isBrowsing) {
    displayedGroups = relativePathNeedsActiveProject ? [] : browseGroups;
  }
  const resultRows = buildCommandPaletteRows(displayedGroups);

  const inputPlaceholder =
    searchMode === "files"
      ? `Search files${searchProject ? ` in ${searchProject.name}` : ""}...`
      : searchMode === "content"
        ? `Search content${searchProject ? ` in ${searchProject.name}` : ""}...`
        : getCommandPaletteInputPlaceholder(paletteMode);
  const isSubmenu = paletteMode === "submenu" || paletteMode === "submenu-browse";
  const hasHighlightedBrowseItem = highlightedItemValue?.startsWith("browse:") ?? false;
  const canSubmitBrowsePath = isBrowsing && !relativePathNeedsActiveProject;
  const willCreateProjectPath =
    canSubmitBrowsePath &&
    !isBrowsePending &&
    query.trim().length > 0 &&
    !hasHighlightedBrowseItem &&
    (hasTrailingPathSeparator(query) ? !browseResult : exactBrowseEntry === null);
  const useMetaForMod = isMacPlatform(browsePlatform);
  const submitModifierLabel = useMetaForMod ? "\u2318" : "Ctrl";
  const submitActionLabel = willCreateProjectPath ? "Create & Add" : "Add";
  const addShortcutLabel = hasHighlightedBrowseItem ? `${submitModifierLabel} Enter` : "Enter";
  const fileManagerName = getLocalFileManagerName(browsePlatform);
  const canOpenProjectFromFileManager =
    isBrowsing && typeof window !== "undefined" && window.desktopBridge !== undefined;

  function isPrimaryModifierPressed(event: KeyboardEvent<HTMLInputElement>): boolean {
    return useMetaForMod ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    const shouldSubmitBrowsePath =
      canSubmitBrowsePath &&
      event.key === "Enter" &&
      // Match the rendered button gating: don't dispatch project.create with a
      // stale or unresolved path while the browse fetch is still in flight.
      !isBrowsePending &&
      (!hasHighlightedBrowseItem || isPrimaryModifierPressed(event));

    if (shouldSubmitBrowsePath) {
      event.preventDefault();
      void handleAddProject(resolvedAddProjectPath);
      return;
    }

    if (event.key === "Backspace" && query === "" && isSubmenu) {
      event.preventDefault();
      popView();
      return;
    }

    // Cmd/Ctrl+Enter on a row with a trailing action (a settings toggle's "Open in
    // Settings") runs that action, so keyboard users can reach it without toggling.
    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing
    ) {
      const highlightedItem = findHighlightedCommandPaletteItem(
        displayedGroups,
        highlightedItemValue,
      );
      if (highlightedItem?.kind === "action" && highlightedItem.trailingAction) {
        (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
        event.preventDefault();
        event.stopPropagation();
        highlightedItem.trailingAction.run();
        return;
      }
    }

    // Base UI clicks the highlighted row on Enter, which does nothing once the
    // virtualized list has unmounted it, so run the tracked highlight directly.
    // Modified Enter keeps its own meaning (the browse submit above).
    if (
      event.key === "Enter" &&
      !(event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      const highlightedItem = findHighlightedCommandPaletteItem(
        displayedGroups,
        highlightedItemValue,
      );
      if (highlightedItem) {
        (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
        event.preventDefault();
        event.stopPropagation();
        executeItem(highlightedItem);
      }
    }
  }

  function executeItem(item: CommandPaletteActionItem | CommandPaletteSubmenuItem): void {
    if (item.kind === "submenu") {
      pushView(item);
      return;
    }

    if (!item.keepOpen) {
      setOpen(false);
    }

    void item.run().catch((error: unknown) => {
      toastManager.add({
        type: "error",
        title: "Unable to run command",
        description: error instanceof Error ? error.message : "An unexpected error occurred.",
      });
    });
  }

  const handleOpenProjectFromFileManager = useCallback(async () => {
    if (!canOpenProjectFromFileManager || isPickingProjectFolder) {
      return;
    }
    const api = ensureNativeApi();

    setIsPickingProjectFolder(true);
    let pickedPath: string | null = null;
    try {
      pickedPath = await api.dialogs.pickFolder();
    } catch {
      // Ignore picker failures and leave the palette open.
      setIsPickingProjectFolder(false);
      return;
    }
    setIsPickingProjectFolder(false);
    if (!pickedPath) {
      return;
    }
    await handleAddProject(pickedPath);
  }, [canOpenProjectFromFileManager, handleAddProject, isPickingProjectFolder]);

  return (
    <CommandDialogPopup
      aria-label="Command palette"
      className="overflow-hidden p-0"
      data-palette-mode={searchMode}
      data-testid="command-palette"
    >
      <Command
        key={`${props.surfaceMode}-${viewStack.length}-${browseGeneration}-${isBrowsing}`}
        aria-label="Command palette"
        autoHighlight={isBrowsing ? false : "always"}
        mode="none"
        items={resultRows.itemValues}
        virtualized
        onItemHighlighted={(value, eventDetails) => {
          setHighlightedItemValue(typeof value === "string" ? value : null);
          // Settings is a heavy route: start loading it while "Open settings" is highlighted.
          if (value === "action:settings") {
            preloadAppRoute(router, "/settings");
          }
          const rowIndex = resultRows.rowIndexByItemIndex[eventDetails.index];
          if (eventDetails.reason === "keyboard" && rowIndex !== undefined) {
            scrollCommandPaletteRowIntoView(resultListRef.current, rowIndex);
          }
        }}
        onValueChange={handleQueryChange}
        value={query}
      >
        <div className="relative">
          <CommandInput
            className={isBrowsing ? (willCreateProjectPath ? "pe-36" : "pe-16") : undefined}
            placeholder={inputPlaceholder}
            wrapperClassName={
              isSubmenu ? "[&_[data-slot=autocomplete-start-addon]]:pointer-events-auto" : undefined
            }
            {...(isSubmenu
              ? {
                  startAddon: (
                    <button
                      type="button"
                      className="flex cursor-pointer items-center"
                      aria-label="Back"
                      onClick={popView}
                    >
                      <ArrowLeftIcon />
                    </button>
                  ),
                }
              : isBrowsing && !isSubmenu
                ? {
                    startAddon: <FolderPlusIcon />,
                  }
                : searchMode === "files"
                  ? { startAddon: <FileIcon /> }
                  : searchMode === "content"
                    ? { startAddon: <SearchIcon /> }
                    : {})}
            onKeyDown={handleKeyDown}
          />
          {isBrowsing ? (
            <Button
              variant="outline"
              size="xs"
              tabIndex={-1}
              className={cn(
                "absolute end-2.5 top-1/2 pe-1 ps-2 -translate-y-1/2",
                hasHighlightedBrowseItem ? "gap-1" : "gap-1.5",
              )}
              aria-label={`${submitActionLabel} (${addShortcutLabel})`}
              disabled={relativePathNeedsActiveProject}
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                if (relativePathNeedsActiveProject) {
                  return;
                }
                void handleAddProject(resolvedAddProjectPath);
              }}
              title={`${submitActionLabel} (${addShortcutLabel})`}
            >
              <span>{submitActionLabel}</span>
              <KbdGroup className="pointer-events-none -me-0.5 items-center gap-1">
                <Kbd>{hasHighlightedBrowseItem ? `${submitModifierLabel} Enter` : "Enter"}</Kbd>
              </KbdGroup>
            </Button>
          ) : null}
        </div>
        <CommandPanel className="max-h-[min(28rem,70vh)]">
          <CommandPaletteResults
            rows={resultRows.rows}
            listRef={resultListRef}
            highlightedItemValue={highlightedItemValue}
            isActionsOnly={isActionsOnly}
            keybindings={keybindings}
            onExecuteItem={executeItem}
            {...(searchMode !== "all" && !searchProject
              ? { emptyStateMessage: "Add a project to search its files." }
              : searchMode === "files" && fileSearchQuery.isFetching
                ? { emptyStateMessage: "Indexing project files..." }
                : searchMode === "content" &&
                    (contentSearchQuery.isFetching ||
                      debouncedContentSearchQuery !== contentSearchInput)
                  ? { emptyStateMessage: "Searching project content..." }
                  : searchMode === "content" && contentSearchQuery.error
                    ? { emptyStateMessage: "Project content search failed." }
                    : searchMode === "content" && contentSearchInput.trim().length === 0
                      ? { emptyStateMessage: "Type to search across the project." }
                      : searchMode === "content"
                        ? { emptyStateMessage: "No matching project content." }
                        : searchMode === "files"
                          ? { emptyStateMessage: "No matching project files." }
                          : relativePathNeedsActiveProject
                            ? { emptyStateMessage: "Relative paths require an active project." }
                            : willCreateProjectPath
                              ? {
                                  emptyStateMessage:
                                    "Press Enter to create this folder and add it as a project.",
                                }
                              : {})}
          />
        </CommandPanel>
        <CommandFooter className="gap-3 max-sm:flex-col max-sm:items-start">
          <div className="flex items-center gap-3">
            <KbdGroup className="items-center gap-1.5">
              <Kbd>
                <ArrowUpIcon />
              </Kbd>
              <Kbd>
                <ArrowDownIcon />
              </Kbd>
              <span className={cn("text-muted-foreground")}>Navigate</span>
            </KbdGroup>
            {!canSubmitBrowsePath || hasHighlightedBrowseItem ? (
              <KbdGroup className="items-center gap-1.5">
                <Kbd>Enter</Kbd>
                <span className={cn("text-muted-foreground")}>Select</span>
              </KbdGroup>
            ) : null}
            {isSubmenu ? (
              <KbdGroup className="items-center gap-1.5">
                <Kbd>Backspace</Kbd>
                <span className={cn("text-muted-foreground")}>Back</span>
              </KbdGroup>
            ) : null}
            <KbdGroup className="items-center gap-1.5">
              <Kbd>Esc</Kbd>
              <span className={cn("text-muted-foreground")}>Close</span>
            </KbdGroup>
          </div>
          {searchMode !== "all" && searchProject ? (
            <div className="flex items-center gap-1">
              {searchMode === "content" ? (
                <div className="flex items-center gap-0.5" aria-label="Content search options">
                  {(
                    [
                      ["caseSensitive", "Aa", "Match case"],
                      ["wholeWord", "ab", "Match whole word"],
                      ["useRegex", ".*", "Use regular expression"],
                    ] as const
                  ).map(([option, label, title]) => (
                    <Button
                      key={option}
                      type="button"
                      variant="ghost"
                      size="xs"
                      aria-label={title}
                      aria-pressed={contentSearchOptions[option]}
                      className={cn(
                        "min-w-7 px-1.5 font-mono",
                        contentSearchOptions[option] && "bg-accent text-foreground",
                      )}
                      onClick={() =>
                        setContentSearchOptions((current) => ({
                          ...current,
                          [option]: !current[option],
                        }))
                      }
                    >
                      {label}
                    </Button>
                  ))}
                </div>
              ) : null}
              <Select
                value={searchProject.id}
                onValueChange={(value) => setRequestedSearchProjectId(value as ProjectId)}
              >
                <SelectTrigger
                  aria-label="Search project"
                  className="max-w-48"
                  size="xs"
                  variant="ghost"
                >
                  <SelectValue>{searchProject.name}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end">
                  {(isScratchProject(searchProject)
                    ? [searchProject, ...listedProjects]
                    : listedProjects
                  ).map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : canOpenProjectFromFileManager ? (
            <Button
              variant="ghost"
              size="xs"
              className="h-auto px-2 text-xs text-muted-foreground hover:bg-transparent hover:text-foreground"
              disabled={isPickingProjectFolder}
              onClick={() => {
                void handleOpenProjectFromFileManager();
              }}
            >
              {`Open in ${fileManagerName}`}
            </Button>
          ) : null}
        </CommandFooter>
      </Command>
    </CommandDialogPopup>
  );
}
