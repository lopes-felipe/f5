import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { RemoteEnvironments } from "./RemoteEnvironments";
import { RemoteRouteError } from "./sshRoute";

it("invalidates queued and active connects when the user disconnects", async () => {
  const directory = await mkdtemp(join(tmpdir(), "f5-environments-"));
  const connector = vi.fn(
    async ({ signal }: Parameters<typeof import("./sshRoute").connectSshRoute>[0]) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return undefined;
    },
  );
  const service = new RemoteEnvironments({
    stateDir: directory,
    installationRoot: directory,
    profileId: "default",
    connector,
    publish: () => {},
  });
  try {
    const { id } = await service.add({ name: "host", routes: [{ kind: "ssh", host: "host" }] });
    const first = service.connect(id);
    await vi.waitFor(() => expect(connector).toHaveBeenCalledOnce());
    const queued = service.connect(id);
    await Promise.all([first, queued, service.disconnect(id)]);
    expect(connector).toHaveBeenCalledOnce();
    expect(service.list()[0]?.status).toBe("disconnected");
  } finally {
    await service.close();
    await rm(directory, { force: true, recursive: true });
  }
});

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
