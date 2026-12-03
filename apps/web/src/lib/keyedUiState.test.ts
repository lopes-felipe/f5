import { afterEach, describe, expect, it, vi } from "vitest";

import {
  readKeyedUiState,
  resetKeyedUiStateForTests,
  subscribeKeyedUiState,
  writeKeyedUiState,
} from "./keyedUiState";

describe("keyed UI state", () => {
  afterEach(() => {
    resetKeyedUiStateForTests();
  });

  it("keeps a value per key until it returns to its initial value", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeKeyedUiState(listener);

    // A card sets its pending flag, then moves to another parent: a fresh
    // mount reads the same key and still sees it.
    writeKeyedUiState("card:releasing:a", true, false);
    expect(readKeyedUiState("card:releasing:a", false)).toBe(true);
    expect(readKeyedUiState("card:releasing:b", false)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    // Writing the same value again notifies nobody.
    writeKeyedUiState("card:releasing:a", true, false);
    expect(listener).toHaveBeenCalledTimes(1);

    // Back to the initial value: nothing stays stored, and readers see it.
    writeKeyedUiState("card:releasing:a", false, false);
    expect(readKeyedUiState("card:releasing:a", false)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    writeKeyedUiState("card:releasing:a", false, false);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });
});
