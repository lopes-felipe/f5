import { ThreadId, TurnId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import {
  transcriptKey,
  useAgentTranscriptStore,
  newTranscriptState,
} from "./lib/agentTranscriptStore";

import {
  type ThreadRightPanelState,
  isThreadSurface,
  selectSurfaceHeaderState,
  selectFilePreviewVisible,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

const THREAD_A = ThreadId.makeUnsafe("thread-a");
const THREAD_B = ThreadId.makeUnsafe("thread-b");
const THREAD_C = ThreadId.makeUnsafe("thread-c");

describe("rightPanelStore", () => {
  it("gives the editor shortcut only to an open active file surface", () => {
    const state: ThreadRightPanelState = {
      isOpen: true,
      activeSurfaceId: "file:app.ts",
      surfaces: [
        { id: "file:app.ts", kind: "file" as const, relativePath: "app.ts" },
        { id: "diff", kind: "diff" as const },
      ],
    };
    expect(selectFilePreviewVisible(state)).toBe(true);
    expect(selectFilePreviewVisible({ ...state, isOpen: false })).toBe(false);
    expect(selectFilePreviewVisible({ ...state, activeSurfaceId: "diff" })).toBe(false);
    expect(selectFilePreviewVisible({ ...state, activeSurfaceId: null })).toBe(false);
    expect(selectFilePreviewVisible({ ...state, surfaces: [] })).toBe(false);
  });
  it("deduplicates transcript tabs and evicts their cache on close", () => {
    const input = { nativeWorkItemId: "task", workItemIds: ["task"], title: "Agent" };
    useRightPanelStore.getState().open(THREAD_A, "agents");
    useRightPanelStore.getState().openAgentTranscript(THREAD_A, input);
    useRightPanelStore.getState().openAgentTranscript(THREAD_A, input);
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A);
    expect(panel.surfaces).toHaveLength(2);
    expect(panel.activeSurfaceId).toBe("agent:task");
    const key = transcriptKey(THREAD_A, "task");
    useAgentTranscriptStore.getState().update(key, () => newTranscriptState());
    useRightPanelStore.getState().closeSurface(THREAD_A, "agent:task");
    expect(useAgentTranscriptStore.getState().entries[key]).toBeUndefined();
  });
  beforeEach(() => {
    useRightPanelStore.setState({
      byThreadId: {},
      closedHistory: [],
      tabMenuThreadId: null,
      userActionRevisionByThreadId: {},
      proactiveDiffTurnIdByThreadId: {},
      proactiveTurnBaselineByThreadId: {},
      proactivePullRequestKeyByThreadId: {},
      pendingProactiveDiffNavigationByThreadId: {},
      autoDockByThreadId: {},
    });
  });

  it("auto-docks without counting as a user choice and undocks only an untouched dock", () => {
    const panels = useRightPanelStore.getState();
    expect(panels.autoDock(THREAD_A, "plan")).toBe(true);
    let state = useRightPanelStore.getState();
    expect(state.byThreadId[THREAD_A]).toMatchObject({ isOpen: true, activeSurfaceId: "plan" });
    expect(state.userActionRevisionByThreadId[THREAD_A] ?? 0).toBe(0);
    expect(state.autoDockByThreadId[THREAD_A]).toEqual({
      surfaceId: "plan",
      revision: 0,
      added: true,
    });
    // Plan needs no navigation; only a Diff dock waits for its URL.
    expect(state.pendingProactiveDiffNavigationByThreadId[THREAD_A]).toBeUndefined();

    expect(panels.autoUndock(THREAD_A)).toBe("plan");
    state = useRightPanelStore.getState();
    expect(selectThreadRightPanelState(state.byThreadId, THREAD_A)).toMatchObject({
      isOpen: false,
      surfaces: [],
    });
    expect(state.autoDockByThreadId[THREAD_A]).toBeUndefined();

    // Once the user touches the docked panel it is theirs: undock keeps it open.
    panels.autoDock(THREAD_A, "diff");
    expect(useRightPanelStore.getState().pendingProactiveDiffNavigationByThreadId[THREAD_A]).toBe(
      true,
    );
    panels.open(THREAD_A, "files");
    // The user action already dropped the dock.
    expect(useRightPanelStore.getState().autoDockByThreadId[THREAD_A]).toBeUndefined();
    expect(panels.autoUndock(THREAD_A)).toBeNull();
    state = useRightPanelStore.getState();
    expect(state.byThreadId[THREAD_A]?.isOpen).toBe(true);
  });

  it("undocks only what the dock owns", () => {
    const panels = useRightPanelStore.getState();
    // A Plan tab that already sat in the closed panel stays after the undock.
    panels.open(THREAD_A, "plan");
    panels.close(THREAD_A);
    useRightPanelStore.setState({ userActionRevisionByThreadId: {} });
    panels.autoDock(THREAD_A, "plan");
    expect(useRightPanelStore.getState().autoDockByThreadId[THREAD_A]?.added).toBe(false);
    expect(panels.autoUndock(THREAD_A)).toBe("plan");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A),
    ).toMatchObject({ isOpen: false, surfaces: [{ id: "plan" }] });

    // A proactive pull request that became the active tab keeps the panel open.
    panels.autoDock(THREAD_B, "plan");
    expect(
      panels.openProactive(
        THREAD_B,
        {
          id: "pr:github:o/r#1",
          kind: "pull-request",
          key: "github:o/r#1" as import("@t3tools/contracts").PullRequestKey,
          url: "https://x",
        },
        0,
      ),
    ).toBe(true);
    expect(panels.autoUndock(THREAD_B)).toBe("plan");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_B),
    ).toMatchObject({ isOpen: true, activeSurfaceId: "pr:github:o/r#1" });
  });

  it("opens another thread beside the main one, once, and never the main thread itself", () => {
    const panels = useRightPanelStore.getState();
    panels.openThreadBeside(THREAD_A, THREAD_B, "Thread B");
    panels.openThreadBeside(THREAD_A, THREAD_B, "Thread B");
    panels.openThreadBeside(THREAD_A, THREAD_A, "Thread A");
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A);
    expect(panel.isOpen).toBe(true);
    expect(panel.surfaces).toEqual([
      { id: `thread:${THREAD_B}`, kind: "thread", threadId: THREAD_B, title: "Thread B" },
    ]);
    expect(isThreadSurface(panel.surfaces[0])).toBe(true);
    // Opening beside is a user choice, so a later auto-dock never overrides it.
    expect(useRightPanelStore.getState().userActionRevisionByThreadId[THREAD_A]).toBeGreaterThan(0);
  });

  it("swaps the main thread with the thread beside it", () => {
    const panels = useRightPanelStore.getState();
    panels.open(THREAD_A, "files");
    panels.openThreadBeside(THREAD_A, THREAD_B, "Thread B");
    const mainA = { title: "Thread A", sideChatOf: null };
    expect(panels.makeMainThread(THREAD_A, "files", mainA)).toBeNull();
    expect(panels.makeMainThread(THREAD_A, `thread:${THREAD_B}`, mainA)).toBe(THREAD_B);
    const state = useRightPanelStore.getState();
    const oldMain = selectThreadRightPanelState(state.byThreadId, THREAD_A);
    expect(oldMain.surfaces.map((surface) => surface.id)).toEqual(["files"]);
    expect(oldMain.activeSurfaceId).toBe("files");
    const newMain = selectThreadRightPanelState(state.byThreadId, THREAD_B);
    expect(newMain).toMatchObject({ isOpen: true, activeSurfaceId: `thread:${THREAD_A}` });
    expect(newMain.surfaces).toEqual([
      { id: `thread:${THREAD_A}`, kind: "thread", threadId: THREAD_A, title: "Thread A" },
    ]);
  });

  it("keeps a side chat a side chat through a Make main round trip", () => {
    const panels = useRightPanelStore.getState();
    // Parent A has side chat B. Make B main: A opens beside B as a thread.
    panels.openSideChat(THREAD_A, THREAD_B, "Side B");
    expect(
      panels.makeMainThread(THREAD_A, `side:${THREAD_B}`, { title: "Parent A", sideChatOf: null }),
    ).toBe(THREAD_B);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_B).surfaces,
    ).toEqual([
      { id: `thread:${THREAD_A}`, kind: "thread", threadId: THREAD_A, title: "Parent A" },
    ]);
    // Make A main again: B returns to A's panel as its side chat, not a thread.
    expect(
      panels.makeMainThread(THREAD_B, `thread:${THREAD_A}`, {
        title: "Side B",
        sideChatOf: THREAD_A,
      }),
    ).toBe(THREAD_A);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A).surfaces,
    ).toEqual([{ id: `side:${THREAD_B}`, kind: "side-chat", threadId: THREAD_B, title: "Side B" }]);
    // Opening the same thread as the other kind replaces the tab, never doubles it.
    panels.openThreadBeside(THREAD_A, THREAD_B, "Side B");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual([`thread:${THREAD_B}`]);
    panels.openSideChat(THREAD_A, THREAD_B, "Side B");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual([`side:${THREAD_B}`]);
  });

  it("drops a deleted thread from every panel that shows it beside another", () => {
    const panels = useRightPanelStore.getState();
    panels.open(THREAD_A, "files");
    panels.openThreadBeside(THREAD_A, THREAD_B, "Thread B");
    panels.closeSurface(THREAD_A, "files");
    panels.open(THREAD_A, "files");
    // A closed split tab sits in history too.
    panels.openThreadBeside(THREAD_C, THREAD_B, "Thread B");
    panels.closeSurface(THREAD_C, `thread:${THREAD_B}`);
    panels.removeThread(THREAD_B);
    const state = useRightPanelStore.getState();
    const panelA = selectThreadRightPanelState(state.byThreadId, THREAD_A);
    expect(panelA.surfaces.map((surface) => surface.id)).toEqual(["files"]);
    expect(panelA.activeSurfaceId).toBe("files");
    expect(
      state.closedHistory.some(
        (entry) => isThreadSurface(entry.surface) && entry.surface.threadId === THREAD_B,
      ),
    ).toBe(false);
  });

  it("never auto-docks over an open panel", () => {
    const panels = useRightPanelStore.getState();
    panels.open(THREAD_A, "files");
    panels.autoDock(THREAD_A, "plan");
    const state = useRightPanelStore.getState();
    expect(state.byThreadId[THREAD_A]?.activeSurfaceId).toBe("files");
    expect(state.autoDockByThreadId[THREAD_A]).toBeUndefined();
  });

  it("keeps a manual choice ahead of an automatic offer, including closing an empty panel", () => {
    const panels = useRightPanelStore.getState();
    panels.close(THREAD_A);
    expect(
      panels.openProactive(THREAD_A, { kind: "diff", turnId: TurnId.makeUnsafe("turn-a") }, 0),
    ).toBe(false);
    expect(useRightPanelStore.getState().byThreadId[THREAD_A]).toBeUndefined();
    panels.open(THREAD_A, "files");
    expect(
      panels.openProactive(THREAD_A, { kind: "diff", turnId: TurnId.makeUnsafe("turn-b") }, 1),
    ).toBe(false);
    expect(useRightPanelStore.getState().byThreadId[THREAD_A]?.activeSurfaceId).toBe("files");
  });

  it("does not reopen an offered diff after dismissal and allows a new turn", () => {
    const panels = useRightPanelStore.getState();
    expect(
      panels.openProactive(THREAD_A, { kind: "diff", turnId: TurnId.makeUnsafe("turn-a") }, 0),
    ).toBe(true);
    expect(useRightPanelStore.getState().userActionRevisionByThreadId[THREAD_A]).toBeUndefined();
    panels.closeAllSurfaces(THREAD_A);
    const revision = useRightPanelStore.getState().userActionRevisionByThreadId[THREAD_A]!;
    expect(
      panels.openProactive(
        THREAD_A,
        { kind: "diff", turnId: TurnId.makeUnsafe("turn-a") },
        revision,
      ),
    ).toBe(false);
    expect(
      panels.openProactive(
        THREAD_A,
        { kind: "diff", turnId: TurnId.makeUnsafe("turn-b") },
        revision,
      ),
    ).toBe(true);
  });

  it("does not count automatic resource updates as manual choices", () => {
    const panels = useRightPanelStore.getState();
    panels.addSurface(THREAD_A, "preview");
    expect(useRightPanelStore.getState().userActionRevisionByThreadId[THREAD_A]).toBeUndefined();
    expect(
      panels.openProactive(THREAD_A, { kind: "diff", turnId: TurnId.makeUnsafe("turn-a") }, 0),
    ).toBe(true);
    panels.removeThread(THREAD_A);
    expect(useRightPanelStore.getState().proactiveDiffTurnIdByThreadId[THREAD_A]).toBeUndefined();
  });

  it("retains each active turn's original revision until another turn starts", () => {
    const panels = useRightPanelStore.getState();
    const firstTurn = TurnId.makeUnsafe("first");
    expect(panels.captureProactiveTurnRevision(THREAD_A, firstTurn)).toBe(0);
    panels.open(THREAD_A, "files");
    expect(panels.captureProactiveTurnRevision(THREAD_A, firstTurn)).toBe(0);
    expect(panels.captureProactiveTurnRevision(THREAD_A, TurnId.makeUnsafe("next"))).toBe(1);
    panels.removeThread(THREAD_A);
    expect(useRightPanelStore.getState().proactiveTurnBaselineByThreadId[THREAD_A]).toBeUndefined();
  });
  it("remembers dismissed PR offers and isolates automatic navigation", () => {
    const panels = useRightPanelStore.getState();
    const pr = {
      id: "pr:test" as const,
      kind: "pull-request" as const,
      key: "github:github.com/a/b#1" as import("@t3tools/contracts").PullRequestKey,
      url: "https://github.com/a/b/pull/1",
    };
    expect(panels.openProactive(THREAD_A, pr, 0)).toBe(true);
    panels.close(THREAD_A);
    const revision = useRightPanelStore.getState().userActionRevisionByThreadId[THREAD_A]!;
    expect(panels.openProactive(THREAD_A, pr, revision)).toBe(false);
    expect(
      panels.openProactive(THREAD_B, { kind: "diff", turnId: TurnId.makeUnsafe("navigation") }, 0),
    ).toBe(true);
    expect(useRightPanelStore.getState().pendingProactiveDiffNavigationByThreadId[THREAD_B]).toBe(
      true,
    );
    panels.finishProactiveDiffNavigation(THREAD_B);
    expect(
      useRightPanelStore.getState().pendingProactiveDiffNavigationByThreadId[THREAD_B],
    ).toBeUndefined();
    expect(useRightPanelStore.getState().userActionRevisionByThreadId[THREAD_B]).toBeUndefined();
  });

  it("adds agent surfaces without opening the panel or stealing the active tab", () => {
    useRightPanelStore.getState().addSurface(THREAD_A, "preview");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A)).toEqual(
      { isOpen: false, activeSurfaceId: "preview", surfaces: [{ id: "preview", kind: "preview" }] },
    );
    useRightPanelStore.getState().open(THREAD_B, "diff");
    useRightPanelStore.getState().addSurface(THREAD_B, "preview");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_B)).toEqual(
      {
        isOpen: true,
        activeSurfaceId: "diff",
        surfaces: [
          { id: "diff", kind: "diff" },
          { id: "preview", kind: "preview" },
        ],
      },
    );
    useRightPanelStore.getState().addSurface(THREAD_B, "preview", { activate: true });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_B)
        .activeSurfaceId,
    ).toBe("preview");
  });

  it("opens singleton surfaces and focuses the last opened surface", () => {
    useRightPanelStore.getState().open(THREAD_A, "diff");
    useRightPanelStore.getState().open(THREAD_A, "plan");
    useRightPanelStore.getState().open(THREAD_A, "agents");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A)).toEqual(
      {
        isOpen: true,
        activeSurfaceId: "agents",
        surfaces: [
          { id: "diff", kind: "diff" },
          { id: "plan", kind: "plan" },
          { id: "agents", kind: "agents" },
        ],
      },
    );
  });

  it("updates an existing file surface and keeps its tab order", () => {
    useRightPanelStore.getState().open(THREAD_A, "diff");
    useRightPanelStore.getState().openFile(THREAD_A, {
      relativePath: "src/app.ts",
      line: 1,
    });
    useRightPanelStore.getState().openFile(THREAD_A, {
      relativePath: "src/app.ts",
      line: 42,
      endLine: 44,
      column: 7,
    });

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A)).toEqual(
      {
        isOpen: true,
        activeSurfaceId: "file:src/app.ts",
        surfaces: [
          { id: "diff", kind: "diff" },
          {
            id: "file:src/app.ts",
            kind: "file",
            relativePath: "src/app.ts",
            line: 42,
            endLine: 44,
            column: 7,
          },
        ],
      },
    );
  });

  it("closing the active surface falls back to the neighbor", () => {
    useRightPanelStore.getState().open(THREAD_A, "diff");
    useRightPanelStore.getState().open(THREAD_A, "plan");

    useRightPanelStore.getState().closeSurface(THREAD_A, "plan");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A)).toEqual(
      {
        isOpen: true,
        activeSurfaceId: "diff",
        surfaces: [{ id: "diff", kind: "diff" }],
      },
    );
  });

  it("supports close other, close to right, and close all actions", () => {
    useRightPanelStore.getState().open(THREAD_A, "diff");
    useRightPanelStore.getState().openFile(THREAD_A, { relativePath: "src/app.ts" });
    useRightPanelStore.getState().open(THREAD_A, "plan");

    useRightPanelStore.getState().closeSurfacesToRight(THREAD_A, "diff");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A)).toEqual(
      {
        isOpen: true,
        activeSurfaceId: "diff",
        surfaces: [{ id: "diff", kind: "diff" }],
      },
    );

    useRightPanelStore.getState().openFile(THREAD_A, { relativePath: "src/app.ts" });
    useRightPanelStore.getState().open(THREAD_A, "plan");
    useRightPanelStore.getState().closeOtherSurfaces(THREAD_A, "file:src/app.ts");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A)).toEqual(
      {
        isOpen: true,
        activeSurfaceId: "file:src/app.ts",
        surfaces: [{ id: "file:src/app.ts", kind: "file", relativePath: "src/app.ts" }],
      },
    );

    useRightPanelStore.getState().closeAllSurfaces(THREAD_A);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A)).toEqual(
      {
        isOpen: false,
        activeSurfaceId: null,
        surfaces: [],
      },
    );
  });

  it("can hide a panel without dropping its tabs", () => {
    useRightPanelStore.getState().open(THREAD_A, "diff");
    useRightPanelStore.getState().openFile(THREAD_A, { relativePath: "src/app.ts" });

    useRightPanelStore.getState().close(THREAD_A);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A)).toEqual(
      {
        isOpen: false,
        activeSurfaceId: "file:src/app.ts",
        surfaces: [
          { id: "diff", kind: "diff" },
          { id: "file:src/app.ts", kind: "file", relativePath: "src/app.ts" },
        ],
      },
    );
  });

  it("removes all state for a deleted thread", () => {
    useRightPanelStore.getState().open(THREAD_A, "diff");
    useRightPanelStore.getState().open(THREAD_B, "plan");

    useRightPanelStore.getState().removeThread(THREAD_A);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A)).toEqual(
      {
        isOpen: false,
        activeSurfaceId: null,
        surfaces: [],
      },
    );
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_B)).toEqual(
      {
        isOpen: true,
        activeSurfaceId: "plan",
        surfaces: [{ id: "plan", kind: "plan" }],
      },
    );
  });

  it("keeps thread state isolated", () => {
    useRightPanelStore.getState().open(THREAD_A, "diff");
    useRightPanelStore.getState().open(THREAD_B, "plan");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A)).toEqual(
      {
        isOpen: true,
        activeSurfaceId: "diff",
        surfaces: [{ id: "diff", kind: "diff" }],
      },
    );
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_B)).toEqual(
      {
        isOpen: true,
        activeSurfaceId: "plan",
        surfaces: [{ id: "plan", kind: "plan" }],
      },
    );
  });

  it("derives header toggle state from panel visibility and the active tab", () => {
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, THREAD_A);
    expect(selectSurfaceHeaderState(state(), "preview")).toBe("closed");

    useRightPanelStore.getState().open(THREAD_A, "agents");
    useRightPanelStore.getState().open(THREAD_A, "preview");
    expect(selectSurfaceHeaderState(state(), "preview")).toBe("active");
    expect(selectSurfaceHeaderState(state(), "agents")).toBe("background");
    expect(selectSurfaceHeaderState(state(), "diff")).toBe("closed");

    useRightPanelStore.getState().close(THREAD_A);
    expect(selectSurfaceHeaderState(state(), "preview")).toBe("closed");
    expect(selectSurfaceHeaderState(state(), "agents")).toBe("closed");
  });
});

describe("right panel order and closed history", () => {
  beforeEach(() =>
    useRightPanelStore.setState({ byThreadId: {}, closedHistory: [], tabMenuThreadId: null }),
  );
  it("moves tabs without changing the active surface and ignores invalid positions", () => {
    const store = useRightPanelStore.getState();
    store.open(THREAD_A, "diff");
    store.open(THREAD_A, "plan");
    store.open(THREAD_A, "agents");
    store.moveSurface(THREAD_A, 0, 2);
    const panel = useRightPanelStore.getState().byThreadId[THREAD_A]!;
    expect(panel.surfaces.map((surface) => surface.id)).toEqual(["plan", "agents", "diff"]);
    expect(panel.activeSurfaceId).toBe("agents");
    for (const [from, to] of [
      [-1, 0],
      [0, 9],
      [1.5, 0],
      [0, NaN],
      [1, 1],
    ])
      store.moveSurface(THREAD_A, from!, to!);
    expect(useRightPanelStore.getState().byThreadId[THREAD_A]).toBe(panel);
  });
  it("reopens full file locations in LIFO order after bulk and individual closes", () => {
    const store = useRightPanelStore.getState();
    store.open(THREAD_A, "diff");
    store.openFile(THREAD_A, { relativePath: "src/a.ts", line: 12, endLine: 15, column: 3 });
    store.open(THREAD_A, "plan");
    store.closeSurfacesToRight(THREAD_A, "diff");
    expect(store.reopenClosed()?.surface.kind).toBe("plan");
    expect(store.reopenClosed()).toEqual({
      threadId: THREAD_A,
      surface: {
        id: "file:src/a.ts",
        kind: "file",
        relativePath: "src/a.ts",
        line: 12,
        endLine: 15,
        column: 3,
      },
    });
    expect(useRightPanelStore.getState().byThreadId[THREAD_A]?.isOpen).toBe(true);
    store.closeAllSurfaces(THREAD_A);
    expect(store.reopenClosed()?.surface.id).toBe("file:src/a.ts");
  });
  it("reopens the latest closed tab in its own thread from any thread", () => {
    const store = useRightPanelStore.getState();
    store.open(THREAD_A, "diff");
    store.closeSurface(THREAD_A, "diff");
    store.open(THREAD_B, "plan");
    store.closeSurface(THREAD_B, "plan");
    expect(store.reopenClosed()).toEqual({
      threadId: THREAD_B,
      surface: { id: "plan", kind: "plan" },
    });
    expect(store.reopenClosed()).toMatchObject({ threadId: THREAD_A, surface: { id: "diff" } });
    expect(useRightPanelStore.getState().byThreadId[THREAD_A]?.activeSurfaceId).toBe("diff");
    expect(useRightPanelStore.getState().byThreadId[THREAD_B]?.activeSurfaceId).toBe("plan");
    expect(store.reopenClosed()).toBeNull();
  });
  it("retains at most twenty closed tabs and removes a thread's history with the thread", () => {
    const store = useRightPanelStore.getState();
    for (let index = 0; index < 25; index++) {
      const file = store.openFile(THREAD_A, { relativePath: `file-${index}` });
      store.closeSurface(THREAD_A, file.id);
    }
    expect(useRightPanelStore.getState().closedHistory).toHaveLength(20);
    expect(store.reopenClosed()?.surface.id).toBe("file:file-24");
    store.open(THREAD_B, "diff");
    store.closeSurface(THREAD_B, "diff");
    store.closeAllSurfaces(THREAD_A);
    store.setTabMenuThread(THREAD_A);
    store.removeThread(THREAD_A);
    expect(useRightPanelStore.getState().closedHistory).toEqual([
      { threadId: THREAD_B, surface: { id: "diff", kind: "diff" } },
    ]);
    expect(useRightPanelStore.getState().tabMenuThreadId).toBeNull();
  });
  it("does not remember hidden panels or reopen a duplicate tab", () => {
    const store = useRightPanelStore.getState();
    store.open(THREAD_A, "diff");
    store.close(THREAD_A);
    expect(store.reopenClosed()).toBeNull();
    store.closeSurface(THREAD_A, "diff");
    store.open(THREAD_A, "diff");
    expect(store.reopenClosed()).toBeNull();
    expect(useRightPanelStore.getState().byThreadId[THREAD_A]?.surfaces).toHaveLength(1);
  });
});

it("keeps one PR tab per reference and restores it through normal close history", () => {
  const thread = ThreadId.makeUnsafe("pr-panels");
  const key = "github:github.com/org/repo#7" as import("@t3tools/contracts").PullRequestKey;
  const store = useRightPanelStore.getState();
  store.openPullRequest(thread, { key, url: "https://github.com/org/repo/pull/7" });
  store.openPullRequest(thread, { key, url: "https://github.com/org/repo/pull/7#discussion" });
  expect(useRightPanelStore.getState().byThreadId[thread]?.surfaces).toHaveLength(1);
  store.closeSurface(thread, `pr:${key}`);
  expect(store.reopenClosed()?.surface).toMatchObject({
    kind: "pull-request",
    key,
    url: "https://github.com/org/repo/pull/7#discussion",
  });
});

it("consumes a quick action once without switching tabs or retaining it in closed history", () => {
  const thread = ThreadId.makeUnsafe("quick-action-owner");
  const key = "github:github.com/org/repo#8" as import("@t3tools/contracts").PullRequestKey;
  const store = useRightPanelStore.getState();
  store.openPullRequest(thread, {
    key,
    url: "https://github.com/org/repo/pull/8",
    initialAction: { kind: "close", id: "request-1" },
  });
  store.open(thread, "diff");
  store.consumePullRequestAction(thread, `pr:${key}`, "old-request");
  expect(useRightPanelStore.getState().byThreadId[thread]?.surfaces[0]).toHaveProperty(
    "initialAction",
  );
  store.consumePullRequestAction(thread, `pr:${key}`, "request-1");
  expect(useRightPanelStore.getState().byThreadId[thread]?.activeSurfaceId).toBe("diff");
  expect(useRightPanelStore.getState().byThreadId[thread]?.surfaces[0]).not.toHaveProperty(
    "initialAction",
  );
  store.closeSurface(thread, `pr:${key}`);
  expect(store.reopenClosed()?.surface).not.toHaveProperty("initialAction");
});
