import { LOCAL_ENVIRONMENT_ID, type ThreadId } from "@t3tools/contracts";

import {
  isThreadSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { useStore } from "../store";
import { selectThreadById } from "../threadSelectors";

/**
 * Whether `otherId` can open beside the main thread `mainId` (split view).
 * Every entry point (sidebar menu, Option-click, command palette, drag to
 * split) uses this one rule:
 *
 * - both are server threads: a draft has nothing to load beside, and Make
 *   main would put the draft's id in a panel;
 * - neither is offline, so the embedded view can load;
 * - same environment: the embedded view's workspace actions and the
 *   environment connection the main route keeps alive both belong to the
 *   main thread's host;
 * - not the main thread itself, nor one of its side chats (those already
 *   open beside it as side chats).
 */
export function canOpenThreadBeside(
  mainId: ThreadId | null | undefined,
  otherId: ThreadId | null | undefined,
): boolean {
  if (!mainId || !otherId || mainId === otherId) return false;
  const state = useStore.getState();
  const main = selectThreadById(state, mainId);
  const other = selectThreadById(state, otherId);
  if (!main || !other || main.offlineAt || other.offlineAt) return false;
  if (other.sideChatOf === mainId) return false;
  return (
    (main.environmentId ?? LOCAL_ENVIRONMENT_ID) === (other.environmentId ?? LOCAL_ENVIRONMENT_ID)
  );
}

/** Opens `otherId` beside `mainId` when the rule above allows it. */
export function openThreadBeside(mainId: ThreadId | null | undefined, otherId: ThreadId): boolean {
  if (!mainId || !canOpenThreadBeside(mainId, otherId)) return false;
  const title = selectThreadById(useStore.getState(), otherId)?.title ?? "Thread";
  useRightPanelStore.getState().openThreadBeside(mainId, otherId, title);
  return true;
}

/** Whether the panel tab `surfaceId` of `mainId` can swap places with the main thread. */
export function canMakeThreadMain(mainId: ThreadId, surfaceId: string): boolean {
  const surface = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadId,
    mainId,
  ).surfaces.find((entry) => entry.id === surfaceId);
  return (
    isThreadSurface(surface) &&
    selectThreadById(useStore.getState(), mainId) !== undefined &&
    selectThreadById(useStore.getState(), surface.threadId) !== undefined
  );
}

/**
 * Swaps the main thread with the thread or side chat in tab `surfaceId`.
 * Returns the new main thread for the caller to navigate to, or null.
 */
export function makeThreadMain(mainId: ThreadId, surfaceId: string): ThreadId | null {
  if (!canMakeThreadMain(mainId, surfaceId)) return null;
  const main = selectThreadById(useStore.getState(), mainId)!;
  return useRightPanelStore.getState().makeMainThread(mainId, surfaceId, {
    title: main.title,
    sideChatOf: main.sideChatOf ?? null,
  });
}
