import { describe, expect, it } from "vitest";

import { APP_PAGES, availableAppPages } from "./appPages";
import { parseTabTargetKey, resolveTabTargetFromRoute, type TabRouteSnapshot } from "./tabTargets";

function route(pathname: string): TabRouteSnapshot {
  return { pathname, routeId: null, params: {}, search: {} };
}

describe("tabTargets", () => {
  it("resolves every registered app page to a page target keyed by its id", () => {
    for (const appPage of APP_PAGES) {
      const target = resolveTabTargetFromRoute(route(appPage.path));
      expect(target).toEqual({ key: `page:${appPage.id}`, kind: "page", page: appPage.id });
      expect(parseTabTargetKey(`page:${appPage.id}`)).toEqual(target);
    }
  });

  it("never resolves /bots, /new or an unknown page key", () => {
    expect(resolveTabTargetFromRoute(route("/bots"))).toBeNull();
    expect(resolveTabTargetFromRoute(route("/new"))).toBeNull();
    expect(parseTabTargetKey("page:bots")).toBeNull();
    expect(parseTabTargetKey("pullRequests")).toBeNull();
  });

  it("offers Upstream only while the sidebar shows it", () => {
    const ids = (upstreamVisible: boolean) =>
      availableAppPages({ upstreamVisible }).map((appPage) => appPage.id);
    expect(ids(false)).not.toContain("upstream");
    expect(ids(true)).toContain("upstream");
    expect(ids(false)).toEqual(["home", "pullRequests", "usage", "scheduled", "worktrees"]);
  });

  it("resolves investigation workflow routes and legacy debug aliases to investigation targets", () => {
    expect(
      resolveTabTargetFromRoute({
        pathname: "/investigation/workflow-1",
        routeId: "/_chat/investigation/$workflowId",
        params: { workflowId: "workflow-1" },
        search: {},
      }),
    ).toMatchObject({
      key: "investigationWorkflow:workflow-1",
      kind: "investigationWorkflow",
      workflowId: "workflow-1",
    });

    expect(
      resolveTabTargetFromRoute({
        pathname: "/debug/workflow-1",
        routeId: "/_chat/debug/$workflowId",
        params: { workflowId: "workflow-1" },
        search: {},
      }),
    ).toMatchObject({
      key: "investigationWorkflow:workflow-1",
      kind: "investigationWorkflow",
      workflowId: "workflow-1",
    });

    expect(parseTabTargetKey("debugWorkflow:workflow-1")).toMatchObject({
      key: "investigationWorkflow:workflow-1",
      kind: "investigationWorkflow",
      workflowId: "workflow-1",
    });
  });
});
