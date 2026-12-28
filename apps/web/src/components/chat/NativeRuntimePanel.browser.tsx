import "../../index.css";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import {
  EventId,
  ThreadId,
  type NativeAsideDelta,
  type NativeOperationRecord,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { readRuntimeConfiguredPayload } from "@t3tools/shared/orchestrationActivityPayload";
import { normalizeProviderRuntimeInfo } from "@t3tools/shared/runtimeInfo";
import { NativeRuntimePanel } from "./NativeRuntimePanel";
import { ComposerDock, ComposerDockColumn } from "./composer/ComposerDock";

const mocks = vi.hoisted(() => ({
  available: true,
  onAsideDelta: vi.fn<(_: (delta: NativeAsideDelta) => void) => () => void>(() => () => {}),
  list: vi.fn(async (): Promise<readonly NativeOperationRecord[]> => []),
  snapshot: vi.fn(async () => ({ entries: [] })),
  execute: vi.fn(),
  inspect: vi.fn(),
}));
vi.mock("../../nativeApi", () => {
  const api = {
    nativeOperations: {
      onAsideDelta: mocks.onAsideDelta,
      list: mocks.list,
      execute: mocks.execute,
      inspect: mocks.inspect,
    },
    agents: { getSnapshot: mocks.snapshot },
  };
  return { readNativeApi: () => (mocks.available ? api : undefined), ensureNativeApi: () => api };
});
const at = "2026-10-10T00:00:00.000Z";
function fixture(overrides: Partial<Parameters<typeof NativeRuntimePanel>[0]> = {}) {
  return {
    threadId: ThreadId.makeUnsafe("thread"),
    requestedModel: "requested-model",
    activities: [],
    capabilities: {
      generation: 1,
      discovery: "discovered" as const,
      checkedAt: at,
      actions: [
        { action: "nativeReview" as const, supported: true },
        { action: "nativeGoals" as const, supported: true },
      ],
    },
    runtime: readRuntimeConfiguredPayload({ config: { model: "reported-model", effort: "high" } }),
    ...overrides,
  };
}
function warnings(): OrchestrationThreadActivity[] {
  return Array.from({ length: 4 }, (_, index) => ({
    id: EventId.makeUnsafe(`warning-${index}`),
    kind: "runtime.warning",
    tone: "info",
    summary: "Protocol warning",
    turnId: null,
    payload: { message: "This CLI does not support native goals; upgrade to use them." },
    createdAt: at,
  }));
}
describe("NativeRuntimePanel", () => {
  it("reports an unavailable API without leaving inspection stuck", async () => {
    const screen = await render(<NativeRuntimePanel {...fixture({ provider: "codex" })} />);
    try {
      await page.getByRole("button", { name: /Runtime details/ }).click();
      mocks.available = false;
      await page.getByRole("button", { name: "Dollar usage", exact: true }).click();
      await expect
        .element(page.getByText("Native operations API is unavailable.", { exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Dollar usage", exact: true }))
        .not.toBeDisabled();
      mocks.available = true;
      mocks.inspect.mockResolvedValue({ threadUsage: { nativeUsageUsdMicros: 1200000 } });
      await page.getByRole("button", { name: "Dollar usage", exact: true }).click();
      await expect.element(page.getByText(/1.200000/)).toBeVisible();
    } finally {
      mocks.available = true;
      await screen.unmount();
    }
  });
  it("shows only current provisional text and discards it on settlement", async () => {
    const threadId = fixture().threadId;
    mocks.list.mockResolvedValue([
      {
        operationId: "aside",
        threadId,
        generation: 1,
        command: { kind: "aside", question: "Why?" },
        state: "running",
        createdAt: at,
        updatedAt: at,
      },
    ]);
    const screen = await render(<NativeRuntimePanel {...fixture()} />);
    try {
      const receive = mocks.onAsideDelta.mock.calls.at(-1)![0];
      const delta = {
        threadId,
        operationId: "aside",
        sessionGeneration: 1,
        sequence: 2,
        text: "Provisional",
      };
      receive(delta);
      await page.getByRole("button", { name: /Runtime details/ }).click();
      await expect.element(page.getByText("Provisional")).toBeVisible();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByRole("button", { name: /Runtime details/ }).click();
      receive({ ...delta, sequence: 1, text: "Older" });
      receive({ ...delta, sessionGeneration: 0, sequence: 3, text: "Stale" });
      await expect.element(page.getByText("Provisional")).toBeVisible();
      mocks.list.mockResolvedValue([
        {
          threadId,
          operationId: "aside",
          generation: 1,
          command: { kind: "aside", question: "Why?" },
          state: "completed",
          result: { text: "Saved answer" },
          createdAt: at,
          updatedAt: at,
        },
      ]);
      receive({ ...delta, sequence: 3, text: "" });
      receive({ ...delta, sequence: 4, text: "Too late" });
      await expect.element(page.getByText("Provisional")).not.toBeInTheDocument();
      await expect.element(page.getByText("Saved answer")).toBeVisible();
      expect(page.getByText("Too late").all()).toHaveLength(0);
    } finally {
      await screen.unmount();
    }
  });

  it("shows a persisted aside answer in the operation history", async () => {
    mocks.list.mockResolvedValue([
      {
        operationId: "aside",
        threadId: ThreadId.makeUnsafe("thread"),
        generation: 1,
        command: { kind: "aside", question: "Why?" },
        state: "completed",
        result: { text: "Because." },
        createdAt: at,
        updatedAt: at,
      },
    ]);
    const screen = await render(<NativeRuntimePanel {...fixture()} />);
    try {
      await page.getByRole("button", { name: /Runtime details/ }).click();
      await page.getByText("Aside: Why?", { exact: true }).click();
      await expect.element(page.getByText("Because.", { exact: true })).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });
  it("loads memory and Codex dollar usage on demand", async () => {
    mocks.inspect
      .mockResolvedValueOnce({ summary: "Remember the project conventions." })
      .mockResolvedValueOnce({
        threadUsage: { nativeUsageUsdMicros: 1200000, estimatedUsageUsdMicros: 900000 },
      });
    const base = fixture({ provider: "codex" });
    const props = {
      ...base,
      capabilities: {
        ...base.capabilities!,
        actions: [
          ...base.capabilities!.actions,
          { action: "nativeAside" as const, supported: true },
        ],
      },
    };
    const screen = await render(<NativeRuntimePanel {...props} />);
    try {
      await page.getByRole("button", { name: /Runtime details/ }).click();
      await page.getByRole("button", { name: "Memory summary", exact: true }).click();
      await expect.element(page.getByText(/Remember the project conventions/)).toBeVisible();
      expect(mocks.inspect).toHaveBeenCalledWith({
        threadId: props.threadId,
        generation: 1,
        kind: "memory",
      });
      await page.getByRole("button", { name: "Dollar usage", exact: true }).click();
      await expect.element(page.getByText(/1.200000/)).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });
  beforeEach(() => {
    mocks.available = true;
    vi.clearAllMocks();
    mocks.list.mockResolvedValue([]);
    document.documentElement.classList.add("dark");
  });
  afterEach(() => {
    document.body.innerHTML = "";
    document.documentElement.classList.remove("dark");
  });

  it("keeps runtime details out of the composer and bounds long dialog content", async () => {
    await page.viewport(1000, 650);
    mocks.list.mockResolvedValue(
      Array.from({ length: 8 }, (_, index) => ({
        operationId: `operation-${index}`,
        threadId: ThreadId.makeUnsafe("thread"),
        generation: 1,
        command: { kind: "review", target: { type: "uncommittedChanges" } },
        state: "failed",
        error: "A provider request failed. ".repeat(30),
        createdAt: at,
        updatedAt: at,
      })),
    );
    const props = fixture({ activities: warnings() });
    const screen = await render(
      <div className="flex h-screen flex-col bg-background text-foreground">
        <div className="flex shrink-0 items-center justify-between border-b">
          <span className="px-4">F5 · Reported model</span>
          <NativeRuntimePanel {...props} />
        </div>
        <div data-composer-dock-host className="relative min-h-0 flex-1">
          <p className="p-6">Conversation remains readable</p>
          <ComposerDock>
            <ComposerDockColumn>
              <form
                data-testid="composer"
                className="h-28 shrink-0 rounded-xl border bg-background p-4"
              >
                Ask for follow-up changes
              </form>
            </ComposerDockColumn>
          </ComposerDock>
        </div>
      </div>,
    );
    try {
      const composer = document.querySelector<HTMLElement>('[data-testid="composer"]')!;
      const before = composer.getBoundingClientRect();
      expect(
        document
          .querySelector('[data-slot="composer-dock"]')
          ?.contains(document.querySelector('[data-slot="native-runtime-controls"]')),
      ).toBe(false);
      expect(mocks.list).toHaveBeenCalled();
      expect(mocks.snapshot).not.toHaveBeenCalled();
      await expect
        .element(page.getByText("requested-model", { exact: true }))
        .not.toBeInTheDocument();
      await page.getByRole("button", { name: "Runtime details" }).click();
      await expect.element(page.getByText("reported-model", { exact: true })).toBeVisible();
      await expect.element(page.getByText("requested-model", { exact: true })).toBeVisible();
      await expect
        .element(
          page.getByText("This CLI does not support native goals; upgrade to use them.", {
            exact: true,
          }),
        )
        .toBeVisible();
      await expect.element(page.getByText("Protocol warning", { exact: true })).toBeVisible();
      expect(
        document.querySelector('[aria-label="Provider notices"]')?.querySelectorAll(":scope > div")
          .length,
      ).toBe(1);
      await expect
        .element(page.getByRole("region", { name: "Operation history" }))
        .toBeInTheDocument();
      const popup = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]')!;
      const rect = popup.getBoundingClientRect();
      expect(rect.height).toBeLessThanOrEqual(521);
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.bottom).toBeLessThanOrEqual(650);
      const viewport = popup.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
      expect(composer.getBoundingClientRect().height).toBe(before.height);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("discovers uncertain operations without opening the dialog and drops missing server records", async () => {
    const props = fixture();
    mocks.list.mockResolvedValue([
      {
        operationId: "restored",
        threadId: props.threadId,
        generation: 1,
        state: "indeterminate",
        command: { kind: "compact" },
        createdAt: at,
        updatedAt: at,
      },
    ]);
    const screen = await render(<NativeRuntimePanel {...props} />);
    try {
      await expect
        .element(page.getByRole("button", { name: "Runtime details · pending" }))
        .toBeVisible();
      expect(mocks.snapshot).not.toHaveBeenCalled();
      expect(page.getByRole("dialog").query()).toBeNull();
      mocks.list.mockResolvedValue([]);
      await screen.rerender(
        <NativeRuntimePanel {...props} capabilities={{ ...props.capabilities!, generation: 2 }} />,
      );
      await expect
        .element(page.getByRole("button", { name: "Runtime details", exact: true }))
        .toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("keeps runtime details reachable in a narrow pane and leaves suggestions to the composer", async () => {
    await page.viewport(320, 650);
    const suggestion = {
      ...warnings()[0]!,
      kind: "prompt.suggestion",
      summary: "A long suggested prompt ".repeat(30),
    };
    const goal = {
      ...warnings()[0]!,
      id: EventId.makeUnsafe("goal"),
      kind: "native.metadata",
      payload: { nativeGoal: { status: "running", objective: "A long objective" } },
    };
    const screen = await render(
      <div className="flex w-full overflow-hidden">
        <div className="min-w-0 flex-1" />
        <NativeRuntimePanel {...fixture({ activities: [suggestion, goal] })} />
      </div>,
    );
    try {
      const button = page.getByRole("button", { name: "Runtime details" });
      await expect.element(button).toBeVisible();
      const bounds = button.element().getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(320);
      expect(page.getByText(/A long suggested prompt/).query()).toBeNull();
      await button.click();
      await expect.element(page.getByRole("dialog")).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("keeps reported runtime information available without native session capabilities", async () => {
    const screen = await render(<NativeRuntimePanel {...fixture({ capabilities: null })} />);
    try {
      await page.getByRole("button", { name: "Runtime details" }).click();
      await expect.element(page.getByText("reported-model", { exact: true })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Inspect output" }))
        .not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  function refusedFastModeRuntime(requestedFastMode: boolean) {
    const reported = {
      model: "claude-opus-5-5",
      fast_mode_state: "off",
      fast_mode_disabled_reason: "extra_usage_disabled",
    };
    const runtimeInfo = normalizeProviderRuntimeInfo(
      { model: "claude-opus-5-5", fastMode: requestedFastMode },
      reported,
    );
    return readRuntimeConfiguredPayload({ config: { ...reported, runtimeInfo } });
  }

  it("links a refused fast mode to the settings that fix it", async () => {
    const screen = await render(
      <NativeRuntimePanel {...fixture({ runtime: refusedFastModeRuntime(true) })} />,
    );
    try {
      await page.getByRole("button", { name: "Runtime details" }).click();
      await expect
        .element(page.getByText("fastMode: on → off (usage credits not enabled)"))
        .toBeVisible();
      await expect
        .element(page.getByRole("link", { name: "Open Claude usage settings" }))
        .toHaveAttribute("href", "https://claude.ai/settings/usage");
      await expect
        .element(page.getByRole("link", { name: "Fast mode requirements" }))
        .toHaveAttribute("href", "https://code.claude.com/docs/en/fast-mode#requirements");
    } finally {
      await screen.unmount();
    }
  });

  it("stays quiet about a blocked fast mode the user did not request", async () => {
    const screen = await render(
      <NativeRuntimePanel {...fixture({ runtime: refusedFastModeRuntime(false) })} />,
    );
    try {
      await page.getByRole("button", { name: "Runtime details" }).click();
      await expect.element(page.getByText("claude-opus-5-5").first()).toBeVisible();
      await expect.element(page.getByText("Fast mode unavailable")).not.toBeInTheDocument();
      await expect
        .element(page.getByRole("link", { name: "Open Claude usage settings" }))
        .not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("shows a newer reroute as effective without relabeling it as the original request", async () => {
    const config = {
      ...warnings()[0]!,
      kind: "runtime.configured",
      payload: { config: { model: "A" } },
    };
    const reroute = {
      ...warnings()[1]!,
      kind: "runtime.model-rerouted",
      payload: { fromModel: "A", toModel: "B", reason: "capacity" },
    };
    const screen = await render(
      <NativeRuntimePanel
        {...fixture({
          requestedModel: "B",
          runtime: { model: "A" },
          activities: [config, reroute],
        })}
      />,
    );
    try {
      await page.getByRole("button", { name: "Runtime details" }).click();
      const terms = [...document.querySelectorAll("dt")];
      expect(
        terms.find((term) => term.textContent === "Requested model")?.nextElementSibling
          ?.textContent,
      ).toBe("A");
      expect(
        terms.find((term) => term.textContent === "Effective model")?.nextElementSibling
          ?.textContent,
      ).toBe("B");
    } finally {
      await screen.unmount();
    }
  });

  it("resets private dialog state when switching conversations", async () => {
    const props = fixture();
    mocks.list.mockResolvedValue([
      {
        operationId: "thread-a-operation",
        threadId: props.threadId,
        generation: 1,
        state: "failed",
        command: { kind: "compact" },
        createdAt: at,
        updatedAt: at,
      },
    ]);
    const screen = await render(<NativeRuntimePanel {...props} />);
    try {
      await page.getByRole("button", { name: "Runtime details" }).click();
      await expect.element(page.getByText("compact · failed", { exact: true })).toBeVisible();
      mocks.list.mockResolvedValue([]);
      await screen.rerender(
        <NativeRuntimePanel {...props} threadId={ThreadId.makeUnsafe("thread-b")} />,
      );
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      await page.getByRole("button", { name: "Runtime details" }).click();
      await expect.element(page.getByRole("dialog")).toBeVisible();
      expect(page.getByText("compact · failed", { exact: true }).query()).toBeNull();
    } finally {
      await screen.unmount();
    }
  });
});
