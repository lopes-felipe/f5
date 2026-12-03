import { isDocumentWorkflow } from "@t3tools/shared/documentWorkflow";
import {
  DEFAULT_NEW_THREAD_TITLE,
  ThreadId,
  type ProjectId,
  type ResolvedKeybindingRule,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useQuery } from "@tanstack/react-query";
import { type NavigateOptions, useRouter, useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  availableAppPages,
  getAppPage,
  restorableAppPageSearch,
  type AppPageId,
} from "../appPages";
import { useComposerDraftStore } from "../composerDraftStore";
import { useUpstreamNav } from "../hooks/useSurfaceCounts";
import { resolveShortcutBinding, type ShortcutEventLike } from "../keybindings";
import { isDraftThreadId } from "../lib/draftThreads";
import { serverConfigQueryOptions } from "../lib/serverReactQuery";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isArchivedThread } from "../lib/threadOrdering";
import { useStore } from "../store";
import {
  codeReviewWorkflowTabTargetKey,
  investigationWorkflowTabTargetKey,
  parseTabTargetKey,
  pageTabTargetKey,
  planningWorkflowTabTargetKey,
  resolveTabTargetFromRoute,
  settingsTabTargetKey,
  threadTabTargetKey,
  type TabRouteSnapshot,
  type TabTarget,
  type TabTargetKey,
} from "../tabTargets";
import {
  advanceCycle,
  beginCycle,
  EMPTY_THREAD_RECENCY_STATE,
  endCycle,
  getCycleTargetKey,
  pruneRecentTabTargets,
  recordTabTargetVisit,
  type ThreadRecencyHeldModifiers,
  type ThreadRecencyState,
} from "../threadRecency";
import { selectThreadTerminalState, useTerminalStateStore } from "../terminalStateStore";
import { isWsInteractionBlocked, useWsConnectionState } from "../wsConnectionState";
import { SETTINGS_CATEGORY_LABELS, type SettingsCategory } from "./settings/settingsRouting";
import { useThreadSummaries } from "../threadSelectors";
import { pillForStatus } from "../threadStatus";
import ThreadCyclePicker from "./ThreadCyclePicker";

const EMPTY_KEYBINDINGS: ResolvedKeybindingsConfig = [];

function areRequiredHeldModifiersPressed(
  heldModifiers: ThreadRecencyHeldModifiers,
  event: Pick<ShortcutEventLike, "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): boolean {
  return (
    (!heldModifiers.ctrlKey || event.ctrlKey) &&
    (!heldModifiers.metaKey || event.metaKey) &&
    (!heldModifiers.altKey || event.altKey) &&
    (!heldModifiers.shiftKey || event.shiftKey)
  );
}

function currentTerminalOpen(threadId: ThreadId | null): boolean {
  if (!threadId) return false;
  return selectThreadTerminalState(
    useTerminalStateStore.getState().terminalStateByThreadId,
    threadId,
  ).terminalOpen;
}

function resolveCycleDirection(binding: ResolvedKeybindingRule | null): "next" | "previous" | null {
  if (binding?.command === "thread.switchRecentNext") {
    return "next";
  }
  if (binding?.command === "thread.switchRecentPrevious") {
    return "previous";
  }
  return null;
}

function fallbackTitleForTarget(target: TabTarget | null): string {
  if (!target) {
    return "Unknown tab";
  }

  switch (target.kind) {
    case "thread":
      return target.threadId;
    case "settings":
      return "Settings";
    case "page":
      return getAppPage(target.page).title;
    case "planningWorkflow":
      return "Feature workflow";
    case "codeReviewWorkflow":
      return "Code review workflow";
    case "investigationWorkflow":
      return "Investigation workflow";
  }
}

const HOME_TAB_TARGET_KEY = pageTabTargetKey("home");

function readHistoryIndex(state: unknown): number | null {
  const index = (state as { __TSR_index?: unknown } | null | undefined)?.__TSR_index;
  return typeof index === "number" ? index : null;
}

/**
 * Where Ctrl+Tab takes a page. The restored search is validated again by the page's route,
 * like any search from the URL; the cast only bridges the registry's path union.
 */
function appPageNavigateOptions(
  page: AppPageId,
  search: Record<string, unknown> | undefined,
): NavigateOptions {
  return {
    to: getAppPage(page).path,
    search: (search ?? {}) as NonNullable<NavigateOptions["search"]>,
  };
}

export default function ThreadRecencyController() {
  const router = useRouter();
  const routeSnapshot = useRouterState({
    select: (state) => {
      const lastMatch = state.matches.at(-1);
      return {
        pathname: state.location.pathname,
        routeId: lastMatch?.routeId ?? null,
        params: lastMatch ? { ...lastMatch.params } : {},
        search: state.location.search,
      } satisfies TabRouteSnapshot;
    },
  });
  const currentRouteTarget = useMemo(
    () => resolveTabTargetFromRoute(routeSnapshot),
    [routeSnapshot],
  );
  const currentRouteTargetKind = currentRouteTarget?.kind ?? null;
  const currentRouteSettingsCategory =
    currentRouteTarget?.kind === "settings" ? currentRouteTarget.category : null;
  const currentRouteSettingsProject =
    currentRouteTarget?.kind === "settings" ? (currentRouteTarget.project ?? null) : null;
  const currentTargetKey = currentRouteTarget?.key ?? null;
  const currentRouteThreadId =
    currentRouteTarget?.kind === "thread" ? currentRouteTarget.threadId : null;
  const currentRoutePage = currentRouteTarget?.kind === "page" ? currentRouteTarget.page : null;
  const currentRouteSearch = routeSnapshot.search;
  const { visible: upstreamVisible } = useUpstreamNav();
  const projects = useStore((store) => store.projects);
  const threads = useThreadSummaries();
  const planningWorkflows = useStore((store) => store.planningWorkflows);
  const codeReviewWorkflows = useStore((store) => store.codeReviewWorkflows);
  const investigationWorkflows = useStore((store) => store.investigationWorkflows);
  const draftThreadsByThreadId = useComposerDraftStore((store) => store.draftThreadsByThreadId);
  const { data: keybindings = EMPTY_KEYBINDINGS } = useQuery({
    ...serverConfigQueryOptions(),
    select: (config) => config.keybindings,
  });
  const [recencyState, setRecencyState] = useState<ThreadRecencyState>(EMPTY_THREAD_RECENCY_STATE);
  const [lastVisitedSettingsCategory, setLastVisitedSettingsCategory] =
    useState<SettingsCategory>("general");
  const wsConnectionState = useWsConnectionState();
  const wsInteractionBlocked = isWsInteractionBlocked(wsConnectionState.phase);

  const eligibleTargetKeys = useMemo(() => {
    const threadTargetKeys = threads
      .filter((thread) => !isArchivedThread(thread))
      .map((thread) => threadTabTargetKey(thread.id));
    const draftTargetKeys = Object.keys(draftThreadsByThreadId).map((threadId) =>
      threadTabTargetKey(ThreadId.makeUnsafe(threadId)),
    );
    const workflowTargetKeys = planningWorkflows.map((workflow) =>
      planningWorkflowTabTargetKey(workflow.id),
    );
    const codeReviewTargetKeys = codeReviewWorkflows.map((workflow) =>
      codeReviewWorkflowTabTargetKey(workflow.id),
    );
    const debugTargetKeys = investigationWorkflows.map((workflow) =>
      investigationWorkflowTabTargetKey(workflow.id),
    );

    const pageTargetKeys = availableAppPages({ upstreamVisible }).map((appPage) =>
      pageTabTargetKey(appPage.id),
    );

    return [
      ...threadTargetKeys,
      ...draftTargetKeys,
      settingsTabTargetKey(),
      ...pageTargetKeys,
      ...workflowTargetKeys,
      ...codeReviewTargetKeys,
      ...debugTargetKeys,
    ];
  }, [
    codeReviewWorkflows,
    investigationWorkflows,
    draftThreadsByThreadId,
    planningWorkflows,
    threads,
    upstreamVisible,
  ]);

  const eligibleTargetKeySet = useMemo(() => new Set(eligibleTargetKeys), [eligibleTargetKeys]);
  const recencyStateRef = useRef(recencyState);
  const keybindingsRef = useRef(keybindings);
  const eligibleTargetKeysRef = useRef(eligibleTargetKeys);
  const eligibleTargetKeySetRef = useRef(eligibleTargetKeySet);
  const currentTargetKeyRef = useRef<TabTargetKey | null>(currentTargetKey);
  const currentRouteThreadIdRef = useRef<ThreadId | null>(currentRouteThreadId);
  const previousTargetKeyRef = useRef<TabTargetKey | null>(null);
  const lastVisitedSettingsCategoryRef = useRef(lastVisitedSettingsCategory);
  // Restored with the category so returning to settings keeps the project scope.
  const lastVisitedSettingsProjectRef = useRef<ProjectId | null>(null);
  // Each page's last search, so returning to it keeps its filters, range or tab.
  const lastPageSearchRef = useRef(new Map<AppPageId, Record<string, unknown>>());
  // The history index of the last recorded location, to spot a replace navigation.
  const previousHistoryIndexRef = useRef<number | null>(null);
  const cancelledRef = useRef(false);

  useEffect(() => {
    recencyStateRef.current = recencyState;
  }, [recencyState]);

  useEffect(() => {
    keybindingsRef.current = keybindings;
  }, [keybindings]);

  useEffect(() => {
    lastVisitedSettingsCategoryRef.current = lastVisitedSettingsCategory;
  }, [lastVisitedSettingsCategory]);

  useEffect(() => {
    if (!currentRoutePage) return;
    const restorable = restorableAppPageSearch(currentRoutePage, currentRouteSearch);
    // A search made only of transient keys (a PR opened by URL) keeps the queue filters
    // it was opened from.
    const onlyTransient =
      Object.keys(restorable).length === 0 &&
      typeof currentRouteSearch === "object" &&
      currentRouteSearch !== null &&
      Object.keys(currentRouteSearch).length > 0;
    if (onlyTransient && lastPageSearchRef.current.has(currentRoutePage)) return;
    lastPageSearchRef.current.set(currentRoutePage, restorable);
  }, [currentRoutePage, currentRouteSearch]);

  /** Navigates to a target, or with `preload` only loads its page so the switch lands fast. */
  const navigateToTarget = useCallback(
    (targetKey: TabTargetKey, preload = false) => {
      const target = parseTabTargetKey(targetKey);
      if (!target) {
        return;
      }
      // Only top-level pages are preloaded: other targets were visited this session, so
      // their route code is already loaded.
      if (preload && target.kind !== "page") return;
      const navigate = (options: NavigateOptions) => {
        if (preload) {
          // A failed preload only means the switch loads the page when it lands.
          void router.preloadRoute(options).catch(() => undefined);
        } else void router.navigate(options);
      };

      switch (target.kind) {
        case "thread":
          navigate({
            to: "/$threadId",
            params: { threadId: target.threadId },
          });
          return;
        case "settings":
          navigate({
            to: "/settings",
            search: {
              category: lastVisitedSettingsCategoryRef.current,
              ...(lastVisitedSettingsProjectRef.current
                ? { project: lastVisitedSettingsProjectRef.current }
                : {}),
            },
          });
          return;
        case "page":
          navigate(appPageNavigateOptions(target.page, lastPageSearchRef.current.get(target.page)));
          return;
        case "planningWorkflow":
          navigate({
            to: "/workflow/$workflowId",
            params: { workflowId: target.workflowId },
          });
          return;
        case "codeReviewWorkflow":
          navigate({
            to: "/code-review/$workflowId",
            params: { workflowId: target.workflowId },
          });
          return;
        case "investigationWorkflow":
          navigate({
            to: "/investigation/$workflowId",
            params: { workflowId: target.workflowId },
          });
      }
    },
    [router],
  );

  const commitCycleEnd = useCallback(
    (targetKey: TabTargetKey | null) => {
      const nextState = endCycle(recencyStateRef.current, targetKey);
      recencyStateRef.current = nextState.state;
      setRecencyState(nextState.state);

      const validTargetKey =
        targetKey && eligibleTargetKeySetRef.current.has(targetKey) ? targetKey : null;

      if (!validTargetKey || validTargetKey === currentTargetKeyRef.current) {
        return;
      }

      navigateToTarget(validTargetKey);
    },
    [navigateToTarget],
  );

  useEffect(() => {
    eligibleTargetKeysRef.current = eligibleTargetKeys;
    eligibleTargetKeySetRef.current = eligibleTargetKeySet;

    const activeTargetKey =
      getCycleTargetKey(recencyStateRef.current) ?? currentTargetKeyRef.current;
    const nextState = pruneRecentTabTargets(
      recencyStateRef.current,
      eligibleTargetKeys,
      activeTargetKey,
    );
    // A page that becomes available while open (Upstream once projects load) is recorded
    // now: the visit effect skipped it while it was ineligible.
    const currentKey = currentTargetKeyRef.current;
    const recordedState =
      currentKey &&
      parseTabTargetKey(currentKey)?.kind === "page" &&
      eligibleTargetKeySet.has(currentKey) &&
      !nextState.activeCycle &&
      !nextState.recentTargetKeys.includes(currentKey)
        ? recordTabTargetVisit(nextState, currentKey)
        : nextState;
    if (recordedState !== recencyStateRef.current) {
      recencyStateRef.current = recordedState;
      setRecencyState(recordedState);
    }
  }, [eligibleTargetKeySet, eligibleTargetKeys]);

  useEffect(() => {
    currentTargetKeyRef.current = currentTargetKey;
    currentRouteThreadIdRef.current = currentRouteThreadId;

    if (currentRouteTargetKind === "settings" && currentRouteSettingsCategory) {
      lastVisitedSettingsCategoryRef.current = currentRouteSettingsCategory;
      lastVisitedSettingsProjectRef.current = currentRouteSettingsProject;
      setLastVisitedSettingsCategory((current) =>
        current === currentRouteSettingsCategory ? current : currentRouteSettingsCategory,
      );
    }

    const previousTargetKey = previousTargetKeyRef.current;
    const activeCycle = recencyStateRef.current.activeCycle;

    if (activeCycle) {
      const finalTargetKey = currentTargetKey ?? previousTargetKey;
      const nextState = endCycle(recencyStateRef.current, finalTargetKey).state;
      recencyStateRef.current = nextState;
      setRecencyState(nextState);
    }

    // Home replaced in place (the startup redirect to the bootstrap thread) was never
    // really visited, so it leaves the switcher.
    const historyIndex = readHistoryIndex(router.history.location.state);
    if (
      previousTargetKey === HOME_TAB_TARGET_KEY &&
      currentTargetKey !== HOME_TAB_TARGET_KEY &&
      historyIndex !== null &&
      historyIndex === previousHistoryIndexRef.current &&
      !recencyStateRef.current.activeCycle
    ) {
      const nextState = {
        ...recencyStateRef.current,
        recentTargetKeys: recencyStateRef.current.recentTargetKeys.filter(
          (targetKey) => targetKey !== HOME_TAB_TARGET_KEY,
        ),
      };
      recencyStateRef.current = nextState;
      setRecencyState(nextState);
    }
    previousHistoryIndexRef.current = historyIndex;

    if (currentTargetKey && eligibleTargetKeySetRef.current.has(currentTargetKey)) {
      const nextState = recordTabTargetVisit(recencyStateRef.current, currentTargetKey);
      if (nextState !== recencyStateRef.current) {
        recencyStateRef.current = nextState;
        setRecencyState(nextState);
      }
    }

    previousTargetKeyRef.current = currentTargetKey;
  }, [
    currentRouteSettingsCategory,
    currentRouteSettingsProject,
    currentRouteThreadId,
    currentRouteTargetKind,
    currentTargetKey,
    router,
  ]);

  useEffect(() => {
    const resolveBinding = (event: KeyboardEvent) =>
      resolveShortcutBinding(event, keybindingsRef.current, {
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen: currentTerminalOpen(currentRouteThreadIdRef.current),
        },
      });

    const consumeEvent = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (wsInteractionBlocked) return;

      const activeCycle = recencyStateRef.current.activeCycle;
      if (activeCycle) {
        if (event.key === "Escape") {
          consumeEvent(event);
          cancelledRef.current = true;
          commitCycleEnd(null);
          return;
        }

        const binding = resolveBinding(event);
        const direction = resolveCycleDirection(binding);
        if (!direction) {
          consumeEvent(event);
          return;
        }

        consumeEvent(event);

        const prunedState = pruneRecentTabTargets(
          recencyStateRef.current,
          eligibleTargetKeysRef.current,
          getCycleTargetKey(recencyStateRef.current) ?? currentTargetKeyRef.current,
        );
        if (prunedState !== recencyStateRef.current) {
          recencyStateRef.current = prunedState;
          setRecencyState(prunedState);
        }
        if (!recencyStateRef.current.activeCycle) {
          return;
        }

        const transition = advanceCycle(recencyStateRef.current, direction);
        if (!transition.targetKey) {
          return;
        }

        recencyStateRef.current = transition.state;
        setRecencyState(transition.state);
        return;
      }

      const binding = resolveBinding(event);
      const direction = resolveCycleDirection(binding);
      if (!binding || !direction) {
        return;
      }

      const prunedState = pruneRecentTabTargets(
        recencyStateRef.current,
        eligibleTargetKeysRef.current,
        currentTargetKeyRef.current,
      );
      if (prunedState !== recencyStateRef.current) {
        recencyStateRef.current = prunedState;
        setRecencyState(prunedState);
      }

      const transition = beginCycle(recencyStateRef.current, {
        direction,
        activeTargetKey: currentTargetKeyRef.current,
        eligibleTargetKeys: eligibleTargetKeysRef.current,
        shortcut: binding.shortcut,
      });
      if (!transition.targetKey) {
        return;
      }

      consumeEvent(event);
      recencyStateRef.current = transition.state;
      setRecencyState(transition.state);
      cancelledRef.current = false;

      if (!transition.state.activeCycle) {
        navigateToTarget(transition.targetKey);
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      const activeCycle = recencyStateRef.current.activeCycle;
      if (!activeCycle) return;
      if (cancelledRef.current) {
        if (!areRequiredHeldModifiersPressed(activeCycle.heldModifiers, event)) {
          cancelledRef.current = false;
        }
        return;
      }
      if (areRequiredHeldModifiersPressed(activeCycle.heldModifiers, event)) return;
      commitCycleEnd(getCycleTargetKey(recencyStateRef.current));
    };

    const onBlur = () => {
      if (!recencyStateRef.current.activeCycle) return;
      commitCycleEnd(getCycleTargetKey(recencyStateRef.current));
    };

    const onVisibilityChange = () => {
      if (!recencyStateRef.current.activeCycle) return;
      if (!document.hidden) return;
      commitCycleEnd(getCycleTargetKey(recencyStateRef.current));
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [commitCycleEnd, navigateToTarget, wsInteractionBlocked]);

  const handlePickerSelect = useCallback(
    (targetKey: TabTargetKey) => {
      if (!recencyStateRef.current.activeCycle) return;
      commitCycleEnd(targetKey);
    },
    [commitCycleEnd],
  );

  const handlePickerDismiss = useCallback(() => {
    if (!recencyStateRef.current.activeCycle) return;
    commitCycleEnd(getCycleTargetKey(recencyStateRef.current));
  }, [commitCycleEnd]);

  // Load the highlighted page while the modifier is still held.
  const highlightedTargetKey = recencyState.activeCycle ? getCycleTargetKey(recencyState) : null;
  useEffect(() => {
    if (highlightedTargetKey && highlightedTargetKey !== currentTargetKeyRef.current) {
      navigateToTarget(highlightedTargetKey, true);
    }
  }, [highlightedTargetKey, navigateToTarget]);

  const pickerItems = useMemo(() => {
    if (!recencyState.activeCycle) return [];

    const threadMap = new Map(threads.map((thread) => [thread.id, thread] as const));
    const projectMap = new Map(projects.map((project) => [project.id, project] as const));
    const planningWorkflowMap = new Map(
      planningWorkflows.map((workflow) => [workflow.id, workflow] as const),
    );
    const codeReviewWorkflowMap = new Map(
      codeReviewWorkflows.map((workflow) => [workflow.id, workflow] as const),
    );
    const investigationWorkflowMap = new Map(
      investigationWorkflows.map((workflow) => [workflow.id, workflow] as const),
    );
    const showProject = projects.length > 1;

    return recencyState.activeCycle.order.map((targetKey) => {
      const target = parseTabTargetKey(targetKey);
      const isStale = !eligibleTargetKeySet.has(targetKey);

      if (target?.kind === "thread") {
        const thread = threadMap.get(target.threadId);
        const draftThread = draftThreadsByThreadId[target.threadId];
        const isDraft = isDraftThreadId(target.threadId, draftThreadsByThreadId);
        const projectId = thread?.projectId ?? draftThread?.projectId ?? null;

        return {
          id: targetKey,
          title: thread?.title ?? (isDraft ? DEFAULT_NEW_THREAD_TITLE : target.threadId),
          subtitle: showProject && projectId ? (projectMap.get(projectId)?.name ?? null) : null,
          badgeLabel: null,
          threadStatusPill: thread ? pillForStatus(thread.status) : null,
          isDraft,
          isStale,
        };
      }

      if (target?.kind === "settings") {
        return {
          id: targetKey,
          title: "Settings",
          subtitle: SETTINGS_CATEGORY_LABELS[lastVisitedSettingsCategory],
          badgeLabel: "Settings",
          threadStatusPill: null,
          isDraft: false,
          isStale,
        };
      }

      if (target?.kind === "page") {
        const appPage = getAppPage(target.page);
        return {
          id: targetKey,
          title: appPage.title,
          subtitle: appPage.subtitle ?? null,
          badgeLabel: appPage.badge,
          threadStatusPill: null,
          isDraft: false,
          isStale,
        };
      }

      if (target?.kind === "planningWorkflow") {
        const workflow = planningWorkflowMap.get(target.workflowId);
        const projectName =
          showProject && workflow ? (projectMap.get(workflow.projectId)?.name ?? null) : null;

        return {
          id: targetKey,
          title: workflow?.title ?? fallbackTitleForTarget(target),
          subtitle: projectName,
          badgeLabel: workflow && isDocumentWorkflow(workflow) ? "Document" : "Feature",
          threadStatusPill: null,
          isDraft: false,
          isStale,
        };
      }

      if (target?.kind === "codeReviewWorkflow") {
        const workflow = codeReviewWorkflowMap.get(target.workflowId);
        const projectName =
          showProject && workflow ? (projectMap.get(workflow.projectId)?.name ?? null) : null;

        return {
          id: targetKey,
          title: workflow?.title ?? fallbackTitleForTarget(target),
          subtitle: projectName,
          badgeLabel: "Review",
          threadStatusPill: null,
          isDraft: false,
          isStale,
        };
      }

      if (target?.kind === "investigationWorkflow") {
        const workflow = investigationWorkflowMap.get(target.workflowId);
        const projectName =
          showProject && workflow ? (projectMap.get(workflow.projectId)?.name ?? null) : null;

        return {
          id: targetKey,
          title: workflow?.title ?? fallbackTitleForTarget(target),
          subtitle: projectName,
          badgeLabel: "Investigation",
          threadStatusPill: null,
          isDraft: false,
          isStale,
        };
      }

      return {
        id: targetKey,
        title: fallbackTitleForTarget(target),
        subtitle: null,
        badgeLabel: null,
        threadStatusPill: null,
        isDraft: false,
        isStale,
      };
    });
  }, [
    codeReviewWorkflows,
    investigationWorkflows,
    draftThreadsByThreadId,
    eligibleTargetKeySet,
    lastVisitedSettingsCategory,
    planningWorkflows,
    projects,
    recencyState.activeCycle,
    threads,
  ]);

  const activeCycle = recencyState.activeCycle;
  if (!activeCycle) {
    return null;
  }

  return (
    <ThreadCyclePicker
      items={pickerItems}
      currentIndex={activeCycle.index}
      currentItemId={currentTargetKey}
      onSelect={handlePickerSelect}
      onDismiss={handlePickerDismiss}
    />
  );
}
