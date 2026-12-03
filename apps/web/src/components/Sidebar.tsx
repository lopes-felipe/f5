import {
  ActivityIcon,
  ArchiveIcon,
  FolderPlusIcon,
  KeyboardIcon,
  type LucideIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import { useShortcutsDialogStore } from "../shortcutsDialogStore";
import { attachSidebarTree, SIDEBAR_TREE_PROPS } from "../lib/sidebarTree";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  DndContext,
  type DragCancelEvent,
  type CollisionDetection,
  PointerSensor,
  type DragStartEvent,
  closestCorners,
  pointerWithin,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  ProjectId,
  ThreadId,
  type GitStatusResult,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useQueries, useQuery } from "@tanstack/react-query";
import { projectRepositoriesQueryOptions } from "./RepositoryPicker";
import { useLocation, useNavigate, useParams, useRouter } from "@tanstack/react-router";
import { type PreloadablePath, usePreloadRouteOnIntent } from "../hooks/usePreloadRouteOnIntent";
import { type AppSettings, useAppSettingsSelector } from "../appSettings";
import { projectChoices } from "../lib/projectChoices";
import { updateProjectVisibility } from "./ProjectPinButton";
import { selectProjectDraftThread, useComposerDraftStore } from "../composerDraftStore";
import { useStartupReady } from "../lib/startupReady";
import { cn, newCommandId } from "../lib/utils";
import { getMostRecentProject, getMostRecentThreadForProject } from "../lib/threadOrdering";
import { isTerminalFocused } from "../lib/terminalFocus";
import { useStore } from "../store";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import { gitStatusQueryOptions, useObservedChatGitStatus } from "../lib/gitReactQuery";
import { environmentAllows } from "../environmentCapabilities";
import { resolveThreadPullRequests, threadBranchPullRequest } from "../lib/threadPullRequests";
import {
  linkedPullRequestLookupCwd,
  linkedRepositoryCwd,
  useLinkedPullRequestStates,
} from "../hooks/useLinkedPullRequestStates";
import { serverConfigQueryOptions } from "../lib/serverReactQuery";
import { readNativeApi } from "../nativeApi";
import { selectThreadTerminalState, useTerminalStateStore } from "../terminalStateStore";
import { useWorkflowCreateDialogStore } from "../workflowCreateDialogStore";
import { useSummaryStatusById } from "../hooks/useThreadStatusById";
import {
  bucketThreadsByAttention,
  isAttentionStatus,
  isWorkingStatus,
  selectStandaloneThreadsByActivity,
  selectVisibleWorkflowThreads,
} from "../lib/threadAttentionBuckets";
import { useNowHour } from "../lib/nowTicker";
import { useNextTurnQueueStore } from "../nextTurnQueueStore";
import { pillForStatus } from "../threadStatus";
import { toastManager } from "./ui/toast";
import { useTestRenderCountProps } from "../lib/testRenderCount";
import { useLiveActivityHours, useThreadSummaries } from "../threadSelectors";
import { type Project, type ThreadListItem } from "../types";
import { Button } from "./ui/button";
import { ProfileSwitcher } from "./ProfileSwitcher";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuItem,
  SidebarSeparator,
} from "./ui/sidebar";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { setWorkflowArchived } from "../archiveActions";
import {
  findShelfBucketForThread,
  polledSidebarGitStatusCwds,
  sharedFolderWorkflowThreadIds,
  sidebarPullRequestLinkTargets,
  reconcileFrozenOrder,
  type SidebarShelfBucket,
  resolvePrimaryNewThreadProjectId,
  shouldClearThreadSelectionOnMouseDown,
  toggleWorkflowThreadListExpansion,
  threadBucketExpansionKey,
  type SidebarThreadBucket,
} from "./Sidebar.logic";
import { isWsInteractionBlocked, useWsConnectionState } from "../wsConnectionState";
import { StartupSidebarSkeleton } from "./StartupLoadingState";
import { resolveSettingsNavigationSearch } from "./settings/settingsRouting";
import { orderedPinnedThreadIds, replacePinnedThreads } from "../threadPinSnooze";
import { SidebarThreadSearchResults } from "./SidebarThreadSearch";
import { SidebarAddProjectForm, useAddProject } from "./sidebar/SidebarAddProjectForm";
import { SidebarArm64Warning, SidebarBrandHeader } from "./sidebar/SidebarBrandHeader";
import { SidebarAttentionSection } from "./sidebar/SidebarAttentionSection";
import { SIDEBAR_VIEWS, SidebarNav } from "./sidebar/SidebarNav";
import { useNotificationInboxPopover } from "../notificationCenter/inboxStore";
import { SidebarPrimaryActions } from "./sidebar/SidebarPrimaryActions";
import { SidebarProjectItem, type SidebarProjectActions } from "./sidebar/SidebarProjectItem";
import type { SidebarIndicatorsForThread } from "./sidebar/SidebarWorkflowItem";
import {
  type SidebarHoverFreezeSnapshot,
  type SidebarWorkflowId,
  type SidebarWorkflowType,
  type ThreadPr,
  buildProjectSidebarLists,
  prStatusIndicator,
  threadIdFromPinnedSortableId,
  workflowEntryKey,
} from "./sidebar/sidebarLists";
import { useDesktopUpdate } from "./sidebar/useDesktopUpdate";
import { SidebarPeekProvider, SidebarPeekScrollDismissArea } from "./sidebar/SidebarPeekCard";
import { SidebarFolderDrop } from "./sidebar/SidebarFolderDrop";
import { SidebarRecentView } from "./sidebar/SidebarRecentView";
import { bucketRecentSidebarItems, collectRecentSidebarItems } from "./sidebar/sidebarRecent";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { Schema } from "effect";
import { useSidebarThreadActions } from "./sidebar/useSidebarThreadActions";
import { isScratchProject, withoutScratchProjects } from "@t3tools/shared/scratchProject";
import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import { useStartScratchThread } from "../hooks/useStartScratchThread";

const EMPTY_KEYBINDINGS: ResolvedKeybindingsConfig = [];

/** Which list the sidebar shows; a per-viewer convenience, so it lives in localStorage. */
const SIDEBAR_VIEW_STORAGE_KEY = "f5:sidebar:view";
const SidebarViewSchema = Schema.Literals(SIDEBAR_VIEWS);

/** Deletes a project's threads, then the project; throws the first failure. */
async function deleteProjectWithThreads(input: {
  api: NonNullable<ReturnType<typeof readNativeApi>>;
  projectId: ProjectId;
  threadIds: ThreadId[];
  deleteThreads: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Promise<{ failures: ReadonlyArray<{ error: unknown }> }>;
  clearProjectDraftThreadId: (projectId: ProjectId) => void;
}): Promise<void> {
  const result = await input.deleteThreads(input.threadIds);
  const failure = result.failures[0];
  if (failure) throw failure.error;

  input.clearProjectDraftThreadId(input.projectId);
  await input.api.orchestration.dispatchCommand({
    type: "project.delete",
    commandId: newCommandId(),
    projectId: input.projectId,
  });
}

function selectSidebarSettings(settings: AppSettings) {
  return {
    sidebarThreadPreviewCount: settings.sidebarThreadPreviewCount,
    confirmThreadDelete: settings.confirmThreadDelete,
    gitStatusAutoRefreshIntervalSeconds: settings.gitStatusAutoRefreshIntervalSeconds,
    expandWorkflowThreadsByDefault: settings.expandWorkflowThreadsByDefault,
    sidebarOlderThreadDays: settings.sidebarOlderThreadDays,
  };
}

export default function Sidebar() {
  "use memo";
  const testRenderCountProps = useTestRenderCountProps();
  const projects = useStore((store) => store.projects);
  const threads = useThreadSummaries();
  const planningWorkflows = useStore((store) => store.planningWorkflows);
  const codeReviewWorkflows = useStore((store) => store.codeReviewWorkflows);
  const investigationWorkflows = useStore((store) => store.investigationWorkflows);
  const pinRevision = useStore((store) => store.pinRevision ?? 0);
  const startupReady = useStartupReady();
  const toggleProject = useStore((store) => store.toggleProject);
  const reorderProjects = useStore((store) => store.reorderProjects);
  const draftThreadsByThreadId = useComposerDraftStore((store) => store.draftThreadsByThreadId);
  const projectDraftThreadIdByProjectId = useComposerDraftStore(
    (store) => store.projectDraftThreadIdByProjectId,
  );
  const runningTerminalThreadIds = useTerminalStateStore(
    useShallow((state) =>
      Object.entries(state.terminalStateByThreadId)
        .filter(([, terminal]) => terminal.runningTerminalIds.length > 0)
        .map(([id]) => ThreadId.makeUnsafe(id)),
    ),
  );
  const clearProjectDraftThreadId = useComposerDraftStore(
    (store) => store.clearProjectDraftThreadId,
  );
  const navigate = useNavigate();
  // Read at click time: an object selector here re-rendered the sidebar on every router update.
  const router = useRouter();
  const preloadSettingsOnIntent = usePreloadRouteOnIntent("/settings");
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const appSettings = useAppSettingsSelector(selectSidebarSettings);
  const threadPreviewLimit = appSettings.sidebarThreadPreviewCount;
  const wsConnectionState = useWsConnectionState();
  const wsInteractionBlocked = isWsInteractionBlocked(wsConnectionState.phase);
  const scratchDisabled = wsInteractionBlocked || !wsConnectionState.synchronized;
  const setCommandPaletteOpen = useCommandPaletteStore((store) => store.setOpen);
  const routeThreadId = useParams({
    strict: false,
    select: (params) => (params.threadId ? ThreadId.makeUnsafe(params.threadId) : null),
  });
  const activeThread = routeThreadId
    ? threads.find((thread) => thread.id === routeThreadId)
    : undefined;
  const activeDraftThread = routeThreadId ? (draftThreadsByThreadId[routeThreadId] ?? null) : null;
  const { data: keybindings = EMPTY_KEYBINDINGS } = useQuery({
    ...serverConfigQueryOptions(),
    select: (config) => config.keybindings,
  });
  const [renamingProjectId, setRenamingProjectId] = useState<ProjectId | null>(null);
  const [expandedThreadListsByProject, setExpandedThreadListsByProject] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [openShelfByProject, setOpenShelfByProject] = useState<
    ReadonlyMap<ProjectId, SidebarShelfBucket | null>
  >(() => new Map());
  const openWorkflowCreateDialog = useWorkflowCreateDialogStore((state) => state.open);
  const lastCreatedWorkflowId = useWorkflowCreateDialogStore(
    (state) => state.lastCreatedWorkflowId,
  );
  const queueSummary = useNextTurnQueueStore((state) => state.summary);
  const [workflowExpandedById, setWorkflowExpandedById] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [sidebarHoverFreezeSnapshot, setSidebarHoverFreezeSnapshot] =
    useState<SidebarHoverFreezeSnapshot | null>(null);
  const dragInProgressRef = useRef(false);
  const suppressProjectClickAfterDragRef = useRef(false);
  const sidebarHoverAnchorRef = useRef<HTMLDivElement | null>(null);
  const [sidebarSearchQuery, setSidebarSearchQuery] = useState("");
  const [sidebarView, setSidebarView] = useLocalStorage(
    SIDEBAR_VIEW_STORAGE_KEY,
    "projects",
    SidebarViewSchema,
  );
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const multipleThreadsSelected = useThreadSelectionStore((s) => s.selectedThreadIds.size >= 2);
  const listedProjects = useMemo(
    () => projectChoices(withoutScratchProjects(projects)),
    [projects],
  );
  const firstProjectId = listedProjects[0]?.id ?? null;
  const mostRecentProjectId = useMemo(
    () =>
      getMostRecentProject(
        listedProjects,
        threads,
        planningWorkflows,
        codeReviewWorkflows,
        investigationWorkflows,
      )?.id ?? null,
    [codeReviewWorkflows, investigationWorkflows, listedProjects, planningWorkflows, threads],
  );
  const startScratchThread = useStartScratchThread();
  const primaryProjectId = resolvePrimaryNewThreadProjectId({
    projects,
    activeThreadProjectId: activeThread?.projectId,
    activeDraftProjectId: activeDraftThread?.projectId,
    mostRecentProjectId,
    firstProjectId,
  });
  const threadStatusById = useSummaryStatusById(threads);
  const unreadThreadIds = useMemo(
    () => new Set(threads.filter((thread) => thread.unread).map((thread) => thread.id)),
    [threads],
  );
  const threadActions = useSidebarThreadActions({
    projects,
    threads,
    routeThreadId,
    activeThread,
    activeDraftThread,
    confirmThreadDelete: appSettings.confirmThreadDelete,
  });
  const { handleNewThread, deleteThreads } = threadActions;
  const desktopUpdate = useDesktopUpdate({ announce: true });

  const persistedThreadIds = useMemo(() => new Set(threads.map((thread) => thread.id)), [threads]);
  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project] as const)),
    [projects],
  );
  const sharedFolderThreadIds = useMemo(
    () =>
      sharedFolderWorkflowThreadIds({
        planningWorkflows,
        codeReviewWorkflows,
        investigationWorkflows,
      }),
    [codeReviewWorkflows, investigationWorkflows, planningWorkflows],
  );
  const threadGitTargets = useMemo(
    () =>
      threads
        .filter((thread) => !thread.environmentId || thread.environmentId === "local")
        .map((thread) => ({
          threadId: thread.id,
          // A workflow thread in the shared project folder has no branch PR of its own: its
          // recorded branch is the folder's checkout. Only its linked PRs (the reviewed PR) count.
          branch:
            thread.worktreePath === null && sharedFolderThreadIds.has(thread.id)
              ? null
              : thread.branch,
          archived: thread.archivedAt !== null,
          cwd: threadWorkspaceCwd(thread, projectById.get(thread.projectId)) ?? null,
        })),
    [projectById, sharedFolderThreadIds, threads],
  );
  const threadGitStatusCwds = useMemo(
    () => [
      ...new Set(
        threadGitTargets
          .filter((target) => target.branch !== null)
          .map((target) => target.cwd)
          .filter((cwd): cwd is string => cwd !== null),
      ),
    ],
    [threadGitTargets],
  );
  const activeChatGit = useObservedChatGitStatus(routeThreadId);
  const activeChatCwd = activeChatGit?.cwd ?? null;
  const polledGitStatusCwds = useMemo(
    () => polledSidebarGitStatusCwds(threadGitTargets, routeThreadId, activeChatCwd),
    [activeChatCwd, routeThreadId, threadGitTargets],
  );
  const threadGitStatusQueries = useQueries({
    queries: threadGitStatusCwds.map((cwd) => ({
      ...gitStatusQueryOptions({
        cwd,
        autoRefresh: appSettings.gitStatusAutoRefreshIntervalSeconds > 0,
        staleTimeMs: 30_000,
        refetchIntervalMs: appSettings.gitStatusAutoRefreshIntervalSeconds * 1000,
        includeRemote: false,
        // Focus and reconnect respect the 30 s stale time instead of refetching every row.
        refetchOnFocus: true,
        refetchOnReconnect: true,
        priority: "background",
      }),
      // The active chat owns this query. Its exact key can differ from the local poll.
      ...(activeChatGit?.cwd === cwd ? { queryKey: activeChatGit.queryKey } : {}),
      enabled: polledGitStatusCwds.has(cwd),
    })),
  });
  const { prByThreadId, prPendingThreadIds } = useMemo(() => {
    const statusByCwd = new Map<string, GitStatusResult>();
    // Polled cwds whose first status hasn't arrived: "no PR" isn't known for them yet.
    const pendingCwds = new Set<string>();
    for (let index = 0; index < threadGitStatusCwds.length; index += 1) {
      const cwd = threadGitStatusCwds[index];
      if (!cwd) continue;
      const query = threadGitStatusQueries[index];
      const status = query?.data;
      if (status) {
        statusByCwd.set(cwd, status);
      } else if (
        query?.status === "pending" &&
        (polledGitStatusCwds.has(cwd) || cwd === activeChatCwd)
      ) {
        pendingCwds.add(cwd);
      }
    }

    const map = new Map<ThreadId, ThreadPr>();
    const pending = new Set<ThreadId>();
    for (const target of threadGitTargets) {
      const status = target.cwd ? statusByCwd.get(target.cwd) : undefined;
      map.set(target.threadId, threadBranchPullRequest(target.branch, status));
      if (target.branch !== null && target.cwd !== null && pendingCwds.has(target.cwd)) {
        pending.add(target.threadId);
      }
    }
    return { prByThreadId: map, prPendingThreadIds: pending };
  }, [
    activeChatCwd,
    polledGitStatusCwds,
    threadGitStatusCwds,
    threadGitStatusQueries,
    threadGitTargets,
  ]);
  const threadPullRequestLookupCwds = useMemo(
    () =>
      new Map(
        threads.map(
          (thread) =>
            [thread.id, linkedPullRequestLookupCwd(projectById.get(thread.projectId))] as const,
        ),
      ),
    [projectById, threads],
  );
  const projectsWithExternalLinks = useMemo(
    () => [
      ...new Set(
        threads.flatMap((thread) =>
          thread.pullRequests?.some((link) => link.repositoryPath?.startsWith(".f5-repositories/"))
            ? [thread.projectId]
            : [],
        ),
      ),
    ],
    [threads],
  );
  const externalRepositoryQueries = useQueries({
    queries: projectsWithExternalLinks.map((projectId) =>
      projectRepositoriesQueryOptions(projectId),
    ),
  });
  const externalCwdsByProject = useMemo(
    () =>
      new Map(
        projectsWithExternalLinks.map(
          (projectId, index) =>
            [
              projectId,
              Object.fromEntries(
                (externalRepositoryQueries[index]?.data ?? []).flatMap((repository) =>
                  repository.externalSource
                    ? [[repository.relativePath, repository.externalSource]]
                    : [],
                ),
              ),
            ] as const,
        ),
      ),
    [externalRepositoryQueries, projectsWithExternalLinks],
  );
  const linkedPullRequestTargets = useMemo(
    () =>
      sidebarPullRequestLinkTargets(
        threads.map((thread) => ({
          id: thread.id,
          archived: thread.archivedAt !== null,
          lookupCwd: threadPullRequestLookupCwds.get(thread.id) ?? null,
          externalCwds: externalCwdsByProject.get(thread.projectId),
          pullRequests: thread.pullRequests,
        })),
        routeThreadId,
      ),
    [externalCwdsByProject, routeThreadId, threadPullRequestLookupCwds, threads],
  );
  const linkedPullRequestState = useLinkedPullRequestStates(linkedPullRequestTargets);
  // The branch PR and the thread's links, merged once per change instead of once per row render.
  const prStatusByThreadId = useMemo(
    () =>
      new Map(
        threads.map((thread) => {
          const lookupCwd = threadPullRequestLookupCwds.get(thread.id) ?? null;
          return [
            thread.id,
            prStatusIndicator(
              resolveThreadPullRequests({
                branchPr: prByThreadId.get(thread.id) ?? null,
                links: thread.pullRequests,
                linkState: (url, path) =>
                  linkedPullRequestState(
                    linkedRepositoryCwd(
                      lookupCwd,
                      path,
                      externalCwdsByProject.get(thread.projectId),
                    ),
                    url,
                  ),
              }),
            ),
          ] as const;
        }),
      ),
    [
      externalCwdsByProject,
      linkedPullRequestState,
      prByThreadId,
      threadPullRequestLookupCwds,
      threads,
    ],
  );
  // Threads with a linked PR whose state is still loading: like a branch PR's git status,
  // "no PR" isn't known for them yet.
  const linkPendingThreadIds = useMemo(
    () =>
      new Set(
        threads.flatMap((thread) => {
          const lookupCwd = threadPullRequestLookupCwds.get(thread.id) ?? null;
          const externalCwds = externalCwdsByProject.get(thread.projectId);
          return thread.pullRequests?.some((link) =>
            linkedPullRequestState.isPending(
              linkedRepositoryCwd(lookupCwd, link.repositoryPath, externalCwds),
              link.url,
            ),
          )
            ? [thread.id]
            : [];
        }),
      ),
    [externalCwdsByProject, linkedPullRequestState, threadPullRequestLookupCwds, threads],
  );
  const indicatorsForThread: SidebarIndicatorsForThread = (thread) => ({
    threadStatus: pillForStatus(threadStatusById.get(thread.id) ?? "none"),
    isUnread: unreadThreadIds.has(thread.id),
    prStatus: prStatusByThreadId.get(thread.id) ?? null,
    prPending: prPendingThreadIds.has(thread.id) || linkPendingThreadIds.has(thread.id),
  });
  const projectSidebarListsById = useMemo(
    () =>
      new Map(
        projects.map((project) => [
          project.id,
          buildProjectSidebarLists({
            project,
            threads,
            planningWorkflows,
            codeReviewWorkflows,
            investigationWorkflows,
            draftThread: selectProjectDraftThread(
              { draftThreadsByThreadId, projectDraftThreadIdByProjectId },
              project.id,
            ),
          }),
        ]),
      ),
    [
      codeReviewWorkflows,
      draftThreadsByThreadId,
      investigationWorkflows,
      planningWorkflows,
      projectDraftThreadIdByProjectId,
      projects,
      threads,
    ],
  );
  const pausedQueueThreadIds = useMemo(
    () =>
      new Set(
        (queueSummary?.threads ?? [])
          .filter((entry) => entry.paused)
          .map((entry) => entry.threadId),
      ),
    [queueSummary],
  );
  const nowHour = useNowHour();
  const liveActivityHours = useLiveActivityHours();
  // Threads aging never folds: the open one, unread, running or waiting, and live terminals.
  const agingExemptThreadIds = useMemo(() => {
    const ids = new Set<ThreadId>(unreadThreadIds);
    if (routeThreadId) ids.add(routeThreadId);
    for (const [threadId, status] of threadStatusById)
      if (isWorkingStatus(status) || isAttentionStatus(status)) ids.add(threadId);
    for (const threadId of runningTerminalThreadIds) ids.add(threadId);
    for (const threadId of pausedQueueThreadIds) ids.add(threadId);
    return ids;
  }, [
    pausedQueueThreadIds,
    routeThreadId,
    runningTerminalThreadIds,
    threadStatusById,
    unreadThreadIds,
  ]);
  const liveAttentionThreads = useMemo(() => {
    const input = { threads, planningWorkflows, codeReviewWorkflows, investigationWorkflows };
    return bucketThreadsByAttention(
      selectStandaloneThreadsByActivity(input),
      threadStatusById,
      pausedQueueThreadIds,
      selectVisibleWorkflowThreads(input),
    ).attention;
  }, [
    codeReviewWorkflows,
    investigationWorkflows,
    pausedQueueThreadIds,
    planningWorkflows,
    threadStatusById,
    threads,
  ]);
  const projectsById = useMemo(
    () => new Map(projects.map((project) => [project.id, project] as const)),
    [projects],
  );
  const createSidebarHoverFreezeSnapshot = useStableCallback((): SidebarHoverFreezeSnapshot => {
    const workflowKeysByProjectId: Record<string, readonly string[]> = {};
    const workflowThreadIdsByWorkflowKey: Record<string, readonly ThreadId[]> = {};
    const activeThreadIdsByProjectId: Record<string, readonly ThreadId[]> = {};
    const scheduledThreadIdsByProjectId: Record<string, readonly ThreadId[]> = {};
    const archivedItemKeysByProjectId: Record<string, readonly string[]> = {};

    for (const project of projects) {
      const lists = projectSidebarListsById.get(project.id);
      if (!lists) continue;

      workflowKeysByProjectId[project.id] = lists.projectWorkflows.map(workflowEntryKey);
      activeThreadIdsByProjectId[project.id] = lists.activeThreads.map((thread) => thread.id);
      scheduledThreadIdsByProjectId[project.id] = lists.scheduledThreads.map((thread) => thread.id);
      archivedItemKeysByProjectId[project.id] = lists.archivedSidebarItems.map((item) => item.key);

      for (const [workflowKey, workflowThreads] of lists.workflowThreadsByKey) {
        workflowThreadIdsByWorkflowKey[workflowKey] = workflowThreads.map((thread) => thread.id);
      }
    }

    return {
      workflowKeysByProjectId,
      workflowThreadIdsByWorkflowKey,
      activeThreadIdsByProjectId,
      scheduledThreadIdsByProjectId,
      archivedItemKeysByProjectId,
      attentionThreadIds: liveAttentionThreads.map((thread) => thread.id),
      recentItemKeys: Object.values(
        bucketRecentSidebarItems(
          collectRecentSidebarItems(projectSidebarListsById, liveActivityHours),
          threadStatusById,
          nowHour,
        ),
      ).flatMap((items) => items.map((item) => item.key)),
    };
  });
  // Hover freezes the "Needs you" order so rows do not reshuffle under the
  // pointer; resolved threads still drop out and new ones append at the end.
  const attentionThreads = reconcileFrozenOrder({
    items: liveAttentionThreads,
    getKey: (thread) => thread.id,
    frozenOrder: sidebarHoverFreezeSnapshot?.attentionThreadIds,
  });

  const handleSidebarSearchResultOpened = useStableCallback(() => {
    setSidebarSearchQuery("");
  });

  const focusMostRecentThreadForProject = useStableCallback((projectId: ProjectId) => {
    const latestThread = getMostRecentThreadForProject(
      projectId,
      threads,
      planningWorkflows,
      codeReviewWorkflows,
      investigationWorkflows,
    );
    if (!latestThread) return;

    void navigate({
      to: "/$threadId",
      params: { threadId: latestThread.id },
    });
  });
  const addProject = useAddProject({
    projects,
    onProjectAdded: handleNewThread,
    onExistingProject: focusMostRecentThreadForProject,
  });
  const toggleWorkflowCollapsed = useStableCallback(
    (workflowId: string, fallbackExpanded: boolean) => {
      setWorkflowExpandedById((current) =>
        toggleWorkflowThreadListExpansion({
          workflowId,
          workflowExpandedById: current,
          fallbackExpanded,
        }),
      );
    },
  );
  const handleWorkflowCreated = useStableCallback((workflowId: string) => {
    setWorkflowExpandedById((current) => {
      if (current[workflowId] === true) {
        return current;
      }
      return {
        ...current,
        [workflowId]: true,
      };
    });
  });
  useEffect(() => {
    if (!lastCreatedWorkflowId) return;
    handleWorkflowCreated(lastCreatedWorkflowId);
    useWorkflowCreateDialogStore.getState().clearCreated(lastCreatedWorkflowId);
  }, [handleWorkflowCreated, lastCreatedWorkflowId]);
  const [workflowToArchive, setWorkflowToArchive] = useState<{
    workflowId: SidebarWorkflowId;
    workflowTitle: string;
    workflowType: SidebarWorkflowType;
  } | null>(null);
  const archiveCancelRef = useRef<HTMLButtonElement>(null);
  const archiveTriggerRef = useRef<HTMLElement | null>(null);
  const archiveWorkflow = useStableCallback(
    (workflowId: SidebarWorkflowId, workflowTitle: string, workflowType: SidebarWorkflowType) => {
      archiveTriggerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setWorkflowToArchive({
        workflowId,
        workflowTitle,
        workflowType,
      });
    },
  );

  const unarchiveWorkflow = useStableCallback(
    async (workflowId: SidebarWorkflowId, workflowType: SidebarWorkflowType) => {
      await setWorkflowArchived({
        workflowId,
        workflowType,
        archived: false,
      });
    },
  );

  const cancelProjectRename = useStableCallback(() => {
    setRenamingProjectId(null);
  });

  const commitProjectRename = useStableCallback(
    async (projectId: ProjectId, newTitle: string, originalTitle: string) => {
      const finishRename = () => {
        setRenamingProjectId((current) => (current === projectId ? null : current));
      };
      const trimmed = newTitle.trim();
      if (trimmed.length === 0) {
        // Treat empty as cancel rather than an explicit rename-to-empty error,
        // matching the thread rename flow. See `InlineTitleEditor` onBlur.
        finishRename();
        return;
      }
      if (trimmed === originalTitle) {
        finishRename();
        return;
      }
      const api = readNativeApi();
      if (!api) {
        finishRename();
        return;
      }
      try {
        await api.orchestration.dispatchCommand({
          type: "project.meta.update",
          commandId: newCommandId(),
          projectId,
          title: trimmed,
        });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: "Failed to rename project",
          description: error instanceof Error ? error.message : "An error occurred.",
        });
      }
      // Keep the inline editor mounted until dispatch resolves so the user
      // isn't left staring at the old name during a pending rename (or after
      // an error). Collapse only after the command round-trips.
      finishRename();
    },
  );

  const changeProjectWorkspaceRoot = useStableCallback(
    async (project: Pick<Project, "id" | "cwd" | "name">) => {
      const api = readNativeApi();
      if (!api) {
        return;
      }

      let nextWorkspaceRoot: string | null = null;
      try {
        if (window.desktopBridge) {
          nextWorkspaceRoot = await api.dialogs.pickFolder();
        } else {
          nextWorkspaceRoot = window.prompt(
            `Enter the new project path for "${project.name}"`,
            project.cwd,
          );
        }
      } catch (error) {
        toastManager.add({
          type: "error",
          title: "Failed to choose project path",
          description: error instanceof Error ? error.message : "An error occurred.",
        });
        return;
      }

      const trimmedWorkspaceRoot = nextWorkspaceRoot?.trim();
      if (!trimmedWorkspaceRoot || trimmedWorkspaceRoot === project.cwd) {
        return;
      }

      try {
        await api.orchestration.dispatchCommand({
          type: "project.meta.update",
          commandId: newCommandId(),
          projectId: project.id,
          workspaceRoot: trimmedWorkspaceRoot,
        });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: "Failed to change project path",
          description: error instanceof Error ? error.message : "An error occurred.",
        });
      }
    },
  );

  const removeProjectWithThreads = useStableCallback(
    async (project: Project, projectThreads: ReadonlyArray<ThreadListItem>): Promise<void> => {
      const api = readNativeApi();
      if (!api) return;

      const message =
        projectThreads.length === 0
          ? `Remove project "${project.name}"?`
          : [
              `Remove project "${project.name}" and delete ${projectThreads.length} thread${
                projectThreads.length === 1 ? "" : "s"
              }?`,
              "",
              "Thread sessions, terminal history, and draft state will be cleaned up first.",
            ].join("\n");
      const confirmed = await api.dialogs.confirm(message);
      if (!confirmed) return;

      try {
        await deleteProjectWithThreads({
          api,
          projectId: project.id,
          threadIds: projectThreads.map((thread) => thread.id),
          deleteThreads,
          clearProjectDraftThreadId,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error removing project.";
        console.error("Failed to remove project", { projectId: project.id, error });
        toastManager.add({
          type: "error",
          title: `Failed to remove "${project.name}"`,
          description: message,
        });
      }
    },
  );

  const toggleProjectPin = useStableCallback((project: Project) => {
    void updateProjectVisibility(project.id, { pinned: !project.pinned }).catch((error) => {
      toastManager.add({
        type: "error",
        title: "Could not update project pin",
        description: String(error),
      });
    });
  });

  const handleProjectContextMenu = useStableCallback(
    async (projectId: ProjectId, position: { x: number; y: number }) => {
      const api = readNativeApi();
      if (!api) return;
      // The home for threads without a project has no path, worktrees or identity to change.
      const menuProject = projects.find((entry) => entry.id === projectId);
      const scratch = isScratchProject(menuProject);
      const local = environmentAllows(menuProject?.environmentId, "localPath");
      const clicked = await api.contextMenu.show(
        scratch
          ? [{ id: "settle-idle", label: "Settle idle threads" }]
          : (
              [
                { id: "toggle-pin", label: menuProject?.pinned ? "Unpin project" : "Pin project" },
                { id: "worktrees", label: "Worktrees…" },
                { id: "settle-idle", label: "Settle idle threads" },
                { id: "settings", label: "Project settings…" },
                { id: "change-path", label: "Change project path..." },
                { id: "rename", label: "Rename project" },
                { id: "delete", label: "Remove project", destructive: true },
              ] as const
            ).filter((item) => local || ["toggle-pin", "rename", "delete"].includes(item.id)),
        position,
      );
      const project = projects.find((entry) => entry.id === projectId);
      if (!project) return;
      if (clicked === "toggle-pin") {
        toggleProjectPin(project);
        return;
      }
      if (clicked === "settle-idle") {
        try {
          const result = await api.threadSettlement.settleProjectIdle({ projectId });
          toastManager.add({
            type: "success",
            title: `Settled ${result.settled} idle thread${result.settled === 1 ? "" : "s"}`,
          });
        } catch {
          toastManager.add({ type: "error", title: "Could not settle idle threads" });
        }
        return;
      }
      if (clicked === "worktrees") {
        await navigate({ to: "/worktrees", search: { projectId } });
        return;
      }
      if (clicked === "settings") {
        await navigate({
          to: "/settings",
          search: { category: "project", project: projectId },
        });
        return;
      }
      if (clicked === "change-path") {
        await changeProjectWorkspaceRoot(project);
        return;
      }
      if (clicked === "rename") {
        setRenamingProjectId(projectId);
        return;
      }
      if (clicked !== "delete") return;

      const projectThreads = threads.filter((thread) => thread.projectId === projectId);
      if (projectThreads.length > 0) {
        toastManager.add({
          type: "warning",
          title: "Project is not empty",
          description: "Delete the child threads first, or delete them and remove the project now.",
          timeout: 0,
          actionProps: {
            children: "Delete anyway",
            onClick: () => {
              void removeProjectWithThreads(project, projectThreads);
            },
          },
        });
        return;
      }

      await removeProjectWithThreads(project, []);
    },
  );

  const projectDnDSensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 },
    }),
  );
  const projectCollisionDetection = useStableCallback((args: Parameters<CollisionDetection>[0]) => {
    const pointerCollisions = pointerWithin(args);
    if (pointerCollisions.length > 0) {
      return pointerCollisions;
    }

    return closestCorners(args);
  });

  const handleProjectDragEnd = useStableCallback((event: DragEndEvent) => {
    dragInProgressRef.current = false;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const activeProject = projects.find((project) => project.id === active.id);
    const overProject = projects.find((project) => project.id === over.id);
    if (
      !activeProject ||
      !overProject ||
      isScratchProject(activeProject) ||
      isScratchProject(overProject)
    )
      return;
    reorderProjects(activeProject.id, overProject.id);
  });

  const handleProjectDragStart = useStableCallback((_event: DragStartEvent) => {
    dragInProgressRef.current = true;
    suppressProjectClickAfterDragRef.current = true;
  });

  const handleProjectDragCancel = useStableCallback((_event: DragCancelEvent) => {
    dragInProgressRef.current = false;
  });

  const handlePinnedThreadDragEnd = useStableCallback((event: DragEndEvent) => {
    const activeThreadId = threadIdFromPinnedSortableId(event.active.id);
    const overThreadId = event.over ? threadIdFromPinnedSortableId(event.over.id) : null;
    if (activeThreadId === null || overThreadId === null || activeThreadId === overThreadId) {
      return;
    }
    const pinnedThreadIds = orderedPinnedThreadIds(threads);
    const fromIndex = pinnedThreadIds.indexOf(activeThreadId);
    const toIndex = pinnedThreadIds.indexOf(overThreadId);
    if (fromIndex < 0 || toIndex < 0) return;
    void replacePinnedThreads({
      anchorThreadId: activeThreadId,
      pinnedThreadIds: arrayMove(pinnedThreadIds, fromIndex, toIndex),
      expectedRevision: pinRevision,
    }).catch((error) => {
      toastManager.add({
        type: "error",
        title: "Failed to reorder pinned threads",
        description: error instanceof Error ? error.message : "An error occurred.",
      });
    });
  });

  const handleProjectTitlePointerDownCapture = useStableCallback(() => {
    suppressProjectClickAfterDragRef.current = false;
  });

  const handleProjectTitleClick = useStableCallback(
    (event: React.MouseEvent<HTMLButtonElement>, projectId: ProjectId) => {
      if (dragInProgressRef.current) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (suppressProjectClickAfterDragRef.current) {
        // Consume the synthetic click emitted after a drag release.
        suppressProjectClickAfterDragRef.current = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (useThreadSelectionStore.getState().hasSelection()) {
        clearSelection();
      }
      toggleProject(projectId);
    },
  );

  const handleProjectTitleKeyDown = useStableCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, projectId: ProjectId) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      if (dragInProgressRef.current) {
        return;
      }
      toggleProject(projectId);
    },
  );

  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      // Global window shortcuts can overlap with focused overlays and widgets.
      // Respect the first consumer so later listeners do not double-handle it.
      if (event.defaultPrevented) {
        return;
      }
      if (wsInteractionBlocked) {
        return;
      }

      if (event.key === "Escape" && useThreadSelectionStore.getState().hasSelection()) {
        event.preventDefault();
        clearSelection();
        return;
      }

      const command = resolveShortcutCommand(event, keybindings, {
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen: routeThreadId
            ? selectThreadTerminalState(
                useTerminalStateStore.getState().terminalStateByThreadId,
                routeThreadId,
              ).terminalOpen
            : false,
        },
      });
      if (!command) return;

      const projectId = resolvePrimaryNewThreadProjectId({
        projects,
        activeThreadProjectId: activeThread?.projectId,
        activeDraftProjectId: activeDraftThread?.projectId,
        mostRecentProjectId,
        firstProjectId,
      });

      if (command === "project.togglePin") {
        const project = projects.find((entry) => entry.id === projectId);
        if (!project || isScratchProject(project)) return;
        event.preventDefault();
        toggleProjectPin(project);
        return;
      }

      if (command === "workflow.new") {
        const project = projects.find((entry) => entry.id === projectId);
        if (
          !projectId ||
          isScratchProject(project) ||
          !environmentAllows(project?.environmentId, "workflows")
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        openWorkflowCreateDialog(projectId);
        return;
      }

      if (command === "prHub.open") {
        event.preventDefault();
        event.stopPropagation();
        void navigate({ to: "/pull-requests" });
        return;
      }

      if (command === "notifications.toggle") {
        event.preventDefault();
        event.stopPropagation();
        useNotificationInboxPopover.getState().toggle();
        return;
      }

      if (command === "chat.newScratch") {
        if (scratchDisabled) return;
        event.preventDefault();
        event.stopPropagation();
        void startScratchThread();
        return;
      }

      if (command === "chat.newLocal") {
        if (!projectId) return;
        event.preventDefault();
        event.stopPropagation();
        void handleNewThread(projectId, {
          branch: activeThread?.branch ?? activeDraftThread?.branch ?? null,
          worktreePath: activeThread?.worktreePath ?? activeDraftThread?.worktreePath ?? null,
        });
        return;
      }

      if (command !== "chat.new") return;
      if (projectId === null && scratchDisabled) return;
      event.preventDefault();
      event.stopPropagation();
      void handleNewThread(projectId, {
        branch: activeThread?.branch ?? activeDraftThread?.branch ?? null,
        worktreePath: activeThread?.worktreePath ?? activeDraftThread?.worktreePath ?? null,
      });
    };
    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (!useThreadSelectionStore.getState().hasSelection()) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!shouldClearThreadSelectionOnMouseDown(target)) return;
      clearSelection();
    };

    window.addEventListener("keydown", onWindowKeyDown);
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [
    activeDraftThread,
    activeThread,
    clearSelection,
    firstProjectId,
    handleNewThread,
    keybindings,
    mostRecentProjectId,
    navigate,
    openWorkflowCreateDialog,
    projects,
    routeThreadId,
    scratchDisabled,
    startScratchThread,
    wsInteractionBlocked,
  ]);

  useEffect(() => {
    const anchor = sidebarHoverAnchorRef.current;
    const sidebarContainer = anchor?.closest<HTMLElement>("[data-slot='sidebar-container']");
    if (!sidebarContainer) {
      return;
    }

    const handleMouseEnter = () => {
      setSidebarHoverFreezeSnapshot(createSidebarHoverFreezeSnapshot());
    };
    const handleMouseLeave = () => {
      setSidebarHoverFreezeSnapshot(null);
    };

    sidebarContainer.addEventListener("mouseenter", handleMouseEnter);
    sidebarContainer.addEventListener("mouseleave", handleMouseLeave);
    return () => {
      sidebarContainer.removeEventListener("mouseenter", handleMouseEnter);
      sidebarContainer.removeEventListener("mouseleave", handleMouseLeave);
    };
  }, [createSidebarHoverFreezeSnapshot]);

  const newThreadShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "chat.new"),
    [keybindings],
  );
  const scratchShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "chat.newScratch"),
    [keybindings],
  );
  const workflowShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "workflow.new"),
    [keybindings],
  );
  const commandPaletteShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "commandPalette.toggle"),
    [keybindings],
  );
  const shortcutsShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "help.shortcuts"),
    [keybindings],
  );
  const pullRequestsShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "prHub.open"),
    [keybindings],
  );
  const homeShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "home.open"),
    [keybindings],
  );
  const handleOpenCommandPalette = useStableCallback(() => {
    setCommandPaletteOpen(true);
  });

  const expandThreadListForProject = useStableCallback(
    (projectId: ProjectId, bucket: SidebarThreadBucket) => {
      setExpandedThreadListsByProject((current) => {
        const key = threadBucketExpansionKey(projectId, bucket);
        if (current.has(key)) return current;
        const next = new Set(current);
        next.add(key);
        return next;
      });
    },
  );

  const collapseThreadListForProject = useStableCallback(
    (projectId: ProjectId, bucket: SidebarThreadBucket) => {
      setExpandedThreadListsByProject((current) => {
        const key = threadBucketExpansionKey(projectId, bucket);
        if (!current.has(key)) return current;
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    },
  );

  const toggleShelfBucketForProject = useStableCallback(
    (projectId: ProjectId, bucket: SidebarShelfBucket) => {
      setOpenShelfByProject((current) => {
        const next = new Map(current);
        next.set(projectId, current.get(projectId) === bucket ? null : bucket);
        return next;
      });
    },
  );

  // Opening a thread that sits on a shelf opens its bucket, so the open row is visible. A thread
  // that moves onto a shelf while open (archived, snoozed, settled) leaves the shelf alone.
  const routeShelf = useMemo(() => {
    if (routeThreadId === null) return null;
    for (const [projectId, lists] of projectSidebarListsById) {
      const bucket = findShelfBucketForThread(lists, routeThreadId);
      if (bucket) return { projectId, bucket };
    }
    return null;
  }, [projectSidebarListsById, routeThreadId]);
  // Keyed by thread and bucket, not the lists, so closing the bucket afterwards sticks.
  const routeShelfProjectId = routeShelf?.projectId ?? null;
  const routeShelfBucket = routeShelf?.bucket ?? null;
  const routeThreadInList =
    routeShelf === null && routeThreadId !== null && persistedThreadIds.has(routeThreadId);
  // Whether the open thread has been seen in the list (off every shelf) since it was opened.
  const routeShelfRevealRef = useRef<{ threadId: ThreadId | null; seenInList: boolean }>({
    threadId: null,
    seenInList: false,
  });
  useEffect(() => {
    const reveal = routeShelfRevealRef.current;
    if (reveal.threadId !== routeThreadId) {
      reveal.threadId = routeThreadId;
      reveal.seenInList = false;
    }
    if (routeThreadInList) reveal.seenInList = true;
    if (routeShelfProjectId === null || routeShelfBucket === null) return;
    // Archiving, snoozing or settling the open thread moves it onto a shelf; leave the shelf
    // as it was rather than expanding it.
    if (reveal.seenInList) return;
    setOpenShelfByProject((current) => {
      if (current.get(routeShelfProjectId) === routeShelfBucket) return current;
      const next = new Map(current);
      next.set(routeShelfProjectId, routeShelfBucket);
      return next;
    });
  }, [routeThreadId, routeThreadInList, routeShelfProjectId, routeShelfBucket]);

  const projectActions: SidebarProjectActions = {
    onTitlePointerDownCapture: handleProjectTitlePointerDownCapture,
    onTitleClick: handleProjectTitleClick,
    onTitleKeyDown: handleProjectTitleKeyDown,
    onContextMenu: (projectId, position) => {
      void handleProjectContextMenu(projectId, position);
    },
    onCommitRename: (projectId, value, originalTitle) => {
      void commitProjectRename(projectId, value, originalTitle);
    },
    onCancelRename: cancelProjectRename,
    onCreateWorkflow: openWorkflowCreateDialog,
    onToggleWorkflowCollapsed: toggleWorkflowCollapsed,
    onArchiveWorkflow: (workflowId, title, type) => {
      void archiveWorkflow(workflowId, title, type);
    },
    onUnarchiveWorkflow: (workflowId, type) => {
      void unarchiveWorkflow(workflowId, type);
    },
    onExpandThreadList: expandThreadListForProject,
    onCollapseThreadList: collapseThreadListForProject,
    onToggleShelfBucket: toggleShelfBucketForProject,
    onPinnedThreadDragEnd: handlePinnedThreadDragEnd,
  };

  const renderProjectItem = (project: (typeof projects)[number]) => {
    const sidebarLists = projectSidebarListsById.get(project.id);
    if (!sidebarLists) return null;
    return (
      <SidebarProjectItem
        key={project.id}
        project={project}
        sidebarLists={sidebarLists}
        freezeSnapshot={sidebarHoverFreezeSnapshot}
        threadPreviewLimit={threadPreviewLimit}
        expandedThreadLists={expandedThreadListsByProject}
        openShelfBucket={openShelfByProject.get(project.id) ?? null}
        olderThreadDays={appSettings.sidebarOlderThreadDays}
        now={nowHour}
        liveActivityHours={liveActivityHours}
        agingExemptThreadIds={agingExemptThreadIds}
        draftThreadsByThreadId={draftThreadsByThreadId}
        persistedThreadIds={persistedThreadIds}
        routeThreadId={routeThreadId}
        pathname={pathname}
        isRenamingProject={renamingProjectId === project.id}
        expandWorkflowThreadsByDefault={appSettings.expandWorkflowThreadsByDefault}
        workflowExpandedById={workflowExpandedById}
        newThreadShortcutLabel={newThreadShortcutLabel}
        workflowShortcutLabel={workflowShortcutLabel}
        dndSensors={projectDnDSensors}
        collisionDetection={projectCollisionDetection}
        indicatorsForThread={indicatorsForThread}
        threadActions={threadActions}
        projectActions={projectActions}
      />
    );
  };

  return (
    <div
      ref={sidebarHoverAnchorRef}
      className="contents"
      data-sidebar-root=""
      {...testRenderCountProps}
    >
      <SidebarPeekProvider
        suppressed={
          threadActions.renamingThreadId !== null ||
          threadActions.contextMenuOpen ||
          multipleThreadsSelected
        }
      >
        <SidebarBrandHeader update={desktopUpdate} />
        <SidebarPrimaryActions
          projectId={primaryProjectId}
          newThreadShortcutLabel={newThreadShortcutLabel}
          workflowShortcutLabel={workflowShortcutLabel}
          onNewThread={threadActions.createThreadInProject}
          onNewScratchThread={
            listedProjects.length > 0
              ? (modifiers) => threadActions.createThreadInProject(null, modifiers)
              : undefined
          }
          scratchShortcutLabel={scratchShortcutLabel}
          scratchDisabled={scratchDisabled}
          onNewWorkflow={(projectId) => {
            // Workflows need a repository; from a thread without a project, pick a project first.
            if (!isScratchProject(projects.find((entry) => entry.id === projectId)))
              openWorkflowCreateDialog(projectId);
            else if (firstProjectId) openWorkflowCreateDialog(firstProjectId);
            else addProject.handleStartAddProject();
          }}
          onAddProject={addProject.handleStartAddProject}
        />
        <SidebarNav
          searchQuery={sidebarSearchQuery}
          onSearchQueryChange={setSidebarSearchQuery}
          onOpenCommandPalette={handleOpenCommandPalette}
          commandPaletteShortcutLabel={commandPaletteShortcutLabel}
          pullRequestsShortcutLabel={pullRequestsShortcutLabel}
          homeShortcutLabel={homeShortcutLabel}
          view={sidebarView}
          onViewChange={setSidebarView}
        />

        <SidebarFolderDrop>
          <SidebarPeekScrollDismissArea className="contents">
            <SidebarContent className="gap-0">
              <SidebarArm64Warning update={desktopUpdate} />
              {sidebarSearchQuery.trim().length > 0 ? (
                <SidebarThreadSearchResults
                  query={sidebarSearchQuery}
                  projects={projects}
                  threads={threads}
                  {...(routeThreadId ? { activeThreadId: routeThreadId } : {})}
                  onResultOpened={handleSidebarSearchResultOpened}
                />
              ) : null}
              <div className={cn("px-2", sidebarSearchQuery.trim().length > 0 && "hidden")}>
                <SidebarAttentionSection
                  threads={attentionThreads}
                  projectsById={projectsById}
                  routeThreadId={routeThreadId}
                  indicatorsForThread={indicatorsForThread}
                  actions={threadActions}
                />
              </div>
              <SidebarGroup
                className={cn("px-2 pt-0 pb-2", sidebarSearchQuery.trim().length > 0 && "hidden")}
              >
                {sidebarView === "projects" ? (
                  <div
                    className="flex h-5 items-center justify-between gap-2 pr-1.5 pl-2"
                    data-testid="sidebar-projects-label"
                  >
                    <span className="text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">
                      Projects
                    </span>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label="Add project"
                            aria-pressed={addProject.showPathEntry}
                            className="inline-flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors duration-(--duration-fast) hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            onClick={addProject.handleStartAddProject}
                          />
                        }
                      >
                        <FolderPlusIcon className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipPopup side="right">Add project</TooltipPopup>
                    </Tooltip>
                  </div>
                ) : null}

                {addProject.showPathEntry && <SidebarAddProjectForm controller={addProject} />}

                {sidebarView === "recent" ? (
                  <SidebarRecentView
                    projects={projects}
                    listsByProjectId={projectSidebarListsById}
                    statusById={threadStatusById}
                    now={nowHour}
                    liveActivityHours={liveActivityHours}
                    frozenItemKeys={sidebarHoverFreezeSnapshot?.recentItemKeys}
                    threadPreviewLimit={threadPreviewLimit}
                    draftThreadsByThreadId={draftThreadsByThreadId}
                    persistedThreadIds={persistedThreadIds}
                    routeThreadId={routeThreadId}
                    pathname={pathname}
                    expandWorkflowThreadsByDefault={appSettings.expandWorkflowThreadsByDefault}
                    workflowExpandedById={workflowExpandedById}
                    indicatorsForThread={indicatorsForThread}
                    threadActions={threadActions}
                    projectActions={projectActions}
                  />
                ) : (
                  <DndContext
                    sensors={projectDnDSensors}
                    collisionDetection={projectCollisionDetection}
                    modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
                    onDragStart={handleProjectDragStart}
                    onDragEnd={handleProjectDragEnd}
                    onDragCancel={handleProjectDragCancel}
                  >
                    <SidebarMenu
                      {...SIDEBAR_TREE_PROPS}
                      aria-label="Threads and projects"
                      ref={attachSidebarTree}
                      className="gap-4"
                    >
                      {projects.filter(isScratchProject).map(renderProjectItem)}
                      <SortableContext
                        items={listedProjects.map((project) => project.id)}
                        strategy={verticalListSortingStrategy}
                      >
                        {listedProjects.map(renderProjectItem)}
                      </SortableContext>
                    </SidebarMenu>
                  </DndContext>
                )}

                {!startupReady && projects.length === 0 && !addProject.showPathEntry ? (
                  <StartupSidebarSkeleton />
                ) : startupReady && projects.length === 0 && !addProject.showPathEntry ? (
                  <div className="mx-1 mt-2 flex flex-col items-center gap-2 rounded-xl border border-dashed border-border px-3 py-5 text-center">
                    <p className="text-ui text-muted-foreground">No projects yet</p>
                    <Button size="sm" variant="outline" onClick={addProject.handleStartAddProject}>
                      <PlusIcon className="size-4" />
                      Add a project
                    </Button>
                    <Button
                      size="sm"
                      variant="link"
                      data-testid="sidebar-start-without-project"
                      onClick={() => void startScratchThread()}
                    >
                      or start without a project
                    </Button>
                  </div>
                ) : null}
              </SidebarGroup>
            </SidebarContent>
          </SidebarPeekScrollDismissArea>
        </SidebarFolderDrop>

        <SidebarSeparator />
        <AlertDialog
          open={workflowToArchive !== null}
          onOpenChange={(open) => {
            if (!open) setWorkflowToArchive(null);
          }}
        >
          <AlertDialogPopup
            className="sm:max-w-[440px]"
            initialFocus={archiveCancelRef}
            finalFocus={archiveTriggerRef}
          >
            <AlertDialogHeader className="text-left">
              <AlertDialogTitle>Archive workflow?</AlertDialogTitle>
              <p className="mt-1 text-sm font-medium wrap-anywhere">
                {workflowToArchive?.workflowTitle || "Untitled workflow"}
              </p>
              <AlertDialogDescription>
                Move this workflow to Archived. You can restore it later.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter variant="bare">
              <AlertDialogClose render={<Button ref={archiveCancelRef} variant="outline" />}>
                Cancel
              </AlertDialogClose>
              <Button
                onClick={() => {
                  if (!workflowToArchive) return;
                  setWorkflowToArchive(null);
                  void setWorkflowArchived({
                    ...workflowToArchive,
                    archived: true,
                    confirm: false,
                  });
                }}
              >
                Archive workflow
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
        <div className="pb-safe-add">
          <SidebarFooter className="p-2">
            <SidebarMenu>
              <SidebarMenuItem className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <ProfileSwitcher />
                </div>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label="Keyboard shortcuts"
                        className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-(--duration-fast) hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        onClick={() => useShortcutsDialogStore.getState().setOpen(true)}
                      />
                    }
                  >
                    <KeyboardIcon className="size-4" />
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    Keyboard shortcuts
                    {shortcutsShortcutLabel ? (
                      <span className="ml-1.5 text-muted-foreground">{shortcutsShortcutLabel}</span>
                    ) : null}
                  </TooltipPopup>
                </Tooltip>
                <SidebarFooterPageButton path="/system" label="System status" icon={ActivityIcon} />
                <SidebarFooterPageButton path="/archive" label="Archive" icon={ArchiveIcon} />
                <div className="shrink-0">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label="Settings"
                          {...preloadSettingsOnIntent}
                          onClick={() =>
                            void navigate({
                              to: "/settings",
                              search: resolveSettingsNavigationSearch(router.state.location),
                            })
                          }
                        />
                      }
                    >
                      <SettingsIcon aria-hidden="true" className="size-4" />
                    </TooltipTrigger>
                    <TooltipPopup side="top">Settings</TooltipPopup>
                  </Tooltip>
                </div>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarFooter>
        </div>
      </SidebarPeekProvider>
    </div>
  );
}

/** A footer icon button for a page that left Settings (System status, Archive). */
function SidebarFooterPageButton(props: {
  readonly path: Extract<PreloadablePath, "/system" | "/archive">;
  readonly label: string;
  readonly icon: LucideIcon;
}) {
  const navigate = useNavigate();
  const preloadOnIntent = usePreloadRouteOnIntent(props.path);
  const Icon = props.icon;
  return (
    <div className="shrink-0">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={props.label}
              {...preloadOnIntent}
              onClick={() => void navigate({ to: props.path })}
            />
          }
        >
          <Icon aria-hidden="true" className="size-4" />
        </TooltipTrigger>
        <TooltipPopup side="top">{props.label}</TooltipPopup>
      </Tooltip>
    </div>
  );
}
