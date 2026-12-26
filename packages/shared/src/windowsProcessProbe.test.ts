import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { createWindowsProcessProbe } from "./windowsProcessProbe";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

function fakeHelper() {
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  spawn.mockReturnValue(child);
  return child;
}

const options = { timeoutMs: 5000, maxBufferBytes: 1024, env: {} };

afterEach(() => {
  vi.useRealTimers();
  spawn.mockReset();
});

it("joins split frames, reuses the process and refuses requests after closing", async () => {
  const child = fakeHelper();
  const probe = createWindowsProcessProbe("query");
  const first = probe.run("powershell.exe", [], options);
  child.stdout.write("42|1|node.exe|1|2|3|4\r\nE");
  child.stdout.write("ND\r");
  child.stdout.write("\n");
  expect(await first).toEqual({ stdout: "42|1|node.exe|1|2|3|4\r\nEND\r\n", code: 0, pid: 123 });
  const second = probe.run("powershell.exe", [], options);
  child.stdout.write("END\n");
  expect(await second).toMatchObject({ stdout: "END\n" });
  probe.close();
  await expect(probe.run("powershell.exe", [], options)).rejects.toThrow("unavailable");
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(child.kill).toHaveBeenCalledTimes(1);
});

it.each(["timeout", "exit", "abort"] as const)(
  "backs off after %s interrupts a request",
  async (failure) => {
    vi.useFakeTimers();
    const child = fakeHelper();
    const probe = createWindowsProcessProbe("query");
    const controller = new AbortController();
    const first = probe.run("powershell.exe", [], { ...options, signal: controller.signal });
    const failed = expect(first).rejects.toThrow();
    if (failure === "timeout") await vi.advanceTimersByTimeAsync(options.timeoutMs);
    else if (failure === "exit") child.emit("exit", 1);
    else controller.abort();
    await failed;
    await expect(probe.run("powershell.exe", [], options)).rejects.toThrow("unavailable");
    expect(spawn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    const next = fakeHelper();
    const recovered = probe.run("powershell.exe", [], options);
    next.stdout.write("END\n");
    await expect(recovered).resolves.toMatchObject({ code: 0 });
    expect(spawn).toHaveBeenCalledTimes(2);
    probe.close();
  },
);
