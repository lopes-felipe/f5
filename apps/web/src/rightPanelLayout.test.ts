import { describe, expect, it } from "vitest";

import {
  RIGHT_PANEL_INLINE_SIDEBAR_MIN_WIDTH,
  resolveSplitPanelWidth,
  SPLIT_MAIN_MIN_WIDTH,
} from "./rightPanelLayout";

describe("resolveSplitPanelWidth", () => {
  it("splits the chat area by the ratio within 25–75%", () => {
    expect(resolveSplitPanelWidth(2_400, 0.5)).toBe(1_200);
    expect(resolveSplitPanelWidth(2_400, 0.1)).toBe(600);
    expect(resolveSplitPanelWidth(2_400, 0.9)).toBe(1_800);
  });

  it("keeps the main conversation usable and the panel at its minimum", () => {
    // 75% of 1,600 would leave the main chat 400px: capped at its minimum.
    expect(resolveSplitPanelWidth(1_600, 0.75)).toBe(1_600 - SPLIT_MAIN_MIN_WIDTH);
    // Never below the panel's own minimum, even when both cannot fit.
    expect(resolveSplitPanelWidth(800, 0.25)).toBe(RIGHT_PANEL_INLINE_SIDEBAR_MIN_WIDTH);
  });
});
