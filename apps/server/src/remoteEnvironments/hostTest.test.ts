import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { testRemoteHost } from "./hostTest";
import { suggestSshHosts } from "./sshConfigHosts";
import { RemoteRouteError, RemoteTransportError, type BootstrapStatus } from "./sshRoute";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const base = { installationRoot: "/tmp", cacheRoot: "/tmp/cache", profileId: "default" };
const pin = vi.fn(async () => ({
  target: "linux-x64" as const,
  url: "https://example.invalid/runtime.tar.gz",
  sha256: "a".repeat(64),
  size: 100 * 1024 ** 2,
  version: "1.0.0",
}));
const reporting =
  (status: BootstrapStatus): NonNullable<Parameters<typeof testRemoteHost>[0]["connector"]> =>
  async (input) => {
    expect(input.action).toBe("test");
    input.onTest?.(status);
    return undefined;
  };

it("reports every check after a successful probe without installing", async () => {
  const result = await testRemoteHost({
    ...base,
    host: "devbox",
    resolvePin: pin,
    connector: reporting({
      platform: "linux-x64",
      version: null,
      environmentId: null,
      glibc: "2.35",
      freeKb: 50 * 1024 * 1024,
      layers: [],
    }),
  });
  expect(result.hostKeyConsentRequired).toBe(false);
  expect(result.checks.map((check) => [check.id, check.status])).toEqual([
    ["openssh", "ok"],
    ["host-key", "ok"],
    ["sign-in", "ok"],
    ["platform", "ok"],
    ["glibc", "ok"],
    ["disk", "ok"],
    ["runtime", "ok"],
  ]);
  expect(result.checks.at(-1)?.detail).toBe(
    "Not installed; the first connection uploads about 100 MB",
  );
});

it("fails the disk check when the host lacks room for the first install", async () => {
  const result = await testRemoteHost({
    ...base,
    host: "devbox",
    resolvePin: pin,
    connector: reporting({
      platform: "linux-x64",
      version: null,
      environmentId: null,
      freeKb: 100 * 1024,
      layers: [],
    }),
  });
  expect(result.checks.find((check) => check.id === "disk")).toMatchObject({
    status: "fail",
    detail: "100 MB free; about 550 MB needed",
  });
});

it("marks the failing step, skips the rest and offers consent or a terminal command", async () => {
  const consent = await testRemoteHost({
    ...base,
    host: "vm",
    connector: async () => {
      throw new RemoteRouteError({
        status: "refused",
        outcomeClass: "host-key",
        reason: "This SSH host disables host-key checking. Explicit consent is required.",
      });
    },
  });
  expect(consent.hostKeyConsentRequired).toBe(true);
  expect(consent.command).toBe("ssh vm");
  expect(consent.checks.map((check) => check.status)).toEqual([
    "ok",
    "fail",
    "skipped",
    "skipped",
    "skipped",
    "skipped",
    "skipped",
  ]);
  const unreachable = await testRemoteHost({
    ...base,
    host: "vm",
    connector: async () => {
      throw new RemoteTransportError("The SSH connection failed or the host is unavailable.");
    },
  });
  expect(unreachable.checks[2]).toMatchObject({ id: "sign-in", status: "fail" });
  const oldLibc = await testRemoteHost({
    ...base,
    host: "vm",
    connector: async () => {
      throw new RemoteRouteError({ status: "refused", outcomeClass: "glibc", reason: "old" });
    },
  });
  expect(oldLibc.checks.find((check) => check.status === "fail")?.id).toBe("glibc");
  expect(oldLibc.command).toBeUndefined();
});

it("suggests concrete Host aliases from the config and its includes", async () => {
  const home = await mkdtemp(join(tmpdir(), "f5-ssh-config-"));
  roots.push(home);
  await mkdir(join(home, ".ssh", "config.d"), { recursive: true });
  await writeFile(
    join(home, ".ssh", "config"),
    [
      "# personal hosts",
      "Host devbox build-* !blocked",
      "  HostName devbox.example.com",
      'Host "quoted alias"',
      "Include config.d/*.conf ~/.ssh/missing",
      "Host *",
      "  ServerAliveInterval 30",
      "Include config", // A cycle is visited once.
    ].join("\n"),
  );
  await writeFile(join(home, ".ssh", "config.d", "work.conf"), "host=arm-vm\nHost x86-vm # note\n");
  await writeFile(join(home, ".ssh", "config.d", "ignored.txt"), "Host not-included\n");
  expect(await suggestSshHosts(home)).toEqual(["arm-vm", "devbox", "quoted alias", "x86-vm"]);
  expect(await suggestSshHosts(join(home, "absent"))).toEqual([]);
});
