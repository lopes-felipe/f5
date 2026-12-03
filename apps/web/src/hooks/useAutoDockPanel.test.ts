import { TurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";

import { autoDockAction, resolveAutoDockDiffTurnId, type AutoDockInput } from "./useAutoDockPanel";

const base: AutoDockInput = {
  enabled: true,
  wide: true,
  keepWide: true,
  inlineLayout: true,
  panelOpen: false,
  userTouchedPanels: false,
  autoDocked: false,
  routeRequestsPanel: false,
  planAvailable: false,
  diffAvailable: false,
};

describe("autoDockAction", () => {
  it("docks Plan before Diff on a wide window with nothing open", () => {
    expect(autoDockAction({ ...base, planAvailable: true, diffAvailable: true })).toBe("open-plan");
    expect(autoDockAction({ ...base, diffAvailable: true })).toBe("open-diff");
    expect(autoDockAction(base)).toBe("none");
  });

  it("never docks over a manual choice, an open panel, a narrow window, a deep link or the setting", () => {
    const available = { ...base, planAvailable: true, diffAvailable: true };
    expect(autoDockAction({ ...available, userTouchedPanels: true })).toBe("none");
    expect(autoDockAction({ ...available, panelOpen: true })).toBe("none");
    expect(autoDockAction({ ...available, wide: false })).toBe("none");
    expect(autoDockAction({ ...available, inlineLayout: false })).toBe("none");
    expect(autoDockAction({ ...available, routeRequestsPanel: true })).toBe("none");
    expect(autoDockAction({ ...available, enabled: false })).toBe("none");
  });

  it("closes only an untouched dock, below the keep width or in the sheet layout", () => {
    const docked = { ...base, autoDocked: true, panelOpen: true, planAvailable: true };
    // Between the open and close widths the dock stays (hysteresis).
    expect(autoDockAction({ ...docked, wide: false, keepWide: true })).toBe("none");
    expect(autoDockAction({ ...docked, wide: false, keepWide: false })).toBe("close");
    // One resize straight into the sheet layout: close, never show it as a modal.
    expect(autoDockAction({ ...docked, wide: false, keepWide: false, inlineLayout: false })).toBe(
      "close",
    );
    expect(autoDockAction({ ...docked, inlineLayout: false })).toBe("close");
    // A dock the user has since touched is no longer auto-docked: it stays.
    expect(
      autoDockAction({
        ...docked,
        autoDocked: false,
        userTouchedPanels: true,
        wide: false,
        keepWide: false,
      }),
    ).toBe("none");
    // Already closed: nothing to undo, and no immediate reopen.
    expect(autoDockAction({ ...docked, panelOpen: false })).toBe("none");
  });
});

describe("resolveAutoDockDiffTurnId", () => {
  const turnId = TurnId.makeUnsafe("turn-latest");
  const ready = { turnId, status: "ready" as const, files: [{ path: "a.ts" }] };

  it("offers the latest completed turn's ready changes in a git repository", () => {
    expect(
      resolveAutoDockDiffTurnId({ completedTurnId: turnId, checkpoints: [ready], isRepo: true }),
    ).toBe(turnId);
  });

  it("uses the proactive Diff's guards", () => {
    const resolve = (overrides: Partial<Parameters<typeof resolveAutoDockDiffTurnId>[0]>) =>
      resolveAutoDockDiffTurnId({
        completedTurnId: turnId,
        checkpoints: [ready],
        isRepo: true,
        ...overrides,
      });
    expect(resolve({ completedTurnId: null })).toBeNull();
    // Not a repository (scratch threads have no git query), or not known yet.
    expect(resolve({ isRepo: false })).toBeNull();
    expect(resolve({ isRepo: undefined })).toBeNull();
    expect(resolve({ checkpoints: [] })).toBeNull();
    expect(resolve({ checkpoints: [{ ...ready, status: "missing" as const }] })).toBeNull();
    expect(resolve({ checkpoints: [{ ...ready, status: "error" as const }] })).toBeNull();
    expect(resolve({ checkpoints: [{ ...ready, files: [] }] })).toBeNull();
  });
});
