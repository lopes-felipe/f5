import { useScheduledInvalidation } from "../hooks/useScheduledInvalidation";
import { ScheduledNotificationController } from "../components/scheduled/ScheduledNotificationController";
import { WorktreeRemovalDialogHost } from "../components/WorktreeRemovalDialogHost";
import { BrowserOpenRequestCard } from "../components/BrowserOpenRequestCard";
import { ComputerAccessInbox } from "../components/ComputerAccessCard";
import { useIdlePreloadAppRoutes } from "../hooks/usePreloadRouteOnIntent";
import { useServerUpdateOutcome } from "../hooks/useServerUpdateOutcome";
import { useSnapShotRouting } from "../hooks/useSnapShotRouting";
import { useDesktopLinkRouting } from "../hooks/useDesktopLinkRouting";
import { QuitHoldOverlay } from "../components/QuitHoldOverlay";
import { ProjectCloneController } from "../components/ProjectCloneController";
import { RemoteEnvironmentDialogHost } from "../components/RemoteEnvironmentDialogHost";
import { ProjectCreateNewController } from "../components/ProjectCreateNewController";
import { DesktopPromptLinkController } from "../components/promptLinks/DesktopPromptLinkController";
import { NotificationActivationRouter } from "../notificationCenter/NotificationActivationRouter";
import { NotificationCenterHost } from "../notificationCenter/NotificationCenterHost";
import { ThreadNavigationController } from "../components/ThreadNavigationController";
import { HistorySwipeNavigation } from "../components/HistorySwipeNavigation";
import { isElectron } from "../env";
import { WorkspaceFocusController } from "../components/WorkspaceFocusController";
import { Outlet, createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useLayoutEffect, useState, type CSSProperties } from "react";

import { CommandPalette } from "../components/CommandPalette";
import ThreadStatusNotificationController from "../components/ThreadStatusNotificationController";
import { useQuery } from "@tanstack/react-query";
import { useCoordinatorAttention, useCoordinatorChildren } from "../threadSelectors";
import { useServerCapability } from "../protocolState";
import { readNativeApi } from "../nativeApi";
import { useWsConnectionState } from "../wsConnectionState";
import PrAttentionNotificationController from "../components/prHub/PrAttentionNotificationController";
import UpstreamNotificationController from "../components/upstream/UpstreamNotificationController";
import { PreviewBrowserHost } from "../components/PreviewBrowserHost";
import { ComputerUseBanner } from "../components/ComputerUseBanner";
import { FloatingChromeStatusChip } from "../components/chat/ChromeStatusChip";
import ModelRecencyController from "../components/ModelRecencyController";
import ThreadRecencyController from "../components/ThreadRecencyController";
import { NextTurnQueueController } from "../components/NextTurnQueueController";
import { LegacyPinnedThreadsMigrationController } from "../components/LegacyPinnedThreadsMigrationController";
import { SnoozedThreadWakeController } from "../components/SnoozedThreadWakeController";
import ThreadSidebar from "../components/Sidebar";
import { useWorkflowCreateDialogStore } from "../workflowCreateDialogStore";
import { Sidebar, SidebarProvider, SidebarRail } from "~/components/ui/sidebar";
import { isMacPlatform } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";

const SIDEBAR_WORKSPACE_AREA = workspaceAreaProps("sidebar", 0, "Threads");
import { resolveSettingsNavigationSearch } from "~/components/settings/settingsRouting";
import {
  canAcceptThreadSidebarWidth,
  readInitialThreadSidebarWidth,
  resolveAcceptedThreadSidebarWidth,
  THREAD_SIDEBAR_MAX_WIDTH_PX,
  THREAD_SIDEBAR_MIN_WIDTH_PX,
  threadSidebarMobileBreakpoint,
  THREAD_SIDEBAR_DEFAULT_WIDTH_PX,
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
} from "../threadSidebarWidth";

/** App-wide "New workflow" dialog, opened through `workflowCreateDialogStore`. */
const WorkflowCreateDialog = lazy(() =>
  import("../components/workflow/WorkflowCreateDialog").then((module) => ({
    default: module.WorkflowCreateDialog,
  })),
);

function WorkflowCreateDialogHost() {
  const projectId = useWorkflowCreateDialogStore((state) => state.projectId);
  const close = useWorkflowCreateDialogStore((state) => state.close);
  const notifyCreated = useWorkflowCreateDialogStore((state) => state.notifyCreated);
  const setProject = useWorkflowCreateDialogStore((state) => state.setProject);
  if (!projectId) return null;
  return (
    <Suspense fallback={null}>
      <WorkflowCreateDialog
        open
        projectId={projectId}
        onOpenChange={(open) => {
          if (!open) close();
        }}
        onWorkflowCreated={notifyCreated}
        onProjectChange={setProject}
      />
    </Suspense>
  );
}

// Subscribe once for the sidebar, Home, notification inbox and desktop badge.
function useSyncCoordinatorAttention() {
  const supported = useServerCapability("thread-orchestrator-attention");
  const sidebar = useServerCapability("thread-orchestrator-sidebar");
  const connected = useWsConnectionState().synchronized;
  const api = supported && connected ? readNativeApi()?.threadOrchestrator : undefined;
  const { data, refetch } = useQuery({
    queryKey: ["coordinator-attention", sidebar],
    queryFn: async () =>
      sidebar ? api!.sidebar() : { attention: await api!.attention(), children: [] },
    enabled: !!api,
  });
  useEffect(
    () =>
      api?.onChanged(() => {
        void refetch();
      }),
    [api, refetch],
  );
  useEffect(() => {
    if (api && data) {
      useCoordinatorAttention.setState(new Set(data.attention), true);
      useCoordinatorChildren.setState(data.children, true);
    }
  }, [api, data]);
  useEffect(
    () => () => {
      useCoordinatorAttention.setState(new Set(), true);
      useCoordinatorChildren.setState([], true);
    },
    [api],
  );
}

function ChatRouteLayout() {
  useSyncCoordinatorAttention();
  useScheduledInvalidation();
  useDesktopLinkRouting();
  useSnapShotRouting();
  useServerUpdateOutcome();
  useIdlePreloadAppRoutes();
  // The location is read when the menu action fires, so navigation does not re-render the layout.
  const router = useRouter();
  const navigate = useNavigate();
  const [initialThreadSidebarWidth, setInitialThreadSidebarWidth] = useState(() =>
    readInitialThreadSidebarWidth(),
  );
  useLayoutEffect(() => {
    const wrapper = document.querySelector<HTMLElement>("[data-thread-sidebar-layout='true']");
    if (!wrapper) {
      return;
    }

    const acceptedWidth = resolveAcceptedThreadSidebarWidth({
      preferredWidth: initialThreadSidebarWidth,
      wrapper,
    });
    if (acceptedWidth === initialThreadSidebarWidth) {
      return;
    }

    setInitialThreadSidebarWidth(acceptedWidth);
    try {
      window.localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, String(acceptedWidth));
    } catch {
      // Ignore storage failures to avoid blocking the initial render path.
    }
  }, [initialThreadSidebarWidth]);

  useEffect(() => {
    const onMenuAction = window.desktopBridge?.onMenuAction;
    if (typeof onMenuAction !== "function") {
      return;
    }

    const unsubscribe = onMenuAction((action) => {
      if (action !== "open-settings") return;
      void navigate({
        to: "/settings",
        search: resolveSettingsNavigationSearch(router.state.location),
      });
    });

    return () => {
      unsubscribe?.();
    };
  }, [navigate, router]);

  return (
    <SidebarProvider
      defaultOpen
      mobileBreakpoint={threadSidebarMobileBreakpoint(initialThreadSidebarWidth)}
      keyboardShortcut
      className="bg-sidebar"
      data-thread-sidebar-layout="true"
      style={{ "--sidebar-width": `${initialThreadSidebarWidth}px` } as CSSProperties}
    >
      <CommandPalette>
        <Sidebar
          side="left"
          variant="inset"
          collapsible="offcanvas"
          className="p-0 text-foreground"
          {...SIDEBAR_WORKSPACE_AREA}
          role="navigation"
          resizable={{
            defaultWidth: THREAD_SIDEBAR_DEFAULT_WIDTH_PX,
            storageKey: THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
            minWidth: THREAD_SIDEBAR_MIN_WIDTH_PX,
            maxWidth: THREAD_SIDEBAR_MAX_WIDTH_PX,
            shouldAcceptWidth: canAcceptThreadSidebarWidth,
            onResize: setInitialThreadSidebarWidth,
          }}
        >
          <ThreadSidebar />
          <SidebarRail />
        </Sidebar>
        <ThreadRecencyController />
        <ThreadNavigationController />
        {isElectron && isMacPlatform(navigator.platform) ? <HistorySwipeNavigation /> : null}
        <WorkspaceFocusController />
        <ProjectCloneController />
        <RemoteEnvironmentDialogHost />
        <ProjectCreateNewController />
        <DesktopPromptLinkController />
        <NotificationActivationRouter />
        <NotificationCenterHost />
        <ModelRecencyController />
        <ScheduledNotificationController />
        <ThreadStatusNotificationController />
        <QuitHoldOverlay />
        <NextTurnQueueController />
        <LegacyPinnedThreadsMigrationController />
        <SnoozedThreadWakeController />
        <PrAttentionNotificationController />
        <UpstreamNotificationController />
        <PreviewBrowserHost>
          <Outlet />
        </PreviewBrowserHost>
        <ComputerAccessInbox />
        {/*
          One top-center stack so the pills never overlap. The consent pill comes first so it
          never moves under the cursor when the computer-use banner appears, wraps or goes away.
          The empty strip stays a window drag area; each pill opts out of dragging itself.
        */}
        <div className="pointer-events-none fixed inset-x-2 top-2 z-[60] flex flex-col items-center gap-1.5">
          <BrowserOpenRequestCard />
          <ComputerUseBanner />
          {/* Agent Chrome lives in the chat header; elsewhere it floats here. */}
          <FloatingChromeStatusChip />
        </div>
        <WorkflowCreateDialogHost />
        <WorktreeRemovalDialogHost />
      </CommandPalette>
    </SidebarProvider>
  );
}

export const Route = createFileRoute("/_chat")({
  component: ChatRouteLayout,
});
