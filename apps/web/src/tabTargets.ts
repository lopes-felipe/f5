import {
  CodeReviewWorkflowId,
  InvestigationWorkflowId,
  PlanningWorkflowId,
  ThreadId,
  type ProjectId,
} from "@t3tools/contracts";

import { appPageForPathname, isAppPageId, type AppPageId } from "./appPages";
import {
  resolveSettingsSearch,
  type SettingsCategory,
} from "./components/settings/settingsRouting";

export type TabTargetKey = string;

export type TabTarget =
  | {
      key: TabTargetKey;
      kind: "thread";
      threadId: ThreadId;
    }
  | {
      key: TabTargetKey;
      kind: "settings";
      category: SettingsCategory;
      /** Set when the settings tab is in a project's scope. */
      project?: ProjectId;
    }
  | {
      key: TabTargetKey;
      /** A top-level page from the `APP_PAGES` registry. */
      kind: "page";
      page: AppPageId;
    }
  | {
      key: TabTargetKey;
      kind: "planningWorkflow";
      workflowId: PlanningWorkflowId;
    }
  | {
      key: TabTargetKey;
      kind: "codeReviewWorkflow";
      workflowId: CodeReviewWorkflowId;
    }
  | {
      key: TabTargetKey;
      kind: "investigationWorkflow";
      workflowId: InvestigationWorkflowId;
    };

export interface TabRouteSnapshot {
  pathname: string;
  routeId: string | null;
  params: Record<string, string | undefined>;
  search: unknown;
}

export function threadTabTargetKey(threadId: ThreadId): TabTargetKey {
  return `thread:${threadId}`;
}

export function settingsTabTargetKey(): TabTargetKey {
  return "settings";
}

export function pageTabTargetKey(page: AppPageId): TabTargetKey {
  return `page:${page}`;
}

export function planningWorkflowTabTargetKey(workflowId: PlanningWorkflowId): TabTargetKey {
  return `planningWorkflow:${workflowId}`;
}

export function codeReviewWorkflowTabTargetKey(workflowId: CodeReviewWorkflowId): TabTargetKey {
  return `codeReviewWorkflow:${workflowId}`;
}

export function investigationWorkflowTabTargetKey(
  workflowId: InvestigationWorkflowId,
): TabTargetKey {
  return `investigationWorkflow:${workflowId}`;
}

export function parseTabTargetKey(key: TabTargetKey): TabTarget | null {
  if (key === "settings") {
    return {
      key,
      kind: "settings",
      category: "general",
    };
  }

  if (key.startsWith("page:")) {
    const page = key.slice("page:".length);
    return isAppPageId(page) ? { key, kind: "page", page } : null;
  }

  if (key.startsWith("thread:")) {
    return {
      key,
      kind: "thread",
      threadId: ThreadId.makeUnsafe(key.slice("thread:".length)),
    };
  }

  if (key.startsWith("planningWorkflow:")) {
    return {
      key,
      kind: "planningWorkflow",
      workflowId: PlanningWorkflowId.makeUnsafe(key.slice("planningWorkflow:".length)),
    };
  }

  if (key.startsWith("codeReviewWorkflow:")) {
    return {
      key,
      kind: "codeReviewWorkflow",
      workflowId: CodeReviewWorkflowId.makeUnsafe(key.slice("codeReviewWorkflow:".length)),
    };
  }

  if (key.startsWith("investigationWorkflow:")) {
    return {
      key,
      kind: "investigationWorkflow",
      workflowId: InvestigationWorkflowId.makeUnsafe(key.slice("investigationWorkflow:".length)),
    };
  }

  if (key.startsWith("debugWorkflow:")) {
    const workflowId = InvestigationWorkflowId.makeUnsafe(key.slice("debugWorkflow:".length));
    return {
      key: investigationWorkflowTabTargetKey(workflowId),
      kind: "investigationWorkflow",
      workflowId,
    };
  }

  return null;
}

export function resolveTabTargetFromRoute(route: TabRouteSnapshot | null): TabTarget | null {
  if (!route) {
    return null;
  }

  if (route.pathname === "/settings") {
    const { category, project } = resolveSettingsSearch(route.search);
    return {
      key: settingsTabTargetKey(),
      kind: "settings",
      category,
      ...(project ? { project } : {}),
    };
  }

  const appPage = appPageForPathname(route.pathname);
  if (appPage) {
    return {
      key: pageTabTargetKey(appPage.id),
      kind: "page",
      page: appPage.id,
    };
  }

  if (route.pathname.startsWith("/workflow/")) {
    const workflowId = route.params.workflowId;
    if (!workflowId) {
      return null;
    }
    return {
      key: planningWorkflowTabTargetKey(PlanningWorkflowId.makeUnsafe(workflowId)),
      kind: "planningWorkflow",
      workflowId: PlanningWorkflowId.makeUnsafe(workflowId),
    };
  }

  if (route.pathname.startsWith("/code-review/")) {
    const workflowId = route.params.workflowId;
    if (!workflowId) {
      return null;
    }
    return {
      key: codeReviewWorkflowTabTargetKey(CodeReviewWorkflowId.makeUnsafe(workflowId)),
      kind: "codeReviewWorkflow",
      workflowId: CodeReviewWorkflowId.makeUnsafe(workflowId),
    };
  }

  if (route.pathname.startsWith("/investigation/")) {
    const workflowId = route.params.workflowId;
    if (!workflowId) {
      return null;
    }
    return {
      key: investigationWorkflowTabTargetKey(InvestigationWorkflowId.makeUnsafe(workflowId)),
      kind: "investigationWorkflow",
      workflowId: InvestigationWorkflowId.makeUnsafe(workflowId),
    };
  }

  if (route.pathname.startsWith("/debug/")) {
    const workflowId = route.params.workflowId;
    if (!workflowId) {
      return null;
    }
    return {
      key: investigationWorkflowTabTargetKey(InvestigationWorkflowId.makeUnsafe(workflowId)),
      kind: "investigationWorkflow",
      workflowId: InvestigationWorkflowId.makeUnsafe(workflowId),
    };
  }

  if (route.routeId === "/_chat/$threadId" || route.pathname !== "/") {
    const threadId = route.params.threadId;
    if (!threadId || route.pathname !== `/${threadId}`) {
      return null;
    }
    return {
      key: threadTabTargetKey(ThreadId.makeUnsafe(threadId)),
      kind: "thread",
      threadId: ThreadId.makeUnsafe(threadId),
    };
  }

  return null;
}
