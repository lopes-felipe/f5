import { ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { setNowTickerClockForTests } from "../../lib/nowTicker";
import { selectThreadTerminalState, useTerminalStateStore } from "../../terminalStateStore";
import { terminalStatusFromRunningIds } from "./sidebarLists";
import { ThreadRowTrailingMeta } from "./SidebarThreadRow";

const threadId = ThreadId.makeUnsafe("terminal-thread");

afterEach(() => {
  useTerminalStateStore.getState().clearTerminalState(threadId);
  setNowTickerClockForTests(null);
  vi.useRealTimers();
});

/** Moves both `Date.now()` and the shared ticker, as real time passing would. */
function setClock(ms: number): void {
  vi.setSystemTime(ms);
  setNowTickerClockForTests(() => ms);
}

// React Compiler memoizes the label on its inputs; it froze at "just now"
// while the clock was hidden inside the formatter.
it("keeps the relative time counting as the clock moves", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const lastInteractionAt = "2026-10-01T00:00:00.000Z";
  const at = Date.parse(lastInteractionAt);
  setClock(at + 10_000);
  const screen = await render(
    <ThreadRowTrailingMeta
      thread={{
        id: ThreadId.makeUnsafe("relative-time-thread"),
        branch: null,
        worktreePath: null,
        titleRegeneration: null,
      }}
      lastInteractionAt={lastInteractionAt}
      terminalStatus={null}
      isHighlighted={false}
    />,
  );
  try {
    await expect.element(page.getByText("just now")).toBeInTheDocument();
    setClock(at + 5 * 60_000);
    await expect.element(page.getByText("5m ago")).toBeInTheDocument();
    setClock(at + 3 * 60 * 60_000);
    await expect.element(page.getByText("3h ago")).toBeInTheDocument();
  } finally {
    await screen.unmount();
  }
});

it("opens the drawer on the running terminal, including one in a split", async () => {
  const store = useTerminalStateStore.getState();
  store.ensureTerminal(threadId, "default");
  store.splitTerminal(threadId, "setup");
  store.setActiveTerminal(threadId, "default");
  store.setTerminalActivity(threadId, "setup", true);
  store.setTerminalOpen(threadId, false);
  const state = () =>
    selectThreadTerminalState(useTerminalStateStore.getState().terminalStateByThreadId, threadId);
  const screen = await render(
    <ThreadRowTrailingMeta
      thread={{ id: threadId, branch: null, worktreePath: null, titleRegeneration: null }}
      lastInteractionAt="2026-10-01T00:00:00.000Z"
      terminalStatus={terminalStatusFromRunningIds(state().runningTerminalIds)}
      isHighlighted={false}
    />,
  );
  try {
    await page.getByRole("button", { name: "Terminal process running. Show terminal" }).click();
    expect(state()).toMatchObject({ terminalOpen: true, activeTerminalId: "setup" });
  } finally {
    await screen.unmount();
  }
});
