import { useRouter } from "@tanstack/react-router";
import { useMemo } from "react";

import type { AppRouter } from "../router";

/** Pages that can be preloaded by path. */
export type PreloadablePath = "/settings";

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
