import "../../index.css";

import { CommandId, MessageId, ThreadId, type NextTurnQueueSnapshot } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { ComposerTray } from "./composer/ComposerTray";
import { NextTurnQueuePanel, NextTurnQueueSync } from "./NextTurnQueuePanel";
import { ThreadQueueCountBadge } from "../thread/ThreadQueueCountBadge";
import { toastManager } from "../ui/toast";
import { useNextTurnQueueStore } from "../../nextTurnQueueStore";

const nativeApiMock = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("~/nativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../nativeApi")>()),
  readNativeApi: () => nativeApiMock.current,
}));

let active: Awaited<ReturnType<typeof render>> | undefined;

afterEach(async () => {
  await active?.unmount();
  active = undefined;
  nativeApiMock.current = null;
  useNextTurnQueueStore.setState({ byThreadId: {}, summary: { threads: [] } });
  vi.restoreAllMocks();
});

describe("NextTurnQueuePanel", () => {
  it("shows each hold and copies its saved diagnostic history", async () => {
    const threadId = ThreadId.makeUnsafe("held-queue-history");
    const since = "2026-01-01T00:00:00.000Z";
    const snapshot: NextTurnQueueSnapshot = {
      threadId,
      revision: 3,
      paused: true,
      items: [],
      wait: null,
      maxItems: 20,
      quarantinedCount: 0,
      holds: [
        {
          kind: "workspace",
          reasonCode: "worktree_missing",
          detail: "Worktree is missing.",
          since,
          actor: "F5",
          actions: ["workspace"],
        },
        {
          kind: "user",
          reasonCode: "manual_pause",
          detail: null,
          since,
          actor: "user",
          actions: ["resume"],
        },
      ],
    };
    const result = {
      snapshot,
      holds: snapshot.holds,
      events: [
        {
          id: 1,
          kind: "user",
          action: "placed",
          reasonCode: "manual_pause",
          detail: null,
          actor: "user",
          at: since,
        },
      ],
      gateInputs: { worktreeExists: false },
    };
    const diagnostics = vi.fn(async () => result);
    nativeApiMock.current = { nextTurnQueue: { diagnostics } };
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    useNextTurnQueueStore.getState().applySnapshot(snapshot);
    active = await render(<NextTurnQueuePanel threadId={threadId} />);
    await expect.element(page.getByText("Worktree is missing.", { exact: true })).toBeVisible();
    await page.getByText("Why is this paused?").click();
    await expect.element(page.getByText(/Paused by you at/)).toBeVisible();
    await page.getByRole("button", { name: "Copy diagnostics" }).click();
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith(JSON.stringify(result, null, 2)));
  });
  it.each([false, true])("labels an empty paused queue (compact=%s)", async (compact) => {
    const threadId = ThreadId.makeUnsafe("empty-paused");
    useNextTurnQueueStore.getState().applySnapshot({
      threadId,
      revision: 1,
      paused: true,
      holds: [
        {
          kind: "user",
          reasonCode: "manual_pause",
          detail: null,
          actor: "test",
          since: "2026-01-01T00:00:00.000Z",
          actions: ["resume"],
        },
      ],
      wait: null,
      maxItems: 20,
      quarantinedCount: 0,
      items: [],
    });
    active = await render(<ThreadQueueCountBadge threadId={threadId} compact={compact} />);
    await expect.element(page.getByLabelText("Queue paused")).toHaveTextContent("Queue paused");
  });
  it.each([
    { kind: "working", activity: "switching", cancellable: true },
    {
      kind: "attention",
      reason: "branch_in_use",
      message: "topic is checked out in the project folder.",
      actions: ["attach", "newWorktree"],
    },
    { kind: "ready", location: "worktree", path: "/managed/topic", branch: "topic" },
  ] as const)("says nothing about the workspace with an empty queue: $kind", async (workspace) => {
    const threadId = ThreadId.makeUnsafe("switch-queue");
    useNextTurnQueueStore.getState().applySnapshot({
      threadId,
      revision: 2,
      paused: false,
      holds: [],
      wait:
        workspace.kind === "ready"
          ? null
          : { reasonCode: "workspace_switch", detail: null, retryAt: null },
      maxItems: 20,
      quarantinedCount: 0,
      items: [],
      workspace,
    });
    active = await render(<NextTurnQueuePanel threadId={threadId} />);
    // The workspace status card owns this; an empty queue has nothing of its own to show.
    expect(document.getElementById("next-turn-queue-panel")).toBeNull();
    expect(document.body.textContent?.trim()).toBe("");
  });

  it("shows a queued turn from the durable snapshot", async () => {
    const threadId = ThreadId.makeUnsafe("queue-thread");
    const itemId = CommandId.makeUnsafe("queue-item");
    useNextTurnQueueStore.getState().applySnapshot({
      threadId,
      revision: 1,
      paused: false,
      holds: [],
      wait: null,
      maxItems: 20,
      quarantinedCount: 0,
      items: [
        {
          itemId,
          threadId,
          submissionId: CommandId.makeUnsafe("submission"),
          position: 0,
          status: "queued",
          command: {
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe("command"),
            threadId,
            message: {
              messageId: MessageId.makeUnsafe("message"),
              role: "user",
              text: "Run the queued follow-up",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt: "2026-08-07T12:00:00.000Z",
          },
          attemptCount: 0,
          notBefore: null,
          dispatchStartedAt: null,
          lastErrorCode: null,
          lastErrorDetail: null,
          createdAt: "2026-08-07T12:00:00.000Z",
          updatedAt: "2026-08-07T12:00:00.000Z",
        },
      ],
    });
    active = await render(<NextTurnQueuePanel threadId={threadId} />);

    await expect.element(page.getByText("Run the queued follow-up")).toBeInTheDocument();
    await expect.element(page.getByText("Up next")).toBeInTheDocument();
    await expect.element(page.getByText("Next turns (1)")).toBeInTheDocument();
    const collapse = page.getByRole("button", { name: "Collapse queue" });
    expect(collapse.element().querySelector(".lucide-chevron-down")).not.toBeNull();
    await collapse.click();
    const expand = page.getByRole("button", { name: "Expand queue" });
    expect(expand.element().querySelector(".lucide-chevron-up")).not.toBeNull();
    await expect.element(page.getByText("Run the queued follow-up")).not.toBeInTheDocument();
    await expand.click();
    await expect.element(page.getByText("Run the queued follow-up")).toBeInTheDocument();
  });

  it("folds the usage-limit auto-continue into the card and shows it again when unfolded", async () => {
    const threadId = ThreadId.makeUnsafe("queue-thread-usage-limit");
    useNextTurnQueueStore.getState().applySnapshot({
      threadId,
      revision: 1,
      paused: false,
      holds: [],
      wait: { reasonCode: "usage_limit_reset", detail: null, retryAt: null },
      maxItems: 20,
      quarantinedCount: 0,
      items: [
        {
          itemId: CommandId.makeUnsafe("usage-resume"),
          threadId,
          submissionId: CommandId.makeUnsafe("usage-submission"),
          position: 0,
          status: "queued",
          command: {
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe("usage-command"),
            threadId,
            message: {
              messageId: MessageId.makeUnsafe("usage-message"),
              role: "user",
              text: "continue",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            presentation: "continuation",
            createdAt: "2026-10-08T12:00:00.000Z",
          },
          attemptCount: 0,
          notBefore: "2099-10-08T12:01:00.000Z",
          scheduleReason: "usage_limit_reset",
          dispatchStartedAt: null,
          lastErrorCode: null,
          lastErrorDetail: null,
          createdAt: "2026-10-08T12:00:00.000Z",
          updatedAt: "2026-10-08T12:00:00.000Z",
        },
      ],
    });
    active = await render(
      <NextTurnQueuePanel
        threadId={threadId}
        foldedItemId={CommandId.makeUnsafe("usage-resume")}
      />,
    );
    await expect.element(page.getByLabelText("Queued turns")).not.toBeInTheDocument();

    await active.rerender(<NextTurnQueuePanel threadId={threadId} foldedItemId={null} />);
    await expect.element(page.getByText("Next turns (1)")).toBeInTheDocument();
    await expect.element(page.getByText(/^Continues after usage limit resets/)).toBeInTheDocument();
  });

  it("keeps a folded usage-limit continue in place on move to top and clear", async () => {
    const threadId = ThreadId.makeUnsafe("queue-thread-usage-limit-clear");
    const item = (id: string, text: string, scheduleReason?: "usage_limit_reset") => ({
      itemId: CommandId.makeUnsafe(id),
      threadId,
      submissionId: CommandId.makeUnsafe(`${id}-submission`),
      position: 0,
      status: "queued" as const,
      command: {
        type: "thread.turn.start" as const,
        commandId: CommandId.makeUnsafe(`${id}-command`),
        threadId,
        message: {
          messageId: MessageId.makeUnsafe(`${id}-message`),
          role: "user" as const,
          text,
          attachments: [],
        },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        createdAt: "2026-10-08T12:00:00.000Z",
      },
      attemptCount: 0,
      notBefore: scheduleReason ? "2099-10-08T12:01:00.000Z" : null,
      ...(scheduleReason ? { scheduleReason } : {}),
      dispatchStartedAt: null,
      lastErrorCode: null,
      lastErrorDetail: null,
      createdAt: "2026-10-08T12:00:00.000Z",
      updatedAt: "2026-10-08T12:00:00.000Z",
    });
    const snapshot = {
      threadId,
      revision: 3,
      paused: false,
      holds: [],
      wait: null,
      maxItems: 20,
      quarantinedCount: 0,
      items: [
        item("usage-resume", "continue", "usage_limit_reset"),
        item("follow-up", "Run the follow-up"),
        item("second", "Run the second turn"),
      ],
    };
    const clear = vi.fn().mockResolvedValue({ snapshot, removed: [] });
    const reorder = vi.fn().mockResolvedValue(snapshot);
    nativeApiMock.current = { nextTurnQueue: { clear, reorder } };
    useNextTurnQueueStore.getState().applySnapshot(snapshot);
    active = await render(
      <NextTurnQueuePanel
        threadId={threadId}
        foldedItemId={CommandId.makeUnsafe("usage-resume")}
      />,
    );

    await expect.element(page.getByText("Next turns (2)")).toBeInTheDocument();
    await page.getByRole("button", { name: "Move queued turn to top" }).nth(1).click();
    expect(reorder).toHaveBeenCalledWith({
      threadId,
      orderedItemIds: ["usage-resume", "second", "follow-up"],
      expectedRevision: 3,
    });

    await page.getByRole("button", { name: "Clear", exact: true }).click();
    expect(clear).toHaveBeenCalledWith({
      threadId,
      scope: "all",
      expectedRevision: 3,
      keepItemIds: ["usage-resume"],
    });
  });

  it("keeps the composer on screen with a full 20-item queue in the tray", async () => {
    const threadId = ThreadId.makeUnsafe("queue-thread-full");
    useNextTurnQueueStore.getState().applySnapshot({
      threadId,
      revision: 1,
      paused: false,
      holds: [],
      wait: null,
      maxItems: 20,
      quarantinedCount: 0,
      items: Array.from({ length: 20 }, (_, index) => ({
        itemId: CommandId.makeUnsafe(`queue-item-${index}`),
        threadId,
        submissionId: CommandId.makeUnsafe(`submission-${index}`),
        position: index,
        status: "queued" as const,
        command: {
          type: "thread.turn.start" as const,
          commandId: CommandId.makeUnsafe(`command-${index}`),
          threadId,
          message: {
            messageId: MessageId.makeUnsafe(`message-${index}`),
            role: "user" as const,
            text: `Queued follow-up number ${index + 1}`,
            attachments: [],
          },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          createdAt: "2026-08-07T12:00:00.000Z",
        },
        attemptCount: 0,
        notBefore: null,
        dispatchStartedAt: null,
        lastErrorCode: null,
        lastErrorDetail: null,
        createdAt: "2026-08-07T12:00:00.000Z",
        updatedAt: "2026-08-07T12:00:00.000Z",
      })),
    });
    active = await render(
      <div style={{ height: 700, display: "flex", flexDirection: "column" }}>
        <div style={{ flex: 1, minHeight: 0 }} />
        <ComposerTray>
          <NextTurnQueuePanel variant="tray" threadId={threadId} />
        </ComposerTray>
        <div data-testid="composer-stub" style={{ height: 140, flexShrink: 0 }} />
      </div>,
    );

    await expect.element(page.getByText("Next turns (20)")).toBeInTheDocument();
    const stub = document.querySelector<HTMLElement>('[data-testid="composer-stub"]')!;
    const container = stub.parentElement!;
    expect(stub.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      container.getBoundingClientRect().bottom + 1,
    );
    expect(
      document.querySelector<HTMLElement>('[data-slot="composer-tray"]')!.getBoundingClientRect()
        .height,
    ).toBeLessThan(700 - 140);
  });

  it("requires explicit recovery for an ambiguous provider delivery", async () => {
    const threadId = ThreadId.makeUnsafe("ambiguous-queue-thread");
    const itemId = CommandId.makeUnsafe("ambiguous-queue-item");
    const snapshot = {
      threadId,
      revision: 3,
      paused: true,
      holds: [
        {
          kind: "delivery" as const,
          reasonCode: "delivery_ambiguous" as const,
          detail: "The provider delivery outcome is unknown.",
          actor: "test",
          since: "2026-01-01T00:00:00.000Z",
          actions: [
            "recheck_delivery" as const,
            "retry_delivery" as const,
            "discard_delivery" as const,
          ],
        },
      ],
      wait: null,
      maxItems: 20,
      quarantinedCount: 0,
      unresolvedDelivery: {
        deliveryId: CommandId.makeUnsafe("ambiguous-command"),
        state: "ambiguous" as const,
      },
      items: [
        {
          itemId,
          threadId,
          submissionId: CommandId.makeUnsafe("ambiguous-submission"),
          position: 0,
          status: "failed" as const,
          command: {
            type: "thread.turn.start" as const,
            commandId: CommandId.makeUnsafe("ambiguous-command"),
            threadId,
            message: {
              messageId: MessageId.makeUnsafe("ambiguous-message"),
              role: "user" as const,
              text: "Possibly delivered",
              attachments: [],
            },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            createdAt: "2026-08-07T12:00:00.000Z",
          },
          attemptCount: 1,
          notBefore: null,
          dispatchStartedAt: "2026-08-07T12:00:01.000Z",
          lastErrorCode: "delivery_ambiguous",
          lastErrorDetail: "The provider delivery outcome is unknown.",
          createdAt: "2026-08-07T12:00:00.000Z",
          updatedAt: "2026-08-07T12:00:02.000Z",
        },
      ],
    };
    const recheckDelivery = vi.fn(async () => snapshot);
    nativeApiMock.current = { nextTurnQueue: { recheckDelivery } };
    useNextTurnQueueStore.getState().applySnapshot(snapshot);
    active = await render(<NextTurnQueuePanel threadId={threadId} />);

    await expect.element(page.getByRole("button", { name: "Resume queue" })).toBeEnabled();
    await expect.element(page.getByRole("button", { name: "Recheck" })).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Retry", exact: true }))
      .toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Discard" })).toBeInTheDocument();
    await page.getByRole("button", { name: "Recheck" }).click();
    expect(recheckDelivery).toHaveBeenCalledWith({ threadId });
    await expect
      .element(page.getByRole("button", { name: "Clear", exact: true }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Cancel queued turn" })).toBeDisabled();
    const regular = {
      ...snapshot.items[0]!,
      itemId: CommandId.makeUnsafe("regular"),
      status: "queued" as const,
      lastErrorCode: null,
    };
    const mixed = { ...snapshot, revision: 4, items: [...snapshot.items, regular] };
    useNextTurnQueueStore.getState().applySnapshot(mixed);
    const clear = vi
      .fn()
      .mockResolvedValue({ snapshot: { ...snapshot, revision: 5 }, removed: [regular] });
    const restore = vi.fn().mockRejectedValue(new Error("Undo was rejected"));
    const list = vi.fn().mockResolvedValue({ ...snapshot, revision: 6 });
    const toast = vi.spyOn(toastManager, "add");
    nativeApiMock.current = { nextTurnQueue: { clear, restore, list } };
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    expect(clear).toHaveBeenCalledWith({
      threadId,
      scope: "all",
      expectedRevision: 4,
      keepItemIds: [itemId],
    });
    await expect
      .element(page.getByRole("button", { name: "Clear", exact: true }))
      .not.toBeInTheDocument();
    const undo = toast.mock.calls.find(([options]) => options.title === "Queue cleared.")?.[0]
      .actionProps;
    expect(undo).toBeDefined();
    undo?.onClick?.({} as React.MouseEvent<HTMLButtonElement>);
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith({ type: "error", title: "Undo was rejected" }),
    );
    expect(list).toHaveBeenCalledWith({ threadId });
    useNextTurnQueueStore.getState().applySnapshot({ ...mixed, revision: 7 });
    clear.mockRejectedValueOnce(new Error("Clear was rejected"));
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith({ type: "error", title: "Clear was rejected" }),
    );
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("keeps resume available when a delivery pause has nothing left to recover", async () => {
    const threadId = ThreadId.makeUnsafe("stale-delivery-pause-thread");
    const snapshot = {
      threadId,
      revision: 5,
      paused: true,
      holds: [
        {
          kind: "delivery" as const,
          reasonCode: "delivery_ambiguous" as const,
          detail: "The provider delivery outcome is unknown.",
          actor: "test",
          since: "2026-01-01T00:00:00.000Z",
          actions: ["recheck_delivery" as const],
        },
      ],
      wait: null,
      maxItems: 20,
      quarantinedCount: 0,
      unresolvedDelivery: null,
      items: [],
    };
    const recheckDelivery = vi.fn(async () => ({
      ...snapshot,
      revision: 6,
      paused: false,
      holds: [],
      wait: null,
    }));
    nativeApiMock.current = { nextTurnQueue: { recheckDelivery } };
    useNextTurnQueueStore.getState().applySnapshot(snapshot);
    active = await render(<NextTurnQueuePanel threadId={threadId} />);

    await expect.element(page.getByRole("button", { name: "Resume queue" })).toBeEnabled();
    await expect.element(page.getByRole("button", { name: "Recheck" })).toBeInTheDocument();
    expect(page.getByRole("button", { name: "Retry", exact: true }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Discard" }).elements()).toHaveLength(0);
    await page.getByRole("button", { name: "Recheck" }).click();
    expect(recheckDelivery).toHaveBeenCalledWith({ threadId });
  });

  it("hides run now during an active turn and allows it when the queue is paused and idle", async () => {
    const threadId = ThreadId.makeUnsafe("run-now-queue-thread");
    const firstItemId = CommandId.makeUnsafe("run-now-first-item");
    const secondItemId = CommandId.makeUnsafe("run-now-second-item");
    const makeItem = (itemId: CommandId, position: number, text: string) => ({
      itemId,
      threadId,
      submissionId: CommandId.makeUnsafe(`submission-${position}`),
      position,
      status: "queued" as const,
      command: {
        type: "thread.turn.start" as const,
        commandId: CommandId.makeUnsafe(`command-${position}`),
        threadId,
        message: {
          messageId: MessageId.makeUnsafe(`message-${position}`),
          role: "user" as const,
          text,
          attachments: [],
        },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        createdAt: "2026-08-07T12:00:00.000Z",
      },
      attemptCount: 0,
      notBefore: null,
      dispatchStartedAt: null,
      lastErrorCode: null,
      lastErrorDetail: null,
      createdAt: "2026-08-07T12:00:00.000Z",
      updatedAt: "2026-08-07T12:00:00.000Z",
    });
    const snapshot = {
      threadId,
      revision: 4,
      paused: false,
      holds: [],
      wait: { reasonCode: "active_turn" as const, detail: null, retryAt: null },
      maxItems: 20,
      quarantinedCount: 0,
      items: [makeItem(firstItemId, 0, "First"), makeItem(secondItemId, 1, "Second")],
    };
    const promote = vi.fn(async () => idleSnapshot);
    const reorder = vi.fn(async () => snapshot);
    nativeApiMock.current = { nextTurnQueue: { promote, reorder } };
    useNextTurnQueueStore.getState().applySnapshot(snapshot);
    active = await render(<NextTurnQueuePanel threadId={threadId} />);

    const runNowButtons = page.getByRole("button", { name: "Run queued turn now" });
    const moveToTopButtons = page.getByRole("button", { name: "Move queued turn to top" });
    await expect.element(runNowButtons).not.toBeInTheDocument();
    expect(promote).not.toHaveBeenCalled();

    const idleSnapshot = {
      ...snapshot,
      revision: snapshot.revision + 1,
      paused: true,
      holds: [
        {
          kind: "user" as const,
          reasonCode: "manual_pause" as const,
          detail: null,
          actor: "user",
          since: "2026-01-01T00:00:00.000Z",
          actions: ["resume" as const],
        },
      ],
      wait: null,
    };
    useNextTurnQueueStore.getState().applySnapshot(idleSnapshot);

    await expect.element(runNowButtons.nth(0)).toBeEnabled();
    await expect.element(runNowButtons.nth(1)).toBeEnabled();
    await expect.element(moveToTopButtons.nth(0)).toBeDisabled();
    await expect.element(moveToTopButtons.nth(1)).toBeEnabled();

    await runNowButtons.nth(0).click();
    expect(promote).toHaveBeenCalledWith({
      itemId: firstItemId,
      interruptActive: false,
      expectedRevision: idleSnapshot.revision,
    });

    await moveToTopButtons.nth(1).click();
    expect(reorder).toHaveBeenCalledWith({
      threadId,
      orderedItemIds: [secondItemId, firstItemId],
      expectedRevision: idleSnapshot.revision,
    });
  });

  describe("state outside the panel", () => {
    const threadId = ThreadId.makeUnsafe("queue-thread-remount");
    const item = (id: string, text: string) => ({
      itemId: CommandId.makeUnsafe(id),
      threadId,
      submissionId: CommandId.makeUnsafe(`${id}-submission`),
      position: 0,
      status: "queued" as const,
      command: {
        type: "thread.turn.start" as const,
        commandId: CommandId.makeUnsafe(`${id}-command`),
        threadId,
        message: {
          messageId: MessageId.makeUnsafe(`${id}-message`),
          role: "user" as const,
          text,
          attachments: [],
        },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        createdAt: "2026-10-22T12:00:00.000Z",
      },
      attemptCount: 0,
      notBefore: null,
      dispatchStartedAt: null,
      lastErrorCode: null,
      lastErrorDetail: null,
      createdAt: "2026-10-22T12:00:00.000Z",
      updatedAt: "2026-10-22T12:00:00.000Z",
    });
    const snapshot = (revision: number, items: ReadonlyArray<ReturnType<typeof item>>) => ({
      threadId,
      revision,
      paused: false,
      holds: [],
      wait: null,
      maxItems: 20,
      quarantinedCount: 0,
      items: [...items],
    });

    it("keeps an unsaved edit when the panel remounts, as a closing chip popover does", async () => {
      useNextTurnQueueStore.getState().applySnapshot(snapshot(1, [item("one", "First draft")]));
      active = await render(<NextTurnQueuePanel threadId={threadId} />);

      await page.getByRole("button", { name: "Edit queued turn" }).click();
      await page.getByRole("textbox", { name: "Queued turn text" }).fill("Half-written edit");
      await active.unmount();
      // The server pausing the queue moves the panel inline in the compact layout.
      useNextTurnQueueStore.getState().applySnapshot({
        ...snapshot(2, [item("one", "First draft")]),
        paused: true,
        holds: [
          {
            kind: "turn" as const,
            reasonCode: "turn_interrupted" as const,
            detail: null,
            actor: "user",
            since: "2026-01-01T00:00:00.000Z",
            actions: ["resume" as const],
          },
        ],
        wait: null,
      });
      active = await render(<NextTurnQueuePanel variant="tray" threadId={threadId} />);

      await expect
        .element(page.getByRole("textbox", { name: "Queued turn text" }))
        .toHaveValue("Half-written edit");
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect.element(page.getByText("First draft")).toBeVisible();
    });

    it.each(["delivery_rejected", "delivery_ambiguous"] as const)(
      "hides a saved edit draft after admission fails with %s",
      async (lastErrorCode) => {
        const queued = item("one", "First draft");
        useNextTurnQueueStore.getState().applySnapshot(snapshot(1, [queued]));
        active = await render(<NextTurnQueuePanel threadId={threadId} />);
        await page.getByRole("button", { name: "Edit queued turn" }).click();
        await page.getByRole("textbox", { name: "Queued turn text" }).fill("Half-written edit");
        await active.unmount();

        useNextTurnQueueStore.getState().applySnapshot({
          ...snapshot(2, []),
          items: [{ ...queued, status: "failed", lastErrorCode }],
          paused: true,
          holds: [
            {
              kind: "delivery",
              reasonCode: lastErrorCode,
              detail: null,
              actor: "test",
              since: "2026-01-01T00:00:00.000Z",
              actions: ["retry_delivery", "recheck_delivery", "discard_delivery"],
            },
          ],
          unresolvedDelivery: {
            deliveryId: queued.command.commandId,
            state: lastErrorCode === "delivery_ambiguous" ? "ambiguous" : "rejected",
          },
        });
        active = await render(<NextTurnQueuePanel variant="tray" threadId={threadId} />);

        await expect
          .element(page.getByRole("textbox", { name: "Queued turn text" }))
          .not.toBeInTheDocument();
        await expect
          .element(page.getByRole("button", { name: "Edit queued turn" }))
          .not.toBeInTheDocument();
        await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
        await expect
          .element(page.getByRole("button", { name: "Cancel queued turn" }))
          .toBeDisabled();
        await expect.element(page.getByRole("button", { name: "Recheck" })).toBeVisible();
      },
    );

    it("drops an unconfirmed reorder when the panel unmounts", async () => {
      const reorder = vi.fn(() => new Promise<never>(() => {}));
      nativeApiMock.current = { nextTurnQueue: { reorder } };
      useNextTurnQueueStore
        .getState()
        .applySnapshot(snapshot(1, [item("one", "First turn"), item("two", "Second turn")]));
      active = await render(<NextTurnQueuePanel threadId={threadId} />);

      await page.getByRole("button", { name: "Move queued turn to top" }).nth(1).click();
      expect(reorder).toHaveBeenCalled();
      expect(useNextTurnQueueStore.getState().byThreadId[threadId]?.pendingOrder).toEqual([
        "two",
        "one",
      ]);

      await active.unmount();
      active = undefined;
      expect(useNextTurnQueueStore.getState().byThreadId[threadId]?.pendingOrder).toBeNull();
      // The head dispatched meanwhile and a turn arrived; the new one is listed.
      useNextTurnQueueStore
        .getState()
        .applySnapshot(snapshot(2, [item("two", "Second turn"), item("three", "Third turn")]));
      active = await render(<NextTurnQueuePanel threadId={threadId} />);
      await expect.element(page.getByText("Third turn")).toBeVisible();
    });

    it("announces queue changes with no panel mounted", async () => {
      active = await render(<NextTurnQueueSync threadId={threadId} />);
      useNextTurnQueueStore.getState().applySnapshot(snapshot(1, [item("one", "First turn")]));
      await expect
        .element(page.getByRole("status"))
        .toHaveTextContent("Queue loaded with 1 turns.");

      useNextTurnQueueStore
        .getState()
        .applySnapshot(snapshot(2, [item("one", "First turn"), item("two", "Second turn")]));
      await expect
        .element(page.getByRole("status"))
        .toHaveTextContent("1 turn added to the queue.");
      expect(document.getElementById("next-turn-queue-panel")).toBeNull();
    });
  });
});
