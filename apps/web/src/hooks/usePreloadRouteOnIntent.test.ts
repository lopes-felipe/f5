import { describe, expect, it, vi } from "vitest";

import type { AppRouter } from "../router";
import { idlePreloadPaths, PRELOADABLE_PATHS, preloadAppRoute } from "./usePreloadRouteOnIntent";

describe("idlePreloadPaths", () => {
  it("skips the open page and a hidden Upstream", () => {
    expect(idlePreloadPaths("/usage", false)).toEqual(
      PRELOADABLE_PATHS.filter((path) => path !== "/usage" && path !== "/upstream"),
    );
  });

  it("includes Upstream while it is visible", () => {
    expect(idlePreloadPaths("/", true)).toContain("/upstream");
    expect(idlePreloadPaths("/", true)).not.toContain("/");
  });
});

describe("preloadAppRoute", () => {
  it("preloads Settings on its default page and other pages as-is, swallowing failures", async () => {
    const preloadRoute = vi.fn(() => Promise.reject(new Error("offline")));
    const router = { preloadRoute } as unknown as AppRouter;
    preloadAppRoute(router, "/settings");
    preloadAppRoute(router, "/usage");
    expect(preloadRoute).toHaveBeenNthCalledWith(1, {
      to: "/settings",
      search: { category: "general" },
    });
    expect(preloadRoute).toHaveBeenNthCalledWith(2, { to: "/usage" });
    // The rejections are handled: nothing surfaces as an unhandled rejection.
    await Promise.resolve();
  });
});
