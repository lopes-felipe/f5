import {
  ThreadId,
  type OrchestrationThreadActivity,
  type ProjectId,
  type TaskItem,
} from "@t3tools/contracts";
import {
  createFileRoute,
  retainSearchParams,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";

import { RouteErrorView } from "../components/RouteErrorView";
import {
  Suspense,
  lazy,
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRemoteThreadConnection } from "../hooks/useRemoteThreadConnection";
import { environmentAllows } from "../environmentCapabilities";
import { useRemoteEnvironments } from "../remoteEnvironments";
import { formatSyncedAt } from "../remoteEnvironmentStatus";

import { Schema } from "effect";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { type AppSettings, updateAppSettings, useAppSettingsSelector } from "../appSettings";
import ChatView from "../components/ChatView";
import { SideChatPanel } from "../components/SideChatPanel";
import { DiffSurfaceBoundary } from "../components/DiffSurfaceBoundary";
import PlanSidebar from "../components/PlanSidebar";
import { PreviewPanelProjection } from "../components/PreviewBrowserHost";
import { RightPanelHost } from "../components/RightPanelHost";
import { RightPanelSheet } from "../components/RightPanelSheet";
import { StartupThreadRouteSkeleton } from "../components/StartupLoadingState";
import {
  DiffPanelHeaderSkeleton,
  DiffPanelLoadingState,
  DiffPanelShell,
  type DiffPanelMode,
} from "../components/DiffPanelShell";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { toastManager } from "../components/ui/toast";
import { workspaceIdentityForRoot } from "../components/fileTreeDragMention";
import { useThreadLinkPrompt } from "../components/promptLinks/useThreadLinkPrompt";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  clearFileViewSearchParams,
  clearTurnDiffSearchParams,
  type DiffRouteSearch,
  parseDiffRouteSearch,
} from "../diffRouteSearch";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useContextDocumentTitle } from "../hooks/useDocumentTitle";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useAgentsPanelStore } from "../agentsPanelStore";
import { AgentTranscriptPanel } from "../components/AgentTranscriptPanel";
import { useAgentsPanelModel } from "../lib/agentsReactQuery";
import { useThreadDetail } from "../lib/orchestrationReactQuery";
import { useThreadPlansHydrated } from "../lib/useThreadPlansHydrated";
import { useStartupReady } from "../lib/startupReady";
import {
  RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY,
  RIGHT_PANEL_INLINE_SIDEBAR_MIN_WIDTH,
  resolveSplitPanelWidth,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
} from "../rightPanelLayout";
import {
  clearSearchParamsForSurface,
  openFileRightPanelSurface,
  setSearchParamsForSurface,
} from "../rightPanelNavigation";
import {
  isThreadSurface,
  selectThreadRightPanelState,
  selectFilePreviewVisible,
  type RightPanelSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import {
  deriveActivePlanState,
  findLatestProposedPlan,
  isLatestTurnSettled,
} from "../session-logic";
import { useStore } from "../store";
import { survivingThreadAfterDeletion } from "../lib/threadOrdering";
import { useThread } from "../threadSelectors";
import { resolveThreadRouteRenderState } from "../threadRoutes";
import { Sidebar, SidebarInset, SidebarProvider, SidebarRail } from "~/components/ui/sidebar";
import { AppTitlebar } from "~/components/AppTitlebar";
import { workspaceAreaProps } from "~/lib/workspaceFocus";

function selectThreadRouteSettings(settings: AppSettings) {
  return {
    timestampFormat: settings.timestampFormat,
    workspaceFileTreeEntryLimit: settings.workspaceFileTreeEntryLimit,
  };
}

const PrLinkedPanel = lazy(() => import("../components/prHub/PrLinkedPanel"));
const DiffPanel = lazy(() => import("../components/DiffPanel"));
const AgentsPanel = lazy(() =>
  import("../components/AgentsPanel").then((module) => ({ default: module.AgentsPanel })),
);
const FileBrowserPanel = lazy(() => import("../components/FileBrowserPanel"));
const FileViewPanel = lazy(() => import("../components/FileViewPanel"));
const RIGHT_PANEL_INLINE_SIDEBAR_WIDTH_STORAGE_KEY = "chat_right_panel_sidebar_width";
const RIGHT_PANEL_INLINE_DEFAULT_WIDTH = "clamp(28rem,48vw,44rem)";
/** Share of the chat area a thread opened beside takes, separate from the normal panel width. */
const RIGHT_PANEL_SPLIT_RATIO_STORAGE_KEY = "chat_right_panel_split_ratio";
const COMPOSER_COMPACT_MIN_LEFT_CONTROLS_WIDTH_PX = 208;
const RIGHT_PANEL_WORKSPACE_AREA = workspaceAreaProps("panel", 4, "Workspace panel");
const EMPTY_ACTIVITIES: ReadonlyArray<OrchestrationThreadActivity> = [];
const EMPTY_TASKS: ReadonlyArray<TaskItem> = [];
type RightPanelRenderMode = Extract<DiffPanelMode, "sheet" | "sidebar">;
type FileRightPanelSurface = Extract<RightPanelSurface, { kind: "file" }>;

const DiffLoadingFallback = (props: { mode: DiffPanelMode }) => {
  return (
    <DiffPanelShell mode={props.mode} header={<DiffPanelHeaderSkeleton />}>
      <DiffPanelLoadingState label="Loading diff viewer..." />
    </DiffPanelShell>
  );
};

const LazyDiffPanel = (props: { mode: DiffPanelMode }) => {
  return (
    <DiffSurfaceBoundary fallback={<DiffLoadingFallback mode={props.mode} />}>
      <Suspense fallback={<DiffLoadingFallback mode={props.mode} />}>
        <DiffPanel mode={props.mode} />
      </Suspense>
    </DiffSurfaceBoundary>
  );
};

const LazyFileViewPanel = (props: {
  mode: DiffPanelMode;
  surface: FileRightPanelSurface;
  onClose: () => void;
  openInShortcutEnabled: boolean;
}) => {
  return (
    <DiffSurfaceBoundary fallback={<DiffLoadingFallback mode={props.mode} />}>
      <Suspense fallback={<DiffLoadingFallback mode={props.mode} />}>
        <FileViewPanel
          mode={props.mode}
          surface={props.surface}
          onClose={props.onClose}
          openInShortcutEnabled={props.openInShortcutEnabled}
        />
      </Suspense>
    </DiffSurfaceBoundary>
  );
};

const LazyFileBrowserPanel = (props: {
  cwd: string | null;
  projectId: ProjectId | null;
  threadId: ThreadId;
  workspaceIdentity: string | null;
  projectName: string;
  entryLimit: number;
  onOpenFile: (relativePath: string) => void;
}) => {
  return (
    <Suspense fallback={<DiffPanelLoadingState label="Loading workspace files..." />}>
      <FileBrowserPanel
        cwd={props.cwd}
        projectId={props.projectId}
        threadId={props.threadId}
        workspaceIdentity={props.workspaceIdentity}
        projectName={props.projectName}
        entryLimit={props.entryLimit}
        onOpenFile={props.onOpenFile}
      />
    </Suspense>
  );
};

function buildDeepLinkKey(threadId: ThreadId, search: DiffRouteSearch): string {
  return [
    threadId,
    search.timelineEntryId ?? "",
    search.timelineEntryKind ?? "",
    search.planId ?? "",
    search.diff ?? "",
    search.diffTurnId ?? "",
    search.diffFileChangeId ?? "",
    search.diffFilePath ?? "",
    search.diffScope ?? "",
    search.diffBaseRef ?? "",
    search.fileViewPath ?? "",
    search.fileLine ?? "",
    search.fileEndLine ?? "",
    search.fileColumn ?? "",
  ].join("\u0000");
}

function getFallbackSurfaceAfterClose(
  surfaces: ReadonlyArray<RightPanelSurface>,
  activeSurfaceId: string | null,
  closedSurfaceId: string,
): RightPanelSurface | null {
  const index = surfaces.findIndex((surface) => surface.id === closedSurfaceId);
  if (index < 0) {
    return null;
  }
  const remaining = surfaces.filter((surface) => surface.id !== closedSurfaceId);
  if (activeSurfaceId !== closedSurfaceId) {
    return remaining.find((surface) => surface.id === activeSurfaceId) ?? null;
  }
  return remaining[Math.min(index, remaining.length - 1)] ?? null;
}

/**
 * Width of the chat plus the inline right panel: the space a split view
 * divides. Measured before paint, so a split opens at its width instead of
 * jumping there, and held while the rail is dragged, so a re-render cannot
 * overwrite the live drag width.
 */
function useSplitAvailableWidth(wrapper: HTMLElement | null, enabled: boolean): number | null {
  const [available, setAvailable] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!enabled || !wrapper) {
      setAvailable(null);
      return;
    }
    const inset = wrapper.previousElementSibling;
    let dragging = false;
    const measure = () => {
      if (dragging) return;
      const next = Math.round(
        wrapper.getBoundingClientRect().width +
          (inset instanceof HTMLElement ? inset.getBoundingClientRect().width : 0),
      );
      setAvailable((current) => (current === next ? current : next));
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-sidebar="rail"]')) {
        dragging = true;
      }
    };
    const onPointerUp = () => {
      if (!dragging) return;
      dragging = false;
      measure();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(wrapper);
    if (inset instanceof HTMLElement) observer.observe(inset);
    wrapper.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerUp, true);
    return () => {
      observer.disconnect();
      wrapper.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
    };
  }, [enabled, wrapper]);
  return available;
}

const RightPanelInlineSidebar = (props: {
  threadId: ThreadId;
  open: boolean;
  /** A thread or side chat is the active surface: divide the space evenly by default. */
  split: boolean;
  onClose: () => void;
  onOpenDefaultSurface: () => void;
  children: ReactNode;
}) => {
  const { open, onClose, onOpenDefaultSurface, threadId, split } = props;
  const rightPanelWidths = useAppSettingsSelector((settings) => settings.rightPanelWidths);
  const [wrapper, setWrapper] = useState<HTMLDivElement | null>(null);
  const splitAvailable = useSplitAvailableWidth(wrapper, split && open);
  const [splitRatio, setSplitRatio] = useState(
    () => getLocalStorageItem(RIGHT_PANEL_SPLIT_RATIO_STORAGE_KEY, Schema.Finite) ?? 0.5,
  );
  const width =
    split && splitAvailable !== null
      ? resolveSplitPanelWidth(splitAvailable, splitRatio)
      : (rightPanelWidths[threadId] ??
        getLocalStorageItem(RIGHT_PANEL_INLINE_SIDEBAR_WIDTH_STORAGE_KEY, Schema.Finite));
  const saveWidth = useCallback(
    (nextWidth: number) => {
      // A split keeps its own proportion and never changes the normal panel width.
      if (split && splitAvailable) {
        const ratio = Math.min(
          SPLIT_RATIO_MAX,
          Math.max(SPLIT_RATIO_MIN, nextWidth / splitAvailable),
        );
        setSplitRatio(ratio);
        setLocalStorageItem(RIGHT_PANEL_SPLIT_RATIO_STORAGE_KEY, ratio, Schema.Finite);
        return;
      }
      const entries = Object.entries(rightPanelWidths).filter(([id]) => id !== threadId);
      updateAppSettings({
        rightPanelWidths: Object.fromEntries([...entries.slice(-49), [threadId, nextWidth]]),
      });
    },
    [rightPanelWidths, split, splitAvailable, threadId],
  );
  const onOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        onOpenDefaultSurface();
        return;
      }
      onClose();
    },
    [onClose, onOpenDefaultSurface],
  );
  const shouldAcceptInlineSidebarWidth = useCallback(
    ({ nextWidth, wrapper }: { nextWidth: number; wrapper: HTMLElement }) => {
      const composerForm = document.querySelector<HTMLElement>("[data-chat-composer-form='true']");
      if (!composerForm) return true;
      const composerViewport = composerForm.parentElement;
      if (!composerViewport) return true;
      const previousSidebarWidth = wrapper.style.getPropertyValue("--sidebar-width");
      wrapper.style.setProperty("--sidebar-width", `${nextWidth}px`);

      const viewportStyle = window.getComputedStyle(composerViewport);
      const viewportPaddingLeft = Number.parseFloat(viewportStyle.paddingLeft) || 0;
      const viewportPaddingRight = Number.parseFloat(viewportStyle.paddingRight) || 0;
      const viewportContentWidth = Math.max(
        0,
        composerViewport.clientWidth - viewportPaddingLeft - viewportPaddingRight,
      );
      const formRect = composerForm.getBoundingClientRect();
      const composerFooter = composerForm.querySelector<HTMLElement>(
        "[data-chat-composer-footer='true']",
      );
      const composerRightActions = composerForm.querySelector<HTMLElement>(
        "[data-chat-composer-actions='right']",
      );
      const composerRightActionsWidth = composerRightActions?.getBoundingClientRect().width ?? 0;
      const composerFooterGap = composerFooter
        ? Number.parseFloat(window.getComputedStyle(composerFooter).columnGap) ||
          Number.parseFloat(window.getComputedStyle(composerFooter).gap) ||
          0
        : 0;
      const minimumComposerWidth =
        COMPOSER_COMPACT_MIN_LEFT_CONTROLS_WIDTH_PX + composerRightActionsWidth + composerFooterGap;
      const hasComposerOverflow = composerForm.scrollWidth > composerForm.clientWidth + 0.5;
      const overflowsViewport = formRect.width > viewportContentWidth + 0.5;
      const violatesMinimumComposerWidth = composerForm.clientWidth + 0.5 < minimumComposerWidth;

      if (previousSidebarWidth.length > 0) {
        wrapper.style.setProperty("--sidebar-width", previousSidebarWidth);
      } else {
        wrapper.style.removeProperty("--sidebar-width");
      }

      return !hasComposerOverflow && !overflowsViewport && !violatesMinimumComposerWidth;
    },
    [],
  );

  return (
    <SidebarProvider
      ref={setWrapper}
      data-right-panel-split={split ? "true" : undefined}
      defaultOpen={false}
      open={open}
      onOpenChange={onOpenChange}
      className="w-auto min-h-0 flex-none bg-transparent"
      style={
        {
          "--sidebar-width":
            width == null
              ? RIGHT_PANEL_INLINE_DEFAULT_WIDTH
              : `${Math.max(RIGHT_PANEL_INLINE_SIDEBAR_MIN_WIDTH, width)}px`,
        } as CSSProperties
      }
    >
      <Sidebar
        side="right"
        collapsible="offcanvas"
        // A second canvas beside the main one: same 8px gutter on the chrome.
        className="border-l-0 bg-transparent py-2 pe-2 text-foreground *:data-[slot=sidebar-inner]:overflow-hidden *:data-[slot=sidebar-inner]:rounded-xl *:data-[slot=sidebar-inner]:surface-canvas"
        {...RIGHT_PANEL_WORKSPACE_AREA}
        data-workspace-unavailable={open ? undefined : "true"}
        resizable={{
          // A split drags within its bounds, so the DOM width can't leave them.
          minWidth:
            split && splitAvailable
              ? resolveSplitPanelWidth(splitAvailable, SPLIT_RATIO_MIN)
              : RIGHT_PANEL_INLINE_SIDEBAR_MIN_WIDTH,
          ...(split && splitAvailable
            ? { maxWidth: resolveSplitPanelWidth(splitAvailable, SPLIT_RATIO_MAX) }
            : {}),
          shouldAcceptWidth: shouldAcceptInlineSidebarWidth,
          onResize: saveWidth,
        }}
      >
        {props.children}
        <SidebarRail />
      </Sidebar>
    </SidebarProvider>
  );
};

function formatThreadDetailError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "Failed to load thread details.";
}

function ThreadDetailErrorView(props: {
  title: string;
  error: unknown;
  onRetry: () => void;
  retrying?: boolean;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
      <AppTitlebar
        breadcrumb={[{ label: props.title }]}
        status={
          <span className="text-xs text-muted-foreground">Unable to load thread details.</span>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-5 sm:py-4">
        <div className="mx-auto w-full max-w-(--chat-content-max-width)">
          <div className="rounded-2xl border border-border/70 bg-card/70 p-4 shadow-sm backdrop-blur-sm">
            <p className="text-sm font-medium text-foreground">Thread details failed to load</p>
            <p className="mt-2 text-sm text-muted-foreground">
              {formatThreadDetailError(props.error)}
            </p>
            <div className="mt-4">
              <Button onClick={props.onRetry} disabled={props.retrying}>
                {props.retrying ? "Retrying..." : "Retry"}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ChatThreadRouteView() {
  const startupReady = useStartupReady();
  const navigate = useNavigate();
  const router = useRouter();
  const navigationPending = useRouterState({ select: (state) => state.isLoading });
  const threadId = Route.useParams({
    select: (params) => ThreadId.makeUnsafe(params.threadId),
  });
  const search = Route.useSearch();
  const settings = useAppSettingsSelector(selectThreadRouteSettings);
  const thread = useThread(threadId);
  const lastKnownThreadId = useRef<ThreadId | null>(null);
  useEffect(() => {
    if (thread) lastKnownThreadId.current = thread.id;
  }, [thread]);
  const threadExists = thread !== undefined;
  const draftThread = useComposerDraftStore(
    (store) => store.draftThreadsByThreadId[threadId] ?? null,
  );
  const effectiveProjectId = thread?.projectId ?? draftThread?.projectId ?? null;
  const activeProject = useStore((store) =>
    effectiveProjectId
      ? (store.projects.find((project) => project.id === effectiveProjectId) ?? null)
      : null,
  );
  const environmentId = thread?.environmentId ?? activeProject?.environmentId;
  const { rows: environments } = useRemoteEnvironments();
  const remote = environmentId && environments.find((row) => row.id === environmentId);
  const remoteConnecting =
    remote && (remote.status === "connecting" || remote.status === "installing");
  const remoteStatus = remote ? remote.status : undefined;
  const { error: remoteError, retry: retryRemote } = useRemoteThreadConnection({
    environmentId,
    status: remoteStatus,
    offline: Boolean(thread?.offlineAt),
  });
  const routeThreadExists = threadExists || draftThread !== null;
  useThreadLinkPrompt(threadId, startupReady && routeThreadExists);
  useContextDocumentTitle({
    projectName: activeProject?.name ?? null,
    itemTitle: thread?.title ?? (draftThread ? "New thread" : null),
  });
  const threadDetailQuery = useThreadDetail(
    (thread && !thread.offlineAt) || (startupReady && !draftThread && !thread) ? threadId : null,
  );
  const routeRenderState = resolveThreadRouteRenderState({
    startupReady,
    threadExists,
    draftThreadExists: draftThread !== null,
    detail: threadDetailQuery.data,
    detailFetching: threadDetailQuery.isFetching,
  });
  const shouldUseRightPanelSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const rightPanelState = useRightPanelStore((store) =>
    selectThreadRightPanelState(store.byThreadId, threadId),
  );
  const filePreviewVisible = selectFilePreviewVisible(rightPanelState);
  // A thread or side chat beside the main one splits the space evenly.
  const rightPanelSplit =
    rightPanelState.isOpen &&
    isThreadSurface(
      rightPanelState.surfaces.find((surface) => surface.id === rightPanelState.activeSurfaceId),
    );
  const agentsPanelVisible =
    rightPanelState.isOpen &&
    rightPanelState.surfaces.some(
      (surface) => surface.id === rightPanelState.activeSurfaceId && surface.kind === "agents",
    );
  const agentsPanelScope = useAgentsPanelStore((store) => store.scope);
  const {
    model: agentsPanelModel,
    liveCounts: agentsLiveCounts,
    snapshotQuery: agentsSnapshotQuery,
  } = useAgentsPanelModel({
    threadId,
    scope: agentsPanelScope,
    includeActivityIndex: agentsPanelVisible,
  });
  // The tab badge follows the scope the panel shows.
  const agentsLiveBadgeCount =
    agentsPanelScope === "thread" ? agentsLiveCounts.thread : agentsLiveCounts.all;
  const consumedDeepLinkKeyRef = useRef<string | null>(null);
  const threadActivities = thread?.activities ?? EMPTY_ACTIVITIES;
  const threadTasks = thread?.tasks ?? EMPTY_TASKS;
  const latestTurn = thread?.latestTurn ?? null;
  const latestTurnSettled = isLatestTurnSettled(latestTurn, thread?.session ?? null);
  const planSource = useThreadPlansHydrated(search.planId ? threadId : null);
  const activeProposedPlan = useMemo(() => {
    if (search.planId) {
      const plan = thread?.proposedPlans.find((entry) => entry.id === search.planId);
      return plan ? findLatestProposedPlan([plan], plan.turnId) : null;
    }
    if (!latestTurnSettled) {
      return null;
    }
    return findLatestProposedPlan(thread?.proposedPlans ?? [], latestTurn?.turnId ?? null);
  }, [latestTurn?.turnId, latestTurnSettled, search.planId, thread?.proposedPlans]);
  const activePlan = useMemo(
    () =>
      deriveActivePlanState(threadActivities, latestTurn?.turnId ?? undefined, {
        tasks: threadTasks,
        turnId: thread?.tasksTurnId ?? null,
        updatedAt: thread?.tasksUpdatedAt ?? null,
      }),
    [
      latestTurn?.turnId,
      thread?.tasksTurnId,
      thread?.tasksUpdatedAt,
      threadActivities,
      threadTasks,
    ],
  );
  const markdownCwd = threadWorkspaceCwd(thread ?? draftThread, activeProject);
  // A thread without a project treats its own folder as the root; the shared scratch root is
  // never shown.
  const workspaceRoot = isScratchProject(activeProject)
    ? markdownCwd
    : (activeProject?.cwd ?? undefined);
  const workspaceBrowserRoot = markdownCwd ?? null;
  const workspaceBrowserName = activeProject?.name ?? "Workspace";
  const workspaceBrowserIdentity =
    effectiveProjectId && workspaceBrowserRoot
      ? workspaceIdentityForRoot(effectiveProjectId, workspaceBrowserRoot)
      : null;
  const previewAvailable =
    environmentAllows(environmentId, "preview") &&
    typeof window !== "undefined" &&
    Boolean(window.desktopBridge?.preview);
  const { copyToClipboard } = useCopyToClipboard<{ relativePath: string }>({
    onCopy: ({ relativePath }) => {
      toastManager.add({
        type: "success",
        title: "Path copied",
        description: relativePath,
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: "Could not copy path",
        description: error.message,
      });
    },
  });

  useEffect(() => {
    const deepLinkKey = buildDeepLinkKey(threadId, search);
    if (consumedDeepLinkKeyRef.current === deepLinkKey) {
      return;
    }
    consumedDeepLinkKeyRef.current = deepLinkKey;
    const rightPanelStore = useRightPanelStore.getState();
    const currentState = selectThreadRightPanelState(rightPanelStore.byThreadId, threadId);
    const activeSurface =
      currentState.surfaces.find((surface) => surface.id === currentState.activeSurfaceId) ?? null;

    if (search.diff === "1") {
      // The initiating action already opened the surface. Reconciliation must
      // not turn an automatic offer into a new manual panel choice.
      if (!currentState.isOpen || activeSurface?.kind !== "diff") {
        rightPanelStore.open(threadId, "diff");
      }
      rightPanelStore.finishProactiveDiffNavigation(threadId);
    } else if (
      !rightPanelStore.pendingProactiveDiffNavigationByThreadId[threadId] &&
      currentState.surfaces.some((surface) => surface.kind === "diff")
    ) {
      rightPanelStore.closeSurface(threadId, "diff");
    }
    if (search.fileViewPath) {
      rightPanelStore.openFile(threadId, {
        relativePath: search.fileViewPath,
        line: search.fileLine,
        endLine: search.fileEndLine,
        column: search.fileColumn,
      });
    } else if (activeSurface?.kind === "file") {
      rightPanelStore.closeSurface(threadId, activeSurface.id);
    }
    if (search.planId) rightPanelStore.open(threadId, "plan");
  }, [
    search.diff,
    search.diffFileChangeId,
    search.diffFilePath,
    search.diffScope,
    search.diffBaseRef,
    search.diffTurnId,
    search.fileColumn,
    search.fileEndLine,
    search.fileLine,
    search.fileViewPath,
    search.planId,
    search.timelineEntryId,
    threadId,
  ]);

  useEffect(() => {
    if (!startupReady) {
      return;
    }

    if (routeRenderState === "missing") {
      // Bootstrap rollback can rekey a draft and navigate in the same tick.
      // The old route must not cancel that navigation with a stale redirect.
      if (router.state.isLoading || router.state.location.pathname !== "/" + threadId) return;
      useRightPanelStore.getState().removeThread(threadId);
      if (lastKnownThreadId.current === threadId) {
        const fallback = survivingThreadAfterDeletion(useStore.getState().threads);
        if (fallback) {
          void navigate({ to: "/$threadId", params: { threadId: fallback.id }, replace: true });
          return;
        }
      }
      void navigate({ to: "/", replace: true });
      return;
    }
  }, [navigate, navigationPending, routeRenderState, router, startupReady, threadId]);

  const clearSearchParamsForSurfaces = useCallback(
    (surfaces: ReadonlyArray<RightPanelSurface>) => {
      if (surfaces.length === 0) {
        return;
      }
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: true,
        search: (previous) => {
          let next: Record<string, unknown> = previous;
          for (const surface of surfaces) {
            next = clearSearchParamsForSurface(next, surface);
          }
          return next;
        },
      });
    },
    [navigate, threadId],
  );

  const closeRightPanelSurface = useCallback(
    (surface: RightPanelSurface) => {
      const fallbackSurface = getFallbackSurfaceAfterClose(
        rightPanelState.surfaces,
        rightPanelState.activeSurfaceId,
        surface.id,
      );
      useRightPanelStore.getState().closeSurface(threadId, surface.id);
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: true,
        search: (previous) => {
          const withoutClosedSurface = clearSearchParamsForSurface(previous, surface);
          return fallbackSurface
            ? setSearchParamsForSurface(withoutClosedSurface, fallbackSurface)
            : withoutClosedSurface;
        },
      });
    },
    [navigate, rightPanelState.activeSurfaceId, rightPanelState.surfaces, threadId],
  );

  const closeActivePanel = useCallback(() => {
    const activeSurface =
      rightPanelState.surfaces.find((surface) => surface.id === rightPanelState.activeSurfaceId) ??
      null;
    if (!activeSurface) {
      useRightPanelStore.getState().close(threadId);
      return;
    }
    closeRightPanelSurface(activeSurface);
  }, [closeRightPanelSurface, rightPanelState.activeSurfaceId, rightPanelState.surfaces, threadId]);

  const openDiff = useCallback(() => {
    useRightPanelStore.getState().open(threadId, "diff");
    void navigate({
      to: "/$threadId",
      params: { threadId },
      search: (previous) => ({
        ...clearFileViewSearchParams(clearTurnDiffSearchParams(previous)),
        planId: undefined,
        diff: "1",
        diffScope: "working-tree",
      }),
    });
  }, [navigate, threadId]);

  const openPlan = useCallback(() => {
    useRightPanelStore.getState().open(threadId, "plan");
  }, [threadId]);

  const openFiles = useCallback(() => {
    useRightPanelStore.getState().open(threadId, "files");
  }, [threadId]);

  const openPreview = useCallback(() => {
    useRightPanelStore.getState().open(threadId, "preview");
  }, [threadId]);

  const openAgents = useCallback(() => {
    useRightPanelStore.getState().open(threadId, "agents");
  }, [threadId]);
  const retryAgents = useCallback(() => {
    void agentsSnapshotQuery.refetch();
  }, [agentsSnapshotQuery.refetch]);

  const openWorkspaceFile = useCallback(
    (relativePath: string) => {
      const surface = openFileRightPanelSurface(threadId, { relativePath });
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: true,
        search: (previous) => setSearchParamsForSurface(previous, surface),
      });
    },
    [navigate, threadId],
  );

  const closeOtherSurfaces = useCallback(
    (surface: RightPanelSurface) => {
      const removed = rightPanelState.surfaces.filter((entry) => entry.id !== surface.id);
      useRightPanelStore.getState().closeOtherSurfaces(threadId, surface.id);
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: true,
        search: (previous) => {
          let next: Record<string, unknown> = previous;
          for (const removedSurface of removed) {
            next = clearSearchParamsForSurface(next, removedSurface);
          }
          return setSearchParamsForSurface(next, surface);
        },
      });
    },
    [navigate, rightPanelState.surfaces, threadId],
  );

  const closeSurfacesToRight = useCallback(
    (surface: RightPanelSurface) => {
      const index = rightPanelState.surfaces.findIndex((entry) => entry.id === surface.id);
      if (index < 0) {
        return;
      }
      const removed = rightPanelState.surfaces.slice(index + 1);
      const remaining = rightPanelState.surfaces.slice(0, index + 1);
      const nextActiveSurface =
        remaining.find((entry) => entry.id === rightPanelState.activeSurfaceId) ?? surface;
      useRightPanelStore.getState().closeSurfacesToRight(threadId, surface.id);
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: true,
        search: (previous) => {
          let next: Record<string, unknown> = previous;
          for (const removedSurface of removed) {
            next = clearSearchParamsForSurface(next, removedSurface);
          }
          return setSearchParamsForSurface(next, nextActiveSurface);
        },
      });
    },
    [navigate, rightPanelState.activeSurfaceId, rightPanelState.surfaces, threadId],
  );

  const closeAllSurfaces = useCallback(() => {
    const removed = rightPanelState.surfaces;
    useRightPanelStore.getState().closeAllSurfaces(threadId);
    clearSearchParamsForSurfaces(removed);
  }, [clearSearchParamsForSurfaces, rightPanelState.surfaces, threadId]);

  const closeRightPanelSheet = useCallback(() => {
    useRightPanelStore.getState().closeAllSurfaces(threadId);
    clearSearchParamsForSurfaces(rightPanelState.surfaces);
  }, [clearSearchParamsForSurfaces, rightPanelState.surfaces, threadId]);

  const activateRightPanelSurface = useCallback(
    (surface: RightPanelSurface) => {
      useRightPanelStore.getState().activateSurface(threadId, surface.id);
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: true,
        search: (previous) => setSearchParamsForSurface(previous, surface),
      });
    },
    [navigate, threadId],
  );

  const renderRightPanelSurface = useCallback(
    (mode: RightPanelRenderMode, loadingOnly = false) =>
      (surface: RightPanelSurface): ReactNode => {
        switch (surface.kind) {
          case "pull-request":
            return loadingOnly ? (
              <DiffPanelLoadingState label="Loading pull request..." />
            ) : (
              <Suspense fallback={<DiffPanelLoadingState label="Loading pull request..." />}>
                <PrLinkedPanel
                  url={surface.url}
                  threadId={threadId}
                  initialAction={surface.initialAction}
                  onInitialActionHandled={() => {
                    if (surface.initialAction)
                      useRightPanelStore
                        .getState()
                        .consumePullRequestAction(threadId, surface.id, surface.initialAction.id);
                  }}
                />
              </Suspense>
            );
          case "diff":
            return loadingOnly ? (
              <DiffLoadingFallback mode={mode} />
            ) : (
              <LazyDiffPanel mode={mode} />
            );
          case "file":
            return loadingOnly ? (
              <DiffLoadingFallback mode={mode} />
            ) : (
              <LazyFileViewPanel
                mode={mode}
                surface={surface}
                openInShortcutEnabled={filePreviewVisible}
                onClose={() => closeRightPanelSurface(surface)}
              />
            );
          case "plan":
            if (search.planId && !activeProposedPlan) {
              return (
                <p className="p-4 text-sm text-muted-foreground" role="status">
                  {planSource.loading
                    ? "Loading workflow artifact…"
                    : "Workflow artifact unavailable"}
                </p>
              );
            }
            return (
              <PlanSidebar
                activePlan={search.planId ? null : activePlan}
                activeProposedPlan={activeProposedPlan}
                markdownCwd={markdownCwd}
                workspaceRoot={workspaceRoot}
                timestampFormat={settings.timestampFormat}
                mode="sheet"
                onClose={() => closeRightPanelSurface(surface)}
              />
            );
          case "files":
            return (
              <LazyFileBrowserPanel
                cwd={workspaceBrowserRoot}
                projectId={effectiveProjectId}
                threadId={threadId}
                workspaceIdentity={workspaceBrowserIdentity}
                projectName={workspaceBrowserName}
                entryLimit={settings.workspaceFileTreeEntryLimit}
                onOpenFile={openWorkspaceFile}
              />
            );
          case "preview":
            if (!environmentAllows(environmentId, "preview")) return null;
            return loadingOnly ? (
              <DiffPanelLoadingState label="Loading preview..." />
            ) : (
              <PreviewPanelProjection
                threadId={threadId}
                visible={rightPanelState.isOpen && rightPanelState.activeSurfaceId === surface.id}
                onClose={() => closeRightPanelSurface(surface)}
              />
            );
          case "agents":
            return loadingOnly ? (
              <DiffPanelLoadingState label="Loading agent activity..." />
            ) : (
              <Suspense fallback={<DiffPanelLoadingState label="Loading agent activity..." />}>
                <AgentsPanel
                  threadId={threadId}
                  model={agentsPanelModel}
                  liveCounts={agentsLiveCounts}
                  loading={agentsSnapshotQuery.isLoading}
                  error={agentsSnapshotQuery.isError}
                  fetching={agentsSnapshotQuery.isFetching}
                  onRetry={retryAgents}
                />
              </Suspense>
            );
          case "agent-transcript":
            return loadingOnly ? (
              <DiffPanelLoadingState label="Loading agent transcript..." />
            ) : (
              <AgentTranscriptPanel
                threadId={threadId}
                nativeWorkItemId={surface.id.slice(6)}
                focusActivityId={surface.focusActivityId}
                workItemIds={surface.workItemIds}
                title={surface.title}
                visible={rightPanelState.isOpen}
                cwd={workspaceBrowserRoot ?? undefined}
              />
            );
          case "side-chat":
            return (
              <Suspense fallback={<DiffPanelLoadingState label="Loading side chat..." />}>
                <SideChatPanel threadId={surface.threadId} />
              </Suspense>
            );
          case "thread":
            return (
              <Suspense fallback={<DiffPanelLoadingState label="Loading thread..." />}>
                <SideChatPanel threadId={surface.threadId} label="Thread" />
              </Suspense>
            );
        }
      },
    [
      activePlan,
      activeProposedPlan,
      search.planId,
      planSource.loading,
      agentsLiveCounts,
      agentsPanelModel,
      agentsSnapshotQuery.isError,
      agentsSnapshotQuery.isFetching,
      agentsSnapshotQuery.isLoading,
      closeRightPanelSurface,
      markdownCwd,
      openWorkspaceFile,
      retryAgents,
      environmentId,
      rightPanelState.activeSurfaceId,
      rightPanelState.isOpen,
      filePreviewVisible,
      settings.timestampFormat,
      threadId,
      workspaceBrowserName,
      workspaceBrowserRoot,
      workspaceBrowserIdentity,
      effectiveProjectId,
      workspaceRoot,
    ],
  );

  const renderRightPanelHost = useCallback(
    (mode: RightPanelRenderMode, loadingOnly = false) => (
      <RightPanelHost
        mode={mode}
        threadId={threadId}
        state={rightPanelState}
        renderSurface={renderRightPanelSurface(mode, loadingOnly)}
        onActivate={activateRightPanelSurface}
        onCloseSurface={closeRightPanelSurface}
        onCloseOtherSurfaces={closeOtherSurfaces}
        onCloseSurfacesToRight={closeSurfacesToRight}
        onCloseAllSurfaces={closeAllSurfaces}
        onCopyFilePath={(relativePath) => copyToClipboard(relativePath, { relativePath })}
        onAddPreview={openPreview}
        onAddFiles={openFiles}
        onAddDiff={openDiff}
        onAddPlan={openPlan}
        onAddAgents={openAgents}
        previewAvailable={previewAvailable}
        filesAvailable={routeThreadExists && !!workspaceBrowserRoot}
        diffAvailable={routeThreadExists}
        planAvailable={routeThreadExists}
        agentsAvailable={true}
        liveAgentCount={agentsLiveBadgeCount}
      />
    ),
    [
      closeAllSurfaces,
      closeOtherSurfaces,
      closeRightPanelSurface,
      closeSurfacesToRight,
      copyToClipboard,
      activateRightPanelSurface,
      openDiff,
      openFiles,
      openPlan,
      openAgents,
      openPreview,
      previewAvailable,
      agentsLiveBadgeCount,
      renderRightPanelSurface,
      rightPanelState,
      routeThreadExists,
      threadId,
      workspaceBrowserRoot,
    ],
  );

  if (!startupReady) {
    return <StartupThreadRouteSkeleton />;
  }

  if (thread?.offlineAt || (environmentId && environmentId !== "local" && remoteError)) {
    const syncedAt = remote ? remote.index?.updatedAt : undefined;
    const synced = syncedAt ?? thread?.offlineAt;
    // SSH is up but this thread has not synchronized yet; Connect would only repeat that.
    const synchronizing = remoteStatus === "connected" && !remoteError;
    const waiting = Boolean(remoteConnecting) || synchronizing;
    return (
      <SidebarInset className="flex h-dvh items-center justify-center bg-background text-foreground">
        <div className="w-full max-w-md space-y-3 p-6" data-testid="remote-thread-offline">
          <p className="truncate text-sm font-medium">{thread?.title ?? "Remote thread"}</p>
          <div className="space-y-2 rounded-xl border border-border bg-card p-4">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm">
                {synchronizing ? "Synchronizing" : remoteConnecting ? "Connecting" : "Offline"}
                {remote ? ` · ${remote.name}` : ""}
                {synced ? ` · last synced ${formatSyncedAt(synced, new Date())}` : ""}
              </p>
              <Button size="sm" disabled={waiting} onClick={retryRemote}>
                {waiting ? <Spinner className="size-3.5" /> : null}
                {waiting ? "Connecting…" : "Connect"}
              </Button>
            </div>
            {(remoteError ?? (remote ? remote.reason : undefined)) ? (
              <p className="text-ui text-muted-foreground">
                {remoteError ?? (remote ? remote.reason : undefined)}
              </p>
            ) : null}
            {thread?.offlineAt ? (
              <p className="text-ui text-muted-foreground">
                {thread.offlineTurnActive
                  ? "A turn was running when F5 last synced. Remotes that keep agents running finish it while disconnected."
                  : "No turn was running when F5 last synced."}
              </p>
            ) : null}
          </div>
        </div>
      </SidebarInset>
    );
  }
  if (!routeThreadExists) {
    if (threadDetailQuery.isError && !threadDetailQuery.isFetching) {
      return (
        <ThreadDetailErrorView
          title="Thread"
          error={threadDetailQuery.error}
          onRetry={() => void threadDetailQuery.refetch()}
          retrying={threadDetailQuery.isFetching}
        />
      );
    }
    return routeRenderState === "loading" ? <StartupThreadRouteSkeleton /> : null;
  }

  if (
    thread &&
    !thread.detailsLoaded &&
    threadDetailQuery.isError &&
    !threadDetailQuery.isFetching
  ) {
    const detailView = (
      <ThreadDetailErrorView
        title={thread.title}
        error={threadDetailQuery.error}
        onRetry={() => {
          void threadDetailQuery.refetch();
        }}
        retrying={threadDetailQuery.isFetching}
      />
    );
    if (shouldUseRightPanelSheet) {
      return (
        <>
          <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground">
            {detailView}
          </SidebarInset>
          <RightPanelSheet open={rightPanelState.isOpen} onClose={closeRightPanelSheet}>
            {renderRightPanelHost("sheet", true)}
          </RightPanelSheet>
        </>
      );
    }
    return (
      <>
        <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground">
          {detailView}
        </SidebarInset>
        <RightPanelInlineSidebar
          key={threadId}
          threadId={threadId}
          open={rightPanelState.isOpen}
          split={rightPanelSplit}
          onClose={closeActivePanel}
          onOpenDefaultSurface={openDiff}
        >
          {renderRightPanelHost("sidebar", true)}
        </RightPanelInlineSidebar>
      </>
    );
  }

  if (!shouldUseRightPanelSheet) {
    return (
      <>
        <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground">
          <ChatView
            key={threadId}
            threadId={threadId}
            openInShortcutEnabled={!filePreviewVisible}
            liveAgentCount={agentsLiveBadgeCount}
            focusTimelineEntryId={search.timelineEntryId}
            focusTimelineEntryKind={search.timelineEntryKind}
          />
        </SidebarInset>
        <RightPanelInlineSidebar
          key={threadId}
          threadId={threadId}
          open={rightPanelState.isOpen}
          split={rightPanelSplit}
          onClose={closeActivePanel}
          onOpenDefaultSurface={openDiff}
        >
          {renderRightPanelHost("sidebar")}
        </RightPanelInlineSidebar>
      </>
    );
  }

  return (
    <>
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground">
        <ChatView
          key={threadId}
          threadId={threadId}
          openInShortcutEnabled={!filePreviewVisible}
          liveAgentCount={agentsLiveBadgeCount}
          focusTimelineEntryId={search.timelineEntryId}
          focusTimelineEntryKind={search.timelineEntryKind}
        />
      </SidebarInset>
      <RightPanelSheet open={rightPanelState.isOpen} onClose={closeRightPanelSheet}>
        {renderRightPanelHost("sheet")}
      </RightPanelSheet>
    </>
  );
}

export const Route = createFileRoute("/_chat/$threadId")({
  validateSearch: (search) => parseDiffRouteSearch(search),
  search: {
    middlewares: [
      // Message and plan deep links name artifacts from a single thread.
      retainSearchParams<DiffRouteSearch>([
        "diff",
        "diffTurnId",
        "diffFileChangeId",
        "diffFilePath",
        "diffScope",
        "diffBaseRef",
        "fileViewPath",
        "fileLine",
        "fileEndLine",
        "fileColumn",
      ]),
    ],
  },
  component: ChatThreadRouteView,
  errorComponent: RouteErrorView,
});
