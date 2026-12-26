import { ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useRightPanelStore, selectThreadRightPanelState } from "../rightPanelStore";
import { useStore } from "../store";
import type { Thread } from "../types";
import {
  canMakeThreadMain,
  canOpenThreadBeside,
  makeThreadMain,
  openThreadBeside,
} from "./splitThreads";

const MAIN = ThreadId.makeUnsafe("split-main");
const OTHER = ThreadId.makeUnsafe("split-other");
const SIDE = ThreadId.makeUnsafe("split-side");
const REMOTE = ThreadId.makeUnsafe("split-remote");
const OFFLINE = ThreadId.makeUnsafe("split-offline");
const DRAFT = ThreadId.makeUnsafe("split-draft");

function thread(id: ThreadId, overrides: Partial<Thread> = {}): Thread {
  return { id, title: `Title ${id}`, sideChatOf: null, ...overrides } as Thread;
}

describe("split thread eligibility", () => {
  let previousThreads: Thread[];
  beforeEach(() => {
    previousThreads = useStore.getState().threads;
    useStore.setState({
      threads: [
        thread(MAIN),
        thread(OTHER),
        thread(SIDE, { sideChatOf: MAIN }),
        thread(REMOTE, { environmentId: "remote-host" }),
        thread(OFFLINE, { offlineAt: "2026-12-01T00:00:00.000Z" }),
      ],
    });
    useRightPanelStore.setState({
      byThreadId: {},
      closedHistory: [],
      userActionRevisionByThreadId: {},
      autoDockByThreadId: {},
    });
  });
  afterEach(() => {
    useStore.setState({ threads: previousThreads });
  });

  it("allows another server thread on the same host", () => {
    expect(canOpenThreadBeside(MAIN, OTHER)).toBe(true);
  });

  it("refuses the main thread, its side chats, drafts, offline threads and other hosts", () => {
    expect(canOpenThreadBeside(MAIN, MAIN)).toBe(false);
    expect(canOpenThreadBeside(MAIN, SIDE)).toBe(false);
    expect(canOpenThreadBeside(MAIN, DRAFT)).toBe(false);
    expect(canOpenThreadBeside(DRAFT, OTHER)).toBe(false);
    expect(canOpenThreadBeside(null, OTHER)).toBe(false);
    expect(canOpenThreadBeside(MAIN, OFFLINE)).toBe(false);
    expect(canOpenThreadBeside(MAIN, REMOTE)).toBe(false);
    expect(openThreadBeside(MAIN, REMOTE)).toBe(false);
    expect(useRightPanelStore.getState().byThreadId[MAIN]).toBeUndefined();
  });

  it("opens with the thread's current title and swaps back as the right kind", () => {
    expect(openThreadBeside(MAIN, OTHER)).toBe(true);
    const surfaceId = `thread:${OTHER}`;
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, MAIN).surfaces,
    ).toEqual([{ id: surfaceId, kind: "thread", threadId: OTHER, title: `Title ${OTHER}` }]);
    expect(canMakeThreadMain(MAIN, surfaceId)).toBe(true);
    expect(canMakeThreadMain(MAIN, "files")).toBe(false);
    expect(makeThreadMain(MAIN, surfaceId)).toBe(OTHER);

    // A side chat made main returns to its parent's panel as a side chat.
    useRightPanelStore.getState().openSideChat(MAIN, SIDE, "Side");
    expect(makeThreadMain(MAIN, `side:${SIDE}`)).toBe(SIDE);
    expect(makeThreadMain(SIDE, `thread:${MAIN}`)).toBe(MAIN);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadId, MAIN).surfaces.map(
        (surface) => surface.id,
      ),
    ).toContain(`side:${SIDE}`);
  });
});
