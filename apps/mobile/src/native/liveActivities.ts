import type { MobileThreadShell } from "@t3tools/contracts/mobile/v1";
import { create } from "zustand";
import { useMobileModel } from "../core/model";
import { usePreviewsPreference } from "../core/previewsPreference";
import { mobileSync } from "../core/sync";
import { f5Native, liveActivitiesAvailable, type ActivityState } from "./f5Native";

type Thread = typeof MobileThreadShell.Type;
const DISMISS_AFTER_SECONDS = 15 * 60;

/** What a followed thread's Live Activity shows, or null when it has nothing to show. */
export function activityStateFor(
  thread: Thread,
  startedAt: number,
  previews: boolean,
): ActivityState | null {
  const summary = previews ? { summary: thread.title.slice(0, 120) } : {};
  const base = { startedAt, toolCount: 0, ...summary };
  if (thread.attention.pendingApprovalRequestIds.length) return { ...base, state: "approval" };
  if (thread.attention.pendingInputRequestIds.length) return { ...base, state: "input" };
  if (thread.sessionStatus === "running" || thread.sessionStatus === "connecting")
    return { ...base, state: "working" };
  if (thread.latestTurn?.state === "completed") return { ...base, state: "completed" };
  if (thread.latestTurn?.state === "error" || thread.latestTurn?.state === "interrupted")
    return { ...base, state: "failed" };
  return null;
}

interface Followed {
  readonly activityId: string;
  readonly startedAt: number;
  readonly last: ActivityState["state"] | null;
  /** The summary last shown, so turning previews off removes it at once. */
  readonly summary?: string | undefined;
}

/** Threads with a Live Activity on this phone, by thread id. */
export const useFollowedThreads = create<{ byThread: Readonly<Record<string, Followed>> }>(() => ({
  byThread: {},
}));

export function canFollowThreads() {
  return liveActivitiesAvailable && !!useMobileModel.getState().info?.liveActivities;
}

function setFollowed(threadId: string, value: Followed | null) {
  useFollowedThreads.setState(({ byThread }) => {
    const { [threadId]: _old, ...rest } = byThread;
    return { byThread: value ? { ...rest, [threadId]: value } : rest };
  });
}

/** Starts a Live Activity for the thread; the host keeps it current while the app is closed. */
export async function followThread(threadId: string) {
  const { server, shell } = useMobileModel.getState();
  const thread = shell?.threads.find((entry) => entry.id === threadId);
  if (!f5Native || !server || !thread || !canFollowThreads()) return false;
  if (useFollowedThreads.getState().byThread[threadId]) return true;
  const previews = usePreviewsPreference.getState().previews === true;
  const startedAt = Math.floor(Date.now() / 1000);
  const state = activityStateFor(thread, startedAt, previews) ?? {
    state: "working" as const,
    startedAt,
    toolCount: 0,
  };
  try {
    // Attributes can't change after the start, so the title only travels in the state, which
    // loses it when previews go off.
    const activityId = await f5Native.startActivity(
      server.serverId,
      threadId,
      "Conversation",
      state,
    );
    setFollowed(threadId, { activityId, startedAt, last: state.state, summary: state.summary });
    return true;
  } catch {
    return false;
  }
}

export async function stopFollowing(threadId: string) {
  const followed = useFollowedThreads.getState().byThread[threadId];
  if (!followed || !f5Native) return;
  setFollowed(threadId, null);
  await f5Native.endActivity(followed.activityId, null, 0).catch(() => {});
  void mobileSync
    .rpc("endLiveActivity", { threadId, activityId: followed.activityId })
    .catch(() => {});
}

/** Brings followed activities up to date from the shell while the app is open. */
export function updateFollowedThreads(threads: readonly Thread[]) {
  if (!f5Native) return;
  const previews = usePreviewsPreference.getState().previews === true;
  for (const [threadId, followed] of Object.entries(useFollowedThreads.getState().byThread)) {
    const thread = threads.find((entry) => entry.id === threadId);
    const state = thread && activityStateFor(thread, followed.startedAt, previews);
    if (!state || (state.state === followed.last && state.summary === followed.summary)) continue;
    if (state.state === "completed" || state.state === "failed") {
      setFollowed(threadId, null);
      void f5Native.endActivity(followed.activityId, state, DISMISS_AFTER_SECONDS).catch(() => {});
    } else {
      setFollowed(threadId, { ...followed, last: state.state, summary: state.summary });
      void f5Native.updateActivity(followed.activityId, state).catch(() => {});
    }
  }
}

/** Re-reads which activities are still on the Lock Screen, after a restart. */
export async function syncFollowedThreads() {
  if (!f5Native) return;
  const active = await f5Native.activeActivities().catch(() => []);
  const now = Math.floor(Date.now() / 1000);
  const current = useFollowedThreads.getState().byThread;
  useFollowedThreads.setState({
    byThread: Object.fromEntries(
      active.map(({ activityId, threadId }) => [
        threadId,
        current[threadId]?.activityId === activityId
          ? current[threadId]!
          : { activityId, startedAt: now, last: null },
      ]),
    ),
  });
}

export function forgetFollowedThread(activityId: string) {
  const entry = Object.entries(useFollowedThreads.getState().byThread).find(
    ([, followed]) => followed.activityId === activityId,
  );
  if (entry) setFollowed(entry[0], null);
}
