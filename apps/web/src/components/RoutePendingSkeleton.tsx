import { Skeleton } from "./ui/skeleton";

/**
 * Shown by the router while a page's code or loader is still loading, after `defaultPendingMs`.
 * It needs no providers, so it is safe at any level of the route tree.
 */
export function RoutePendingSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading page"
      className="flex h-dvh min-h-0 min-w-0 flex-1 flex-col gap-4 p-6"
      data-route-pending-skeleton
    >
      <Skeleton className="h-6 w-48" />
      <Skeleton className="h-4 w-80 max-w-full" />
      <div className="mt-2 flex flex-col gap-3">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    </div>
  );
}
