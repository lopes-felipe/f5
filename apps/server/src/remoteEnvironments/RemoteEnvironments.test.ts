import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { RemoteEnvironments } from "./RemoteEnvironments";
import { RemoteRouteError } from "./sshRoute";

it("keeps configured environments disconnected at startup and preserves unsupported routes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "f5-environments-"));
  const connector = vi.fn(async () => {
    throw new RemoteRouteError({ status: "refused", reason: "test refusal" });
  });
  const options = {
    stateDir: directory,
    installationRoot: directory,
    profileId: "default",
    connector,
    publish: () => {},
  };
  const first = new RemoteEnvironments(options);
  const second = new RemoteEnvironments(options);
  try {
    const { id } = await first.add({
      name: "test host",
      routes: [{ kind: "future", endpoint: "unparsed" }],
    });
    await second.load();
    expect(connector).not.toHaveBeenCalled();
    expect(second.list()).toEqual([
      {
        id,
        name: "test host",
        status: "disconnected",
        routes: [{ kind: "future", endpoint: "unparsed" }],
      },
    ]);
    if (process.platform !== "win32")
      expect((await stat(join(directory, "remote-environments.json"))).mode & 0o777).toBe(0o600);
    expect(second.route(id, () => {})).toEqual({ status: 503 });
    expect(second.route("unknown", () => {})).toEqual({ status: 404 });
    await second.connect(id);
    expect(connector).toHaveBeenCalledTimes(1);
    expect(second.list()[0]).toMatchObject({ status: "refused", reason: "test refusal" });
  } finally {
    await Promise.all([first.close(), second.close()]);
    await rm(directory, { force: true, recursive: true });
  }
});
