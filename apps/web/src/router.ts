import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";

import { RoutePendingSkeleton } from "./components/RoutePendingSkeleton";
import { followPrHubAccountSetting } from "./lib/prHubAccountSetting";
import { routeTree } from "./routeTree.gen";
import { StoreProvider } from "./store";
import { isQueryRetryable } from "./wsTransport";

type RouterHistory = NonNullable<Parameters<typeof createRouter>[0]["history"]>;

export function getRouter(history: RouterHistory) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        gcTime: 60_000,
        // The transport owns overload retries (`RpcBusy`, `ServerStarting`);
        // retrying those here would multiply load. Other failures retry once.
        retry: (failureCount, error) => failureCount < 1 && isQueryRetryable(error),
      },
    },
  });
  // Outside React, so the account is set before the first render and never during one.
  followPrHubAccountSetting(() => void queryClient.invalidateQueries({ queryKey: ["prHub"] }));

  return createRouter({
    routeTree,
    history,
    context: {
      queryClient,
    },
    // The query cache owns data freshness: the router always runs loaders, and they answer
    // from what a preload already fetched instead of the router keeping its own copy.
    defaultPreloadStaleTime: 0,
    // Cached pages switch without a skeleton; slower loads show one instead of a frozen view.
    defaultPendingMs: 150,
    defaultPendingComponent: RoutePendingSkeleton,
    Wrap: ({ children }) =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(StoreProvider, null, children),
      ),
  });
}

export type AppRouter = ReturnType<typeof getRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
