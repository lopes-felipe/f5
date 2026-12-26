import "../../index.css";
import { ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { useAgentComputerActivityStore } from "../../agentComputerActivityStore";
import { useStore } from "../../store";
import { ChromeStatusChip, FloatingChromeStatusChip } from "./ChromeStatusChip";

// Component regression only: no desktop host or Chrome runtime is driven.
const mocks = vi.hoisted(() => ({
  navigate: vi.fn(async (_options: unknown) => {}),
  api: undefined as import("@t3tools/contracts").NativeApi | undefined,
}));
vi.mock("../../nativeApi", () => ({ readNativeApi: () => mocks.api }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => mocks.navigate,
}));

const viewing = ThreadId.makeUnsafe("viewing-thread");
const holderThread = ThreadId.makeUnsafe("chrome-thread");
const otherHolder = ThreadId.makeUnsafe("other-chrome-thread");
const chrome = { delivery: "foreground" as const, state: "active" as const };
let threads: ReturnType<typeof useStore.getState>["threads"];

function setThreads(entries: ReadonlyArray<{ id: ThreadId; title: string; running?: boolean }>) {
  useStore.setState({
    threads: entries.map((entry) => ({
      id: entry.id,
      title: entry.title,
      session: { status: entry.running === false ? "ready" : "running" },
    })),
  } as never);
}

function renderChip(width = 900) {
  return render(
    <div className="@container/header-actions flex items-center" style={{ width }}>
      <span className="shrink-0">Header title</span>
      <ChromeStatusChip activeThreadId={viewing} />
    </div>,
  );
}

const chip = () => document.querySelector<HTMLElement>('[data-testid="chrome-status-chip"]');

beforeEach(() => {
  threads = useStore.getState().threads;
  mocks.navigate.mockClear();
  mocks.api = undefined;
  useAgentComputerActivityStore.getState().resetConnection();
  setThreads([{ id: holderThread, title: "Fix login redirect" }]);
});
afterEach(() => {
  vi.restoreAllMocks();
  delete window.desktopBridge;
  useAgentComputerActivityStore.getState().resetConnection();
  useStore.setState({ threads });
});

it("shows another thread's Chrome and hides it on the holder thread", async () => {
  const store = useAgentComputerActivityStore.getState();
  store.setLeases({ holders: [{ ...chrome, threadId: holderThread, browser: "working" }] });
  const screen = await renderChip();
  try {
    const element = page.getByTestId("chrome-status-chip");
    await expect.element(element).toBeVisible();
    await expect.element(element).toHaveTextContent("Chrome· Fix login redirect");
    await expect
      .element(element)
      .toHaveAttribute("aria-label", "Agent is using Chrome in Fix login redirect");
    await screen.rerender(
      <div className="@container/header-actions flex" style={{ width: 900 }}>
        <ChromeStatusChip activeThreadId={holderThread} />
      </div>,
    );
    // The holder's own card shows it there.
    await vi.waitFor(() => expect(chip()).toBeNull());
  } finally {
    await screen.unmount();
  }
});

it("follows the phase with its dot and hides an idle reservation", async () => {
  const store = useAgentComputerActivityStore.getState();
  store.setLeases({ holders: [{ ...chrome, threadId: holderThread, browser: "working" }] });
  const screen = await renderChip();
  try {
    await vi.waitFor(() => expect(chip()?.dataset.chromePhase).toBe("live"));
    expect(chip()?.querySelector(".bg-info")).not.toBeNull();
    store.setLeases({ holders: [{ ...chrome, threadId: holderThread, browser: "unknown" }] });
    await vi.waitFor(() => expect(chip()?.dataset.chromePhase).toBe("unreported"));
    expect(chip()?.querySelector(".bg-muted-foreground")).not.toBeNull();
    // Idle mid-turn reads ready once the linger passes.
    store.setLeases({ holders: [{ ...chrome, threadId: holderThread, browser: "idle" }] });
    await vi.waitFor(() => expect(chip()?.dataset.chromePhase).toBe("ready"), { timeout: 5000 });
    expect(chip()?.querySelector(".bg-success")).not.toBeNull();
    // With no turn, an idle runtime is only a reservation another thread preempts.
    setThreads([{ id: holderThread, title: "Fix login redirect", running: false }]);
    await vi.waitFor(() => expect(chip()).toBeNull());
    // A local pause moves it to the global banner instead.
    setThreads([{ id: holderThread, title: "Fix login redirect" }]);
    await vi.waitFor(() => expect(chip()).not.toBeNull());
    store.setPaused(holderThread, true);
    await vi.waitFor(() => expect(chip()).toBeNull());
  } finally {
    await screen.unmount();
  }
});

it("counts several holders and acts on each one's own thread", async () => {
  const setPaused = vi.fn(async () => {});
  window.desktopBridge = { computerAutomation: { setPaused } } as never;
  const dispatchCommand = vi.fn(async () => ({}));
  mocks.api = {
    preview: { automation: { setPaused: vi.fn(async () => {}) } },
    orchestration: { dispatchCommand },
  } as never;
  setThreads([
    { id: holderThread, title: "Fix login redirect" },
    { id: otherHolder, title: "Scrape the docs" },
  ]);
  useAgentComputerActivityStore.getState().setLeases({
    holders: [
      { ...chrome, threadId: holderThread, browser: "working", backend: "native" },
      { ...chrome, threadId: otherHolder, browser: "unknown" },
    ],
  });
  const screen = await renderChip();
  try {
    const element = page.getByTestId("chrome-status-chip");
    await expect.element(element).toHaveTextContent("Chrome· 2 threads");
    await expect.element(element).toHaveAttribute("data-chrome-phase", "live");
    await element.click();
    const holders = page.getByTestId("chrome-status-holders");
    await expect.element(holders.getByText("· Fix login redirect")).toBeVisible();
    await expect.element(holders.getByText("· Scrape the docs")).toBeVisible();
    await expect
      .element(holders.getByText("Chrome connected · activity not reported"))
      .toBeVisible();
    await holders.getByRole("button", { name: "Pause" }).nth(1).click();
    expect(setPaused).toHaveBeenCalledWith(otherHolder, true);
    await holders.getByRole("button", { name: "Stop" }).first().click();
    await vi.waitFor(() =>
      expect(dispatchCommand).toHaveBeenCalledWith(
        expect.objectContaining({ type: "thread.turn.interrupt", threadId: holderThread }),
      ),
    );
    // Until main confirms the Stop, that holder belongs to the banner, not the chip.
    await expect.element(holders.getByText("· Fix login redirect")).not.toBeInTheDocument();
    await holders.getByRole("button", { name: "View" }).click();
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/$threadId",
      params: { threadId: otherHolder },
    });
    // View closes the popover.
    await expect.element(page.getByTestId("chrome-status-holders")).not.toBeInTheDocument();
  } finally {
    await screen.unmount();
  }
});

it("shows a refused control as an error in the popover", async () => {
  window.desktopBridge = {
    computerAutomation: { setPaused: vi.fn(async () => Promise.reject(new Error("refused"))) },
  } as never;
  mocks.api = { preview: { automation: { setPaused: vi.fn(async () => {}) } } } as never;
  useAgentComputerActivityStore.getState().setLeases({
    holders: [{ ...chrome, threadId: holderThread, browser: "working" }],
  });
  const screen = await renderChip();
  try {
    await page.getByTestId("chrome-status-chip").click();
    await page.getByRole("button", { name: "Pause" }).click();
    await expect.element(page.getByRole("alert")).toHaveTextContent("refused");
  } finally {
    await screen.unmount();
  }
});

it("stays on one line in a narrow header and truncates the title first", async () => {
  setThreads([
    { id: holderThread, title: "A conversation title long enough to need truncating twice over" },
  ]);
  useAgentComputerActivityStore.getState().setLeases({
    holders: [{ ...chrome, threadId: holderThread, browser: "working" }],
  });
  const screen = await renderChip(900);
  try {
    await vi.waitFor(() => expect(chip()).not.toBeNull());
    const detail = chip()!.lastElementChild as HTMLElement;
    // Wide: the title shows, clipped at its max width, and the chip stays one line.
    expect(getComputedStyle(detail).display).not.toBe("none");
    expect(detail.scrollWidth).toBeGreaterThan(detail.clientWidth);
    expect(chip()!.getBoundingClientRect().height).toBeLessThanOrEqual(24);
    await screen.rerender(
      <div className="@container/header-actions flex items-center" style={{ width: 320 }}>
        <span className="shrink-0">Header title</span>
        <ChromeStatusChip activeThreadId={viewing} />
      </div>,
    );
    // Narrow: only the dot and "Chrome", still on one line.
    await vi.waitFor(() => expect(getComputedStyle(detail).display).toBe("none"));
    expect(chip()!.textContent).toContain("Chrome");
    expect(chip()!.getBoundingClientRect().height).toBeLessThanOrEqual(24);
  } finally {
    await screen.unmount();
  }
});

it("never borrows another thread's Chrome call to show an idle runtime as in use", async () => {
  const store = useAgentComputerActivityStore.getState();
  // The viewed thread drives Chrome; another holds an idle runtime with no turn.
  setThreads([{ id: holderThread, title: "Fix login redirect", running: false }]);
  store.setLeases({
    holders: [
      { ...chrome, threadId: viewing, browser: "working" },
      { ...chrome, threadId: holderThread, browser: "idle" },
    ],
  });
  const screen = await renderChip();
  try {
    // Give a stray linger a chance to render before checking it never did.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(chip()).toBeNull();
    // Two other threads: the working one is live, the idle one mid-turn only ready.
    setThreads([
      { id: holderThread, title: "Fix login redirect" },
      { id: otherHolder, title: "Scrape the docs" },
    ]);
    store.setLeases({
      holders: [
        { ...chrome, threadId: otherHolder, browser: "working" },
        { ...chrome, threadId: holderThread, browser: "idle" },
      ],
    });
    await vi.waitFor(() => expect(chip()?.dataset.chromePhase).toBe("live"));
    await page.getByTestId("chrome-status-chip").click();
    const holders = page.getByTestId("chrome-status-holders");
    await expect.element(holders.getByText("Agent is using Chrome")).toBeVisible();
    await expect.element(holders.getByText("Chrome ready", { exact: true })).toBeVisible();
  } finally {
    await screen.unmount();
  }
});

it("leaves a holder with an unconfirmed Stop to the banner", async () => {
  const store = useAgentComputerActivityStore.getState();
  store.setLeases({ holders: [{ ...chrome, threadId: holderThread, browser: "working" }] });
  const screen = await renderChip();
  try {
    await vi.waitFor(() => expect(chip()).not.toBeNull());
    store.markStopUnconfirmed(holderThread);
    await vi.waitFor(() => expect(chip()).toBeNull());
  } finally {
    await screen.unmount();
  }
});

it("floats the chip on routes without a chat header", async () => {
  useAgentComputerActivityStore.getState().setLeases({
    holders: [{ ...chrome, threadId: holderThread, browser: "working" }],
  });
  const screen = await render(<FloatingChromeStatusChip />);
  try {
    // Away from any conversation, agent Chrome and its controls stay on screen.
    await vi.waitFor(() => expect(chip()?.dataset.placement).toBe("floating"));
    expect(chip()?.textContent).toContain("Fix login redirect");
    await screen.rerender(
      <>
        <FloatingChromeStatusChip />
        <div className="@container/header-actions flex" style={{ width: 900 }}>
          <ChromeStatusChip activeThreadId={viewing} />
        </div>
      </>,
    );
    // A conversation's header takes over, so only one chip shows.
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[data-testid="chrome-status-chip"]')).toHaveLength(1),
    );
    expect(chip()?.dataset.placement).toBe("header");
  } finally {
    await screen.unmount();
  }
});
