import { describe, expect, it } from "vitest";

import { autoDockAction, type AutoDockInput } from "./useAutoDockPanel";

const base: AutoDockInput = {
  enabled: true,
  wide: true,
  keepWide: true,
  panelOpen: false,
  userTouchedPanels: false,
  autoDocked: false,
  planAvailable: false,
  diffAvailable: false,
};

describe("autoDockAction", () => {
  it("docks Plan before Diff on a wide window with nothing open", () => {
    expect(autoDockAction({ ...base, planAvailable: true, diffAvailable: true })).toBe("open-plan");
    expect(autoDockAction({ ...base, diffAvailable: true })).toBe("open-diff");
    expect(autoDockAction(base)).toBe("none");
  });

  it("never docks over a manual choice, an open panel, a narrow window or the setting", () => {
    const available = { ...base, planAvailable: true, diffAvailable: true };
    expect(autoDockAction({ ...available, userTouchedPanels: true })).toBe("none");
    expect(autoDockAction({ ...available, panelOpen: true })).toBe("none");
    expect(autoDockAction({ ...available, wide: false })).toBe("none");
    expect(autoDockAction({ ...available, enabled: false })).toBe("none");
  });

  it("closes only an untouched dock, and only below the keep width", () => {
    const docked = { ...base, autoDocked: true, panelOpen: true, planAvailable: true };
    // Between the open and close widths the dock stays (hysteresis).
    expect(autoDockAction({ ...docked, wide: false, keepWide: true })).toBe("none");
    expect(autoDockAction({ ...docked, wide: false, keepWide: false })).toBe("close");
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
