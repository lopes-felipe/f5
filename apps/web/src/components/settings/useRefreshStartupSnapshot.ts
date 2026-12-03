import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { invalidateWorkflowQueries } from "../../lib/workflowQueries";
import { ensureNativeApi } from "../../nativeApi";
import { useStore } from "../../store";

/** Re-reads the startup snapshot after a project command so the change shows everywhere. */
export function useRefreshStartupSnapshot() {
  const queryClient = useQueryClient();
  const syncStartupSnapshot = useStore((state) => state.syncStartupSnapshot);
  return useCallback(async () => {
    const { snapshot } = await ensureNativeApi().orchestration.getStartupSnapshot();
    syncStartupSnapshot(snapshot);
    await invalidateWorkflowQueries(queryClient);
  }, [syncStartupSnapshot, queryClient]);
}
