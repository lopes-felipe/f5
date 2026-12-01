import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { waitForRemoteHoldEnd } from "./remoteHost";

it("releases a remote hold when its SSH input closes", async () => {
  const input = new PassThrough();
  const hold = waitForRemoteHoldEnd(input, 60_000);
  input.end();
  await expect(hold).resolves.toBeUndefined();
  expect(input.listenerCount("data")).toBe(0);
});

it("renews a remote hold on a ping and releases it after a full silent interval", async () => {
  vi.useFakeTimers();
  try {
    const input = new PassThrough();
    const released = vi.fn();
    const hold = waitForRemoteHoldEnd(input, 60_000).then(released);
    await vi.advanceTimersByTimeAsync(59_000);
    input.write("ping\n");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(released).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await hold;
    expect(released).toHaveBeenCalledOnce();
    expect(input.listenerCount("data")).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
