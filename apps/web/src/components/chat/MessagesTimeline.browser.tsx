import {
  TimelineHarness,
  waitForTimelineLayout,
  makeUserEntry,
  makeAssistantEntry,
  type TimelineHarnessApi,
} from "../../test/timeline";
// Production CSS is part of the behavior under test because LegendList's
// internal measurement depends on Tailwind sizing utilities applied to each
// row.
import "../../index.css";

import { QueryClient } from "@tanstack/react-query";
import type { OrchestrationCommandExecution } from "@t3tools/contracts";
import { IMAGE_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerSendText";
import {
  EventId,
  MessageId,
  type NativeApi,
  type OrchestrationThreadActivity,
  type OrchestrationFileChangeSummary,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { Profiler, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {} from "@vitest/browser-playwright"; // Types cdp() as a Playwright CDPSession.
import { cdp, page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import {
  deriveWorkLogEntries,
  deriveTimelineEntries,
  type LiveWorkActivity,
} from "../../session-logic";
import { parsePersistedAppSettings } from "../../appSettings";
import type { TurnDiffSummary } from "../../types";
import { readTimelineScrollAnchor } from "./timelineScrollAnchors";
import { replayWheelOnTimeline } from "./timelineMinimapWheel";
import {
  buildTimelineRowExternals,
  buildTimelineRows,
  createTimelineRowCache,
  type TimelineRowExternalsInputs,
} from "./MessagesTimeline";
import { appendTerminalContextsToPrompt } from "../../lib/terminalContext";

const reducedMotionStore = vi.hoisted(() => {
  let value = false;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next: boolean) => {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock("../../hooks/useReducedMotion", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useReducedMotion: () =>
      useSyncExternalStore(reducedMotionStore.subscribe, reducedMotionStore.get),
  };
});

const APP_SETTINGS_STORAGE_KEY = "t3code:app-settings:v1";

type TimelineEntry = ReturnType<typeof deriveTimelineEntries>[number];
type TimelineWorkEntry = Extract<TimelineEntry, { kind: "work" }>["entry"];
const INLINE_DIFF_THREAD_ID = ThreadId.makeUnsafe("thread-inline-browser");
const getTurnDiffSpy = vi.fn();
const getFullThreadDiffSpy = vi.fn();
const getThreadFileChangesSpy = vi.fn();
const getThreadFileChangeSpy = vi.fn();
const nativeApiMock = {
  orchestration: {
    getTurnDiff: getTurnDiffSpy,
    getFullThreadDiff: getFullThreadDiffSpy,
    getThreadFileChanges: getThreadFileChangesSpy,
    getThreadFileChange: getThreadFileChangeSpy,
  },
} as unknown as NativeApi;

function persistAppSettings(settings: Record<string, unknown> = {}) {
  localStorage.setItem(
    APP_SETTINGS_STORAGE_KEY,
    JSON.stringify({
      ...parsePersistedAppSettings(null),
      ...settings,
    }),
  );
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
}

function makeReadWorkEntry(id: string, path: string, offsetSeconds: number): TimelineEntry {
  const createdAt = new Date(
    Date.parse("2026-03-04T12:00:00.000Z") + offsetSeconds * 1000,
  ).toISOString();
  return {
    id,
    kind: "work",
    createdAt,
    entry: {
      id,
      createdAt,
      label: "Read file",
      tone: "tool",
      requestKind: "file-read",
      readPaths: [path],
      changedFiles: [path],
    },
  } as unknown as TimelineEntry;
}

function makeCommandEntry(
  id: string,
  overrides: Partial<OrchestrationCommandExecution> = {},
): TimelineEntry {
  const startedAt = overrides.startedAt ?? "2026-03-04T12:00:09.000Z";
  const completedAt = overrides.completedAt ?? "2026-03-04T12:00:10.000Z";
  const updatedAt = overrides.updatedAt ?? completedAt;
  return {
    id,
    kind: "command",
    createdAt: startedAt,
    commandExecution: {
      id: id as OrchestrationCommandExecution["id"],
      threadId: "thread-1" as OrchestrationCommandExecution["threadId"],
      turnId: TurnId.makeUnsafe("turn-1"),
      providerItemId: null,
      command: "/bin/zsh -lc 'echo hello from transcript'",
      title: null,
      status: "completed",
      detail: null,
      exitCode: 0,
      output: "hello from transcript\n",
      outputTruncated: false,
      startedAt,
      completedAt,
      updatedAt,
      startedSequence: 1,
      lastUpdatedSequence: 2,
      ...overrides,
    },
  } as unknown as TimelineEntry;
}

function makeOverflowEntries(count: number): TimelineEntry[] {
  return Array.from({ length: count }, (_, index) =>
    index % 2 === 0
      ? makeUserEntry(`overflow-user-${index}`, `user row ${index} `.repeat(12), index)
      : makeAssistantEntry(
          `overflow-assistant-${index}`,
          `assistant row ${index} `.repeat(18),
          index,
        ),
  );
}

async function waitForScrollContainer(host: HTMLElement): Promise<HTMLElement> {
  let scrollContainer: HTMLElement | null = null;
  await vi.waitFor(() => {
    scrollContainer = host.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]');
    expect(scrollContainer, "Unable to find the LegendList scroll container.").not.toBeNull();
    expect(scrollContainer!.scrollHeight).toBeGreaterThan(scrollContainer!.clientHeight);
  });
  await waitForTimelineLayout(() => scrollContainer);
  return scrollContainer!;
}

function isElementVisibleWithinContainer(element: HTMLElement, container: HTMLElement): boolean {
  const elementRect = element.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  return elementRect.bottom > containerRect.top && elementRect.top < containerRect.bottom;
}

function scrollContainerToOffset(container: HTMLElement, nextScrollTop: number) {
  container.scrollTop = nextScrollTop;
  container.dispatchEvent(new Event("scroll"));
}

async function scrollTimelineToOffset(
  listRef: LegendListRef | null,
  container: HTMLElement,
  nextScrollTop: number,
) {
  await vi.waitFor(async () => {
    if (listRef?.scrollToOffset) {
      await listRef.scrollToOffset({ offset: nextScrollTop, animated: false });
    } else {
      scrollContainerToOffset(container, nextScrollTop);
    }
    // Let initial virtual-row measurements and scroll anchoring settle before
    // the test observes the requested position or appends more rows.
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    const expectedOffset = Math.min(nextScrollTop, container.scrollHeight - container.clientHeight);
    expect(Math.abs(container.scrollTop - expectedOffset)).toBeLessThan(2);
  });
}

describe("MessagesTimeline (LegendList)", () => {
  beforeEach(() => {
    localStorage.clear();
    persistAppSettings();
    getTurnDiffSpy.mockReset();
    getFullThreadDiffSpy.mockReset();
    getThreadFileChangesSpy.mockReset();
    getThreadFileChangeSpy.mockReset();
    getTurnDiffSpy.mockResolvedValue({ diff: "" });
    getFullThreadDiffSpy.mockResolvedValue({ diff: "" });
    getThreadFileChangesSpy.mockResolvedValue({
      threadId: INLINE_DIFF_THREAD_ID,
      fileChanges: [],
      latestSequence: 0,
      isFullSync: true,
    });
    getThreadFileChangeSpy.mockResolvedValue({ fileChange: null });
    (
      window as typeof window & {
        nativeApi?: NativeApi;
      }
    ).nativeApi = nativeApiMock;
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders the actual skill name from persisted generic tool history", async () => {
    const createdAt = "2026-03-04T12:00:01.000Z";
    const [entry] = deriveWorkLogEntries(
      [
        {
          id: EventId.makeUnsafe("skill-history"),
          createdAt,
          kind: "tool.completed",
          summary: "Tool call completed",
          tone: "tool",
          turnId: TurnId.makeUnsafe("turn-1"),
          payload: {
            itemType: "dynamic_tool_call",
            title: "Tool call",
            providerItemId: "skill-call",
            status: "completed",
            data: { toolName: "Skill", input: { skill: "team:review" } },
          },
        },
      ],
      undefined,
    );
    expect(entry?.toolTitle).toBe("Skill: team:review");
    await render(
      <TimelineHarness
        initialEntries={[
          makeUserEntry("skill-user", "Review the patch", 0),
          { id: entry!.id, kind: "work", createdAt, entry: entry! },
        ]}
        onIsAtEndChangeSpy={vi.fn()}
      />,
    );
    await expect.element(page.getByText("Skill: team:review", { exact: true })).toBeVisible();
  });

  it("keeps a collapsed thought collapsed and unquotable once it settles into a Thought row", async () => {
    persistAppSettings({ showReasoningExpanded: true });
    const thought = (streaming: boolean) => {
      const entry = makeAssistantEntry("thought-settles", "", 1);
      if (entry.kind !== "message") throw new Error("expected a message entry");
      return {
        ...entry,
        message: {
          ...entry.message,
          reasoningText: "Check the scroll anchor before the click.",
          streaming,
          ...(streaming ? { completedAt: undefined } : {}),
        },
      };
    };
    let api: TimelineHarnessApi | null = null;
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeUserEntry("thought-user", "Why?", 0), thought(true)]}
        onIsAtEndChangeSpy={vi.fn()}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );
    try {
      const reasoning = page.getByText("Check the scroll anchor before the click.");
      await expect.element(reasoning).toBeVisible();
      await page.getByRole("button", { name: "Thinking…" }).click();
      await expect.element(reasoning).not.toBeInTheDocument();

      api!.setEntries([makeUserEntry("thought-user", "Why?", 0), thought(false)]);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-slot="assistant-thought-row"]')).not.toBeNull();
      });
      await expect.element(page.getByRole("button", { name: "Thought" })).toBeVisible();
      await expect.element(reasoning).not.toBeInTheDocument();

      await page.getByRole("button", { name: "Thought" }).click();
      await expect.element(reasoning).toBeVisible();
      expect(reasoning.element().closest("[data-assistant-quote-exclude]")).not.toBeNull();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("restores a thread reading position after navigating away", async () => {
    const threadId = ThreadId.makeUnsafe("remember-reading-position");
    const entries = makeOverflowEntries(40);
    let list: LegendListRef | null = null;
    let api: TimelineHarnessApi | null = null;
    const screen = await render(
      <TimelineHarness
        threadId={threadId}
        initialEntries={entries}
        onIsAtEndChangeSpy={vi.fn()}
        initialHeight={360}
        onListRefChange={(value) => {
          list = value;
        }}
      />,
    );
    const node = () =>
      document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]')!;
    await expect.poll(() => node()?.scrollHeight ?? 0).toBeGreaterThan(1000);
    await scrollTimelineToOffset(list, node(), 700);
    const before = readTimelineScrollAnchor(node());

    await screen.unmount();
    const reopened = await render(
      <TimelineHarness
        threadId={threadId}
        initialEntries={entries}
        onIsAtEndChangeSpy={vi.fn()}
        initialHeight={360}
        setApi={(value) => {
          api = value;
        }}
      />,
    );
    const offsetFromSaved = () => {
      const after = readTimelineScrollAnchor(node());
      return after.rowId === before.rowId ? Math.abs(after.top - before.top) : 99999;
    };
    try {
      await expect.poll(offsetFromSaved).toBeLessThan(3);
      // Late size callbacks must not pin the reopened thread to the end.
      await waitForTimelineLayout(() => node());
      expect(offsetFromSaved()).toBeLessThan(3);
      // Following stays paused above the end and new rows do not move the reader.
      api!.setEntries([...entries, makeAssistantEntry("restored-tail", "Later reply", 120)]);
      await waitForTimelineLayout(() => node());
      expect(offsetFromSaved()).toBeLessThan(3);
    } finally {
      await reopened.unmount();
    }
  });

  it("navigates from a turn-rail tick to an offscreen user turn", async () => {
    await page.viewport(1200, 896);
    const host = document.createElement("div");
    document.body.append(host);
    let listRef: LegendListRef | null = null;
    await render(
      <TimelineHarness
        initialEntries={makeOverflowEntries(40)}
        initialHeight={360}
        onIsAtEndChangeSpy={() => {}}
        onListRefChange={(next) => {
          listRef = next;
        }}
      />,
      { container: host },
    );
    const container = await waitForScrollContainer(host);
    await vi.waitFor(() => {
      expect(
        host
          .querySelector('[data-testid="timeline-turn-rail"]')
          ?.getAttribute("data-persistent-gutter"),
      ).toBe("true");
    });
    await scrollTimelineToOffset(listRef, container, container.scrollHeight);
    const targetBefore = host.querySelector<HTMLElement>('[data-message-id="overflow-user-0"]');
    expect(targetBefore === null || !isElementVisibleWithinContainer(targetBefore, container)).toBe(
      true,
    );
    const strip = host.querySelector<HTMLButtonElement>('[data-testid="timeline-turn-rail-strip"]');
    expect(strip).not.toBeNull();
    const rect = strip!.getBoundingClientRect();
    strip!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, clientY: rect.top + 1, clientX: rect.left + 1 }),
    );
    await vi.waitFor(() => {
      const target = host.querySelector<HTMLElement>('[data-message-id="overflow-user-0"]');
      expect(target).not.toBeNull();
      expect(isElementVisibleWithinContainer(target!, container)).toBe(true);
    });
  });

  it("puts prompts on the right and navigates completed answers from the left rail", async () => {
    await page.viewport(1200, 896);
    const host = document.createElement("div");
    document.body.append(host);
    const entries = makeOverflowEntries(40).map((entry, index): TimelineEntry => {
      if (entry.kind !== "message") return entry;
      return {
        ...entry,
        message: {
          ...entry.message,
          turnId: TurnId.makeUnsafe(`rail-turn-${Math.floor(index / 2)}`),
          ...(entry.message.role === "assistant"
            ? { completedAt: new Date(Date.parse(entry.createdAt) + 1000).toISOString() }
            : {}),
        },
      };
    });
    let listRef: LegendListRef | null = null;
    const screen = await render(
      <TimelineHarness
        initialEntries={entries}
        initialHeight={360}
        onIsAtEndChangeSpy={() => {}}
        onListRefChange={(next) => {
          listRef = next;
        }}
      />,
      { container: host },
    );
    try {
      const container = await waitForScrollContainer(host);
      const userRail = host.querySelector<HTMLElement>('[data-testid="timeline-turn-rail"]')!;
      const answerRail = host.querySelector<HTMLElement>(
        '[data-testid="timeline-assistant-rail"]',
      )!;
      expect(userRail.dataset.railSide).toBe("right");
      expect(answerRail.dataset.railSide).toBe("left");
      const strip = answerRail.querySelector<HTMLButtonElement>("button")!;
      await scrollTimelineToOffset(listRef, container, container.scrollHeight);
      const rect = strip.getBoundingClientRect();
      strip.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          clientY: rect.top + 1,
          clientX: rect.left + 1,
        }),
      );
      await vi.waitFor(() => {
        const answer = host.querySelector<HTMLElement>('[data-message-id="overflow-assistant-1"]');
        expect(answer).not.toBeNull();
        expect(isElementVisibleWithinContainer(answer!, container)).toBe(true);
      });
      await page.viewport(600, 896);
      await vi.waitFor(() => {
        const column = host.querySelector<HTMLElement>('[data-timeline-root="true"]')!;
        const rightStrip = userRail.querySelector("button")!;
        expect(strip.getBoundingClientRect().right).toBeLessThanOrEqual(
          column.getBoundingClientRect().left,
        );
        expect(rightStrip.getBoundingClientRect().left).toBeGreaterThanOrEqual(
          column.getBoundingClientRect().right,
        );
      });
    } finally {
      await screen.unmount();
    }
  });

  it("scrolls the timeline when the wheel turns over the turn rail or minimap", async () => {
    await page.viewport(1200, 896);
    const host = document.createElement("div");
    document.body.append(host);
    let listRef: LegendListRef | null = null;
    await render(
      <TimelineHarness
        initialEntries={makeOverflowEntries(40)}
        initialHeight={360}
        onIsAtEndChangeSpy={() => {}}
        onListRefChange={(next) => {
          listRef = next;
        }}
      />,
      { container: host },
    );
    const container = await waitForScrollContainer(host);
    await scrollTimelineToOffset(listRef, container, container.scrollHeight);
    const targets = [
      host.querySelector<HTMLElement>('[data-testid="timeline-turn-rail-strip"]'),
      host.querySelector<HTMLElement>('[aria-label="Conversation minimap"]'),
    ];
    for (const target of targets) {
      expect(target).not.toBeNull();
      const before = container.scrollTop;
      const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -200 });
      target!.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(container.scrollTop).toBeLessThan(before));
    }
  });

  it("keeps a text drag in its message across the turn rail and minimap", async ({
    onTestFinished,
  }) => {
    await page.viewport(600, 896);
    const host = document.createElement("div");
    document.body.append(host);
    let listRef: LegendListRef | null = null;
    await render(
      <TimelineHarness
        initialEntries={makeOverflowEntries(40)}
        initialHeight={360}
        onIsAtEndChangeSpy={() => {}}
        onListRefChange={(next) => {
          listRef = next;
        }}
      />,
      { container: host },
    );
    const container = await waitForScrollContainer(host);
    await scrollTimelineToOffset(listRef, container, 0);
    const rail = host.querySelector<HTMLElement>('[data-testid="timeline-turn-rail-strip"]')!;
    const minimap = host.querySelector<HTMLElement>('[aria-label="Conversation minimap"]')!;
    const railBounds = rail.getBoundingClientRect();
    const minimapBounds = minimap.getBoundingClientRect();
    const railX = railBounds.x + railBounds.width / 2;
    const minimapX = minimapBounds.x + minimapBounds.width / 2;
    const message = host.querySelector<HTMLElement>('[data-message-id="overflow-assistant-1"]')!;
    const firstLine = document.createRange();
    firstLine.selectNodeContents(message.querySelector("p")!);
    const lineBounds = firstLine.getClientRects()[0]!;
    const y = lineBounds.y + lineBounds.height / 2;
    const startX = lineBounds.x + 8;

    // CDP uses coordinates in the outer page, where Vitest may scale the test iframe.
    const frame = window.frameElement?.getBoundingClientRect();
    const mouse = (
      type: "mousePressed" | "mouseMoved" | "mouseReleased",
      x: number,
      y: number,
      buttons: number,
    ) =>
      cdp().send("Input.dispatchMouseEvent", {
        type,
        x: frame ? x * (frame.width / window.innerWidth) + frame.left : x,
        y: frame ? y * (frame.height / window.innerHeight) + frame.top : y,
        button: type === "mouseMoved" && buttons === 0 ? "none" : "left",
        buttons,
        ...(type === "mouseMoved" ? {} : { clickCount: 1 }),
        force: buttons > 0 ? 0.5 : 0,
      });
    onTestFinished(async () => {
      await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0, buttons: 0 });
    });

    expect(document.elementFromPoint(railX, y)).toBe(rail);
    expect(document.elementFromPoint(minimapX, y)).toBe(minimap);
    await mouse("mouseMoved", startX, y, 0);
    await mouse("mousePressed", startX, y, 1);
    try {
      await mouse("mouseMoved", startX + 120, y, 1);
      const selection = window.getSelection()!;
      const initialLength = selection.toString().length;
      expect(initialLength).toBeGreaterThan(0);
      for (const x of [railX, minimapX]) {
        await mouse("mouseMoved", x, y, 1);
        expect(container.contains(document.elementFromPoint(x, y))).toBe(true);
        expect(host.querySelector("[data-turn-rail-preview]")).toBeNull();
        expect(selection.toString().length).toBeGreaterThan(initialLength);
        expect(message.contains(selection.anchorNode)).toBe(true);
        expect(message.contains(selection.focusNode)).toBe(true);
      }
    } finally {
      await mouse("mouseReleased", minimapX, y, 0);
    }
    expect(document.elementFromPoint(railX, y)).toBe(rail);
    expect(document.elementFromPoint(minimapX, y)).toBe(minimap);
    await mouse("mouseMoved", railX, y, 0);
    await vi.waitFor(() => expect(host.querySelector("[data-turn-rail-preview]")).not.toBeNull());

    // A drag originating on the minimap keeps scrubbing even outside the track.
    await mouse("mousePressed", minimapX, minimapBounds.top + 1, 1);
    try {
      await mouse("mouseMoved", startX, minimapBounds.bottom - 1, 1);
      await vi.waitFor(() => {
        expect(container.scrollTop).toBeGreaterThan(container.scrollHeight / 2);
      });
    } finally {
      await mouse("mouseReleased", startX, minimapBounds.bottom - 1, 0);
    }
  });

  it.each(["pointermove", "pointercancel"])(
    "restores the minimap after a pen drag ends with %s",
    async (releaseType) => {
      const host = document.createElement("div");
      document.body.append(host);
      await render(
        <TimelineHarness
          initialEntries={makeOverflowEntries(40)}
          initialHeight={360}
          onIsAtEndChangeSpy={() => {}}
        />,
        { container: host },
      );
      const container = await waitForScrollContainer(host);
      const minimap = host.querySelector<HTMLElement>('[aria-label="Conversation minimap"]')!;
      const area = minimap.parentElement!;
      // Start on the timeline surface outside the virtualized list.
      expect(container.contains(area)).toBe(false);
      const pen = { bubbles: true, pointerId: 42, pointerType: "pen", isPrimary: true };
      area.dispatchEvent(new PointerEvent("pointerdown", { ...pen, button: 0, buttons: 1 }));
      expect(getComputedStyle(minimap).pointerEvents).toBe("none");

      window.dispatchEvent(new PointerEvent(releaseType, { ...pen, buttons: 0 }));
      expect(getComputedStyle(minimap).pointerEvents).toBe("auto");
    },
  );

  it("tracks the active turn-rail tick while scrolling", async () => {
    await page.viewport(1200, 896);
    const host = document.createElement("div");
    document.body.append(host);
    let listRef: LegendListRef | null = null;
    await render(
      <TimelineHarness
        initialEntries={makeOverflowEntries(40)}
        initialHeight={360}
        onIsAtEndChangeSpy={() => {}}
        onListRefChange={(next) => {
          listRef = next;
        }}
      />,
      { container: host },
    );
    const container = await waitForScrollContainer(host);
    await scrollTimelineToOffset(listRef, container, 0);
    await vi.waitFor(() => {
      const active = host.querySelector('[data-turn-rail-active="true"]');
      expect(active).not.toBeNull();
      expect([...host.querySelectorAll("[data-turn-rail-tick]")].indexOf(active!)).toBe(0);
    });
    await scrollTimelineToOffset(listRef, container, container.scrollHeight);
    await vi.waitFor(() => {
      const ticks = [...host.querySelectorAll("[data-turn-rail-tick]")];
      const active = host.querySelector('[data-turn-rail-active="true"]');
      expect(active).not.toBeNull();
      expect(ticks.indexOf(active!)).toBeGreaterThan(0);
    });
  });

  it("keeps a visible turn-rail hit target inside the measured gutter", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    await page.viewport(1200, 896);
    await render(
      <TimelineHarness
        initialEntries={makeOverflowEntries(8)}
        initialHeight={360}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );
    await waitForScrollContainer(host);
    const rail = host.querySelector<HTMLElement>('[data-testid="timeline-turn-rail"]');
    const strip = host.querySelector<HTMLElement>('[data-testid="timeline-turn-rail-strip"]');
    await vi.waitFor(() => expect(rail?.dataset.persistentGutter).toBe("true"));
    expect(Number.parseFloat(getComputedStyle(strip!).width)).toBeGreaterThan(0);

    await page.viewport(600, 896);
    await vi.waitFor(() => {
      expect(rail?.dataset.persistentGutter).toBe("false");
      expect(Number.parseFloat(getComputedStyle(strip!).width)).toBeGreaterThan(0);
      expect(getComputedStyle(strip!).pointerEvents).toBe("auto");
      expect(Number.parseFloat(getComputedStyle(rail!).opacity)).toBeGreaterThan(0);
    });
    const messageText = host.querySelector<HTMLElement>('[data-message-id="overflow-user-0"]');
    const contentColumn = host.querySelector<HTMLElement>('[data-timeline-root="true"]');
    expect(rail!.dataset.railSide).toBe("right");
    expect(strip!.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      contentColumn!.getBoundingClientRect().right,
    );
    expect(getComputedStyle(messageText!).pointerEvents).not.toBe("none");

    const compactStripRect = strip!.getBoundingClientRect();
    strip!.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        clientX: compactStripRect.left + 1,
        clientY: compactStripRect.top + compactStripRect.height / 2,
      }),
    );
    await vi.waitFor(() => {
      expect(host.querySelector("[data-turn-rail-preview]")).not.toBeNull();
    });
  });

  it("renders the empty-state copy and the listHeaderContent when no entries are present", async () => {
    // Regression for the empty-timeline + tasks panel case: the plan called
    // out that the tasks panel must still render when details are loaded but
    // the timeline is empty. MessagesTimeline must render the header slot in
    // the empty branch, not only inside LegendList.ListHeaderComponent.
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[]}
        onIsAtEndChangeSpy={() => {}}
        headerContent={<div data-testid="tasks-panel-stub">Tasks panel content</div>}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Send a message to start the conversation.");
        const taskPanel = host.querySelector('[data-testid="tasks-panel-stub"]');
        expect(taskPanel, "Tasks panel must render alongside the empty state.").not.toBeNull();
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps the latest turn's work log open and collapses it once the next turn starts", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    let api: TimelineHarnessApi | null = null;
    const firstTurn = [
      makeUserEntry("collapse-user-1", "Read the sources", 0),
      makeReadWorkEntry("collapse-work-1", "src/a.ts", 1),
      makeReadWorkEntry("collapse-work-2", "src/b.ts", 2),
    ];
    const screen = await render(
      <TimelineHarness
        initialEntries={firstTurn}
        initialIsWorking
        onIsAtEndChangeSpy={() => {}}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );
    const summaryButton = () =>
      host.querySelector<HTMLButtonElement>('[data-slot="work-group-summary"]');

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("src/a.ts");
      });
      expect(summaryButton()).toBeNull();

      // The turn settles under the reader: the group must stay open.
      const settledTurn = [...firstTurn, makeAssistantEntry("collapse-assistant-1", "Done.", 3)];
      api!.setTimelineState({ entries: settledTurn, isWorking: false });
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Done.");
      });
      expect(summaryButton()).toBeNull();
      expect(host.textContent).toContain("src/b.ts");

      // The next send pushes the group into a prior turn, which collapses.
      api!.setTimelineState({
        entries: [...settledTurn, makeUserEntry("collapse-user-2", "Now fix it", 4)],
        isWorking: true,
      });
      await vi.waitFor(() => {
        expect(summaryButton()).not.toBeNull();
      });
      expect(summaryButton()!.textContent).toContain("Read 2 files");
      expect(summaryButton()!.getAttribute("aria-expanded")).toBe("false");
      expect(host.textContent).not.toContain("src/a.ts");

      summaryButton()!.click();
      await vi.waitFor(() => {
        expect(host.textContent).toContain("src/a.ts");
      });
      expect(summaryButton()).toBeNull();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("counts a re-read file once and shows a prior turn's errors as a pill", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const failedAt = new Date(Date.parse("2026-03-04T12:00:03.000Z")).toISOString();
    const entries = [
      makeUserEntry("pill-user-1", "Check it", 0),
      makeReadWorkEntry("pill-read-1", "src/a.ts", 1),
      makeReadWorkEntry("pill-read-2", "src/a.ts", 2),
      {
        id: "pill-failed",
        kind: "work",
        createdAt: failedAt,
        entry: {
          id: "pill-failed",
          createdAt: failedAt,
          label: "Command failed",
          tone: "tool",
          status: "failed",
          isIssue: true,
          itemType: "command_execution",
          command: "bun run typecheck",
        },
      } as unknown as TimelineEntry,
      makeAssistantEntry("pill-assistant-1", "Done.", 4),
      makeUserEntry("pill-user-2", "Next", 5),
    ];
    const screen = await render(
      <TimelineHarness initialEntries={entries} onIsAtEndChangeSpy={() => {}} />,
      { container: host },
    );
    try {
      const summary = () =>
        host.querySelector<HTMLButtonElement>('[data-slot="work-group-summary"]');
      await vi.waitFor(() => {
        expect(summary()).not.toBeNull();
      });
      expect(summary()!.textContent).toContain("Read 1 file · Ran 1 command");
      expect(summary()!.querySelector('[data-slot="work-group-issues"]')?.textContent).toBe(
        "1 error",
      );
      // A screen reader hears the counts apart from the summary.
      expect(summary()!.textContent).toContain("Ran 1 command, 1 error");
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders an aside as a work row that expands to its answer", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const createdAt = new Date(Date.parse("2026-03-04T12:00:01.000Z")).toISOString();
    const entries = [
      makeUserEntry("aside-user-1", "Explain", 0),
      {
        id: "aside-1",
        kind: "work",
        createdAt,
        entry: {
          id: "aside-1",
          createdAt,
          label: "Aside: what does this flag do?",
          detail: "It turns on verbose logging.",
          tone: "info",
          activityKind: "native.aside",
        },
      } as unknown as TimelineEntry,
    ];
    const screen = await render(
      <TimelineHarness initialEntries={entries} onIsAtEndChangeSpy={() => {}} />,
      { container: host },
    );
    try {
      const toggle = () =>
        host.querySelector<HTMLButtonElement>('[data-slot="native-aside"] button');
      await vi.waitFor(() => {
        expect(toggle()).not.toBeNull();
      });
      expect(host.querySelector("details")).toBeNull();
      expect(toggle()!.textContent).toContain("Aside - what does this flag do?");
      expect(toggle()!.getAttribute("aria-expanded")).toBe("false");
      expect(host.textContent).not.toContain("It turns on verbose logging.");
      toggle()!.click();
      await vi.waitFor(() => {
        expect(host.textContent).toContain("It turns on verbose logging.");
      });
      expect(toggle()!.getAttribute("aria-expanded")).toBe("true");
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  describe("work log controls", () => {
    const at = (seconds: number) =>
      new Date(Date.parse("2026-03-04T12:00:00.000Z") + seconds * 1000).toISOString();
    const workEntry = (
      id: string,
      seconds: number,
      entry: Record<string, unknown>,
    ): TimelineEntry =>
      ({
        id,
        kind: "work",
        createdAt: at(seconds),
        entry: { id, createdAt: at(seconds), tone: "tool", category: "tool", ...entry },
      }) as unknown as TimelineEntry;
    const readEntry = (id: string, seconds: number, path: string) =>
      workEntry(id, seconds, { label: "Read file", requestKind: "file-read", readPaths: [path] });
    const failedEntry = (id: string, seconds: number, detail = "exit 2") =>
      workEntry(id, seconds, {
        label: "bun run typecheck",
        itemType: "command_execution",
        command: "bun run typecheck",
        status: "failed",
        isIssue: true,
        detail,
      });
    const noteEntry = (id: string, seconds: number) =>
      workEntry(id, seconds, { label: "Workspace note", tone: "info", category: "other" });
    const buttonWithText = (host: HTMLElement, text: string) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === text,
      );

    it("filters this thread from the group header and resets on another thread", async () => {
      const host = document.createElement("div");
      document.body.append(host);
      let api: TimelineHarnessApi | null = null;
      const screen = await render(
        <TimelineHarness
          threadId={ThreadId.makeUnsafe("filter-thread-1")}
          initialEntries={[
            makeUserEntry("filter-user", "Check it", 0),
            noteEntry("filter-note", 1),
            readEntry("filter-read", 2, "src/a.ts"),
            failedEntry("filter-failed", 3),
          ]}
          onIsAtEndChangeSpy={() => {}}
          setApi={(next) => {
            api = next;
          }}
        />,
        { container: host },
      );
      try {
        await vi.waitFor(() => {
          expect(host.querySelector('[data-slot="work-log-filter"]')).not.toBeNull();
        });
        expect(host.textContent).toContain("src/a.ts");
        buttonWithText(host, "Issues")!.click();
        await vi.waitFor(() => {
          expect(host.textContent).not.toContain("src/a.ts");
        });
        expect(host.querySelector('[data-slot="work-log-filter-count"]')?.textContent).toBe(
          "1 of 3",
        );
        expect(
          host.querySelector('[data-slot="work-log-hidden-by-filter"]')?.textContent,
        ).toContain("2 steps hidden by filter");
        expect(host.textContent).toContain("bun run typecheck");
        // Hooks never appear in this thread, so its chip is not offered.
        expect(buttonWithText(host, "Hooks")).toBeUndefined();

        host.querySelector<HTMLButtonElement>('[data-slot="work-log-clear-filter"]')!.click();
        await vi.waitFor(() => {
          expect(host.textContent).toContain("src/a.ts");
        });
        expect(host.querySelector('[data-slot="work-log-hidden-by-filter"]')).toBeNull();

        buttonWithText(host, "Tools")!.click();
        await vi.waitFor(() => {
          expect(host.textContent).not.toContain("Workspace note");
        });
        api!.setThreadId(ThreadId.makeUnsafe("filter-thread-2"));
        await vi.waitFor(() => {
          expect(host.textContent).toContain("Workspace note");
        });
      } finally {
        await screen.unmount();
        host.remove();
      }
    });

    it("folds a group the filter empties into one muted line", async () => {
      const host = document.createElement("div");
      document.body.append(host);
      const screen = await render(
        <TimelineHarness
          initialEntries={[
            makeUserEntry("muted-user", "Check it", 0),
            noteEntry("muted-note-1", 1),
            readEntry("muted-read-1", 2, "src/first.ts"),
            makeAssistantEntry("muted-assistant", "Looking further.", 3),
            noteEntry("muted-note-2", 4),
            failedEntry("muted-failed", 5),
          ]}
          onIsAtEndChangeSpy={() => {}}
        />,
        { container: host },
      );
      try {
        await vi.waitFor(() => {
          expect(host.querySelectorAll('[data-slot="work-log-filter"]').length).toBe(2);
        });
        buttonWithText(host, "Issues")!.click();
        await vi.waitFor(() => {
          expect(host.querySelector('[data-slot="work-group-filtered-out"]')).not.toBeNull();
        });
        const muted = host.querySelector('[data-slot="work-group-filtered-out"]')!;
        expect(muted.textContent).toContain("Read 1 file");
        expect(muted.textContent).toContain("hidden by filter");
        expect(host.textContent).not.toContain("src/first.ts");
        expect(host.textContent).toContain("bun run typecheck");
      } finally {
        await screen.unmount();
        host.remove();
      }
    });

    it("matches hooks attached to a tool call under each filter", async () => {
      const host = document.createElement("div");
      document.body.append(host);
      const hook = {
        id: "nested-hook",
        createdAt: at(3),
        label: "postToolUse hook (failed)",
        tone: "error",
        category: "hook",
        isIssue: true,
        activityKind: "hook.completed",
        diagnostic: {
          type: "hook",
          id: "nested-hook",
          status: "failed",
          outcome: "error",
          hookEvent: "postToolUse",
        },
      };
      const screen = await render(
        <TimelineHarness
          initialEntries={[
            makeUserEntry("nested-user", "Edit it", 0),
            noteEntry("nested-note", 1),
            readEntry("nested-read", 2, "src/read.ts"),
            workEntry("nested-tool", 3, {
              label: "bun run lint",
              itemType: "command_execution",
              command: "bun run lint",
              status: "completed",
              nestedDiagnostics: [hook],
            }),
          ]}
          onIsAtEndChangeSpy={() => {}}
        />,
        { container: host },
      );
      try {
        // The only hook is attached to the call, and the chip is still offered.
        await vi.waitFor(() => {
          expect(buttonWithText(host, "Hooks")).toBeTruthy();
        });
        expect(host.textContent).toContain("postToolUse hook (failed)");
        buttonWithText(host, "Hooks")!.click();
        await vi.waitFor(() => {
          expect(host.textContent).not.toContain("src/read.ts");
        });
        expect(host.textContent).toContain("bun run lint");
        expect(host.textContent).toContain("postToolUse hook (failed)");

        // A successful call with a failed hook is an issue.
        buttonWithText(host, "Issues")!.click();
        await vi.waitFor(() => {
          expect(host.querySelector('[data-slot="work-log-filter-count"]')?.textContent).toBe(
            "1 of 3",
          );
        });
        expect(host.textContent).toContain("postToolUse hook (failed)");

        // Tools keeps the call and leaves its hooks out, as the old filter did.
        buttonWithText(host, "Tools")!.click();
        await vi.waitFor(() => {
          expect(host.textContent).not.toContain("postToolUse hook (failed)");
        });
        expect(host.textContent).toContain("bun run lint");
        expect(host.textContent).toContain("src/read.ts");
      } finally {
        await screen.unmount();
        host.remove();
      }
    });

    it("shows the filtered count on an expanded earlier-turn group", async () => {
      const host = document.createElement("div");
      document.body.append(host);
      const screen = await render(
        <TimelineHarness
          initialEntries={[
            makeUserEntry("prior-user", "Check it", 0),
            noteEntry("prior-note", 1),
            readEntry("prior-read", 2, "src/prior.ts"),
            failedEntry("prior-failed", 3),
            makeUserEntry("later-user", "Thanks", 10),
          ]}
          onIsAtEndChangeSpy={() => {}}
        />,
        { container: host },
      );
      try {
        await vi.waitFor(() => {
          expect(
            host.querySelector(
              '[data-slot="work-group-summary"], [data-slot="work-group-collapse"]',
            ),
          ).not.toBeNull();
        });
        host.querySelector<HTMLButtonElement>('[data-slot="work-group-summary"]')?.click();
        await vi.waitFor(() => {
          expect(buttonWithText(host, "Issues")).toBeTruthy();
        });
        buttonWithText(host, "Issues")!.click();
        await vi.waitFor(() => {
          expect(
            host.querySelector(
              '[data-slot="work-group-collapse"] [data-slot="work-log-filter-count"]',
            )?.textContent,
          ).toBe("1 of 3");
        });
      } finally {
        await screen.unmount();
        host.remove();
      }
    });

    it("keeps Load earlier work on a group the filter empties", async () => {
      const host = document.createElement("div");
      document.body.append(host);
      const onLoadEarlierWork = vi.fn();
      const screen = await render(
        <TimelineHarness
          initialEntries={[
            makeUserEntry("boundary-user", "Look around", 0),
            noteEntry("boundary-note", 1),
            readEntry("boundary-read", 2, "src/boundary.ts"),
          ]}
          olderActivityBoundaryId="boundary-note"
          onLoadEarlierWork={onLoadEarlierWork}
          onIsAtEndChangeSpy={() => {}}
        />,
        { container: host },
      );
      try {
        await vi.waitFor(() => {
          expect(buttonWithText(host, "Issues")).toBeTruthy();
        });
        buttonWithText(host, "Issues")!.click();
        await vi.waitFor(() => {
          expect(host.querySelector('[data-slot="work-group-filtered-out"]')).not.toBeNull();
        });
        buttonWithText(host, "Load earlier work")!.click();
        expect(onLoadEarlierWork).toHaveBeenCalledTimes(1);
      } finally {
        await screen.unmount();
        host.remove();
      }
    });

    it("reveals every row of a long group with Show all", async () => {
      const host = document.createElement("div");
      document.body.append(host);
      const reads = Array.from({ length: 20 }, (_, index) =>
        readEntry(`all-read-${index}`, index + 1, `src/file-${index}.ts`),
      );
      const screen = await render(
        <TimelineHarness
          initialEntries={[makeUserEntry("all-user", "Read everything", 0), ...reads]}
          initialHeight={2400}
          onIsAtEndChangeSpy={() => {}}
        />,
        { container: host },
      );
      try {
        await vi.waitFor(() => {
          expect(host.querySelector('[data-slot="work-group-show-all"]')?.textContent).toBe(
            "Show all 14",
          );
        });
        expect(host.textContent).not.toContain("src/file-0.ts");
        host.querySelector<HTMLButtonElement>('[data-slot="work-group-show-all"]')!.click();
        await vi.waitFor(() => {
          expect(host.textContent).toContain("src/file-0.ts");
        });
        expect(host.textContent).toContain("src/file-19.ts");
        expect(host.querySelector('[data-slot="work-group-show-all"]')).toBeNull();
        expect(buttonWithText(host, "Show less")).toBeTruthy();
      } finally {
        await screen.unmount();
        host.remove();
      }
    });

    it("opens a failed row's output, copies it, and keeps it open across scrolling", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const host = document.createElement("div");
      document.body.append(host);
      const output = "src/session-logic.ts(1988,7): error TS2322\nFound 1 error in 1 file.";
      // Rows on both sides, so the failed row leaves LegendList's draw window either way.
      const filler = (prefix: string, start: number) =>
        Array.from({ length: 60 }, (_, index) =>
          makeAssistantEntry(
            `${prefix}-${index}`,
            `Filler reply ${index} `.repeat(30),
            start + index,
          ),
        );
      const entries = [
        ...filler("scroll-before", 0),
        makeUserEntry("detail-user", "Typecheck", 100),
        failedEntry("detail-failed", 101, output),
        ...filler("scroll-after", 200),
      ];
      let api: TimelineHarnessApi | null = null;
      const screen = await render(
        <TimelineHarness
          initialEntries={entries}
          initialHeight={400}
          onIsAtEndChangeSpy={() => {}}
          setApi={(next) => {
            api = next;
          }}
        />,
        { container: host },
      );
      try {
        const viewport = await waitForScrollContainer(host);
        const toggle = () =>
          host.querySelector<HTMLButtonElement>('[data-slot="work-entry-detail-toggle"]');
        // Walk down from the top until the row is drawn, and remember where that was.
        let rowOffset = 0;
        await vi.waitFor(
          () => {
            scrollContainerToOffset(viewport, rowOffset);
            const found = toggle();
            if (!found) rowOffset += 200;
            expect(found).not.toBeNull();
          },
          { timeout: 15_000, interval: 50 },
        );
        expect(toggle()!.getAttribute("aria-expanded")).toBe("false");
        toggle()!.click();
        await vi.waitFor(() => {
          expect(host.querySelector('[data-slot="work-entry-detail"]')?.textContent).toContain(
            "Found 1 error in 1 file.",
          );
        });
        host.querySelector<HTMLButtonElement>('[data-slot="work-entry-detail-copy"]')!.click();
        await vi.waitFor(() => {
          expect(writeText).toHaveBeenCalledWith(output);
          expect(host.querySelector('[data-slot="work-entry-detail-copy"]')?.textContent).toBe(
            "Copied",
          );
        });

        // LegendList parks containers off-screen instead of unmounting them, so this checks
        // the round trip; the open state lives above the rows either way.
        scrollContainerToOffset(viewport, viewport.scrollHeight);
        await waitForTimelineLayout(() => viewport);
        await vi.waitFor(
          () => {
            scrollContainerToOffset(viewport, rowOffset);
            expect(toggle()).not.toBeNull();
          },
          { timeout: 4000 },
        );
        expect(toggle()!.getAttribute("aria-expanded")).toBe("true");
        expect(host.querySelector('[data-slot="work-entry-detail"]')).not.toBeNull();
        // A re-derived entry (a new object for the same row) stays open too.
        api!.setEntries([
          ...entries.slice(0, -61),
          failedEntry("detail-failed", 101, output),
          ...entries.slice(-60),
        ]);
        await waitForTimelineLayout(() => viewport);
        expect(host.querySelector('[data-slot="work-entry-detail"]')).not.toBeNull();
      } finally {
        await screen.unmount();
        host.remove();
        if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
        else delete (navigator as { clipboard?: unknown }).clipboard;
      }
    });

    it("shows a finished row's duration, hidden under the timestamp on hover", async () => {
      const host = document.createElement("div");
      document.body.append(host);
      const screen = await render(
        <TimelineHarness
          initialEntries={[
            makeUserEntry("duration-user", "Test", 0),
            workEntry("duration-slow", 20, {
              label: "bun run test",
              itemType: "command_execution",
              command: "bun run test",
              status: "completed",
              startedAt: at(1),
            }),
            workEntry("duration-fast", 21, {
              label: "ls",
              itemType: "command_execution",
              command: "ls",
              status: "completed",
              startedAt: at(20.5),
            }),
          ]}
          onIsAtEndChangeSpy={() => {}}
        />,
        { container: host },
      );
      try {
        await vi.waitFor(() => {
          expect(host.querySelectorAll('[data-slot="work-entry-duration"]').length).toBe(1);
        });
        const duration = host.querySelector<HTMLElement>('[data-slot="work-entry-duration"]')!;
        expect(duration.textContent).toBe("19s");
        const row = duration.closest<HTMLElement>(".group\\/work-entry")!;
        const time = row.querySelector<HTMLElement>("time")!;
        expect(getComputedStyle(duration).opacity).toBe("1");
        expect(getComputedStyle(time).opacity).toBe("0");
        await userEvent.hover(row);
        await vi.waitFor(() => {
          expect(getComputedStyle(duration).opacity).toBe("0");
          expect(getComputedStyle(time).opacity).toBe("1");
        });
      } finally {
        await screen.unmount();
        host.remove();
      }
    });
  });

  describe("work log keyboard and export", () => {
    const at = (seconds: number) =>
      new Date(Date.parse("2026-03-04T12:00:00.000Z") + seconds * 1000).toISOString();
    const failedEntry = (id: string, seconds: number): TimelineEntry =>
      ({
        id,
        kind: "work",
        createdAt: at(seconds),
        entry: {
          id,
          createdAt: at(seconds),
          label: "bun run typecheck",
          tone: "tool",
          category: "tool",
          itemType: "command_execution",
          command: "bun run typecheck",
          status: "failed",
          isIssue: true,
          detail: "exit 2",
        },
      }) as unknown as TimelineEntry;
    // A finished turn whose collapsed group holds a failure, then a long later turn.
    const entries = (prefix: string) => [
      makeUserEntry(`${prefix}-user-1`, "Typecheck", 0),
      makeReadWorkEntry(`${prefix}-read`, "src/a.ts", 1),
      failedEntry(`${prefix}-failed`, 2),
      makeAssistantEntry(`${prefix}-assistant-1`, "It failed.", 3),
      makeUserEntry(`${prefix}-user-2`, "Keep going", 4),
      ...Array.from({ length: 30 }, (_, index) =>
        makeAssistantEntry(
          `${prefix}-filler-${index}`,
          `Later reply ${index} `.repeat(20),
          5 + index,
        ),
      ),
    ];

    it("opens and focuses the previous issue group from the end of the thread", async () => {
      const host = document.createElement("div");
      document.body.append(host);
      let api: TimelineHarnessApi | null = null;
      const screen = await render(
        <TimelineHarness
          initialEntries={entries("jump")}
          initialHeight={400}
          onIsAtEndChangeSpy={() => {}}
          setApi={(next) => {
            api = next;
          }}
        />,
        { container: host },
      );
      try {
        const viewport = await waitForScrollContainer(host);
        await waitForTimelineLayout(() => viewport);
        expect(host.textContent).not.toContain("bun run typecheck");
        api!.requestIssueNavigation(-1);
        await vi.waitFor(() => {
          const active = document.activeElement as HTMLElement | null;
          expect(active?.dataset.slot).toBe("work-group-collapse");
          expect(active?.getAttribute("aria-expanded")).toBe("true");
        });
        expect(host.textContent).toContain("bun run typecheck");
        // Nothing comes before it, so another press stays put.
        api!.requestIssueNavigation(-1);
        await waitForTimelineLayout(() => viewport);
        expect((document.activeElement as HTMLElement | null)?.dataset.slot).toBe(
          "work-group-collapse",
        );
      } finally {
        await screen.unmount();
        host.remove();
      }
    });

    it("toggles a collapsed summary with Enter and Space", async () => {
      const host = document.createElement("div");
      document.body.append(host);
      const screen = await render(
        <TimelineHarness
          initialEntries={entries("keys").slice(0, 5)}
          onIsAtEndChangeSpy={() => {}}
        />,
        { container: host },
      );
      try {
        const summary = () =>
          host.querySelector<HTMLButtonElement>('[data-slot="work-group-summary"]');
        await vi.waitFor(() => expect(summary()).not.toBeNull());
        summary()!.focus();
        await userEvent.keyboard("{Enter}");
        await vi.waitFor(() => {
          expect(summary()).toBeNull();
          expect(host.querySelector('[data-slot="work-group-collapse"]')).not.toBeNull();
        });
        host.querySelector<HTMLButtonElement>('[data-slot="work-group-collapse"]')!.focus();
        await userEvent.keyboard(" ");
        await vi.waitFor(() => expect(summary()).not.toBeNull());
      } finally {
        await screen.unmount();
        host.remove();
      }
    });

    it("copies a collapsed group as Markdown from its menu", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const host = document.createElement("div");
      document.body.append(host);
      const screen = await render(
        <TimelineHarness
          initialEntries={entries("copy").slice(0, 5)}
          onIsAtEndChangeSpy={() => {}}
        />,
        { container: host },
      );
      try {
        await vi.waitFor(() => {
          expect(host.querySelector('[data-slot="work-group-menu"]')).not.toBeNull();
        });
        await page.elementLocator(host.querySelector('[data-slot="work-group-menu"]')!).click();
        await page.getByRole("menuitem", { name: "Copy issues only" }).click();
        await vi.waitFor(() => {
          expect(writeText).toHaveBeenCalledWith(
            ["## Work log (1.0s)", "", "- `bun run typecheck`: failed"].join("\n"),
          );
        });
      } finally {
        await screen.unmount();
        host.remove();
      }
    });
  });

  it("toggles an aside by keyboard while text elsewhere is selected", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const outside = document.createElement("p");
    outside.textContent = "Selected elsewhere";
    document.body.append(outside);
    const createdAt = new Date(Date.parse("2026-03-04T12:00:01.000Z")).toISOString();
    const aside = (id: string, detail: string | undefined) =>
      ({
        id,
        kind: "work",
        createdAt,
        entry: {
          id,
          createdAt,
          label: `Aside: question ${id}`,
          ...(detail ? { detail } : {}),
          tone: "info",
          activityKind: "native.aside",
        },
      }) as unknown as TimelineEntry;
    const entries = [
      makeUserEntry("aside-kb-user", "Explain", 0),
      aside("aside-answered", "The answer."),
      aside("aside-pending", undefined),
    ];
    const screen = await render(
      <TimelineHarness initialEntries={entries} onIsAtEndChangeSpy={() => {}} />,
      { container: host },
    );
    try {
      const rows = () => host.querySelectorAll<HTMLElement>('[data-slot="native-aside"]');
      await vi.waitFor(() => {
        expect(rows()).toHaveLength(2);
      });
      // An aside with no answer yet has nothing to expand.
      expect(rows()[1]!.querySelector("button")).toBeNull();
      expect(rows()[1]!.textContent).toContain("question aside-pending");

      const toggle = rows()[0]!.querySelector<HTMLButtonElement>("button")!;
      window.getSelection()!.selectAllChildren(outside);
      expect(window.getSelection()!.isCollapsed).toBe(false);
      toggle.focus();
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(host.textContent).toContain("The answer.");
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
    } finally {
      window.getSelection()?.removeAllRanges();
      outside.remove();
      await screen.unmount();
      host.remove();
    }
  });

  it.each(["active stream", "pending send"] as const)(
    "preserves the work heading and tail following during a %s",
    async (mode) => {
      let api: TimelineHarnessApi | null = null;
      const entries = [
        ...Array.from({ length: 12 }, (_, index) =>
          makeUserEntry("context-" + index, "Earlier context", index),
        ),
        ...Array.from({ length: 10 }, (_, index) =>
          makeReadWorkEntry("expand-work-" + index, "src/file-" + index + ".ts", 12 + index),
        ),
        makeAssistantEntry("expand-answer", "Done", 23),
        makeUserEntry("expand-next-turn", "Next task", 24),
      ];
      const reply = makeAssistantEntry("stream-reply", "Starting", 25);
      if (reply.kind !== "message") throw new Error("Expected a message entry");
      const streamingReply = { ...reply, message: { ...reply.message, streaming: true } };
      if (mode === "active stream") entries.push(streamingReply);
      const screen = await render(
        <TimelineHarness
          initialHeight={370}
          initialEntries={entries}
          initialIsWorking={mode === "active stream"}
          setApi={(value) => {
            api = value;
          }}
          onIsAtEndChangeSpy={() => {}}
        />,
      );
      const viewport = () =>
        document.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]')!;
      const summary = () =>
        document.querySelector<HTMLButtonElement>('[data-slot="work-group-summary"]');
      try {
        await expect.poll(summary).not.toBeNull();
        await waitForTimelineLayout(viewport);
        const node = viewport();
        const distanceFromEnd = () => node.scrollHeight - node.scrollTop - node.clientHeight;
        expect(distanceFromEnd()).toBeLessThan(3);
        if (mode === "pending send") {
          const requestFrame = window.requestAnimationFrame.bind(window);
          const frameSpy = vi
            .spyOn(window, "requestAnimationFrame")
            .mockImplementation((callback) =>
              requestFrame((now) => {
                if (callback.name === "scrollToEndWhenReady") summary()?.click();
                callback(now);
              }),
            );
          try {
            api!.followNewTurn([...entries, makeUserEntry("pending-send", "Sent message", 25)]);
            await expect.poll(summary).toBeNull();
            await waitForTimelineLayout(viewport);
            expect(distanceFromEnd()).toBeLessThan(3);
          } finally {
            frameSpy.mockRestore();
          }
          return;
        }
        const top = summary()!.getBoundingClientRect().top;
        await page.elementLocator(summary()!).click();
        await expect
          .poll(() => document.querySelector('[data-slot="work-group-collapse"]'))
          .not.toBeNull();
        const expanded = page.elementLocator(
          document.querySelector<HTMLButtonElement>('[data-slot="work-group-collapse"]')!,
        );
        await expect.element(expanded).toHaveAttribute("aria-expanded", "true");
        await waitForTimelineLayout(viewport);
        // Wait past the 2-rAF expansion settle window to confirm LegendList does
        // not re-arm `maintainScrollAtEnd` and snap back to the bottom.
        for (let frame = 0; frame < 4; frame += 1) {
          await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        }
        expect(distanceFromEnd()).toBeGreaterThan(40);
        expect(Math.abs(expanded.element().getBoundingClientRect().top - top)).toBeLessThan(12);
        api!.setEntries([
          ...entries.slice(0, -1),
          {
            ...streamingReply,
            message: { ...streamingReply.message, text: "More output\n\n".repeat(8) },
          },
        ]);
        await expect.poll(distanceFromEnd).toBeLessThan(3);
      } finally {
        await screen.unmount();
      }
    },
  );

  it("keeps a prior-turn MCP app visible while ordinary work logs collapse", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const appEntry = makeReadWorkEntry("app-work", "unused", 2);
    if (appEntry.kind !== "work") throw new Error("Expected work entry");
    appEntry.entry = {
      ...appEntry.entry,
      label: "Weather app",
      readPaths: [],
      changedFiles: [],
      mcpApp: {
        reference: {
          attachmentId: "weather-doc",
          server: "weather",
          tool: "forecast",
          resourceUri: "ui://weather/app",
        },
        arguments: {},
        result: { content: [] },
      },
    };
    const screen = await render(
      <TimelineHarness
        threadId={INLINE_DIFF_THREAD_ID}
        initialEntries={[
          makeUserEntry("app-user-1", "Weather", 0),
          makeReadWorkEntry("app-read", "src/weather.ts", 1),
          appEntry,
          makeAssistantEntry("app-answer", "Sunny", 3),
          makeUserEntry("app-user-2", "Tomorrow?", 4),
        ]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );
    try {
      await vi.waitFor(() => {
        expect(
          host.querySelector('[data-slot="work-group-summary"]')?.getAttribute("aria-expanded"),
        ).toBe("false");
        // The harness thread has no session.
        expect(host.textContent).toContain("Not connected; send a message to reconnect");
      });
      expect(host.textContent).not.toContain("src/weather.ts");
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("collapses a page a newer version replaced and jumps to the newest one", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const page = (id: string, offset: number, replaces?: string) => {
      const entry = makeReadWorkEntry(id, "unused", offset);
      if (entry.kind !== "work") throw new Error("Expected work entry");
      entry.entry = {
        ...entry.entry,
        label: "Trip plan",
        readPaths: [],
        changedFiles: [],
        htmlRender: {
          attachmentId: `html-${id}`,
          title: "Trip plan",
          height: 200,
          ...(replaces ? { replaces: `html-${replaces}` } : {}),
        },
      };
      return entry;
    };
    const screen = await render(
      <TimelineHarness
        threadId={INLINE_DIFF_THREAD_ID}
        initialEntries={[
          makeUserEntry("plan-user", "Plan a trip", 0),
          page("v1", 1),
          page("v2", 2, "v1"),
          page("v3", 3, "v2"),
        ]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );
    try {
      await vi.waitFor(() => {
        expect(host.querySelectorAll('[role="note"]')).toHaveLength(2);
        expect(host.querySelectorAll('[aria-label="HTML render: Trip plan"]')).toHaveLength(1);
      });
      expect(host.textContent).toContain("replaced by a newer version");
      const showVersion = [...host.querySelectorAll("button")].find(
        (button) => button.textContent === "Show this version",
      )!;
      showVersion.click();
      await vi.waitFor(() =>
        expect(host.querySelectorAll('[aria-label="HTML render: Trip plan"]')).toHaveLength(2),
      );
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps prior work logs open when the collapse setting is off", async () => {
    persistAppSettings({ collapseCompletedWorkLogs: false });
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[
          makeUserEntry("open-user-1", "Read the sources", 0),
          makeReadWorkEntry("open-work-1", "src/a.ts", 1),
          makeAssistantEntry("open-assistant-1", "Done.", 2),
          makeUserEntry("open-user-2", "Again", 3),
        ]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("src/a.ts");
      });
      expect(host.querySelector('[data-slot="work-group-summary"]')).toBeNull();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it.each([
    { surface: "computer", collapse: true },
    { surface: "computer", collapse: false },
    { surface: "preview", collapse: true },
    { surface: "preview", collapse: false },
  ] as const)(
    "keeps $surface cards across turns and remounts with work-log collapse=$collapse",
    async ({ surface, collapse }) => {
      persistAppSettings({ collapseCompletedWorkLogs: collapse });
      let host = document.createElement("div");
      document.body.append(host);
      let api: TimelineHarnessApi | null = null;
      const toolPayload =
        surface === "computer"
          ? {
              computerTool: true,
              mcpServerName: "__f5_computer",
              mcpToolName: "computer_click",
              // Deliberately omit computerStep to cover older saved calls.
            }
          : { mcpServerName: "__f5_preview", mcpToolName: "preview_click" };
      const call = (
        id: string,
        second: number,
        kind: string,
        payload: Record<string, unknown>,
        turnId = "turn-1",
      ): OrchestrationThreadActivity => ({
        id: EventId.makeUnsafe(id),
        turnId: TurnId.makeUnsafe(turnId),
        createdAt: new Date(Date.UTC(2026, 2, 4, 12, 0, second)).toISOString(),
        kind,
        tone: "tool",
        summary: "Computer",
        payload: { itemType: "mcp_tool_call", ...toolPayload, ...payload },
      });
      const activities = [
        call("run-start", 1, "tool.started", {
          providerItemId: "first-call",
          status: "inProgress",
        }),
        call("run-complete", 2, "tool.completed", { providerItemId: "first-call" }),
        call("run-failed", 3, "tool.completed", {
          providerItemId: "failed-call",
          status: "failed",
        }),
        call("run-incomplete", 4, "tool.started", {
          providerItemId: "incomplete-call",
          status: "inProgress",
        }),
      ];
      const messages = [
        makeUserEntry("automation-user-1", "Use the computer", 0),
        makeAssistantEntry("automation-answer-1", "Finished.", 5),
      ].flatMap((entry) => (entry.kind === "message" ? [entry.message] : []));
      const entries = (latestTurn: string) =>
        deriveTimelineEntries(
          messages,
          [],
          deriveWorkLogEntries(activities, TurnId.makeUnsafe(latestTurn)),
        );
      const renderTimeline = (initialEntries: TimelineEntry[]) =>
        render(
          <TimelineHarness
            initialEntries={initialEntries}
            initialHeight={900}
            onIsAtEndChangeSpy={() => {}}
            setApi={(nextApi) => {
              api = nextApi;
            }}
          />,
          { container: host },
        );
      const cards = () =>
        host.querySelectorAll<HTMLElement>('[data-testid="automation-session-card"]');
      const firstCard = () => cards()[0]!;
      const button = (card: HTMLElement, text: string) =>
        page.elementLocator(card).getByRole("button", { name: text, exact: true });
      const title = surface === "computer" ? "Used the computer" : "Used browser preview";
      let screen = await renderTimeline(entries("turn-1"));
      try {
        await vi.waitFor(() => {
          expect(cards()).toHaveLength(1);
          expect(firstCard().textContent).toContain(title);
        });
        await expect.element(button(firstCard(), "Show 3 steps")).toBeVisible();
        messages.push(
          ...[makeUserEntry("automation-user-2", "Another turn", 10)].flatMap((entry) =>
            entry.kind === "message" ? [entry.message] : [],
          ),
        );
        api!.setTimelineState({ entries: entries("turn-2"), isWorking: true });
        await vi.waitFor(() => {
          expect(cards()).toHaveLength(1);
          expect(firstCard().getAttribute("data-status")).toBe("done");
          expect(firstCard().querySelector('[aria-label="Collapse"]')).toBeNull();
        });
        await expect.element(button(firstCard(), "Show 3 steps")).toBeVisible();
        await button(firstCard(), "Show 3 steps").click();
        await vi.waitFor(() => {
          expect(firstCard().textContent).toContain("Clicking interrupted");
          expect(firstCard().textContent).toContain("Clicking failed");
        });

        activities.push(
          call("second-run", 12, "tool.completed", { status: "completed" }, "turn-2"),
          {
            id: EventId.makeUnsafe("provider-handoff"),
            turnId: null,
            createdAt: "2026-03-04T12:00:14.000Z",
            kind: "provider.context-handoff",
            tone: "info",
            summary: "Context handed off from Codex to Claude",
            payload: {},
          },
        );
        messages.push(
          ...[
            makeAssistantEntry("automation-answer-2", "Finished again.", 13),
            makeUserEntry("automation-user-3", "Continue with Claude", 15),
          ].flatMap((entry) => (entry.kind === "message" ? [entry.message] : [])),
        );
        api!.setTimelineState({ entries: entries("turn-3"), isWorking: true });
        await vi.waitFor(() => {
          expect(cards()).toHaveLength(2);
        });
        await expect.element(button(firstCard(), "Hide steps")).toBeVisible();
        await expect.element(button(cards()[1]!, "Show 1 step")).toBeVisible();

        await screen.unmount();
        host.remove();
        host = document.createElement("div");
        document.body.append(host);
        const restored: { activities: OrchestrationThreadActivity[]; messages: typeof messages } =
          JSON.parse(JSON.stringify({ activities, messages }));
        screen = await renderTimeline(
          deriveTimelineEntries(
            restored.messages,
            [],
            deriveWorkLogEntries(restored.activities, TurnId.makeUnsafe("turn-3")),
          ),
        );
        await vi.waitFor(() => {
          expect(cards()).toHaveLength(2);
          expect(firstCard().textContent).toContain(title);
        });
        await expect.element(button(firstCard(), "Show 3 steps")).toBeVisible();
        await expect.element(button(cards()[1]!, "Show 1 step")).toBeVisible();
        await button(firstCard(), "Show 3 steps").click();
        await vi.waitFor(() => {
          expect(firstCard().textContent).toContain("Clicking interrupted");
        });
      } finally {
        await screen.unmount();
        host.remove();
      }
    },
  );

  it.each(["computer", "preview"] as const)(
    "keeps separate %s cards and their expansion when intervening work becomes historical",
    async (surface) => {
      const payload =
        surface === "computer"
          ? { computerTool: true, mcpToolName: "computer_click" }
          : { mcpServerName: "__f5_preview", mcpToolName: "preview_click" };
      const activities: OrchestrationThreadActivity[] = [
        { itemType: "mcp_tool_call", providerItemId: "first", ...payload },
        { itemType: "dynamic_tool_call", command: "echo between runs" },
        { itemType: "mcp_tool_call", providerItemId: "second", ...payload },
      ].map((callPayload, index) => ({
        id: EventId.makeUnsafe("separate-call-" + index),
        turnId: TurnId.makeUnsafe("turn-1"),
        createdAt: new Date(Date.UTC(2026, 2, 4, 12, 0, index + 1)).toISOString(),
        kind: "tool.completed",
        tone: "tool",
        summary: "Tool",
        payload: callPayload,
      }));
      const messages = [
        makeUserEntry("separate-user-1", "Use two runs", 0),
        makeAssistantEntry("separate-answer", "Done.", 4),
      ].flatMap((entry) => (entry.kind === "message" ? [entry.message] : []));
      const entries = (turn: string) =>
        deriveTimelineEntries(
          messages,
          [],
          deriveWorkLogEntries(activities, TurnId.makeUnsafe(turn)),
        );
      let api: TimelineHarnessApi | null = null;
      const host = document.createElement("div");
      document.body.append(host);
      const screen = await render(
        <TimelineHarness
          initialEntries={entries("turn-1")}
          initialHeight={900}
          onIsAtEndChangeSpy={() => {}}
          setApi={(nextApi) => {
            api = nextApi;
          }}
        />,
        { container: host },
      );
      const cards = () =>
        host.querySelectorAll<HTMLElement>('[data-testid="automation-session-card"]');
      try {
        await vi.waitFor(() => expect(cards()).toHaveLength(2));
        const first = cards()[0]!;
        const second = cards()[1]!;
        await page
          .elementLocator(second)
          .getByRole("button", { name: "Show 1 step", exact: true })
          .click();
        await expect
          .element(page.elementLocator(second).getByRole("button", { name: "Hide steps" }))
          .toBeVisible();
        messages.push(
          ...[makeUserEntry("separate-user-2", "Continue", 6)].flatMap((entry) =>
            entry.kind === "message" ? [entry.message] : [],
          ),
        );
        api!.setTimelineState({ entries: entries("turn-2"), isWorking: true });
        await vi.waitFor(() => {
          expect(cards()).toHaveLength(2);
          expect(cards()[0]).toBe(first);
          expect(cards()[1]).toBe(second);
          expect(host.textContent).not.toContain("echo between runs");
        });
        await expect
          .element(page.elementLocator(first).getByRole("button", { name: "Show 1 step" }))
          .toBeVisible();
        await expect
          .element(page.elementLocator(second).getByRole("button", { name: "Hide steps" }))
          .toBeVisible();
      } finally {
        await screen.unmount();
        host.remove();
      }
    },
  );

  it("routes sent-image right-clicks to the F5 image action menu", async () => {
    const onImageActionMenu = vi.fn();
    const entry = makeUserEntry("message-with-image", "See screenshot", 0, {
      attachments: [
        {
          type: "image",
          id: "image-1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 128,
          previewUrl: "/attachments/image-1",
        },
      ],
    });
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[entry]}
        onIsAtEndChangeSpy={() => {}}
        onImageActionMenu={onImageActionMenu}
        usesCustomImageContextMenu={true}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.querySelector('img[alt="screenshot.png"]')).not.toBeNull();
      });
      host.querySelector('img[alt="screenshot.png"]')!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 21,
          clientY: 34,
        }),
      );

      expect(onImageActionMenu).toHaveBeenCalledWith(
        {
          src: "/attachments/image-1",
          name: "screenshot.png",
          mimeType: "image/png",
        },
        { x: 21, y: 34 },
      );
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("shows image-only messages as media instead of the hidden prompt", async () => {
    const image = (id: string) => ({
      type: "image" as const,
      id,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: 128,
      previewUrl: `/attachments/${id}`,
    });
    const lone = makeUserEntry("lone-image", IMAGE_ONLY_BOOTSTRAP_PROMPT, 0, {
      attachments: [image("lone")],
    });
    const pair = makeUserEntry("image-pair", IMAGE_ONLY_BOOTSTRAP_PROMPT, 1, {
      attachments: [image("left"), image("right")],
    });
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness initialEntries={[lone, pair]} onIsAtEndChangeSpy={() => {}} />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.querySelector('img[alt="right.png"]')).not.toBeNull();
      });
      expect(host.textContent).not.toContain(IMAGE_ONLY_BOOTSTRAP_PROMPT);
      const bubbles = host.querySelectorAll('[data-slot="user-message-bubble"]');
      expect([...bubbles].map((bubble) => bubble.hasAttribute("data-media-only"))).toEqual([
        true,
        true,
      ]);
      expect(host.querySelector('img[alt="lone.png"]')!.getBoundingClientRect().height).toBe(192);
      const collage = host.querySelector('img[alt="left.png"]')!.closest(".grid")!;
      expect(collage.getBoundingClientRect().width).toBe(320);
      expect(host.querySelector('img[alt="left.png"]')!.getBoundingClientRect().height).toBe(192);
      expect(host.querySelector('button[aria-label="Copy message"]')).toBeNull();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders media above text and gives files, audio, pastes and pending sends their own shapes", async () => {
    const file = (id: string, mimeType: string, extra = {}) => ({
      type: "file" as const,
      id,
      name: `${id}.dat`,
      mimeType,
      sizeBytes: 128,
      previewUrl: `/attachments/${id}`,
      ...extra,
    });
    const entries = [
      makeUserEntry("captioned", "Caption", 0, {
        attachments: [
          { ...file("left", "image/png"), type: "image" as const },
          { ...file("right", "image/png"), type: "image" as const },
          file("video", "video/mp4"),
        ],
      }),
      makeUserEntry("file-card", "", 1, { attachments: [file("notes", "text/plain")] }),
      makeUserEntry("pasted-card", "", 2, {
        attachments: [file("paste", "text/plain", { source: "pasted-text" })],
      }),
      makeUserEntry("audio-card", "", 3, { attachments: [file("voice", "audio/wav")] }),
      makeUserEntry("sending-card", "", 4, {
        attachments: [file("pending", "text/plain")],
        sending: true,
      }),
      makeUserEntry("snapshot-card", "", 5, {
        attachments: [
          { ...file("snapshot", "image/png"), type: "image" as const, source: "snapshot" as const },
        ],
      }),
    ];
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness initialEntries={entries} onIsAtEndChangeSpy={() => {}} />,
      { container: host },
    );
    try {
      await vi.waitFor(() => expect(host.querySelector('[aria-label="video.dat"]')).not.toBeNull());
      const image = host.querySelector('img[alt="left.dat"]')!;
      const message = image.closest('[data-slot="user-message-bubble"]')!;
      const body = message.querySelector('[data-slot="user-message-body"]')!;
      expect(body.textContent).toBe("Caption");
      expect(body.querySelector("img,video")).toBeNull();
      expect(image.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        body.getBoundingClientRect().top,
      );
      expect(host.querySelectorAll('[data-slot="user-file-card"]')).toHaveLength(4);
      expect(host.textContent).toContain("Pasted text");
      expect(host.querySelector('audio[aria-label="voice.dat"]')).not.toBeNull();
      const pending = [...host.querySelectorAll('[data-slot="user-file-card"]')].find((card) =>
        card.textContent?.includes("pending.dat"),
      )!;
      expect(pending.textContent).toContain("Sending…");
      expect(pending.querySelector("a,button")).toBeNull();
      const snapshot = host.querySelector('img[alt="snapshot.dat"]')!;
      expect(snapshot.classList.contains("object-contain")).toBe(true);
      expect(snapshot.classList.contains("h-auto")).toBe(true);
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("preserves the native image context menu outside Electron", async () => {
    const onImageActionMenu = vi.fn();
    const entry = makeUserEntry("message-with-web-image", "See screenshot", 0, {
      attachments: [
        {
          type: "image",
          id: "image-web-1",
          name: "web-screenshot.png",
          mimeType: "image/png",
          sizeBytes: 128,
          previewUrl: "/attachments/image-web-1",
        },
      ],
    });
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[entry]}
        onIsAtEndChangeSpy={() => {}}
        onImageActionMenu={onImageActionMenu}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.querySelector('img[alt="web-screenshot.png"]')).not.toBeNull();
      });
      const contextMenuEvent = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
      });
      host.querySelector('img[alt="web-screenshot.png"]')!.dispatchEvent(contextMenuEvent);

      expect(contextMenuEvent.defaultPrevented).toBe(false);
      expect(onImageActionMenu).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps the measured end target when a tall thread loads into an empty pane", async () => {
    let api: TimelineHarnessApi | null = null;
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[]}
        onIsAtEndChangeSpy={() => {}}
        setApi={(next) => {
          api = next;
        }}
      />,
      { container: host },
    );
    try {
      // Let the empty pane finish mounting before its history arrives.
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const entries = Array.from({ length: 12 }, (_, index) =>
        makeAssistantEntry(
          "loaded-tall-" + index,
          Array.from({ length: 60 }, (_, line) => "Paragraph " + index + "." + line).join("\n\n"),
          index,
        ),
      );
      api!.setEntries(entries);
      await vi.waitFor(() => {
        const viewport = host.querySelector<HTMLElement>(
          '[data-slot="messages-scroll-container"]',
        )!;
        expect(viewport).not.toBeNull();
        expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
        expect(host.textContent).toContain("Paragraph 11.59");
        expect(
          viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
        ).toBeLessThanOrEqual(1);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("settles when short history loads above very long replies", async () => {
    let api: TimelineHarnessApi | null = null;
    let nested = 0;
    let maximumNested = 0;
    const short = Array.from({ length: 80 }, (_, index) =>
      makeAssistantEntry("history-short-" + index, "Short reply " + index, index),
    );
    const long = Array.from({ length: 4 }, (_, index) =>
      makeAssistantEntry(
        "history-long-" + index,
        ("Long handbook paragraph. ".repeat(40) + "\n\n").repeat(60),
        index + 80,
      ),
    );
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <Profiler
        id="history"
        onRender={(_id, phase) => {
          nested = phase === "nested-update" ? nested + 1 : 0;
          maximumNested = Math.max(maximumNested, nested);
        }}
      >
        <TimelineHarness
          initialEntries={long}
          initialHeight={400}
          onIsAtEndChangeSpy={() => {}}
          setApi={(next) => {
            api = next;
          }}
        />
      </Profiler>,
      { container: host },
    );
    try {
      const viewport = await waitForScrollContainer(host);
      await waitForTimelineLayout(() => viewport);
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
      maximumNested = 0;
      api!.setEntries([...short, ...long]);
      await vi.waitFor(() => {
        viewport.scrollTop = 0;
        viewport.dispatchEvent(new Event("scroll"));
        expect(host.textContent).toContain("Short reply 0");
      });
      await waitForTimelineLayout(() => viewport);
      expect(maximumNested).toBeLessThan(8);
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("flips isAtEnd on 0 → >0 row transitions", async () => {
    // The initial measured target belongs to LegendList, while the timeline
    // still reports that its first nonempty render is following the end.
    const isAtEndCalls: boolean[] = [];
    const scrollToEndSpy = vi.fn();
    let currentRef: LegendListRef | null = null;
    let api: { setEntries: (entries: TimelineEntry[]) => void } | null = null;

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[]}
        onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
        onListRefChange={(ref) => {
          currentRef = ref;
        }}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );

    try {
      // The empty branch doesn't mount LegendList, so `currentRef` will stay
      // null here. Once we push entries, LegendList mounts and we can spy
      // on scrollToEnd via the ref. We wire the spy after adding rows below.
      expect(api).not.toBeNull();

      isAtEndCalls.length = 0;
      api!.setEntries([makeUserEntry("msg-1", "hello", 0)]);

      await vi.waitFor(
        () => {
          // Row rendered
          expect(host.querySelector('[data-message-id="msg-1"]')).not.toBeNull();
        },
        { timeout: 3_000, interval: 16 },
      );

      // The 0 → >0 effect calls onIsAtEndChange(true) inside rAF. Patch the
      // ref's scrollToEnd once it exists so subsequent commits capture it.
      await vi.waitFor(
        () => {
          if (currentRef && typeof currentRef.scrollToEnd === "function") {
            currentRef.scrollToEnd = scrollToEndSpy as LegendListRef["scrollToEnd"];
          }
          expect(isAtEndCalls).toContain(true);
        },
        { timeout: 3_000, interval: 16 },
      );
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("automatically follows new content after reaching the bottom", async () => {
    const initialEntries = makeOverflowEntries(16);
    let api: TimelineHarnessApi | null = null;
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        initialHeight={240}
        onIsAtEndChangeSpy={() => {}}
        setApi={(value) => {
          api = value;
        }}
      />,
      { container: host },
    );
    try {
      const node = await waitForScrollContainer(host);
      await waitForTimelineLayout(() => node);
      const before = node.scrollHeight;
      api!.setEntries([
        ...initialEntries,
        makeAssistantEntry("default-off-tail", "New reply\n\n".repeat(30), 120),
      ]);
      await waitForTimelineLayout(() => node);
      await vi.waitFor(() => {
        expect(node.scrollHeight).toBeGreaterThan(before);
        expect(node.scrollHeight - node.scrollTop - node.clientHeight).toBeLessThan(40);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("follows growing tool output with a stable Working tail, then yields to manual scrolling", async () => {
    const commandId = "growing-command-follow";
    const history = makeOverflowEntries(16);
    const entries = (lines: number) => [
      ...history,
      makeCommandEntry(commandId, { output: "tool output\n".repeat(lines) }),
    ];
    let api: TimelineHarnessApi | null = null;
    const host = document.body.appendChild(document.createElement("div"));
    const screen = await render(
      <TimelineHarness
        initialIsWorking
        initialEntries={entries(2)}
        initialExpandedCommandExecutions={{ [commandId]: true }}
        initialHeight={240}
        onIsAtEndChangeSpy={() => {}}
        setApi={(value) => {
          api = value;
        }}
      />,
      { container: host },
    );
    try {
      const node = await waitForScrollContainer(host);
      await waitForTimelineLayout(() => node);
      for (const lines of [8, 14]) {
        const beforeHeight = node.scrollHeight;
        api!.setEntries(entries(lines));
        await vi.waitFor(() => {
          expect(node.scrollHeight).toBeGreaterThan(beforeHeight);
          expect(node.scrollHeight - node.scrollTop - node.clientHeight).toBeLessThan(8);
        });
      }
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      node.scrollTop -= 120;
      node.dispatchEvent(new Event("scroll"));
      await waitForTimelineLayout(() => node);
      const beforeScroll = node.scrollTop;
      api!.setEntries(entries(18));
      await waitForTimelineLayout(() => node);
      expect(Math.abs(node.scrollTop - beforeScroll)).toBeLessThan(8);
      expect(node.scrollHeight - node.scrollTop - node.clientHeight).toBeGreaterThan(40);
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("auto-follows appended rows when the user is already at the end", async () => {
    const initialEntries = makeOverflowEntries(16);
    const isAtEndCalls: boolean[] = [];
    let api: TimelineHarnessApi | null = null;

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        initialHeight={240}
        onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );

    try {
      expect(api).not.toBeNull();

      const scrollContainer = await waitForScrollContainer(host);
      await vi.waitFor(() => {
        const distanceFromEnd =
          scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
        expect(distanceFromEnd).toBeLessThan(8);
      });

      isAtEndCalls.length = 0;
      api!.setEntries([
        ...initialEntries,
        makeAssistantEntry("msg-assistant-auto-follow-tail", "tail append target", 120),
      ]);

      await vi.waitFor(() => {
        const appendedRow = host.querySelector<HTMLElement>(
          '[data-message-id="msg-assistant-auto-follow-tail"]',
        );
        expect(appendedRow, "Appended row should render after the update.").not.toBeNull();
        expect(
          isElementVisibleWithinContainer(appendedRow!, scrollContainer),
          "Appended row should stay visible when the user is already at the end.",
        ).toBe(true);
        const distanceFromEnd =
          scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
        expect(distanceFromEnd).toBeLessThan(8);
        expect(isAtEndCalls.at(-1)).toBe(true);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it.each(["another row arrives", "the new row grows"] as const)(
    "keeps following when %s during its own animated follow scroll",
    async (update) => {
      const initialEntries = makeOverflowEntries(16);
      const isAtEndCalls: boolean[] = [];
      let api: TimelineHarnessApi | null = null;
      const host = document.createElement("div");
      document.body.append(host);
      const screen = await render(
        <TimelineHarness
          initialEntries={initialEntries}
          initialHeight={240}
          onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
          setApi={(nextApi) => {
            api = nextApi;
          }}
        />,
        { container: host },
      );
      const nextFrame = () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      try {
        const node = await waitForScrollContainer(host);
        await waitForTimelineLayout(() => node);
        await vi.waitFor(() =>
          expect(node.scrollHeight - node.clientHeight - node.scrollTop).toBeLessThan(8),
        );
        isAtEndCalls.length = 0;
        const first = makeAssistantEntry("follow-mid-scroll-a", "Reply\n\n".repeat(20), 120);
        api!.setEntries([...initialEntries, first]);
        // The follow scroll is animated; update again while it is under way.
        await nextFrame();
        await nextFrame();
        const lastId = update === "another row arrives" ? "follow-mid-scroll-b" : first.id;
        api!.setEntries(
          update === "another row arrives"
            ? [
                ...initialEntries,
                first,
                makeAssistantEntry(lastId, "Second reply\n\n".repeat(20), 121),
              ]
            : [...initialEntries, makeAssistantEntry(lastId, "Longer reply\n\n".repeat(60), 120)],
        );
        await vi.waitFor(
          () => {
            const row = host.querySelector<HTMLElement>(`[data-message-id="${lastId}"]`);
            expect(row).not.toBeNull();
            expect(node.scrollHeight - node.clientHeight - node.scrollTop).toBeLessThan(8);
          },
          { timeout: 3_000, interval: 16 },
        );
        expect(isAtEndCalls).not.toContain(false);
      } finally {
        await screen.unmount();
        host.remove();
      }
    },
  );

  it("keeps following when content that fit grows during the first animated follow scroll", async () => {
    const initialEntries = [
      makeUserEntry("fits-user", "Question", 0),
      makeAssistantEntry("fits-reply", "Short reply", 1),
    ];
    const isAtEndCalls: boolean[] = [];
    let api: TimelineHarnessApi | null = null;
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        initialHeight={240}
        onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );
    const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    try {
      // Not waitForScrollContainer: that waits for content to overflow.
      let node!: HTMLElement;
      await vi.waitFor(() => {
        node = host.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]')!;
        expect(node).not.toBeNull();
        expect(host.querySelector('[data-message-id="fits-reply"]')).not.toBeNull();
      });
      for (let frame = 0; frame < 4; frame += 1) await nextFrame();
      expect(node.scrollHeight).toBeLessThanOrEqual(node.clientHeight + 1);
      isAtEndCalls.length = 0;
      const grown = makeAssistantEntry("fits-grown", "Long reply\n\n".repeat(30), 2);
      api!.setEntries([...initialEntries, grown]);
      await nextFrame();
      await nextFrame();
      api!.setEntries([
        ...initialEntries,
        makeAssistantEntry(grown.id, "Longer reply\n\n".repeat(80), 2),
      ]);
      await vi.waitFor(
        () => expect(node.scrollHeight - node.clientHeight - node.scrollTop).toBeLessThan(8),
        { timeout: 3_000, interval: 16 },
      );
      expect(isAtEndCalls).not.toContain(false);
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("resumes following after Jump to latest even when the list never left the end", async () => {
    const initialEntries = makeOverflowEntries(16);
    let api: TimelineHarnessApi | null = null;
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        initialHeight={240}
        onIsAtEndChangeSpy={() => {}}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );
    try {
      const node = await waitForScrollContainer(host);
      await waitForTimelineLayout(() => node);
      await vi.waitFor(() =>
        expect(node.scrollHeight - node.clientHeight - node.scrollTop).toBeLessThan(8),
      );
      // Pressing the scrollbar stops following without moving the list.
      node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const before = node.scrollTop;
      const paused = [
        ...initialEntries,
        makeAssistantEntry("jump-resume-paused", "Paused reply\n\n".repeat(20), 120),
      ];
      api!.setEntries(paused);
      await waitForTimelineLayout(() => node);
      expect(Math.abs(node.scrollTop - before)).toBeLessThan(8);
      expect(node.scrollHeight - node.clientHeight - node.scrollTop).toBeGreaterThan(40);

      api!.jumpToLatest();
      await vi.waitFor(() =>
        expect(node.scrollHeight - node.clientHeight - node.scrollTop).toBeLessThan(8),
      );
      await waitForTimelineLayout(() => node);

      // Paused again at the end, Jump to latest has nothing to scroll, so no
      // scroll event can resume following. The jump itself must.
      node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      api!.jumpToLatest();
      await waitForTimelineLayout(() => node);
      api!.setEntries([
        ...paused,
        makeAssistantEntry("jump-resume-followed", "Followed reply\n\n".repeat(20), 121),
      ]);
      await vi.waitFor(
        () => {
          expect(host.querySelector('[data-message-id="jump-resume-followed"]')).not.toBeNull();
          expect(node.scrollHeight - node.clientHeight - node.scrollTop).toBeLessThan(8);
        },
        { timeout: 3_000, interval: 16 },
      );
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("auto-follows when a final assistant row replaces the trailing working row", async () => {
    const initialEntries = makeOverflowEntries(16);
    const isAtEndCalls: boolean[] = [];
    let api: TimelineHarnessApi | null = null;

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        initialHeight={240}
        initialIsWorking
        initialActiveTurnStartedAt="2026-03-04T12:03:00.000Z"
        onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );

    try {
      expect(api).not.toBeNull();

      const scrollContainer = await waitForScrollContainer(host);
      await vi.waitFor(() => {
        const distanceFromEnd =
          scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
        expect(distanceFromEnd).toBeLessThan(8);
      });

      isAtEndCalls.length = 0;
      api!.setTimelineState({
        entries: [
          ...initialEntries,
          makeAssistantEntry("msg-assistant-final-tail", "final tail message", 122),
        ],
        isWorking: false,
        activeTurnStartedAt: null,
      });

      await vi.waitFor(() => {
        const appendedRow = host.querySelector<HTMLElement>(
          '[data-message-id="msg-assistant-final-tail"]',
        );
        expect(
          appendedRow,
          "Final assistant row should render after replacing the working row.",
        ).not.toBeNull();
        expect(
          isElementVisibleWithinContainer(appendedRow!, scrollContainer),
          "Replacing the working row at the tail should still keep the user pinned to the end.",
        ).toBe(true);
        const distanceFromEnd =
          scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
        expect(distanceFromEnd).toBeLessThan(8);
        expect(isAtEndCalls.at(-1)).toBe(true);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps the user's scroll position when rows append away from the end", async () => {
    const initialEntries = makeOverflowEntries(16);
    const isAtEndCalls: boolean[] = [];
    let api: TimelineHarnessApi | null = null;
    let currentRef: LegendListRef | null = null;

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        initialHeight={240}
        onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
        onListRefChange={(ref) => {
          currentRef = ref;
        }}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );

    try {
      expect(api).not.toBeNull();

      const scrollContainer = await waitForScrollContainer(host);
      await scrollTimelineToOffset(currentRef, scrollContainer, 0);
      scrollContainer.dispatchEvent(new Event("scroll"));

      await vi.waitFor(() => {
        const distanceFromEnd =
          scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
        expect(distanceFromEnd).toBeGreaterThan(80);
        expect(isAtEndCalls.at(-1)).toBe(false);
      });

      isAtEndCalls.length = 0;
      const scrollTopBeforeAppend = scrollContainer.scrollTop;
      api!.setEntries([
        ...initialEntries,
        makeAssistantEntry("msg-assistant-manual-tail", "manual tail target", 121),
      ]);

      await vi.waitFor(() => {
        const distanceFromEnd =
          scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
        expect(distanceFromEnd).toBeGreaterThan(80);
        expect(Math.abs(scrollContainer.scrollTop - scrollTopBeforeAppend)).toBeLessThan(8);
        const appendedRow = host.querySelector<HTMLElement>(
          '[data-message-id="msg-assistant-manual-tail"]',
        );
        if (appendedRow) {
          expect(
            isElementVisibleWithinContainer(appendedRow, scrollContainer),
            "Appended row should stay out of view while the user is reading history.",
          ).toBe(false);
        }
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps a reader just above the bottom in place while the running reply grows", async () => {
    const initialEntries = [
      ...makeOverflowEntries(16),
      makeAssistantEntry("streaming-tail", "Reply", 121),
    ];
    let api: TimelineHarnessApi | null = null;
    let currentRef: LegendListRef | null = null;
    const isAtEndCalls: boolean[] = [];
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        initialHeight={800}
        initialIsWorking
        onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
        onListRefChange={(ref) => {
          currentRef = ref;
        }}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );
    try {
      const node = await waitForScrollContainer(host);
      await scrollTimelineToOffset(currentRef, node, node.scrollHeight - node.clientHeight - 65);
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -65 }));
      node.dispatchEvent(new Event("scroll"));
      await vi.waitFor(() => expect(isAtEndCalls.at(-1)).toBe(false));
      const before = node.scrollTop;
      api!.setEntries([
        ...initialEntries.slice(0, -1),
        makeAssistantEntry(
          "streaming-tail",
          Array.from({ length: 12 }, (_, index) => "Streamed paragraph " + index).join("\n\n"),
          121,
        ),
      ]);
      await waitForTimelineLayout(() => node);
      expect(Math.abs(node.scrollTop - before)).toBeLessThan(8);
      expect(node.scrollHeight - node.clientHeight - node.scrollTop).toBeGreaterThan(40);
      await scrollTimelineToOffset(currentRef, node, node.scrollHeight - node.clientHeight - 30);
      node.dispatchEvent(new Event("scroll"));
      await vi.waitFor(() => expect(isAtEndCalls.at(-1)).toBe(true));
      const beforeContinuedStream = node.scrollHeight;
      // Scrolling back to the bottom resumes following.
      api!.setEntries([
        ...initialEntries.slice(0, -1),
        makeAssistantEntry(
          "streaming-tail",
          Array.from({ length: 24 }, (_, index) => "Continued paragraph " + index).join("\n\n"),
          121,
        ),
      ]);
      await vi.waitFor(() => {
        expect(node.scrollHeight).toBeGreaterThan(beforeContinuedStream + 100);
        expect(node.scrollHeight - node.clientHeight - node.scrollTop).toBeLessThan(40);
        expect(isAtEndCalls.at(-1)).toBe(true);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("follows the tail from a scrolled-up position when a new turn requests it", async () => {
    const initialEntries = makeOverflowEntries(16);
    const isAtEndCalls: boolean[] = [];
    let api: TimelineHarnessApi | null = null;
    let currentRef: LegendListRef | null = null;

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        initialHeight={240}
        onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
        onListRefChange={(ref) => {
          currentRef = ref;
        }}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );

    try {
      expect(api).not.toBeNull();

      const scrollContainer = await waitForScrollContainer(host);
      await scrollTimelineToOffset(currentRef, scrollContainer, 0);
      scrollContainer.dispatchEvent(new Event("scroll"));
      await vi.waitFor(() => expect(isAtEndCalls.at(-1)).toBe(false));

      api!.followNewTurn([
        ...initialEntries,
        makeUserEntry("msg-user-followed-tail", "followed tail target", 121),
      ]);

      await vi.waitFor(
        () => {
          const appendedRow = host.querySelector<HTMLElement>(
            '[data-message-id="msg-user-followed-tail"]',
          );
          expect(appendedRow, "The followed row should be rendered.").not.toBeNull();
          expect(isElementVisibleWithinContainer(appendedRow!, scrollContainer)).toBe(true);
        },
        { timeout: 4_000 },
      );
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("resyncs isAtEnd after the viewport grows without a user scroll", async () => {
    const isAtEndCalls: boolean[] = [];
    let api: TimelineHarnessApi | null = null;
    let currentRef: LegendListRef | null = null;

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={makeOverflowEntries(16)}
        initialHeight={240}
        onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
        onListRefChange={(ref) => {
          currentRef = ref;
        }}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );

    try {
      expect(api).not.toBeNull();

      const scrollContainer = await waitForScrollContainer(host);
      const initialMaxScrollTop = scrollContainer.scrollHeight - scrollContainer.clientHeight;
      const targetScrollTop = Math.max(0, initialMaxScrollTop - 80);
      await scrollTimelineToOffset(currentRef, scrollContainer, targetScrollTop);

      await vi.waitFor(() => {
        const distanceFromEnd =
          scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
        expect(distanceFromEnd).toBeGreaterThan(40);
      });

      isAtEndCalls.length = 0;
      api!.setHeight(640);

      await vi.waitFor(() => {
        expect(isAtEndCalls).toContain(true);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("resyncs isAtEnd after header reflow changes the bottom position", async () => {
    const isAtEndCalls: boolean[] = [];
    let api: TimelineHarnessApi | null = null;
    let currentRef: LegendListRef | null = null;

    const host = document.createElement("div");
    document.body.append(host);
    // Only the header overflows the viewport. With many rows, LegendList keeps the visible
    // rows in place as the header shrinks, so the reader stays short of the end and the test
    // passed only on a transient `true`, depending on what earlier tests left behind. With
    // one row the content fits once the header goes, so the reflow really reaches the end.
    const screen = await render(
      <TimelineHarness
        initialEntries={makeOverflowEntries(1)}
        initialHeight={260}
        headerContent={<div data-testid="tall-header" style={{ height: 260 }} />}
        onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
        onListRefChange={(ref) => {
          currentRef = ref;
        }}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );

    try {
      expect(api).not.toBeNull();

      const scrollContainer = await waitForScrollContainer(host);
      const initialMaxScrollTop = scrollContainer.scrollHeight - scrollContainer.clientHeight;
      const targetScrollTop = Math.max(0, initialMaxScrollTop - 50);
      await scrollTimelineToOffset(currentRef, scrollContainer, targetScrollTop);

      await vi.waitFor(() => {
        const distanceFromEnd =
          scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
        expect(distanceFromEnd).toBeGreaterThan(30);
      });

      isAtEndCalls.length = 0;
      api!.setHeaderContent(<div data-testid="short-header" style={{ height: 0 }} />);

      // Reflow settles over a few frames; under full-suite load that can exceed 1s.
      await vi.waitFor(
        () => {
          expect(isAtEndCalls).toContain(true);
        },
        { timeout: 4_000, interval: 16 },
      );
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders heterogeneous rows without throwing when commands and messages mix", async () => {
    // Smoke test for the mixed-row case. Under react-virtual we had a
    // dedicated "complex row" escape hatch to prevent height mis-estimates
    // from piling up; LegendList owns measurement, so this test only needs
    // to confirm no runtime errors and that every kind of row reaches the DOM.
    const entries: TimelineEntry[] = [
      makeUserEntry("msg-user-a", "first question", 0),
      makeAssistantEntry("msg-asst-a", "first answer", 3),
      makeUserEntry("msg-user-b", "follow-up", 6),
      makeAssistantEntry("msg-asst-b", "second answer", 9),
    ];

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness initialEntries={entries} onIsAtEndChangeSpy={() => {}} />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.querySelector('[data-message-id="msg-user-a"]')).not.toBeNull();
        expect(host.querySelector('[data-message-id="msg-asst-b"]')).not.toBeNull();
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("collapses long single-line user messages", async () => {
    const tail = "VISIBLE_TAIL";
    const longText = `${"a".repeat(600)}${tail}`;
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeUserEntry("msg-long-single", longText, 0)]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Show more");
        expect(host.textContent).not.toContain(tail);
      });

      host.querySelector<HTMLButtonElement>('[data-message-id="msg-long-single"] button')?.click();

      await vi.waitFor(() => {
        expect(host.textContent).toContain("Show less");
        expect(host.textContent).toContain(tail);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("collapses multi-line user messages by line count", async () => {
    const text = Array.from({ length: 12 }, (_, index) => `line-${index}`).join("\n");
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeUserEntry("msg-long-lines", text, 0)]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Show more");
        expect(host.textContent).toContain("line-7");
        expect(host.textContent).not.toContain("line-11");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("does not collapse short user messages", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeUserEntry("msg-short", "short message", 0)]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("short message");
        expect(host.textContent).not.toContain("Show more");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("does not collapse terminal-context user messages", async () => {
    const text = appendTerminalContextsToPrompt("a".repeat(700), [
      {
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 4,
        lineEnd: 4,
        text: "bun run build",
      },
    ]);
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeUserEntry("msg-terminal-context-long", text, 0)]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Terminal 1 line 4");
        expect(host.textContent).not.toContain("Show more");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps long user message expansion state isolated per message", async () => {
    const firstTail = "FIRST_TAIL";
    const secondTail = "SECOND_TAIL";
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[
          makeUserEntry("msg-long-first", `${"a".repeat(600)}${firstTail}`, 0),
          makeUserEntry("msg-long-second", `${"b".repeat(600)}${secondTail}`, 1),
        ]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Show more");
        expect(host.textContent).not.toContain(firstTail);
        expect(host.textContent).not.toContain(secondTail);
      });

      const secondBodyBefore = host.querySelector<HTMLElement>(
        '[data-message-id="msg-long-second"] [data-render-count]',
      );
      expect(secondBodyBefore).not.toBeNull();
      const secondRenderCountBefore = secondBodyBefore?.dataset.renderCount;
      host.querySelector<HTMLButtonElement>('[data-message-id="msg-long-first"] button')?.click();

      await vi.waitFor(() => {
        expect(host.textContent).toContain(firstTail);
        expect(host.textContent).not.toContain(secondTail);
        const secondBodyAfter = host.querySelector<HTMLElement>(
          '[data-message-id="msg-long-second"] [data-render-count]',
        );
        expect(secondBodyAfter?.dataset.renderCount).toBe(secondRenderCountBefore);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("copies the full user message while collapsed", async () => {
    const clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboardWrite },
    });
    const tail = "COPY_TAIL";
    const longText = `${"a".repeat(600)}${tail}`;
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeUserEntry("msg-copy-collapsed", longText, 0)]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Show more");
        expect(host.textContent).not.toContain(tail);
      });

      host.querySelector<HTMLButtonElement>('button[title="Copy message"]')?.click();

      await vi.waitFor(() => {
        expect(clipboardWrite).toHaveBeenCalledWith(longText);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps short user bubbles tight when revert actions are available", async () => {
    const messageId = "msg-short-bubble" as MessageId;
    const host = document.createElement("div");
    host.style.width = "900px";
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeUserEntry(messageId, "test", 0)]}
        onIsAtEndChangeSpy={() => {}}
        revertTurnCountByUserMessageId={new Map([[messageId, 1]])}
        canRestoreFiles
      />,
      { container: host },
    );

    try {
      let bubble: HTMLElement | null = null;
      await vi.waitFor(() => {
        bubble = host.querySelector<HTMLElement>('[data-slot="user-message-bubble"]');
        expect(bubble).not.toBeNull();
        expect(
          host.querySelector('button[aria-label="Revert to before this message"]'),
        ).not.toBeNull();
      });
      const bubbleRect = bubble!.getBoundingClientRect();
      expect(bubbleRect.width).toBeLessThan(200);
      // Hover actions live outside the bubble, so they must not add height to it.
      expect(bubble!.querySelector("button")).toBeNull();
      expect(bubbleRect.height).toBeLessThan(60);
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("confirms a revert from the anchored popover, previewing what it removes", async () => {
    const firstId = "msg-revert-first" as MessageId;
    const targetId = "msg-revert-target" as MessageId;
    const onRevertUserMessage = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const entries = [
      makeUserEntry(firstId, "keep me", 0),
      makeUserEntry(targetId, "revert me", 10),
    ];
    const screen = await render(
      <TimelineHarness
        initialEntries={entries}
        onIsAtEndChangeSpy={() => {}}
        revertTurnCountByUserMessageId={
          new Map([
            [firstId, 0],
            [targetId, 1],
          ])
        }
        onRevertUserMessage={onRevertUserMessage}
        canRestoreFiles={false}
      />,
      { container: host },
    );
    const rowOf = (id: MessageId) =>
      host
        .querySelector(`[data-message-id="${id}"]`)
        ?.closest<HTMLElement>("[data-revert-dimmed], [data-timeline-root] > div");

    try {
      const triggers = page.getByRole("button", { name: "Revert to before this message" });
      await triggers.nth(1).click();
      const popover = page.getByRole("dialog", { name: "Revert to before this message" });
      await vi.waitFor(() => {
        expect(popover.element().textContent).toContain("Removes this message.");
        expect(popover.element().textContent).toContain("needs an isolated workspace");
        expect(
          page.getByRole("button", { name: "Restore files" }).element().hasAttribute("disabled"),
        ).toBe(true);
        // Only the target and what follows it are dimmed while deciding.
        expect(rowOf(targetId)?.hasAttribute("data-revert-dimmed")).toBe(true);
        expect(rowOf(firstId)?.hasAttribute("data-revert-dimmed")).toBe(false);
      });

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(rowOf(targetId)?.hasAttribute("data-revert-dimmed")).toBe(false);
        expect(document.querySelector('[data-slot="revert-popover"]')).toBeNull();
      });
      expect(onRevertUserMessage).not.toHaveBeenCalled();

      await screen.rerender(
        <TimelineHarness
          initialEntries={entries}
          onIsAtEndChangeSpy={() => {}}
          revertTurnCountByUserMessageId={
            new Map([
              [firstId, 0],
              [targetId, 1],
            ])
          }
          onRevertUserMessage={onRevertUserMessage}
          canRestoreFiles
        />,
      );
      await triggers.nth(0).click();
      await page.getByRole("button", { name: "Restore files" }).click();
      await vi.waitFor(() => {
        expect(popover.element().textContent).toContain(
          "Removes this message and the one after it.",
        );
      });
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(onRevertUserMessage).toHaveBeenCalledTimes(1);
        expect(onRevertUserMessage).toHaveBeenLastCalledWith(firstId, true, null);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("sends the newest message seen when the popover opened, not when it was confirmed", async () => {
    const messageId = "msg-revert-tail" as MessageId;
    const seenTail = "msg-seen-tail" as MessageId;
    const onRevertUserMessage = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const harness = (latestMessageId: MessageId) => (
      <TimelineHarness
        initialEntries={[makeUserEntry(messageId, "revert me", 0)]}
        onIsAtEndChangeSpy={() => {}}
        revertTurnCountByUserMessageId={new Map([[messageId, 0]])}
        onRevertUserMessage={onRevertUserMessage}
        latestMessageId={latestMessageId}
      />
    );
    const screen = await render(harness(seenTail), { container: host });

    try {
      await page.getByRole("button", { name: "Revert to before this message" }).click();
      await vi.waitFor(() => {
        expect(document.querySelector('[data-slot="revert-popover"]')).not.toBeNull();
      });
      // A message arrives while the user is still deciding.
      await screen.rerender(harness("msg-arrived-later" as MessageId));
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(onRevertUserMessage).toHaveBeenCalledWith(messageId, false, seenTail);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("consumes a reopen request once, and drops it while revert is unavailable", async () => {
    const messageId = "msg-revert-reopen" as MessageId;
    const onRevertReopenHandled = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const request = { messageId, restoreFiles: false, nonce: 7 };
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeUserEntry(messageId, "revert me", 0)]}
        onIsAtEndChangeSpy={() => {}}
        revertTurnCountByUserMessageId={new Map([[messageId, 0]])}
        revertReopenRequest={request}
        onRevertReopenHandled={onRevertReopenHandled}
        revertDisabledReason="Stop the agent to revert"
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(onRevertReopenHandled).toHaveBeenCalledWith(7);
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(document.querySelector('[data-slot="revert-popover"]')).toBeNull();

      await screen.rerender(
        <TimelineHarness
          initialEntries={[makeUserEntry(messageId, "revert me", 0)]}
          onIsAtEndChangeSpy={() => {}}
          revertTurnCountByUserMessageId={new Map([[messageId, 0]])}
          revertReopenRequest={{ ...request, nonce: 8 }}
          onRevertReopenHandled={onRevertReopenHandled}
        />,
      );
      await vi.waitFor(() => {
        expect(onRevertReopenHandled).toHaveBeenLastCalledWith(8);
        expect(document.querySelector('[data-slot="revert-popover"]')).not.toBeNull();
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("explains why revert is unavailable and shows progress while it runs", async () => {
    const messageId = "msg-revert-disabled" as MessageId;
    const onRevertUserMessage = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeUserEntry(messageId, "revert me", 0)]}
        onIsAtEndChangeSpy={() => {}}
        revertTurnCountByUserMessageId={new Map([[messageId, 0]])}
        onRevertUserMessage={onRevertUserMessage}
        revertDisabledReason="Cursor doesn't support revert"
      />,
      { container: host },
    );

    try {
      const trigger = page.getByRole("button", { name: "Revert to before this message" });
      await vi.waitFor(() => {
        expect(trigger.element().getAttribute("aria-disabled")).toBe("true");
      });
      await trigger.hover();
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Cursor doesn't support revert");
      });
      // Playwright refuses to click aria-disabled controls; a DOM click must not open it either.
      (trigger.element() as HTMLElement).click();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(document.querySelector('[data-slot="revert-popover"]')).toBeNull();

      await screen.rerender(
        <TimelineHarness
          initialEntries={[makeUserEntry(messageId, "revert me", 0)]}
          onIsAtEndChangeSpy={() => {}}
          revertTurnCountByUserMessageId={new Map([[messageId, 0]])}
          onRevertUserMessage={onRevertUserMessage}
          pendingRevert={{ targetMessageId: messageId, label: "Reverting conversation…" }}
        />,
      );
      await vi.waitFor(() => {
        expect(host.querySelector('[data-slot="revert-status-pill"]')?.textContent).toContain(
          "Reverting conversation…",
        );
        expect(host.querySelector('[aria-busy="true"]')).not.toBeNull();
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders skill call metadata as an inline chip", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[
          makeUserEntry("msg-skill-chip", "$review please look at this", 0, {
            skillCall: { name: "review" },
          }),
        ]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.querySelector('[aria-label="/review"]')).not.toBeNull();
        expect(host.textContent).toContain("please look at this");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders skill chips with newline-delimited text", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[
          makeUserEntry("msg-skill-chip-newline", "$review\nplease look at this", 0, {
            skillCall: { name: "review" },
          }),
        ]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.querySelector('[aria-label="/review"]')).not.toBeNull();
        expect(host.textContent).toContain("please look at this");
        expect(host.textContent).not.toContain("$review");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders slash-form skill call metadata as an inline chip", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[
          makeUserEntry("msg-skill-chip-slash", "/review please look at this", 0, {
            skillCall: { name: "review" },
          }),
        ]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.querySelector('[aria-label="/review"]')).not.toBeNull();
        expect(host.textContent).toContain("please look at this");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders skill chips alongside terminal context labels", async () => {
    const text = appendTerminalContextsToPrompt("$review please look at this", [
      {
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 4,
        lineEnd: 4,
        text: "bun run build",
      },
    ]);
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[
          makeUserEntry("msg-skill-terminal-context", text, 0, {
            skillCall: { name: "review" },
          }),
        ]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.querySelector('[aria-label="/review"]')).not.toBeNull();
        expect(host.textContent).toContain("Terminal 1 line 4");
        expect(host.textContent).toContain("please look at this");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps dollar-form skill text plain without metadata", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeUserEntry("msg-skill-plain", "$review please look at this", 0)]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.querySelector('[aria-label="/review"]')).toBeNull();
        expect(host.textContent).toContain("$review please look at this");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("re-renders command rows when transcript expansion changes", async () => {
    // Regression for the LegendList port: command rows depend on external
    // expansion state, so the list must receive extraData to invalidate its
    // cached item render when the card is toggled.
    const commandId = "command-expand-row";
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[makeCommandEntry(commandId)]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    const getRow = () => host.querySelector<HTMLElement>(`[data-timeline-row-id="${commandId}"]`);
    const getToggleButton = () =>
      host.querySelector<HTMLButtonElement>(
        `[data-timeline-row-id="${commandId}"] button[aria-expanded]`,
      );

    try {
      await vi.waitFor(() => {
        expect(getRow(), "Unable to find the command transcript row.").not.toBeNull();
        expect(getToggleButton()?.getAttribute("aria-expanded")).toBe("false");
        expect(getRow()?.textContent).not.toContain("Output");
      });

      getToggleButton()?.click();

      await vi.waitFor(() => {
        expect(getToggleButton()?.getAttribute("aria-expanded")).toBe("true");
        expect(getRow()?.textContent).toContain("Output");
        expect(getRow()?.textContent).toContain("hello from transcript");
      });

      getToggleButton()?.click();

      await vi.waitFor(() => {
        expect(getToggleButton()?.getAttribute("aria-expanded")).toBe("false");
        expect(getRow()?.textContent).not.toContain("Output");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("stays at the end while a command row at the end opens and closes", async () => {
    const commandId = "command-toggle-at-end";
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[
          ...makeOverflowEntries(16),
          makeCommandEntry(commandId, {
            output: Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n"),
          }),
        ]}
        initialHeight={240}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );
    const toggle = () =>
      host.querySelector<HTMLButtonElement>(
        `[data-timeline-row-id="${commandId}"] button[aria-expanded]`,
      );
    try {
      const scrollContainer = await waitForScrollContainer(host);
      const distanceFromEnd = () =>
        scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
      await vi.waitFor(() => {
        expect(toggle()).not.toBeNull();
        expect(distanceFromEnd()).toBeLessThan(8);
      });
      for (const expanded of ["true", "false"]) {
        toggle()!.click();
        await vi.waitFor(() => {
          expect(toggle()?.getAttribute("aria-expanded")).toBe(expanded);
          expect(distanceFromEnd()).toBeLessThan(8);
        });
      }

      // Scrolled up, the toggled row holds its place instead of following the end.
      // The previous disclosure pins the end for two layout frames. Finish that
      // phase before establishing this separate scrolled-up precondition.
      await waitForTimelineLayout(() => scrollContainer);
      scrollContainerToOffset(scrollContainer, scrollContainer.scrollTop - 120);
      await waitForTimelineLayout(() => scrollContainer);
      const rowTop = toggle()!.getBoundingClientRect().top;
      toggle()!.click();
      await vi.waitFor(() => {
        expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
        expect(Math.abs(toggle()!.getBoundingClientRect().top - rowTop)).toBeLessThan(2);
        expect(distanceFromEnd()).toBeGreaterThan(100);
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("shares a single turn-diff fetch across inline file-change cards in the same turn", async () => {
    persistAppSettings({ showFileChangeDiffsInline: true });
    const turnId = TurnId.makeUnsafe("turn-inline-shared-fetch");
    getTurnDiffSpy.mockResolvedValue({
      diff: [
        "diff --git a/packages/foo/src/bar.ts b/packages/foo/src/bar.ts",
        "index 1111111..2222222 100644",
        "--- a/packages/foo/src/bar.ts",
        "+++ b/packages/foo/src/bar.ts",
        "@@ -1 +1,2 @@",
        " export const a = 1;",
        "+export const b = 2;",
      ].join("\n"),
    });

    const entries: TimelineEntry[] = Array.from({ length: 20 }, (_, index) => {
      const createdAt = new Date(
        Date.parse("2026-03-04T12:00:00.000Z") + index * 1000,
      ).toISOString();
      return {
        id: `work-entry-${index}`,
        kind: "work",
        createdAt,
        entry: {
          id: `work-row-${index}`,
          createdAt,
          turnId,
          label: "File change",
          tone: "tool",
          itemType: "file_change",
          status: "completed",
          changedFiles: ["packages/foo/src/bar.ts"],
        },
      } as unknown as TimelineEntry;
    });

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={entries}
        onIsAtEndChangeSpy={() => {}}
        workspaceRoot="/repo/project"
        turnDiffSummaryByTurnId={
          new Map([
            [
              turnId,
              {
                turnId,
                completedAt: "2026-03-04T12:00:20.000Z",
                checkpointTurnCount: 2,
                files: [{ path: "packages/foo/src/bar.ts", additions: 1, deletions: 0 }],
              },
            ],
          ])
        }
        chatDiffContextOverrides={{
          threadId: INLINE_DIFF_THREAD_ID,
          isGitRepo: true,
          expandedFileChangeDiffs: Object.fromEntries(
            entries.flatMap((entry) =>
              entry.kind === "work" ? ([[entry.entry.id, true]] as const) : [],
            ),
          ),
          inferredCheckpointTurnCountByTurnId: { [turnId]: 2 },
        }}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(getTurnDiffSpy).toHaveBeenCalledTimes(1);
        expect(host.querySelector('[data-testid="inline-file-diff"]')).not.toBeNull();
        expect(host.innerHTML).toContain("max-h-80");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps inline file diffs visible while routine work entries are paginated", async () => {
    persistAppSettings({ showFileChangeDiffsInline: true });
    const turnId = TurnId.makeUnsafe("turn-inline-always-visible");
    getTurnDiffSpy.mockResolvedValue({
      diff: [
        "diff --git a/apps/web/src/always-visible.ts b/apps/web/src/always-visible.ts",
        "index 1111111..2222222 100644",
        "--- a/apps/web/src/always-visible.ts",
        "+++ b/apps/web/src/always-visible.ts",
        "@@ -1 +1,2 @@",
        " export const visible = true;",
        "+export const stillVisible = true;",
      ].join("\n"),
    });
    const createdAt = "2026-03-04T12:01:00.000Z";
    const entries: TimelineEntry[] = [
      {
        id: "always-visible-file-change-entry",
        kind: "work",
        createdAt,
        entry: {
          id: "always-visible-file-change-work",
          createdAt,
          turnId,
          label: "File change",
          tone: "tool",
          itemType: "file_change",
          status: "completed",
          changedFiles: ["apps/web/src/always-visible.ts"],
        },
      } as TimelineEntry,
      ...Array.from({ length: 8 }, (_, index): TimelineEntry => {
        const activityNumber = index + 1;
        const activityCreatedAt = new Date(
          Date.parse(createdAt) + activityNumber * 1_000,
        ).toISOString();
        return {
          id: `routine-entry-${activityNumber}`,
          kind: "work",
          createdAt: activityCreatedAt,
          entry: {
            id: `routine-work-${activityNumber}`,
            createdAt: activityCreatedAt,
            label: `Routine activity ${String(activityNumber).padStart(2, "0")}`,
            tone: "tool",
            itemType: "dynamic_tool_call",
          },
        } as TimelineEntry;
      }),
    ];

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={entries}
        initialHeight={760}
        onIsAtEndChangeSpy={() => {}}
        workspaceRoot="/repo/project"
        turnDiffSummaryByTurnId={
          new Map([
            [
              turnId,
              {
                turnId,
                completedAt: "2026-03-04T12:01:10.000Z",
                checkpointTurnCount: 3,
                files: [{ path: "apps/web/src/always-visible.ts", additions: 1, deletions: 0 }],
              },
            ],
          ])
        }
        chatDiffContextOverrides={{
          threadId: INLINE_DIFF_THREAD_ID,
          isGitRepo: true,
          inferredCheckpointTurnCountByTurnId: { [turnId]: 3 },
        }}
      />,
      { container: host },
    );

    const findButton = (label: string) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
        button.textContent?.includes(label),
      );
    const findInlineDiff = () =>
      host.querySelector(
        '[data-testid="inline-file-diff"][data-work-entry-id="always-visible-file-change-work"]',
      );

    try {
      await vi.waitFor(() => {
        expect(getTurnDiffSpy).toHaveBeenCalledTimes(1);
        expect(findInlineDiff()).not.toBeNull();
        expect(host.textContent).not.toContain("Routine activity 01");
        expect(host.textContent).not.toContain("Routine activity 02");
        expect(host.textContent).toContain("Routine activity 08");
        expect(findButton("Show 2 more")).toBeTruthy();
      });

      findButton("Show 2 more")?.click();
      await vi.waitFor(() => {
        expect(findInlineDiff()).not.toBeNull();
        expect(host.textContent).toContain("Routine activity 01");
        expect(findButton("Show less")).toBeTruthy();
      });

      findButton("Show less")?.click();
      await vi.waitFor(() => {
        expect(findInlineDiff()).not.toBeNull();
        expect(host.textContent).not.toContain("Routine activity 01");
        expect(findButton("Show 2 more")).toBeTruthy();
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps a historical file-change row rendered after appending a newer user message", async () => {
    const fillerEntries: TimelineEntry[] = Array.from({ length: 32 }, (_, index) =>
      index % 2 === 0
        ? makeUserEntry(`msg-user-filler-${index}`, `filler user ${index}`, index * 3)
        : makeAssistantEntry(
            `msg-assistant-filler-${index}`,
            `filler assistant ${index}`,
            index * 3,
          ),
    );
    const remoteFileChangeEntry: TimelineEntry = {
      id: "remote-file-change-entry",
      kind: "work",
      createdAt: "2026-03-04T12:01:28.304Z",
      entry: {
        id: "remote-file-change-work",
        createdAt: "2026-03-04T12:01:28.304Z",
        label: "File change",
        tone: "tool",
        status: "completed",
        itemType: "file_change",
        changedFiles: ["/repo/project/REMOTE.md"],
      },
    } as TimelineEntry;
    const initialEntries: TimelineEntry[] = [
      ...fillerEntries,
      makeUserEntry("msg-user-edit", "no, let me show you. edit a file", 90),
      makeAssistantEntry(
        "msg-assistant-switch",
        "I’m switching back to a simple sample file change.",
        97,
      ),
      makeAssistantEntry(
        "msg-assistant-remote",
        "`REMOTE.md` is clean. I’m adding a single obvious test-only line near the top.",
        104,
      ),
      remoteFileChangeEntry,
      makeAssistantEntry(
        "msg-assistant-checking",
        "The edit is in place. I’m checking the diff to confirm it’s only that one-line addition.",
        112,
      ),
      makeAssistantEntry(
        "msg-assistant-summary",
        "Added a minimal sample file change in REMOTE.md by inserting Sample inline diff change.",
        121,
      ),
    ];
    let api: { setEntries: (entries: TimelineEntry[]) => void } | null = null;

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        onIsAtEndChangeSpy={() => {}}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(
          host.querySelector('[data-timeline-row-id="remote-file-change-entry"]'),
          "Historical file-change row should render before the newer user message arrives.",
        ).not.toBeNull();
      });

      if (api === null) {
        throw new Error("Expected timeline harness API to be available.");
      }
      const timelineApi = api as { setEntries: (entries: TimelineEntry[]) => void };
      timelineApi.setEntries([
        ...initialEntries,
        makeUserEntry("msg-user-next", "ok, another one now", 139),
      ]);

      await vi.waitFor(() => {
        const historicalFileChangeRow = host.querySelector(
          '[data-timeline-row-id="remote-file-change-entry"]',
        );
        expect(
          historicalFileChangeRow,
          "Historical file-change row should stay rendered after appending a newer user message.",
        ).not.toBeNull();
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps an expanded inline diff rendered after appending a newer user message", async () => {
    persistAppSettings({ showFileChangeDiffsInline: true });
    const turnId = TurnId.makeUnsafe("turn-inline-persist-after-append");
    getTurnDiffSpy.mockResolvedValue({
      diff: [
        "diff --git a/.docs/ci.md b/.docs/ci.md",
        "index 1111111..2222222 100644",
        "--- a/.docs/ci.md",
        "+++ b/.docs/ci.md",
        "@@ -1,2 +1,4 @@",
        " # CI quality gates",
        " ",
        "+Sample inline diff change.",
        "+",
      ].join("\n"),
    });

    const fileChangeEntry: TimelineEntry = {
      id: "entry-inline-persist",
      kind: "work",
      createdAt: "2026-03-04T12:01:28.304Z",
      entry: {
        id: "work-inline-persist",
        createdAt: "2026-03-04T12:01:28.304Z",
        turnId,
        label: "File change",
        tone: "tool",
        itemType: "file_change",
        status: "completed",
        changedFiles: ["/repo/project/.docs/ci.md"],
      },
    } as TimelineEntry;
    const initialEntries: TimelineEntry[] = [
      makeAssistantEntry(
        "msg-assistant-before-inline",
        "I’m editing `.docs/ci.md` now with the same minimal one-line addition.",
        57,
      ),
      fileChangeEntry,
      makeAssistantEntry(
        "msg-assistant-after-inline",
        "The sample edit is in place. I’m checking the diff and the line number.",
        67,
      ),
    ];
    let api: { setEntries: (entries: TimelineEntry[]) => void } | null = null;

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        onIsAtEndChangeSpy={() => {}}
        setApi={(nextApi) => {
          api = nextApi;
        }}
        workspaceRoot="/repo/project"
        turnDiffSummaryByTurnId={
          new Map([
            [
              turnId,
              {
                turnId,
                completedAt: "2026-03-04T12:01:40.000Z",
                checkpointTurnCount: 12,
                files: [{ path: ".docs/ci.md", additions: 2, deletions: 0 }],
              },
            ],
          ])
        }
        chatDiffContextOverrides={{
          threadId: INLINE_DIFF_THREAD_ID,
          isGitRepo: true,
          expandedFileChangeDiffs: { "work-inline-persist": true },
          inferredCheckpointTurnCountByTurnId: { [turnId]: 12 },
        }}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(getTurnDiffSpy).toHaveBeenCalledTimes(1);
        expect(host.querySelector('[data-testid="inline-file-diff"]')).not.toBeNull();
        expect(host.textContent).toContain(".docs/ci.md");
      });

      if (api === null) {
        throw new Error("Expected timeline harness API to be available.");
      }
      const timelineApi = api as { setEntries: (entries: TimelineEntry[]) => void };
      timelineApi.setEntries([
        ...initialEntries,
        makeUserEntry("msg-user-next-inline", "another one", 100),
      ]);

      await vi.waitFor(() => {
        const inlineDiff = host.querySelector(
          '[data-testid="inline-file-diff"][data-work-entry-id="work-inline-persist"]',
        );
        expect(
          inlineDiff,
          "Expanded inline diff should stay rendered after appending a newer user message.",
        ).not.toBeNull();
        expect(host.textContent).toContain(".docs/ci.md");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps a user-expanded inline diff open after appending a newer user message", async () => {
    persistAppSettings({ showFileChangeDiffsInline: true });
    const turnId = TurnId.makeUnsafe("turn-inline-open-state-after-append");
    getTurnDiffSpy.mockResolvedValue({
      diff: [
        "diff --git a/.docs/codex-prerequisites.md b/.docs/codex-prerequisites.md",
        "index 1111111..2222222 100644",
        "--- a/.docs/codex-prerequisites.md",
        "+++ b/.docs/codex-prerequisites.md",
        "@@ -1,2 +1,4 @@",
        " # Codex prerequisites",
        " ",
        "+Sample inline diff change.",
        "+",
      ].join("\n"),
    });

    const fileChangeEntry: TimelineEntry = {
      id: "entry-inline-open-state",
      kind: "work",
      createdAt: "2026-03-04T12:02:28.304Z",
      entry: {
        id: "work-inline-open-state",
        createdAt: "2026-03-04T12:02:28.304Z",
        turnId,
        label: "File change",
        tone: "tool",
        itemType: "file_change",
        status: "completed",
        changedFiles: ["/repo/project/.docs/codex-prerequisites.md"],
      },
    } as TimelineEntry;
    const initialEntries: TimelineEntry[] = [
      makeAssistantEntry(
        "msg-assistant-before-open-state",
        "I’m editing `.docs/codex-prerequisites.md` now with the same minimal one-line addition.",
        60,
      ),
      fileChangeEntry,
      makeAssistantEntry(
        "msg-assistant-after-open-state",
        "The sample edit is in place. I’m checking the diff and the line number.",
        70,
      ),
    ];
    let api: { setEntries: (entries: TimelineEntry[]) => void } | null = null;

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        onIsAtEndChangeSpy={() => {}}
        setApi={(nextApi) => {
          api = nextApi;
        }}
        workspaceRoot="/repo/project"
        turnDiffSummaryByTurnId={
          new Map([
            [
              turnId,
              {
                turnId,
                completedAt: "2026-03-04T12:02:40.000Z",
                checkpointTurnCount: 13,
                files: [{ path: ".docs/codex-prerequisites.md", additions: 2, deletions: 0 }],
              },
            ],
          ])
        }
        chatDiffContextOverrides={{
          threadId: INLINE_DIFF_THREAD_ID,
          isGitRepo: true,
          inferredCheckpointTurnCountByTurnId: { [turnId]: 13 },
        }}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(getTurnDiffSpy).toHaveBeenCalledTimes(1);
        const inlineDiff = host.querySelector(
          '[data-testid="inline-file-diff"][data-work-entry-id="work-inline-open-state"]',
        );
        expect(inlineDiff).not.toBeNull();
        expect(host.textContent).toContain(".docs/codex-prerequisites.md");
      });

      if (api === null) {
        throw new Error("Expected timeline harness API to be available.");
      }
      const timelineApi = api as { setEntries: (entries: TimelineEntry[]) => void };
      timelineApi.setEntries([
        ...initialEntries,
        makeUserEntry("msg-user-next-open-state", "another one", 110),
      ]);

      await vi.waitFor(() => {
        const inlineDiff = host.querySelector(
          '[data-testid="inline-file-diff"][data-work-entry-id="work-inline-open-state"]',
        );
        expect(
          inlineDiff,
          "User-expanded inline diff should stay open after appending a newer user message.",
        ).not.toBeNull();
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders hook-heavy diagnostics incrementally and expands full hook details", async () => {
    const hookDiagnostics = Array.from({ length: 14 }, (_, offset): TimelineWorkEntry => {
      const handlerNumber = offset + 1;
      const createdAt = new Date(
        Date.parse("2026-03-04T12:03:00.000Z") + offset * 1_000,
      ).toISOString();
      return {
        id: `hook-work-${handlerNumber}`,
        createdAt,
        label: `Handler ${handlerNumber} completed`,
        tone: "info",
        activityKind: "hook.completed",
        category: "hook",
        isIssue: false,
        diagnostic: {
          type: "hook",
          id: `hook-${handlerNumber}`,
          hookEvent: "preToolUse",
          source: "plugin",
          sourcePath: `/Users/example/.codex/plugins/example/handler-${handlerNumber}.json`,
          handlerType: "command",
          executionMode: "sync",
          scope: "project",
          displayOrder: handlerNumber,
          status: "completed",
          durationMs: handlerNumber,
          statusMessage: `Handler ${handlerNumber} finished successfully`,
          ...(handlerNumber === 1
            ? { entries: [{ message: `diagnostic output ${handlerNumber}` }] }
            : { output: `diagnostic output ${handlerNumber}` }),
        },
      };
    });
    const hookEntries: TimelineEntry[] = [
      {
        id: "hook-parent-entry",
        kind: "work",
        createdAt: "2026-03-04T12:02:59.000Z",
        entry: {
          id: "hook-parent-work",
          createdAt: "2026-03-04T12:02:59.000Z",
          label: "Read file",
          tone: "tool",
          itemType: "dynamic_tool_call",
          nestedDiagnostics: hookDiagnostics,
        },
      },
    ];

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={hookEntries}
        initialHeight={760}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Read file");
        expect(host.textContent).toContain("Diagnostics (14)");
        expect(host.textContent).toContain("Handler 9 completed");
        expect(host.textContent).not.toContain("Handler 1 completed");
        expect(host.textContent).toContain("Show 6 more");
      });

      const findButton = (label: string) =>
        Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
          button.textContent?.includes(label),
        );

      findButton("Show 6 more")?.click();
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Handler 3 completed");
        expect(host.textContent).not.toContain("Handler 1 completed");
        expect(host.textContent).toContain("Show 2 more");
      });

      findButton("Show 2 more")?.click();
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Handler 1 completed");
        expect(host.textContent).toContain("Show less");
      });

      findButton("Handler 1 completed")?.click();
      await vi.waitFor(() => {
        expect(host.textContent).toContain("/Users/example/.codex/plugins/example/handler-1.json");
        expect(host.textContent).toContain("Handler 1 finished successfully");
        expect(host.textContent).toContain("diagnostic output 1");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders stopped postToolUse output replacements as successful diagnostics", async () => {
    const outputReplacement: TimelineWorkEntry = {
      id: "hook-output-replaced",
      createdAt: "2026-03-04T12:03:00.000Z",
      label: "postToolUse hook applied output replacement",
      tone: "info",
      activityKind: "hook.completed",
      category: "hook",
      isIssue: false,
      diagnostic: {
        type: "hook",
        id: "hook-output-replaced",
        hookEvent: "postToolUse",
        source: "plugin",
        sourcePath: "/Users/example/.codex/plugins/example/hooks-codex.json",
        handlerType: "command",
        displayOrder: 7,
        status: "stopped",
        outcome: "success",
        durationMs: 118,
        entries: [{ kind: "stop", text: "PostToolUse hook stopped execution" }],
      },
    };
    const entries: TimelineEntry[] = [
      {
        id: "hook-output-replaced-row",
        kind: "work",
        createdAt: outputReplacement.createdAt,
        entry: outputReplacement,
      },
    ];

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={entries}
        initialHeight={400}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        expect(host.textContent).toContain("postToolUse hook applied output replacement");
        expect(host.textContent).toContain("plugin:hooks-codex.json");
        expect(host.textContent).toContain("order 7");
        expect(host.textContent).toContain("118ms");
        expect(host.textContent).toContain("stopped (output replaced)");
      });

      const rowButton = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes("postToolUse hook applied output replacement"),
      );
      expect(rowButton?.querySelector("svg.lucide-check")).not.toBeNull();
      expect(rowButton?.querySelector("svg.lucide-circle-alert")).toBeNull();

      rowButton?.click();
      await vi.waitFor(() => {
        expect(host.textContent).toContain(
          "/Users/example/.codex/plugins/example/hooks-codex.json",
        );
        expect(host.textContent).toContain("PostToolUse hook stopped execution");
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps a manually collapsed Codex collaboration row closed across stable rerenders", async () => {
    const makeCollaborationEntry = (status: "inProgress" | "completed"): TimelineEntry =>
      ({
        id: "collaboration-row",
        kind: "work",
        createdAt: "2026-03-04T12:01:00.000Z",
        entry: {
          id: "collaboration-started",
          createdAt: "2026-03-04T12:01:00.000Z",
          label: "Collaboration call",
          tone: "tool",
          itemType: "collab_agent_tool_call",
          status,
          codexCollaborationTool: "sendInput",
          subagentPrompt: "Review reconnect handling",
          subagentReceiverThreadIds: ["agent-reviewer"],
          ...(status === "completed"
            ? {
                subagentStates: [
                  {
                    threadId: "agent-reviewer",
                    status: "completed" as const,
                    message: "Reconnect handling is sound",
                  },
                ],
              }
            : {}),
        },
      }) as TimelineEntry;

    let api: TimelineHarnessApi | null = null;
    const started = makeCollaborationEntry("inProgress");
    const completed = makeCollaborationEntry("completed");
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[started]}
        initialHeight={400}
        onIsAtEndChangeSpy={() => {}}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );

    try {
      expect(api).not.toBeNull();
      expect(host.textContent).toContain("Sending message to 1 agent");
      expect(host.querySelector('[data-subagent-state="completed"]')).toBeNull();

      api!.setEntries([completed]);
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Sent message to 1 agent");
        expect(host.querySelector('[data-subagent-state="completed"]')).not.toBeNull();
      });

      const trigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes("Sent message to 1 agent"),
      );
      expect(trigger).toBeDefined();
      trigger!.click();
      await vi.waitFor(() => {
        expect(host.querySelector('[data-subagent-state="completed"]')).toBeNull();
      });

      api!.setEntries([
        makeAssistantEntry("unrelated-before", "Unrelated earlier row", -1),
        completed,
        makeAssistantEntry("unrelated-after", "Unrelated later row", 120),
      ]);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-timeline-row-id="collaboration-row"]')).not.toBeNull();
        expect(host.querySelector('[data-subagent-state="completed"]')).toBeNull();
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });
});

describe("MessagesTimeline working ribbon", () => {
  const TURN_START = "2026-03-04T12:00:00.000Z";
  const at = (seconds: number) => new Date(Date.parse(TURN_START) + seconds * 1000).toISOString();

  const grabButton = (host: HTMLElement) =>
    host.querySelector<HTMLButtonElement>("[data-working-ribbon-grab]");
  const plainLabel = (host: HTMLElement) =>
    Array.from(host.querySelectorAll<HTMLElement>("span.tabular-nums")).find((element) =>
      element.textContent?.startsWith("Working"),
    ) ?? null;
  const stage = (host: HTMLElement) =>
    host.querySelector<HTMLElement>('[data-slot="working-ribbon"]');
  const glyphs = (host: HTMLElement) =>
    Array.from(host.querySelectorAll<HTMLElement>("[data-ribbon-glyph]"));
  const ribbonText = (host: HTMLElement) =>
    glyphs(host)
      .map((glyph) => glyph.textContent)
      .join("");

  function glyphTranslate(glyph: HTMLElement): { x: number; y: number } {
    const matrix = new DOMMatrixReadOnly(glyph.style.transform);
    return { x: matrix.m41, y: matrix.m42 };
  }

  const headGlyph = (host: HTMLElement) => glyphTranslate(glyphs(host).at(-1)!);

  function expectPlacedGlyphs(host: HTMLElement) {
    for (const glyph of glyphs(host)) {
      expect(glyph.style.transform).toContain("translate(");
      const { x, y } = glyphTranslate(glyph);
      expect(x !== 0 || y !== 0).toBe(true);
    }
  }

  /** Every glyph's painted box (rotation included) lies inside the stage. */
  function expectGlyphsInsideStage(host: HTMLElement) {
    const bounds = stage(host)!.getBoundingClientRect();
    for (const glyph of glyphs(host)) {
      const rect = glyph.getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(bounds.left - 0.5);
      expect(rect.right).toBeLessThanOrEqual(bounds.right + 0.5);
      expect(rect.top).toBeGreaterThanOrEqual(bounds.top - 0.5);
      expect(rect.bottom).toBeLessThanOrEqual(bounds.bottom + 0.5);
    }
  }

  async function nextFrames(count = 2) {
    for (let index = 0; index < count; index += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  }

  async function expectRibbonSettles(host: HTMLElement) {
    await vi.waitFor(
      async () => {
        const before = headGlyph(host);
        await new Promise((resolve) => setTimeout(resolve, 120));
        const after = headGlyph(host);
        expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThan(2);
      },
      { timeout: 5_000, interval: 50 },
    );
  }

  async function mountWorkingTimeline(
    options: {
      entries?: TimelineEntry[];
      initialNowIso?: string;
      initialActiveTurnStartedAt?: string | null;
      initialHeight?: number;
      initialLiveActivity?: LiveWorkActivity;
      threadId?: ThreadId;
      strict?: boolean;
    } = {},
  ) {
    const host = document.createElement("div");
    document.body.append(host);
    let api: TimelineHarnessApi | null = null;
    const focusLost = vi.fn();
    const harness = (
      <TimelineHarness
        initialEntries={options.entries ?? [makeUserEntry("ribbon-user", "Keep going", 0)]}
        initialIsWorking
        initialHeight={options.initialHeight ?? 400}
        {...(options.initialNowIso ? { initialNowIso: options.initialNowIso } : {})}
        {...(options.initialActiveTurnStartedAt !== undefined
          ? { initialActiveTurnStartedAt: options.initialActiveTurnStartedAt }
          : {})}
        {...(options.threadId ? { threadId: options.threadId } : {})}
        {...(options.initialLiveActivity !== undefined
          ? { initialLiveActivity: options.initialLiveActivity }
          : {})}
        onIsAtEndChangeSpy={() => {}}
        onWorkingRibbonFocusLost={focusLost}
        setApi={(next) => {
          api = next;
        }}
      />
    );
    const screen = await render(options.strict ? <StrictMode>{harness}</StrictMode> : harness, {
      container: host,
    });
    await vi.waitFor(() => {
      expect(grabButton(host) ?? plainLabel(host)).not.toBeNull();
    });
    return {
      host,
      focusLost,
      api: () => api!,
      cleanup: async () => {
        await screen.unmount();
        host.remove();
      },
    };
  }

  async function grab(host: HTMLElement) {
    await userEvent.click(grabButton(host)!);
    await vi.waitFor(() => {
      expect(stage(host)).not.toBeNull();
      expect(document.activeElement).toBe(stage(host));
    });
  }

  async function expectReleasedTo(host: HTMLElement, focused: () => Element | null) {
    await vi.waitFor(() => {
      expect(stage(host)).toBeNull();
      expect(document.activeElement).toBe(focused());
    });
  }

  beforeEach(async () => {
    localStorage.clear();
    persistAppSettings();
    reducedMotionStore.set(false);
    await page.viewport(1000, 800);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    reducedMotionStore.set(false);
    document.body.innerHTML = "";
  });

  it("renders the grab button exactly like the plain label", async () => {
    for (const startedAt of [TURN_START, null]) {
      reducedMotionStore.set(false);
      const mounted = await mountWorkingTimeline({
        entries: [
          makeUserEntry("ribbon-footprint-user", "Read it", 0),
          makeReadWorkEntry("ribbon-footprint-read", "src/a.ts", 1),
        ],
        initialActiveTurnStartedAt: startedAt,
        initialLiveActivity: { kind: "tool", providerItemId: null, title: "Read src/a.ts" },
      });
      const { host } = mounted;
      const measure = () => {
        const label = (grabButton(host) ?? plainLabel(host))!;
        const row = label.parentElement!;
        const activity = row.querySelector<HTMLElement>("span.truncate");
        const range = document.createRange();
        range.selectNodeContents(label);
        const text = range.getBoundingClientRect();
        const rect = label.getBoundingClientRect();
        return {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          textLeft: text.left,
          textTop: text.top,
          textBottom: text.bottom,
          rowHeight: row.parentElement!.offsetHeight,
          activityLeft: activity?.getBoundingClientRect().left ?? -1,
          activityWidth: activity?.getBoundingClientRect().width ?? -1,
        };
      };
      try {
        await vi.waitFor(() => {
          expect(grabButton(host)).not.toBeNull();
          expect(grabButton(host)!.parentElement!.querySelector("span.truncate")).not.toBeNull();
        });
        const asButton = measure();
        reducedMotionStore.set(true);
        await vi.waitFor(() => {
          expect(grabButton(host)).toBeNull();
          expect(plainLabel(host)).not.toBeNull();
        });
        const asSpan = measure();
        expect(asButton).toEqual(asSpan);
      } finally {
        await mounted.cleanup();
      }
    }
  });

  it("picks the label up on click without moving the row or the list", async () => {
    const mounted = await mountWorkingTimeline({ entries: makeOverflowEntries(30) });
    const { host } = mounted;
    try {
      const scroller = await waitForScrollContainer(host);
      await vi.waitFor(() => {
        expect(grabButton(host)).not.toBeNull();
      });
      await nextFrames(4);
      const button = grabButton(host)!;
      const rowHeight = button.parentElement!.parentElement!.offsetHeight;
      const scrollTop = scroller.scrollTop;

      await grab(host);

      expect(getComputedStyle(button).visibility).toBe("hidden");
      expect(button.parentElement!.parentElement!.offsetHeight).toBe(rowHeight);
      expect(scroller.scrollTop).toBe(scrollTop);
      expect(ribbonText(host)).toBe("Working · 5m");
      expectPlacedGlyphs(host);
    } finally {
      await mounted.cleanup();
    }
  });

  it("picks the label up with Enter or Space", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      grabButton(host)!.focus();
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(stage(host));
      });
      await userEvent.keyboard("{Escape}");
      await expectReleasedTo(host, () => grabButton(host));

      await userEvent.keyboard("[Space]");
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(stage(host));
      });
      await userEvent.keyboard("{Escape}");
      await expectReleasedTo(host, () => grabButton(host));
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not re-grab when focus returns while Enter is still held", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      grabButton(host)!.focus();
      await userEvent.keyboard("{Enter>}");
      try {
        await vi.waitFor(() => {
          expect(document.activeElement).toBe(stage(host));
        });
        // The ribbon drops for lack of room and focus returns to the label
        // while Enter is still down; its autorepeat must not grab again.
        // (Chromium ignores button repeats by itself; the label's own
        // repeat guard is for engines that do not.)
        mounted.api().setDockHeight(395);
        await expectReleasedTo(host, () => grabButton(host));
        mounted.api().setDockHeight(0);
        // A trusted autorepeat keydown; userEvent will not re-press a held key.
        const repeats: boolean[] = [];
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key === "Enter") repeats.push(event.repeat);
        };
        window.addEventListener("keydown", onKeyDown, true);
        try {
          // With `text`, Chrome follows up with the keypress that activates
          // the button, unless the keydown was default-prevented.
          await cdp().send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: "Enter",
            code: "Enter",
            text: "\r",
            windowsVirtualKeyCode: 13,
            autoRepeat: true,
          });
        } finally {
          window.removeEventListener("keydown", onKeyDown, true);
        }
        await nextFrames(3);
        expect(repeats).toEqual([true]);
        expect(stage(host)).toBeNull();
        expect(document.activeElement).toBe(grabButton(host));
      } finally {
        await userEvent.keyboard("{/Enter}");
      }
    } finally {
      await mounted.cleanup();
    }
  });

  it("steers with the arrow keys and settles after release", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      const start = headGlyph(host);
      await userEvent.keyboard("{ArrowRight>}");
      try {
        await vi.waitFor(
          () => {
            expect(headGlyph(host).x).toBeGreaterThan(start.x + 30);
          },
          { timeout: 3_000 },
        );
      } finally {
        await userEvent.keyboard("{/ArrowRight}");
      }
      await expectRibbonSettles(host);
      expect(document.activeElement).toBe(stage(host));
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps steering keys from scrolling the list", async () => {
    const mounted = await mountWorkingTimeline({ entries: makeOverflowEntries(30) });
    const { host } = mounted;
    // Captured on the way down; checked once dispatch has finished.
    const arrowEvents: KeyboardEvent[] = [];
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowUp") arrowEvents.push(event);
    };
    try {
      const scroller = await waitForScrollContainer(host);
      await vi.waitFor(() => {
        expect(grabButton(host)).not.toBeNull();
      });
      await nextFrames(4);
      await grab(host);
      const scrollTop = scroller.scrollTop;
      window.addEventListener("keydown", onKeyDown, true);
      await userEvent.keyboard("{ArrowUp>6/}");
      await nextFrames(3);
      expect(arrowEvents.length).toBeGreaterThan(1);
      expect(arrowEvents.every((event) => event.defaultPrevented)).toBe(true);
      expect(scroller.scrollTop).toBe(scrollTop);
      expect(document.scrollingElement?.scrollTop ?? 0).toBe(0);
    } finally {
      window.removeEventListener("keydown", onKeyDown, true);
      await mounted.cleanup();
    }
  });

  it("stops steering when a modifier swallows the arrow's keyup", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      const start = headGlyph(host);
      await userEvent.keyboard("{ArrowRight>}");
      try {
        await vi.waitFor(() => {
          expect(headGlyph(host).x).toBeGreaterThan(start.x + 10);
        });
        // macOS never delivers the arrow's keyup while Cmd is down: the
        // ribbon must settle with no keyup for the arrow at all.
        await userEvent.keyboard("{Meta>}{/Meta}");
        await expectRibbonSettles(host);
        // A stuck arrow would instead pin the head against the right edge.
        expect(headGlyph(host).x).toBeLessThan(stage(host)!.clientWidth - 200);
      } finally {
        await userEvent.keyboard("{/ArrowRight}");
      }
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the live timer in flight as glyphs come and go", async () => {
    const mounted = await mountWorkingTimeline({ initialNowIso: at(9) });
    const { host } = mounted;
    try {
      await grab(host);
      expect(ribbonText(host)).toBe("Working · 9s");
      expect(stage(host)!.textContent).toContain("Working · 9s");

      for (const [seconds, label] of [
        [10, "Working · 10s"],
        [59, "Working · 59s"],
        [60, "Working · 1m"],
      ] as const) {
        mounted.api().setTimelineState({ nowIso: at(seconds) });
        await vi.waitFor(() => {
          expect(ribbonText(host)).toBe(label);
        });
        expect(glyphs(host)).toHaveLength(Array.from(label).length);
        expectPlacedGlyphs(host);
        expectGlyphsInsideStage(host);
      }
      expect(document.activeElement).toBe(stage(host));
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the same stage when the turn's start time arrives mid-flight", async () => {
    const mounted = await mountWorkingTimeline({ initialActiveTurnStartedAt: null });
    const { host } = mounted;
    try {
      await grab(host);
      expect(ribbonText(host)).toBe("Working…");
      const stageNode = stage(host);
      await userEvent.keyboard("{ArrowRight>}");
      try {
        mounted.api().setTimelineState({ activeTurnStartedAt: TURN_START });
        await vi.waitFor(() => {
          expect(ribbonText(host)).toBe("Working · 5m");
        });
        expect(stage(host)).toBe(stageNode);
        expect(document.activeElement).toBe(stageNode);
        expectPlacedGlyphs(host);
        const before = headGlyph(host);
        await vi.waitFor(() => {
          expect(headGlyph(host).x).toBeGreaterThan(before.x + 20);
        });
      } finally {
        await userEvent.keyboard("{/ArrowRight}");
      }
    } finally {
      await mounted.cleanup();
    }
  });

  it("reads cached dock geometry instead of computed styles on every frame", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      await nextFrames(2);
      const computed = vi.spyOn(window, "getComputedStyle");
      try {
        await nextFrames(10);
        const stageParent = stage(host)!.offsetParent;
        expect(computed.mock.calls.filter(([element]) => element === stageParent)).toHaveLength(0);
        // A dock resize still refreshes the cached height.
        mounted.api().setDockHeight(120);
        const dockHost = host.querySelector<HTMLElement>("[data-composer-dock-host]")!;
        await vi.waitFor(() => {
          expect(stage(host)!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
            dockHost.getBoundingClientRect().bottom - 120,
          );
        });
      } finally {
        computed.mockRestore();
      }
    } finally {
      await mounted.cleanup();
    }
  });

  it("confines the playfield to the Working element above the composer dock", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      const dockHost = host.querySelector<HTMLElement>("[data-composer-dock-host]")!;
      const region = host.querySelector<HTMLElement>("[data-working-ribbon-bounds]")!;
      const expectAligned = () => {
        const rect = stage(host)!.getBoundingClientRect();
        const bounds = region.getBoundingClientRect();
        expect(rect.left).toBeCloseTo(bounds.left, 0);
        expect(rect.top).toBeCloseTo(bounds.top, 0);
        expect(rect.width).toBeCloseTo(bounds.width, 0);
        expect(rect.height).toBeCloseTo(bounds.height, 0);
        expectGlyphsInsideStage(host);
      };
      expectAligned();
      expect(getComputedStyle(glyphs(host)[0]!).fontSize).toBe(
        getComputedStyle(grabButton(host)!).fontSize,
      );
      expect(getComputedStyle(grabButton(host)!).visibility).toBe("hidden");
      mounted.api().setDockHeight(120);
      await vi.waitFor(() => {
        expectAligned();
        expect(stage(host)!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          dockHost.getBoundingClientRect().bottom - 120,
        );
      });
      expect(document.activeElement).toBe(stage(host));

      // A dock that leaves no room drops the ribbon back into its row.
      mounted.api().setDockHeight(395);
      await expectReleasedTo(host, () => grabButton(host));
      expect(mounted.focusLost).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps every glyph inside a stage that shrinks under a steered trail", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      // Steer across the status region, then make that element narrower.
      await userEvent.keyboard("{ArrowRight>}");
      try {
        await vi.waitFor(
          () => {
            expect(headGlyph(host).x).toBeGreaterThan(300);
          },
          { timeout: 3_000 },
        );
      } finally {
        await userEvent.keyboard("{/ArrowRight}");
      }
      host.querySelector<HTMLElement>("[data-working-ribbon-bounds]")!.style.maxWidth = "200px";
      await vi.waitFor(() => {
        expect(stage(host)!.getBoundingClientRect().width).toBeCloseTo(200, 0);
      });
      await nextFrames(2);
      expectGlyphsInsideStage(host);
      // Still in bounds once the remaining momentum plays out.
      await expectRibbonSettles(host);
      expectGlyphsInsideStage(host);
      expect(document.activeElement).toBe(stage(host));
    } finally {
      await mounted.cleanup();
    }
  });

  it("drops the ribbon when the timeline gets too short", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      mounted.api().setHeight(30);
      await expectReleasedTo(host, () => grabButton(host));
    } finally {
      await mounted.cleanup();
    }
  });

  it("restores focus on release even when the next animation frame is delayed", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      // A resize can release the ribbon between frames. Focus belongs to the
      // visible label as soon as React commits that change.
      const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
      try {
        mounted.api().setDockHeight(395);
        await expectReleasedTo(host, () => grabButton(host));
        expect(mounted.focusLost).not.toHaveBeenCalled();
      } finally {
        frames.mockRestore();
      }
    } finally {
      await mounted.cleanup();
    }
  });

  it("re-measures when appearance settings change the root style", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    try {
      await grab(host);
      const spread = () => {
        const all = glyphs(host);
        return Math.abs(glyphTranslate(all.at(-1)!).x - glyphTranslate(all[0]!).x);
      };
      const before = spread();
      root.style.fontSize = "24px";
      await vi.waitFor(() => {
        expect(spread()).toBeGreaterThan(before + 10);
      });
      expect(stage(host)).not.toBeNull();
      expect(document.activeElement).toBe(stage(host));
      expectGlyphsInsideStage(host);
    } finally {
      root.style.fontSize = previousFontSize;
      await mounted.cleanup();
    }
  });

  it("drops on Escape, returns focus, and claims the key", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    // Captured on the way down; a bubbling window listener (the sidebar's
    // Escape handler) must never see it.
    let escapeEvent: KeyboardEvent | null = null;
    let escapeReachedWindow = false;
    const onCapture = (event: KeyboardEvent) => {
      if (event.key === "Escape") escapeEvent = event;
    };
    const onBubble = (event: KeyboardEvent) => {
      if (event.key === "Escape") escapeReachedWindow = true;
    };
    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onBubble);
    try {
      await grab(host);
      await userEvent.keyboard("{Escape}");
      await expectReleasedTo(host, () => grabButton(host));
      expect(escapeEvent).not.toBeNull();
      expect(escapeEvent!.defaultPrevented).toBe(true);
      expect(escapeReachedWindow).toBe(false);
      expect(getComputedStyle(grabButton(host)!).visibility).toBe("visible");
      expect(mounted.focusLost).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onBubble);
      await mounted.cleanup();
    }
  });

  it("drops when focus moves to another control", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      mounted.api().setHeaderContent(
        <button type="button" data-testid="ribbon-header-button">
          Header
        </button>,
      );
      const headerButton = () =>
        host.querySelector<HTMLButtonElement>('[data-testid="ribbon-header-button"]');
      await vi.waitFor(() => {
        expect(headerButton()).not.toBeNull();
      });
      await grab(host);
      headerButton()!.focus();
      await expectReleasedTo(host, headerButton);
      await nextFrames(2);
      expect(document.activeElement).toBe(headerButton());
    } finally {
      await mounted.cleanup();
    }
  });

  it("drops when the window blurs or the tab is hidden", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      window.dispatchEvent(new Event("blur"));
      await vi.waitFor(() => {
        expect(stage(host)).toBeNull();
      });

      await grab(host);
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      try {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.waitFor(() => {
          expect(stage(host)).toBeNull();
        });
      } finally {
        Reflect.deleteProperty(document, "hidden");
      }
      expect(mounted.focusLost).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("drops when the turn ends and hands focus back", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      mounted.api().setTimelineState({ isWorking: false });
      await vi.waitFor(() => {
        expect(stage(host)).toBeNull();
        expect(mounted.focusLost).toHaveBeenCalledTimes(1);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("hands focus back if the turn ends before the released label becomes visible", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      // Hold the label hidden across release, as when the virtualized row lags the stage.
      grabButton(host)!.style.visibility = "hidden";
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(stage(host)).toBeNull());
      expect(document.activeElement).toBe(document.body);
      expect(mounted.focusLost).not.toHaveBeenCalled();

      mounted.api().setTimelineState({ isWorking: false });
      await vi.waitFor(() => {
        expect(grabButton(host)).toBeNull();
        expect(mounted.focusLost).toHaveBeenCalledTimes(1);
      });
      mounted.api().setTimelineState({ isWorking: true });
      await vi.waitFor(() => expect(grabButton(host)).not.toBeNull());
      expect(document.activeElement).not.toBe(grabButton(host));
      expect(mounted.focusLost).toHaveBeenCalledTimes(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("drops when reduced motion turns on", async () => {
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      reducedMotionStore.set(true);
      await vi.waitFor(() => {
        expect(stage(host)).toBeNull();
        expect(grabButton(host)).toBeNull();
        expect(plainLabel(host)).not.toBeNull();
        expect(mounted.focusLost).toHaveBeenCalledTimes(1);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("drops on a thread switch and starts inactive after remounting", async () => {
    const mounted = await mountWorkingTimeline({
      threadId: ThreadId.makeUnsafe("ribbon-thread-a"),
    });
    const { host } = mounted;
    try {
      await grab(host);
      mounted.api().setThreadId(ThreadId.makeUnsafe("ribbon-thread-b"));
      await vi.waitFor(() => {
        expect(stage(host)).toBeNull();
        expect(grabButton(host)).not.toBeNull();
      });
      await nextFrames(2);
      expect(stage(host)).toBeNull();
      expect(getComputedStyle(grabButton(host)!).visibility).toBe("visible");
    } finally {
      await mounted.cleanup();
    }
  });

  function trackRibbonFrames() {
    const pendingFrames = new Set<number>();
    let tickCount = 0;
    let maxPendingFrames = 0;
    const originalRequestAnimationFrame = window.requestAnimationFrame.bind(window);
    const originalCancelAnimationFrame = window.cancelAnimationFrame.bind(window);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      if (callback.name !== "tick") return originalRequestAnimationFrame(callback);
      const frame = originalRequestAnimationFrame((now) => {
        pendingFrames.delete(frame);
        tickCount += 1;
        callback(now);
      });
      pendingFrames.add(frame);
      maxPendingFrames = Math.max(maxPendingFrames, pendingFrames.size);
      return frame;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame) => {
      pendingFrames.delete(frame);
      originalCancelAnimationFrame(frame);
    });
    return {
      tickCount: () => tickCount,
      pendingCount: () => pendingFrames.size,
      maxPendingCount: () => maxPendingFrames,
      cancelSpy,
    };
  }

  it("tears down its loop and observers on release", async () => {
    const { tickCount, pendingCount, cancelSpy } = trackRibbonFrames();
    const resizeDisconnectSpy = vi.spyOn(ResizeObserver.prototype, "disconnect");
    const mutationDisconnectSpy = vi.spyOn(MutationObserver.prototype, "disconnect");
    const mounted = await mountWorkingTimeline();
    const { host } = mounted;
    try {
      await grab(host);
      await vi.waitFor(() => {
        expect(tickCount()).toBeGreaterThan(3);
      });
      cancelSpy.mockClear();
      resizeDisconnectSpy.mockClear();
      mutationDisconnectSpy.mockClear();

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(stage(host)).toBeNull();
      });
      expect(cancelSpy).toHaveBeenCalled();
      expect(resizeDisconnectSpy).toHaveBeenCalled();
      expect(mutationDisconnectSpy).toHaveBeenCalled();
      expect(pendingCount()).toBe(0);
      const ticksAtRelease = tickCount();
      await nextFrames(5);
      expect(tickCount()).toBe(ticksAtRelease);
    } finally {
      await mounted.cleanup();
    }
  });

  it("runs a single loop under Strict Mode", async () => {
    const { tickCount, pendingCount, maxPendingCount } = trackRibbonFrames();
    const mounted = await mountWorkingTimeline({ strict: true });
    const { host } = mounted;
    try {
      await grab(host);
      await nextFrames(8);
      expect(tickCount()).toBeGreaterThan(3);
      // Count outstanding requests, independent of browser frame timestamps.
      expect(maxPendingCount()).toBe(1);
      expect(pendingCount()).toBe(1);
      expect(document.activeElement).toBe(stage(host));
      expect(mounted.focusLost).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
    }
  });
});

describe("MessagesTimeline row stability", () => {
  const EMPTY_CHAT_DIFF_CONTEXT = {
    threadId: null,
    isGitRepo: false,
    inferredCheckpointTurnCountByTurnId: {},
    expandedFileChangeDiffs: {},
    fileChangeSummariesById: {},
    onToggleFileChangeDiff: () => {},
    onOpenFileChangeDiff: () => {},
  };

  function externalsInputs(
    overrides: Partial<TimelineRowExternalsInputs> = {},
  ): TimelineRowExternalsInputs {
    return {
      threadId: null,
      expandedWorkGroups: {},
      workGroupCollapseOverrides: {},
      turnDiffSummaryByTurnId: new Map(),
      chatDiffContext: EMPTY_CHAT_DIFF_CONTEXT,
      revertTurnCountByUserMessageId: new Map(),
      revertPopover: null,
      revertImpact: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      cacheMissByAssistantMessageId: new Map(),
      changedFilesPresentationOverrides: {},
      newestTurnDiffId: null,
      expandedCommandExecutions: {},
      ribbonActive: false,
      ...overrides,
    };
  }

  function buildRows(entries: TimelineEntry[], cache: ReturnType<typeof createTimelineRowCache>) {
    return buildTimelineRows({
      timelineEntries: entries,
      completionDividerBeforeEntryId: null,
      completionSummary: null,
      isWorking: false,
      activeTurnStartedAt: null,
      liveActivity: null,
      expandMcpToolCalls: false,
      cache,
    });
  }

  function withTurnId(entry: TimelineEntry, turnId: TurnId): TimelineEntry {
    if (entry.kind !== "work") throw new Error("expected a work entry");
    return { ...entry, entry: { ...entry.entry, turnId } };
  }

  it("keeps the load control and reveal state when the cursor is filtered and work prepends", () => {
    const cache = createTimelineRowCache();
    const work = makeReadWorkEntry("existing-work", "src/existing.ts", 2);
    const inputs = externalsInputs({
      olderActivityBoundaryId: "filtered-activity",
      expandedWorkGroups: { "existing-work": Infinity },
      workGroupCollapseOverrides: { "existing-work": true },
    });
    const before = buildRows([work], cache);
    const previous = buildTimelineRowExternals(before, inputs, new Map());
    expect(previous.get("existing-work")?.externals).toMatchObject({
      containsOlderActivityBoundary: true,
    });
    const rows = buildRows([makeReadWorkEntry("earlier-work", "src/earlier.ts", 1), work], cache);
    const next = buildTimelineRowExternals(rows, inputs, previous);
    expect(next.get("earlier-work")?.externals).toMatchObject({
      containsOlderActivityBoundary: true,
      expandedCount: Infinity,
      collapseOverride: true,
    });
  });

  it("keeps earlier row objects and versions when the last message streams", () => {
    const cache = createTimelineRowCache();
    const user = makeUserEntry("row-user", "hello", 0);
    const work = makeReadWorkEntry("row-work", "src/a.ts", 1);
    const assistant = makeAssistantEntry("row-assistant", "Hel", 2);
    const before = buildRows([user, work, assistant], cache);
    const externalsBefore = buildTimelineRowExternals(before, externalsInputs(), new Map());

    const grown = makeAssistantEntry("row-assistant", "Hello there", 2);
    const after = buildRows([user, work, grown], cache);
    const externalsAfter = buildTimelineRowExternals(after, externalsInputs(), externalsBefore);

    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).not.toBe(before[2]);
    expect(externalsAfter.get("row-user")).toBe(externalsBefore.get("row-user"));
    expect(externalsAfter.get("row-work")).toBe(externalsBefore.get("row-work"));
    // Rebuilding the same entries returns the same array.
    expect(buildRows([user, work, grown], cache)).toBe(after);
  });

  it("hands a missed turn's summary to its reply and nowhere else", () => {
    const cache = createTimelineRowCache();
    const user = makeUserEntry("row-user", "hello", 0);
    const missed = makeAssistantEntry("row-missed", "Done.", 1);
    const warm = makeAssistantEntry("row-warm", "Also done.", 2);
    const rows = buildRows([user, missed, warm], cache);
    const miss = {
      turnId: TurnId.makeUnsafe("turn-missed"),
      turnNumber: 2,
      state: "miss" as const,
      ratio: 0.02,
      cacheReadTokens: 10,
      cacheWriteTokens: 500,
      uncachedInputTokens: 0,
      outputTokens: 20,
      rewrittenTokens: 500,
      idleMs: null,
      completedAt: "2026-03-04T12:00:01.000Z",
    };
    const without = buildTimelineRowExternals(rows, externalsInputs(), new Map());
    const withMiss = buildTimelineRowExternals(
      rows,
      externalsInputs({ cacheMissByAssistantMessageId: new Map([[missed.id as MessageId, miss]]) }),
      without,
    );
    const externalsOf = (map: typeof without, id: string) => {
      const externals = map.get(id)?.externals;
      if (externals?.kind !== "assistant-message") throw new Error("expected an assistant row");
      return externals;
    };
    expect(externalsOf(without, "row-missed").cacheMiss).toBeUndefined();
    expect(externalsOf(withMiss, "row-missed").cacheMiss).toBe(miss);
    expect(withMiss.get("row-missed")?.version).not.toBe(without.get("row-missed")?.version);
    // The warm reply keeps its entry, so its row does not re-render.
    expect(withMiss.get("row-warm")).toBe(without.get("row-warm"));
    expect(externalsOf(withMiss, "row-warm").cacheMiss).toBeUndefined();
  });

  it("skips revert and checkpoint lookups while only message text streams", () => {
    const cache = createTimelineRowCache();
    const user = makeUserEntry("row-user", "hello", 0);
    const assistant = makeAssistantEntry("row-assistant", "Hel", 1);
    let revertLookups = 0;
    class CountingMap<K, V> extends Map<K, V> {
      override has(key: K): boolean {
        revertLookups += 1;
        return super.has(key);
      }
    }
    const inputs = externalsInputs({
      revertTurnCountByUserMessageId: new CountingMap([[user.id as MessageId, 0]]),
    });
    const before = buildRows([user, assistant], cache);
    const externalsBefore = buildTimelineRowExternals(before, inputs, new Map());
    expect(revertLookups).toBe(1);

    const after = buildRows([user, makeAssistantEntry("row-assistant", "Hello there", 1)], cache);
    const externalsAfter = buildTimelineRowExternals(after, inputs, externalsBefore, {
      rows: before,
      inputs,
    });
    expect(externalsAfter).toBe(externalsBefore);
    expect(revertLookups).toBe(1);

    // A new user message is structural, so rows are described again.
    const next = buildRows(
      [user, makeAssistantEntry("row-assistant", "Hello there", 1), makeUserEntry("u2", "more", 2)],
      cache,
    );
    buildTimelineRowExternals(next, inputs, externalsAfter, { rows: after, inputs });
    expect(revertLookups).toBe(3);
  });

  it("changes only the rows of the turn whose diff summary changed", () => {
    const cache = createTimelineRowCache();
    const turnA = TurnId.makeUnsafe("turn-a");
    const turnB = TurnId.makeUnsafe("turn-b");
    const rows = buildRows(
      [
        withTurnId(makeReadWorkEntry("work-a", "src/a.ts", 0), turnA),
        makeUserEntry("user-between", "next", 1),
        withTurnId(makeReadWorkEntry("work-b", "src/b.ts", 2), turnB),
      ],
      cache,
    );
    const summaryA = { turnId: turnA, completedAt: "2026-03-04T12:00:00.000Z", files: [] };
    const externalsBefore = buildTimelineRowExternals(
      rows,
      externalsInputs({
        turnDiffSummaryByTurnId: new Map([[turnA, summaryA as unknown as TurnDiffSummary]]),
      }),
      new Map(),
    );
    const nextSummaryA = { ...summaryA, checkpointTurnCount: 2 };
    const externalsAfter = buildTimelineRowExternals(
      rows,
      externalsInputs({
        turnDiffSummaryByTurnId: new Map([[turnA, nextSummaryA as unknown as TurnDiffSummary]]),
      }),
      externalsBefore,
    );

    expect(externalsAfter.get("work-a")?.version).not.toBe(externalsBefore.get("work-a")?.version);
    expect(externalsAfter.get("work-b")).toBe(externalsBefore.get("work-b"));
    expect(externalsAfter.get("user-between")).toBe(externalsBefore.get("user-between"));
  });

  it("keeps an earlier work group open while a subagent in it is still running", () => {
    const agent = (status: string): TimelineEntry => {
      const base = makeReadWorkEntry("agent-work", "src/a.ts", 1);
      if (base.kind !== "work") throw new Error("expected a work entry");
      return {
        ...base,
        entry: { ...base.entry, label: "Agent", subagentType: "Explore", status },
      } as TimelineEntry;
    };
    const rows = (status: string) =>
      buildRows(
        [
          makeUserEntry("agent-user", "first", 0),
          agent(status),
          makeUserEntry("agent-steer", "also check b", 2),
        ],
        createTimelineRowCache(),
      ).find((row) => row.id === "agent-work");
    expect(rows("inProgress")).toMatchObject({ kind: "work", isPriorTurn: false });
    expect(rows("completed")).toMatchObject({ kind: "work", isPriorTurn: true });
  });

  it("prunes cached rows that a rewind removed", () => {
    const cache = createTimelineRowCache();
    const user = makeUserEntry("rewind-user", "first", 0);
    const assistant = makeAssistantEntry("rewind-assistant", "reply", 1);
    const later = makeUserEntry("rewind-later", "second", 2);
    buildRows([user, assistant, later], cache);
    expect([...cache.rows.keys()]).toEqual(["rewind-user", "rewind-assistant", "rewind-later"]);

    const rewound = buildRows([user, assistant], cache);
    expect(rewound.map((row) => row.id)).toEqual(["rewind-user", "rewind-assistant"]);
    expect([...cache.rows.keys()]).toEqual(["rewind-user", "rewind-assistant"]);
  });

  it("re-renders only the streaming row and keeps earlier rows untouched", async () => {
    let api: TimelineHarnessApi | null = null;
    const user = makeUserEntry("render-user", "Question", 0);
    const firstAnswer = makeAssistantEntry("render-first", "First answer", 1);
    const followUp = makeUserEntry("render-follow-up", "Follow up", 2);
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[user, firstAnswer, followUp, makeAssistantEntry("render-live", "Str", 3)]}
        onIsAtEndChangeSpy={() => {}}
        setApi={(next) => {
          api = next;
        }}
      />,
      { container: host },
    );
    const renderCount = (rowId: string) =>
      host.querySelector<HTMLElement>(`[data-timeline-row-id="${rowId}"][data-render-count]`)
        ?.dataset.renderCount;

    try {
      await vi.waitFor(() => {
        expect(renderCount("render-first")).toBeDefined();
        expect(renderCount("render-live")).toBeDefined();
      });
      const before = {
        user: renderCount("render-user"),
        first: renderCount("render-first"),
        followUp: renderCount("render-follow-up"),
        live: renderCount("render-live"),
      };

      for (const text of ["Strea", "Streami", "Streaming reply"]) {
        api!.setEntries([user, firstAnswer, followUp, makeAssistantEntry("render-live", text, 3)]);
        await vi.waitFor(() => {
          expect(host.textContent).toContain(text);
        });
      }

      expect(renderCount("render-user")).toBe(before.user);
      expect(renderCount("render-first")).toBe(before.first);
      expect(renderCount("render-follow-up")).toBe(before.followUp);
      expect(Number(renderCount("render-live"))).toBeGreaterThan(Number(before.live));
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders a fallback for a malformed entry while other rows render", async () => {
    const malformed = makeUserEntry("malformed-user", "broken", 1);
    if (malformed.kind === "message") {
      // A non-array attachment list makes the user row throw while rendering.
      (malformed.message as { attachments: unknown }).attachments = 42;
    }
    const host = document.createElement("div");
    document.body.append(host);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const screen = await render(
      <TimelineHarness
        initialEntries={[
          makeUserEntry("healthy-user", "Healthy question", 0),
          malformed,
          makeAssistantEntry("healthy-assistant", "Healthy answer", 2),
        ]}
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );

    try {
      await vi.waitFor(() => {
        const brokenRow = host.querySelector('[data-timeline-row-id="malformed-user"]');
        expect(brokenRow?.textContent).toContain("This entry could not be displayed");
        expect(brokenRow?.textContent).toContain("Copy error report");
        expect(host.textContent).toContain("Healthy question");
        expect(host.textContent).toContain("Healthy answer");
      });
    } finally {
      consoleError.mockRestore();
      await screen.unmount();
      host.remove();
    }
  });
});

describe("MessagesTimeline HTML renders", () => {
  const originalFetch = globalThis.fetch;
  let pages: Record<string, string> = {};
  beforeEach(() => {
    localStorage.clear();
    persistAppSettings();
    pages = {};
    (window as typeof window & { nativeApi?: NativeApi }).nativeApi = nativeApiMock;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const id = /\/attachments\/(html-[^/?]+)/.exec(String(input))?.[1];
      return id && pages[id] !== undefined
        ? Promise.resolve(new Response(pages[id], { headers: { "content-type": "text/html" } }))
        : originalFetch(input, init);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  const makeHtmlRenderEntry = (id: string, page: string, offsetSeconds: number): TimelineEntry => {
    pages[id] = page;
    const createdAt = new Date(
      Date.parse("2026-03-04T12:00:00.000Z") + offsetSeconds * 1000,
    ).toISOString();
    return {
      id,
      kind: "work",
      createdAt,
      entry: {
        id,
        createdAt,
        label: "Chart",
        tone: "tool",
        htmlRender: { attachmentId: id, title: id, height: 120 },
      },
    } as unknown as TimelineEntry;
  };
  const frameFor = (host: HTMLElement, id: string) =>
    host.querySelector<HTMLIFrameElement>(`iframe[title="${id}"]`);

  it("stops following the tail when the wheel turns up over a page while a reply streams", async () => {
    const initialEntries = [
      ...makeOverflowEntries(16),
      makeHtmlRenderEntry("html-follow", '<div style="height:300px">Chart</div>', 120),
      makeAssistantEntry("follow-tail", "Reply", 121),
    ];
    let api: TimelineHarnessApi | null = null;
    const isAtEndCalls: boolean[] = [];
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        initialHeight={800}
        initialIsWorking
        onIsAtEndChangeSpy={(value) => isAtEndCalls.push(value)}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );
    try {
      const node = await waitForScrollContainer(host);
      const distanceFromEnd = () => node.scrollHeight - node.clientHeight - node.scrollTop;
      await vi.waitFor(() => {
        expect(frameFor(host, "html-follow")?.getBoundingClientRect().height).toBe(316);
        expect(distanceFromEnd()).toBeLessThan(8);
      });
      await userEvent.wheel(page.getByTitle("html-follow", { exact: true }), {
        delta: { y: -200 },
      });
      await vi.waitFor(() => expect(distanceFromEnd()).toBeGreaterThan(150));
      api!.setEntries([
        ...initialEntries.slice(0, -1),
        makeAssistantEntry(
          "follow-tail",
          Array.from({ length: 12 }, (_, index) => "Streamed paragraph " + index).join("\n\n"),
          121,
        ),
      ]);
      await waitForTimelineLayout(() => node);
      await waitForTimelineLayout(() => node);
      expect(distanceFromEnd()).toBeGreaterThan(150);
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("stops following the tail when the wheel turns up over a paused page", async () => {
    const initialEntries = [
      ...makeOverflowEntries(16),
      makeHtmlRenderEntry(
        "html-paused",
        "<style>body{min-height:100vh;margin:0}</style><p>Grows with its frame</p>",
        120,
      ),
      makeAssistantEntry("paused-tail", "Reply", 121),
    ];
    let api: TimelineHarnessApi | null = null;
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={initialEntries}
        initialHeight={800}
        initialIsWorking
        onIsAtEndChangeSpy={() => {}}
        setApi={(nextApi) => {
          api = nextApi;
        }}
      />,
      { container: host },
    );
    try {
      const node = await waitForScrollContainer(host);
      const distanceFromEnd = () => node.scrollHeight - node.clientHeight - node.scrollTop;
      await expect.element(page.getByRole("button", { name: "Retry sizing" })).toBeVisible();
      // The notice grows the row after the thread settled, which LegendList does not follow.
      node.scrollTop = node.scrollHeight;
      await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(8));
      await userEvent.wheel(page.getByTitle("html-paused", { exact: true }), {
        delta: { y: -200 },
      });
      await vi.waitFor(() => expect(distanceFromEnd()).toBeGreaterThan(150));
      api!.setEntries([
        ...initialEntries.slice(0, -1),
        makeAssistantEntry(
          "paused-tail",
          Array.from({ length: 12 }, (_, index) => "Streamed paragraph " + index).join("\n\n"),
          121,
        ),
      ]);
      await waitForTimelineLayout(() => node);
      await waitForTimelineLayout(() => node);
      expect(distanceFromEnd()).toBeGreaterThan(150);
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("drops a pending disclosure pin when a page's wheel leaves the end", async () => {
    const commandId = "command-under-render";
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={[
          ...makeOverflowEntries(16),
          makeHtmlRenderEntry("html-disclosure", '<div style="height:200px">Chart</div>', 120),
          makeCommandEntry(commandId, {
            output: Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n"),
          }),
        ]}
        initialHeight={400}
        initialIsWorking
        onIsAtEndChangeSpy={() => {}}
      />,
      { container: host },
    );
    const toggle = () =>
      host.querySelector<HTMLButtonElement>(
        `[data-timeline-row-id="${commandId}"] button[aria-expanded]`,
      );
    try {
      const node = await waitForScrollContainer(host);
      const distanceFromEnd = () => node.scrollHeight - node.clientHeight - node.scrollTop;
      await vi.waitFor(() => {
        expect(toggle()).not.toBeNull();
        expect(distanceFromEnd()).toBeLessThan(8);
      });
      toggle()!.click();
      // What the frame does with a forwarded wheel, while the disclosure still pins the end.
      replayWheelOnTimeline({ x: 0, y: -300, mode: 0 }, node);
      await waitForTimelineLayout(() => node);
      await waitForTimelineLayout(() => node);
      await waitForTimelineLayout(() => node);
      expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
      expect(distanceFromEnd()).toBeGreaterThan(150);
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps the reader's place when a page above the viewport grows past 3000px", async () => {
    await page.viewport(1000, 800);
    const host = document.createElement("div");
    document.body.append(host);
    let currentRef: LegendListRef | null = null;
    const screen = await render(
      <TimelineHarness
        initialEntries={[
          makeUserEntry("anchor-user", "Show the chart", 0),
          makeHtmlRenderEntry(
            "html-grows",
            "<div id=g style=\"height:200px\">Chart</div><script>addEventListener('message',e=>{if(e.data==='grow-test-page')document.getElementById('g').style.height='3200px'})</script>",
            1,
          ),
          // More than the growth below the viewport: LegendList applies its anchor
          // adjustment before the list grows, so the browser clamps it to the old end.
          ...makeOverflowEntries(48),
        ]}
        initialHeight={500}
        onIsAtEndChangeSpy={() => {}}
        onListRefChange={(ref) => {
          currentRef = ref;
        }}
      />,
      { container: host },
    );
    try {
      const node = await waitForScrollContainer(host);
      await scrollTimelineToOffset(currentRef, node, 0);
      await vi.waitFor(() =>
        expect(frameFor(host, "html-grows")?.getBoundingClientRect().height).toBe(216),
      );
      const frame = frameFor(host, "html-grows")!;
      const frameBottom =
        frame.getBoundingClientRect().bottom - node.getBoundingClientRect().top + node.scrollTop;
      await scrollTimelineToOffset(currentRef, node, frameBottom + 40);
      await waitForTimelineLayout(() => node);
      const anchor = host.querySelector<HTMLElement>('[data-message-id="overflow-user-2"]')!;
      expect(anchor).not.toBeNull();
      const before = anchor.getBoundingClientRect().top;
      const anchorTop = () =>
        host
          .querySelector<HTMLElement>('[data-message-id="overflow-user-2"]')!
          .getBoundingClientRect().top;
      // Grow only after capturing the anchor. Scrolling may recycle and reload
      // the frame, so retry the idempotent request until its listener is ready.
      // Frame height and the virtual list's scroll correction settle separately.
      await vi.waitFor(
        () => {
          frameFor(host, "html-grows")?.contentWindow?.postMessage("grow-test-page", "*");
          expect(frameFor(host, "html-grows")?.getBoundingClientRect().height).toBeGreaterThan(
            3000,
          );
          expect(Math.abs(anchorTop() - before)).toBeLessThan(4);
          expect(node.scrollTop).toBeGreaterThan(3000);
        },
        { timeout: 5000 },
      );
    } finally {
      await screen.unmount();
      host.remove();
    }
  });
});

describe("MessagesTimeline tail-follow motion", () => {
  beforeEach(() => {
    localStorage.clear();
    persistAppSettings();
    reducedMotionStore.set(false);
  });

  const activeRecorders = new Set<{ stop: () => void }>();
  afterEach(() => {
    for (const recorder of activeRecorders) recorder.stop();
    activeRecorders.clear();
    reducedMotionStore.set(false);
  });

  const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const frames = async (count: number) => {
    for (let index = 0; index < count; index += 1) await nextFrame();
  };
  const distanceFromEnd = (node: HTMLElement) =>
    node.scrollHeight - node.clientHeight - node.scrollTop;
  /**
   * Waits up to `maxFrames` animation frames for the end; frame counts stay
   * meaningful on a loaded runner where wall-clock deadlines do not.
   */
  async function reachEndWithin(node: HTMLElement, maxFrames: number, message?: string) {
    for (let frame = 0; frame <= maxFrames; frame += 1) {
      if (distanceFromEnd(node) < 8) return frame;
      await nextFrame();
    }
    throw new Error(
      `${message ?? "end not reached"}: ${Math.round(distanceFromEnd(node))}px short after ${maxFrames} frames`,
    );
  }

  function streamingEntry(id: string, text: string, offset: number, streaming: boolean) {
    const entry = makeAssistantEntry(id, text, offset);
    if (entry.kind !== "message") throw new Error("Expected a message entry");
    return { ...entry, message: { ...entry.message, streaming } } as TimelineEntry;
  }

  async function mountTimeline(options: { entries: TimelineEntry[]; height: number }) {
    let api: TimelineHarnessApi | null = null;
    let listRef: LegendListRef | null = null;
    const host = document.createElement("div");
    host.style.width = "900px";
    document.body.append(host);
    const screen = await render(
      <TimelineHarness
        initialEntries={options.entries}
        initialHeight={options.height}
        onIsAtEndChangeSpy={() => {}}
        onListRefChange={(ref) => {
          listRef = ref;
        }}
        setApi={(next) => {
          api = next;
        }}
      />,
      { container: host },
    );
    const node = await waitForScrollContainer(host);
    await vi.waitFor(() => expect(distanceFromEnd(node)).toBeLessThan(8));
    return {
      host,
      node,
      api: () => api!,
      listRef: () => listRef,
      unmount: async () => {
        await screen.unmount();
        host.remove();
      },
    };
  }

  /** Records the scroll position on every animation frame until stopped. */
  function recordScroll(node: HTMLElement, onFrame?: () => void) {
    const tops: number[] = [];
    let running = true;
    const sample = () => {
      if (!running) return;
      tops.push(node.scrollTop);
      onFrame?.();
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    const stop = () => {
      running = false;
      activeRecorders.delete(handle);
    };
    const handle = { stop };
    activeRecorders.add(handle);
    return {
      tops,
      stop,
      motionFrames: (from = 0) => {
        let moving = 0;
        for (let index = Math.max(1, from); index < tops.length; index += 1) {
          if (Math.abs(tops[index]! - tops[index - 1]!) > 0.5) moving += 1;
        }
        return moving;
      },
      largestStep: () => {
        let largest = 0;
        for (let index = 1; index < tops.length; index += 1) {
          largest = Math.max(largest, Math.abs(tops[index]! - tops[index - 1]!));
        }
        return largest;
      },
    };
  }

  it("glides through a live turn with no blank band", async () => {
    const base = makeOverflowEntries(16);
    const mounted = await mountTimeline({ entries: base, height: 700 });
    const { host, node } = mounted;
    const api = mounted.api();
    try {
      api.setDockHeight(120);
      api.setTimelineState({ isWorking: true });
      await waitForTimelineLayout(() => node);
      await vi.waitFor(() => expect(distanceFromEnd(node)).toBeLessThan(8));
      const spacerHeight = () =>
        host
          .querySelector<HTMLElement>('[data-slot="timeline-dock-spacer"]')!
          .getBoundingClientRect().height;

      let newestId = "";
      const faintTailFrames: number[] = [];
      const blankBands: number[] = [];
      const recorder = recordScroll(node, () => {
        const viewport = node.getBoundingClientRect();
        const contentBottom = viewport.bottom - spacerHeight() - 2;
        const tail = newestId
          ? node.querySelector<HTMLElement>(`[data-timeline-row-id="${newestId}"]`)
          : null;
        if (tail) {
          const rect = tail.getBoundingClientRect();
          const inView = rect.bottom > viewport.top && rect.top < contentBottom;
          if (inView && Number(getComputedStyle(tail).opacity) < 0.5) {
            faintTailFrames.push(recorder.tops.length);
          }
        }
        // Space inside the viewport that no visible row covers.
        const rows = [...node.querySelectorAll<HTMLElement>("[data-timeline-row-id]")]
          .filter((row) => Number(getComputedStyle(row).opacity) >= 0.5)
          .map((row) => row.getBoundingClientRect())
          .filter((rect) => rect.height > 0 && rect.bottom > viewport.top)
          .toSorted((left, right) => left.top - right.top);
        let covered = viewport.top;
        let band = 0;
        for (const rect of rows) {
          if (rect.top > covered)
            band = Math.max(band, Math.min(rect.top, contentBottom) - covered);
          covered = Math.max(covered, rect.bottom);
          if (covered >= contentBottom) break;
        }
        if (distanceFromEnd(node) < 40) band = Math.max(band, contentBottom - covered);
        blankBands.push(band);
      });

      newestId = "follow-send";
      let entries = [...base, makeUserEntry(newestId, "Please do the thing ".repeat(6), 100)];
      api.followNewTurn(entries);
      await sleep(300);

      newestId = "follow-stream";
      let text = "First paragraph of the reply. ".repeat(6);
      api.setEntries([...entries, streamingEntry(newestId, text, 101, true)]);
      for (let chunk = 0; chunk < 30; chunk += 1) {
        await sleep(50);
        text += `\n\nParagraph ${chunk}: ` + "streamed words keep arriving here ".repeat(4);
        api.setEntries([...entries, streamingEntry(newestId, text, 101, true)]);
      }
      entries = [...entries, streamingEntry(newestId, text, 101, false)];
      api.setEntries(entries);
      await sleep(300);

      const appendStarts: number[] = [];
      for (let index = 0; index < 5; index += 1) {
        newestId = `follow-append-${index}`;
        entries = [
          ...entries,
          makeAssistantEntry(
            newestId,
            `Progress update ${index}. `.repeat(12 + index * 8),
            110 + index,
          ),
        ];
        appendStarts.push(recorder.tops.length);
        api.setEntries(entries);
        await sleep(400);
      }
      // τ is 80ms: a glide settles in well under 30 frames at 60fps.
      await reachEndWithin(node, 30, "the glide settles after growth stops");
      recorder.stop();

      expect(faintTailFrames, "the newest row is never transparent while in view").toEqual([]);
      for (let index = 0; index < blankBands.length - 1; index += 1) {
        expect(
          blankBands[index]! > 24 && blankBands[index + 1]! > 24,
          `blank band of ${Math.round(blankBands[index]!)}px lasted more than one frame`,
        ).toBe(false);
      }
      for (const [index, start] of appendStarts.entries()) {
        const end = appendStarts[index + 1] ?? recorder.tops.length;
        const tops = recorder.tops.slice(start, end);
        let moving = 0;
        for (let frame = 1; frame < tops.length; frame += 1) {
          if (Math.abs(tops[frame]! - tops[frame - 1]!) > 0.5) moving += 1;
        }
        // Before the glide every append was a single jump.
        expect(moving, `append ${index} glides over several frames`).toBeGreaterThanOrEqual(2);
      }
      expect(recorder.largestStep()).toBeLessThan(node.clientHeight * 0.5);
    } finally {
      await mounted.unmount();
    }
  }, 30_000);

  it.each(["reduced motion", "instant setting"] as const)(
    "jumps to new content at once with %s",
    async (mode) => {
      if (mode === "reduced motion") reducedMotionStore.set(true);
      else persistAppSettings({ timelineFollowMotion: "instant" });
      const base = makeOverflowEntries(16);
      const mounted = await mountTimeline({ entries: base, height: 400 });
      const { node } = mounted;
      const api = mounted.api();
      try {
        // A new row.
        const appended = recordScroll(node);
        let entries = [...base, makeAssistantEntry("instant-tail", "Reply\n\n".repeat(20), 120)];
        api.setEntries(entries);
        await vi.waitFor(() => {
          expect(node.querySelector('[data-message-id="instant-tail"]')).not.toBeNull();
          expect(distanceFromEnd(node)).toBeLessThan(8);
        });
        await frames(6);
        appended.stop();
        expect(distanceFromEnd(node)).toBeLessThan(8);
        expect(appended.motionFrames(), "a new row").toBeLessThanOrEqual(2);

        // Streamed growth of the last row.
        let text = "Streaming reply. ".repeat(10);
        entries = [...entries, streamingEntry("instant-stream", text, 121, true)];
        api.setEntries(entries);
        await reachEndWithin(node, 30);
        const streamed = recordScroll(node);
        for (let chunk = 0; chunk < 6; chunk += 1) {
          text += "\n\nMore streamed words arrive here. ".repeat(3);
          api.setEntries([
            ...entries.slice(0, -1),
            streamingEntry("instant-stream", text, 121, true),
          ]);
          await frames(3);
          expect(distanceFromEnd(node), `chunk ${chunk} is followed at once`).toBeLessThan(8);
        }
        streamed.stop();
        entries = [...entries.slice(0, -1), streamingEntry("instant-stream", text, 121, false)];
        api.setEntries(entries);

        // A send near the end.
        await reachEndWithin(node, 30);
        const sent = recordScroll(node);
        entries = [...entries, makeUserEntry("instant-send", "Instant send ".repeat(30), 130)];
        api.followNewTurn(entries);
        await vi.waitFor(() => {
          expect(node.querySelector('[data-message-id="instant-send"]')).not.toBeNull();
          expect(distanceFromEnd(node)).toBeLessThan(8);
        });
        await frames(6);
        sent.stop();
        expect(sent.motionFrames(), "a send").toBeLessThanOrEqual(2);

        // Jump to latest from far up goes straight to the end.
        await scrollTimelineToOffset(mounted.listRef(), node, 0);
        const distances: number[] = [];
        const jumped = recordScroll(node, () => distances.push(distanceFromEnd(node)));
        api.jumpToLatest();
        await vi.waitFor(() => expect(distanceFromEnd(node)).toBeLessThan(8), { timeout: 3_000 });
        jumped.stop();
        expect(
          distances.some(
            (distance) => distance > node.clientHeight * 0.3 && distance < node.clientHeight * 0.7,
          ),
          "no stop half a screen short of the end",
        ).toBe(false);
      } finally {
        await mounted.unmount();
      }
    },
  );

  it("keeps following when the position moves up without reader input", async () => {
    const base = makeOverflowEntries(16);
    const mounted = await mountTimeline({ entries: base, height: 240 });
    const { node } = mounted;
    try {
      mounted
        .api()
        .setEntries([...base, makeAssistantEntry("layout-tail", "Long reply\n\n".repeat(30), 120)]);
      await vi.waitFor(
        () => {
          expect(node.querySelector('[data-message-id="layout-tail"]')).not.toBeNull();
          expect(distanceFromEnd(node)).toBeGreaterThan(8);
        },
        { interval: 4 },
      );
      // A layout or anchoring correction, not a wheel/touch/key: following
      // must not read it as the reader scrolling away.
      node.scrollTop -= 30;
      node.dispatchEvent(new Event("scroll"));
      await reachEndWithin(node, 60, "the glide resumes after a programmatic upward move");
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps the end in view at once when the composer dock grows", async () => {
    const base = makeOverflowEntries(16);
    const mounted = await mountTimeline({ entries: base, height: 400 });
    const { node } = mounted;
    try {
      await reachEndWithin(node, 30);
      mounted.api().setDockHeight(160);
      // Layout growth is pinned instantly; a glide would show the tail
      // sliding under the composer.
      await reachEndWithin(node, 3, "the dock growth is pinned");
    } finally {
      await mounted.unmount();
    }
  });

  it("stops a running glide at once when the wheel turns up, and never pulls back", async () => {
    const base = makeOverflowEntries(16);
    const mounted = await mountTimeline({ entries: base, height: 240 });
    const { node } = mounted;
    try {
      mounted
        .api()
        .setEntries([...base, makeAssistantEntry("glide-tail", "Long reply\n\n".repeat(30), 120)]);
      await vi.waitFor(
        () => {
          expect(node.querySelector('[data-message-id="glide-tail"]')).not.toBeNull();
          expect(distanceFromEnd(node)).toBeGreaterThan(8);
        },
        { interval: 4 },
      );
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      node.scrollTop -= 150;
      node.dispatchEvent(new Event("scroll"));
      const stoppedAt = node.scrollTop;
      await frames(12);
      expect(node.scrollTop).toBeLessThanOrEqual(stoppedAt + 1);
      expect(distanceFromEnd(node)).toBeGreaterThan(40);
    } finally {
      await mounted.unmount();
    }
  });

  it("glides a send near the end and lands a send from far up exactly at the end", async () => {
    const base = makeOverflowEntries(30);
    const mounted = await mountTimeline({ entries: base, height: 300 });
    const { node } = mounted;
    const api = mounted.api();
    try {
      const recorder = recordScroll(node);
      const nearSend = [...base, makeUserEntry("send-near", "Near send ".repeat(30), 100)];
      api.followNewTurn(nearSend);
      await vi.waitFor(() => {
        expect(node.querySelector('[data-message-id="send-near"]')).not.toBeNull();
        expect(distanceFromEnd(node)).toBeLessThan(8);
      });
      await frames(4);
      recorder.stop();
      expect(recorder.motionFrames()).toBeGreaterThanOrEqual(2);

      await scrollTimelineToOffset(mounted.listRef(), node, 0);
      api.followNewTurn([...nearSend, makeUserEntry("send-far", "Far send", 101)]);
      await vi.waitFor(
        () => {
          const row = node.querySelector<HTMLElement>('[data-message-id="send-far"]');
          expect(row).not.toBeNull();
          expect(isElementVisibleWithinContainer(row!, node)).toBe(true);
          expect(distanceFromEnd(node)).toBeLessThan(8);
        },
        { timeout: 3_000 },
      );
    } finally {
      await mounted.unmount();
    }
  });

  it("jumps to latest from far up via half a screen short of the end, then glides", async () => {
    const base = makeOverflowEntries(40);
    const mounted = await mountTimeline({ entries: base, height: 300 });
    const { node } = mounted;
    try {
      await scrollTimelineToOffset(mounted.listRef(), node, 0);
      const distances: number[] = [];
      const recorder = recordScroll(node, () => distances.push(distanceFromEnd(node)));
      mounted.api().jumpToLatest();
      await vi.waitFor(() => expect(distanceFromEnd(node)).toBeLessThan(8), { timeout: 3_000 });
      await frames(2);
      recorder.stop();
      const halfway = distances.findIndex(
        (distance) => distance > node.clientHeight * 0.3 && distance < node.clientHeight * 0.7,
      );
      expect(halfway, "lands about half a screen short of the end first").toBeGreaterThanOrEqual(0);
      expect(recorder.motionFrames(halfway)).toBeGreaterThanOrEqual(2);

      // Let the glide finish its last sub-pixel frames before scrolling away.
      await vi.waitFor(() => expect(distanceFromEnd(node)).toBeLessThanOrEqual(0.5));
      await frames(2);
      await scrollTimelineToOffset(
        mounted.listRef(),
        node,
        node.scrollHeight - node.clientHeight - 100,
      );
      const near = recordScroll(node);
      mounted.api().jumpToLatest();
      await vi.waitFor(() => expect(distanceFromEnd(node)).toBeLessThan(8), { timeout: 3_000 });
      near.stop();
      expect(near.motionFrames()).toBeGreaterThanOrEqual(2);
    } finally {
      await mounted.unmount();
    }
  });

  /**
   * Grows a rendered row by `px` without changing its data, the way a re-render
   * from an unrelated store update re-measures a row, and returns an undo.
   */
  function growRow(node: HTMLElement, rowId: string, px: number) {
    const row = node.querySelector<HTMLElement>(`[data-timeline-row-id="${rowId}"]`);
    if (!row) throw new Error(`row ${rowId} is not rendered`);
    const filler = document.createElement("div");
    filler.style.height = `${px}px`;
    row.append(filler);
    return () => filler.remove();
  }

  /** Records distance from the end per frame, with frame marks for later slicing. */
  function recordEndDistance(node: HTMLElement) {
    const distances: number[] = [];
    const recorder = recordScroll(node, () => distances.push(distanceFromEnd(node)));
    return {
      ...recorder,
      distances,
      mark: () => distances.length,
    };
  }

  /** From `settleFrames` after each mark until the next one, the end must hold. */
  function expectEndHeldAfter(distances: number[], marks: number[], settleFrames = 2) {
    for (const [index, mark] of marks.entries()) {
      const next = marks[index + 1] ?? distances.length;
      for (let frame = mark + settleFrames; frame < next; frame += 1) {
        expect(
          distances[frame]!,
          `change ${index}: ${Math.round(distances[frame]!)}px short of the end at frame ${frame - mark}`,
        ).toBeLessThanOrEqual(1);
      }
    }
  }

  it("pins a settled row re-measuring on an idle thread instead of gliding", async () => {
    const base = makeOverflowEntries(16);
    const mounted = await mountTimeline({ entries: base, height: 400 });
    const { node } = mounted;
    try {
      await reachEndWithin(node, 30);
      // LegendList keeps its initial end target for 2s after mount and snaps to
      // it on layout changes; the reader has been on the thread longer than that.
      await sleep(2_100);
      await frames(4);
      const recorder = recordEndDistance(node);
      const marks: number[] = [];
      for (let cycle = 0; cycle < 2; cycle += 1) {
        marks.push(recorder.mark());
        const undo = growRow(node, "overflow-assistant-15", 40);
        await frames(10);
        marks.push(recorder.mark());
        undo();
        await frames(10);
      }
      recorder.stop();
      expectEndHeldAfter(recorder.distances, marks);
      // A snap per change (a second when LegendList's size sync lands a frame
      // later); a glide moves on many frames.
      expect(recorder.motionFrames()).toBeLessThanOrEqual(marks.length * 2);
    } finally {
      await mounted.unmount();
    }
  });

  it("pins a settled row above the live turn while working, and glides the live turn", async () => {
    const base = makeOverflowEntries(16);
    const mounted = await mountTimeline({ entries: base, height: 400 });
    const { node } = mounted;
    const api = mounted.api();
    try {
      const entries = [
        ...base,
        makeUserEntry("live-user", "Do it", 100),
        makeAssistantEntry("live-reply", "Working on it.", 101),
      ];
      api.setTimelineState({ entries, isWorking: true });
      await vi.waitFor(() =>
        expect(node.querySelector('[data-message-id="live-reply"]')).not.toBeNull(),
      );
      // Let the new rows' glide finish and their fresh window lapse; a glide
      // still running would rightly absorb the change below.
      await vi.waitFor(() => expect(distanceFromEnd(node)).toBeLessThanOrEqual(0.5));
      await sleep(1_100);
      await frames(4);

      const settled = recordEndDistance(node);
      const marks = [settled.mark()];
      const undo = growRow(node, "overflow-assistant-15", 40);
      await frames(10);
      marks.push(settled.mark());
      undo();
      await frames(10);
      settled.stop();
      expectEndHeldAfter(settled.distances, marks);
      expect(settled.motionFrames()).toBeLessThanOrEqual(marks.length * 2);

      await reachEndWithin(node, 30);
      const live = recordScroll(node);
      growRow(node, "live-reply", 160);
      await reachEndWithin(node, 60, "the live turn's growth is followed");
      await frames(4);
      live.stop();
      expect(live.motionFrames(), "live growth glides over several frames").toBeGreaterThan(2);
      expect(live.largestStep()).toBeLessThan(160);
    } finally {
      await mounted.unmount();
    }
  });

  /** A working thread whose newest reply streams under the working row and a real dock. */
  async function mountStreamingTurn() {
    const base = makeOverflowEntries(16);
    const mounted = await mountTimeline({ entries: base, height: 400 });
    const { node } = mounted;
    const api = mounted.api();
    api.setDockHeight(120);
    const head = [...base, makeUserEntry("stream-user", "Go", 100)];
    let text = "First line of the reply.";
    const stream = () => api.setEntries([...head, streamingEntry("stream-reply", text, 101, true)]);
    api.setTimelineState({
      entries: [...head, streamingEntry("stream-reply", text, 101, true)],
      isWorking: true,
    });
    await vi.waitFor(() =>
      expect(node.querySelector('[data-message-id="stream-reply"]')).not.toBeNull(),
    );
    await vi.waitFor(() => expect(distanceFromEnd(node)).toBeLessThanOrEqual(0.5));
    // Past LegendList's post-mount end snap and every row's fresh window.
    await sleep(2_100);
    return {
      mounted,
      node,
      appendLine: (line: string) => {
        text += `\n\n${line}`;
        stream();
      },
    };
  }

  it("glides small streamed deltas under the working row instead of snapping", async () => {
    const { mounted, node, appendLine } = await mountStreamingTurn();
    try {
      const gliding: number[] = [];
      for (let chunk = 0; chunk < 6; chunk += 1) {
        await vi.waitFor(() => expect(distanceFromEnd(node)).toBeLessThanOrEqual(0.5));
        await frames(2);
        const recorder = recordScroll(node);
        appendLine(`Streamed line ${chunk}.`);
        await frames(20);
        recorder.stop();
        if (recorder.motionFrames() >= 2) gliding.push(chunk);
      }
      await reachEndWithin(node, 30);
      // A snap moves on one frame; allow one chunk to merge with a layout pass.
      expect(gliding.length, `chunks that glided: ${gliding.join(", ")}`).toBeGreaterThanOrEqual(5);
    } finally {
      await mounted.unmount();
    }
  });

  it("glides a measurement batch that grows a settled row and a live row together", async () => {
    const { mounted, node } = await mountStreamingTurn();
    try {
      const recorder = recordScroll(node);
      growRow(node, "overflow-assistant-15", 40);
      growRow(node, "stream-reply", 120);
      await reachEndWithin(node, 60, "the batch is followed");
      await frames(4);
      recorder.stop();
      expect(recorder.motionFrames(), "the live row's growth glides").toBeGreaterThan(2);
    } finally {
      await mounted.unmount();
    }
  });

  it("switches onto a streaming thread without stepping up while it is placed", async () => {
    const { mounted, node: before, appendLine } = await mountStreamingTurn();
    const { host } = mounted;
    try {
      const container = () =>
        host.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]');
      const tops: number[] = [];
      let running = true;
      const sample = () => {
        if (!running) return;
        const node = container();
        if (node && node !== before && distanceFromEnd(node) <= 1) tops.push(node.scrollTop);
        else if (tops.length > 0 && node) tops.push(node.scrollTop);
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      try {
        mounted.api().setThreadId(ThreadId.makeUnsafe("streaming-thread-b"));
        // The new thread keeps streaming while it is placed.
        for (let chunk = 0; chunk < 10; chunk += 1) {
          await frames(6);
          appendLine(`Line streamed during placement ${chunk}.`);
        }
      } finally {
        running = false;
      }
      expect(tops.length, "the remounted list lands at the end").toBeGreaterThan(0);
      for (let index = 1; index < tops.length; index += 1) {
        expect(tops[index]!, `frame ${index} after landing stepped up`).toBeGreaterThanOrEqual(
          tops[index - 1]! - 1,
        );
      }
    } finally {
      await mounted.unmount();
    }
  });

  it("lands a thread switch at the end without oscillating", async () => {
    const base = makeOverflowEntries(30);
    const mounted = await mountTimeline({ entries: base, height: 400 });
    const { host } = mounted;
    try {
      const container = () =>
        host.querySelector<HTMLElement>('[data-slot="messages-scroll-container"]');
      const before = container();
      const samples: Array<{ node: HTMLElement | null; top: number; distance: number }> = [];
      let running = true;
      const sample = () => {
        if (!running) return;
        const node = container();
        samples.push({
          node,
          top: node?.scrollTop ?? 0,
          distance: node ? distanceFromEnd(node) : Number.POSITIVE_INFINITY,
        });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      try {
        mounted.api().setThreadId(ThreadId.makeUnsafe("switch-thread-b"));
        await vi.waitFor(() => {
          const node = container();
          expect(node).not.toBeNull();
          expect(node).not.toBe(before);
        });
        await frames(60);
      } finally {
        running = false;
      }
      const after = samples.filter((entry) => entry.node && entry.node !== before);
      const landed = after.findIndex((entry) => entry.distance <= 1);
      expect(landed, "the remounted list reaches the end").toBeGreaterThanOrEqual(0);
      for (let index = landed + 1; index < after.length; index += 1) {
        expect(
          after[index]!.top,
          `frame ${index - landed} after landing moved up from the end`,
        ).toBeGreaterThanOrEqual(after[index - 1]!.top - 1);
        expect(after[index]!.distance).toBeLessThanOrEqual(1);
      }
    } finally {
      await mounted.unmount();
    }
  });
});
