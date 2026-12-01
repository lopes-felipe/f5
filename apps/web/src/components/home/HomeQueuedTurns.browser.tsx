import "../../index.css";
import { ThreadId, type NextTurnQueueSnapshot } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { useNextTurnQueueStore } from "../../nextTurnQueueStore";
import { HomeQueuedTurns } from "./HomeQueuedTurns";

const api = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("~/nativeApi", () => ({ readNativeApi: () => api.current }));

afterEach(() => {
  api.current = null;
  useNextTurnQueueStore.setState({ summary: { threads: [] }, byThreadId: {} });
});

it("keeps resuming user-paused queues after a conflict and hides Resume for worktree recovery", async () => {
  const first = ThreadId.makeUnsafe("first-queued-thread");
  const second = ThreadId.makeUnsafe("second-queued-thread");
  const worktree = ThreadId.makeUnsafe("worktree-queued-thread");
  const rev = 7;
  const snapshot = (threadId: ThreadId): NextTurnQueueSnapshot => ({
    threadId,
    revision: rev,
    paused: false,
    items: [],
    holds: [],
    wait: null,
    maxItems: 20,
    quarantinedCount: 0,
  });
  const setPaused = vi.fn(async ({ threadId }: { threadId: ThreadId }) => {
    if (threadId === first) throw new Error("The queue changed in another client.");
    return snapshot(threadId);
  });
  api.current = {
    nextTurnQueue: {
      list: async ({ threadId }: { threadId: ThreadId }) => snapshot(threadId),
      setPaused,
    },
  };
  useNextTurnQueueStore.setState({
    summary: {
      threads: [first, second, worktree].map((threadId) => ({
        threadId,
        queuedCount: 1,
        dispatchingCount: 0,
        failedCount: 0,
        paused: true,
        scheduledResumeAt: null,
        holdReasons: [threadId === worktree ? "worktree_missing" : "manual_pause"],
      })),
    },
  });
  const view = await render(
    <HomeQueuedTurns
      threads={[
        { id: first, title: "First" },
        { id: second, title: "Second" },
        { id: worktree, title: "Worktree" },
      ]}
      openThread={() => {}}
    />,
  );
  try {
    await expect
      .element(
        page
          .getByRole("listitem")
          .filter({ hasText: "Worktree" })
          .getByRole("button", { name: "Resume", exact: true }),
      )
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Resume user-paused" }).click();
    await vi.waitFor(() =>
      expect(setPaused.mock.calls).toEqual([
        [{ threadId: first, paused: false, expectedRevision: rev, userOnly: true }],
        [{ threadId: second, paused: false, expectedRevision: rev, userOnly: true }],
      ]),
    );
  } finally {
    await view.unmount();
  }
});
