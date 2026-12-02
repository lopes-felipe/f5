import { useRouter } from "@tanstack/react-router";
import { useEffect, useMemo } from "react";

import { requestIdle } from "../lib/requestIdle";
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
] as const;

export type PreloadablePath = (typeof PRELOADABLE_PATHS)[number];

/**
 * Starts loading a page's code and data without navigating. Safe to call repeatedly.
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

/** Once the app is idle after mounting, loads every top-level page's code. */
export function useIdlePreloadAppRoutes(): void {
  const router = useRouter();
  useEffect(
    () =>
      requestIdle(() => {
        for (const path of PRELOADABLE_PATHS) preloadAppRoute(router, path);
      }),
    [router],
  );
}
