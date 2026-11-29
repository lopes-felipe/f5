import { expect, it, vi } from "vitest";
import { withShutdownSpan } from "./shutdownTrace";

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
