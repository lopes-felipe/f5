import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processBirth } from "./processIdentity";
import { runRemoteHostCommand, waitForRemoteHoldEnd } from "./remoteHost";

// The lifecycle commands refuse to run outside Linux with glibc; Linux CI exercises them.
describe.runIf(process.platform === "linux")("remote-host lifecycle commands", () => {
  const priorUmask = process.umask();
  let home = "";
  afterEach(async () => {
    process.umask(priorUmask);
    if (home) await rm(home, { force: true, recursive: true });
  });
  const prepare = async () => {
    home = await mkdtemp(join(tmpdir(), "f5-remote-host-"));
    await chmod(home, 0o700);
    const root = join(home, ".f5", "remote");
    await mkdir(join(root, "run"), { recursive: true, mode: 0o700 });
    await chmod(join(home, ".f5"), 0o700);
    await chmod(root, 0o700);
    return root;
  };

  it("treats stop and uninstall as done when nothing was ever installed", async () => {
    home = await mkdtemp(join(tmpdir(), "f5-remote-host-"));
    await expect(runRemoteHostCommand(["stop"], { home })).resolves.toBeUndefined();
    await expect(runRemoteHostCommand(["uninstall"], { home })).resolves.toBeUndefined();
  });

  it("clears a stale server record whose process is gone", async () => {
    const root = await prepare();
    const record = join(root, "run", "server.json");
    await writeFile(record, JSON.stringify({ pid: 2 ** 22 - 1, birth: "gone" }));
    await runRemoteHostCommand(["stop"], { home });
    await expect(stat(record)).rejects.toThrow();
  });

  it("refuses to stop a live process that does not own the launcher lease", async () => {
    const root = await prepare();
    const record = join(root, "run", "server.json");
    const owner = { pid: process.pid, birth: await processBirth(process.pid) };
    await writeFile(record, JSON.stringify(owner));
    await expect(runRemoteHostCommand(["stop"], { home })).rejects.toThrow(/does not own/);
    expect(JSON.parse(await readFile(record, "utf8"))).toEqual(owner);
  });

  it("refuses uninstall while the managed server is alive", async () => {
    const root = await prepare();
    await writeFile(
      join(root, "run", "server.json"),
      JSON.stringify({ pid: process.pid, birth: await processBirth(process.pid) }),
    );
    await expect(runRemoteHostCommand(["uninstall"], { home })).rejects.toThrow(/Stop the managed/);
    await expect(stat(root)).resolves.toBeDefined();
  });

  it("refuses a hold without a managed server", async () => {
    await prepare();
    await expect(runRemoteHostCommand(["hold"], { home })).rejects.toThrow(
      /No managed remote server/,
    );
  });

  it("rejects unknown arguments before touching the host", async () => {
    await expect(runRemoteHostCommand(["ensure"], { home })).rejects.toThrow(/Usage/);
    await expect(runRemoteHostCommand(["stop", "--force"])).rejects.toThrow(/Usage/);
  });
});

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
