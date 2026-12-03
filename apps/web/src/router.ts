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
    // Routes have no loaders (pages fetch through the query cache on mount), so preloading
    // only warms route code; the router keeps no preloaded match data to go stale.
    defaultPreloadStaleTime: 0,
    // Cached pages switch without a skeleton; slower loads show one instead of a frozen view.
    // A short minimum keeps a load that just crosses the threshold from flashing it, without
    // TanStack's 500 ms default holding a ready page back.
    defaultPendingMs: 150,
    defaultPendingMinMs: 200,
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
