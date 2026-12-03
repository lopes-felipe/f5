import { useRouter } from "@tanstack/react-router";
import { useEffect, useMemo } from "react";

import { requestIdle } from "../lib/requestIdle";
import { useUpstreamNav } from "./useSurfaceCounts";
import type { AppRouter } from "../router";

/** Top-level pages, preloaded at idle after startup and on intent from their entry points. */
export const PRELOADABLE_PATHS = [
  "/",
  "/pull-requests",
  "/usage",
  "/upstream",
  "/scheduled",
  "/worktrees",
  "/settings",
  "/system",
  "/archive",
] as const;

export type PreloadablePath = (typeof PRELOADABLE_PATHS)[number];

/**
 * Starts loading a page's code without navigating (routes have no loaders; page data
 * loads through the query cache on mount). Safe to call repeatedly.
 * Each case is a complete, type-checked `preloadRoute` call: routes with required
 * search params preload their default page.
 */
export function preloadAppRoute(router: AppRouter, path: PreloadablePath): void {
  switch (path) {
    case "/settings":
      void router
        .preloadRoute({ to: "/settings", search: { category: "general" } })
        .catch(() => undefined);
      return;
    default:
      void router.preloadRoute({ to: path }).catch(() => undefined);
  }
}

/**
 * Pointer and focus handlers that start loading a page before the click lands. For
 * controls that navigate with `navigate()` instead of `<Link>`, where
 * `preload="intent"` is not available.
 */
export function usePreloadRouteOnIntent(path: PreloadablePath) {
  const router = useRouter();
  return useMemo(() => {
    const preload = () => preloadAppRoute(router, path);
    return { onPointerEnter: preload, onFocus: preload };
  }, [router, path]);
}

/** Whether speculative downloads should be skipped: offline, or the user asked to save data. */
function shouldSkipSpeculativePreload(): boolean {
  if (typeof navigator === "undefined") return false;
  if (navigator.onLine === false) return true;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return connection?.saveData === true;
}

/**
 * Pages to warm at idle: every top-level page except the one already open, and except
 * Upstream while it's hidden from the sidebar.
 */
export function idlePreloadPaths(
  currentPathname: string,
  upstreamVisible: boolean,
): ReadonlyArray<PreloadablePath> {
  return PRELOADABLE_PATHS.filter(
    (path) => path !== currentPathname && (upstreamVisible || path !== "/upstream"),
  );
}

/**
 * Once the app is idle after mounting, loads the other top-level pages' code, one page per
 * idle callback so the downloads don't compete with startup sync. Skipped while offline or
 * in data-saver mode: a route chunk that fails to download stays failed in the router until
 * reload, so a speculative attempt must not run when it is likely to fail.
 */
export function useIdlePreloadAppRoutes(): void {
  const router = useRouter();
  const upstreamVisible = useUpstreamNav().visible;
  useEffect(() => {
    const queue = [...idlePreloadPaths(router.state.location.pathname, upstreamVisible)];
    let cancel: () => void = () => {};
    const step = () => {
      const next = queue.shift();
      if (next === undefined || shouldSkipSpeculativePreload()) return;
      preloadAppRoute(router, next);
      cancel = requestIdle(step);
    };
    cancel = requestIdle(step);
    return () => cancel();
  }, [router, upstreamVisible]);
}
