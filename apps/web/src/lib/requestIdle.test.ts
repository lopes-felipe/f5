import { afterEach, describe, expect, it, vi } from "vitest";

import { requestIdle } from "./requestIdle";

describe("requestIdle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("uses requestIdleCallback with a timeout, and cancels through it", () => {
    const requestIdleCallback = vi.fn(() => 7);
    const cancelIdleCallback = vi.fn();
    vi.stubGlobal("window", { requestIdleCallback, cancelIdleCallback });
    const callback = vi.fn();
    const cancel = requestIdle(callback);
    expect(requestIdleCallback).toHaveBeenCalledWith(callback, { timeout: 5_000 });
    cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(7);
  });

  it("falls back to a 1 s timer that can be cancelled", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    const ran = vi.fn();
    requestIdle(ran);
    vi.advanceTimersByTime(999);
    expect(ran).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ran).toHaveBeenCalledOnce();

    const cancelled = vi.fn();
    const cancel = requestIdle(cancelled);
    cancel();
    vi.advanceTimersByTime(1_000);
    expect(cancelled).not.toHaveBeenCalled();
  });
});
