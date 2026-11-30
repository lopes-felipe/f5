import { expect, it, vi } from "vitest";
import { waitForShutdownCleanup, withShutdownSpan } from "./shutdownTrace";

it("reports whether shutdown cleanup succeeds, rejects, or times out", async () => {
  vi.useFakeTimers();
  try {
    await expect(waitForShutdownCleanup([Promise.resolve(), undefined], 6000)).resolves.toBe("ok");
    await expect(
      waitForShutdownCleanup([Promise.reject(new Error("stop failed"))], 6000),
    ).resolves.toBe("error");
    const pending = waitForShutdownCleanup([new Promise(() => {})], 6000);
    await vi.advanceTimersByTimeAsync(6000);
    await expect(pending).resolves.toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("logs a pending phase and its completion without changing the result", async () => {
  const log = vi.fn();
  let resolvePhase!: (value: string) => void;
  const pending = new Promise<string>((resolve) => {
    resolvePhase = resolve;
  });
  const traced = withShutdownSpan(log, "desktop.backend.stop", () => pending, "pid=42");
  expect(log.mock.calls).toEqual([["shutdown span=desktop.backend.stop phase=start pid=42"]]);

  resolvePhase("stopped");
  await expect(traced).resolves.toBe("stopped");
  expect(log).toHaveBeenLastCalledWith(
    expect.stringMatching(
      /^shutdown span=desktop\.backend\.stop phase=end status=ok ms=\d+ pid=42$/,
    ),
  );
});

it("logs the failed phase and preserves its error", async () => {
  const log = vi.fn();
  const error = new Error("stop failed");
  await expect(
    withShutdownSpan(log, "desktop.backend.stop", () => Promise.reject(error)),
  ).rejects.toBe(error);
  expect(log).toHaveBeenLastCalledWith(
    expect.stringMatching(/^shutdown span=desktop\.backend\.stop phase=end status=error ms=\d+$/),
  );
});
