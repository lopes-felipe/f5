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
    "Not installed; the first connection installs about 100 MB",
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
      const error = new RemoteRouteError({
        status: "refused",
        outcomeClass: "host-key",
        reason: "Reworded policy message",
      });
      // The typed flag, not the message text, shows the consent switch.
      error.hostKeyConsentRequired = true;
      throw error;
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

it("reports failures after sign-in as runtime failures without a terminal command", async () => {
  // A bootstrap that cannot install (read-only home, noexec) throws a plain error.
  const bootstrap = await testRemoteHost({
    ...base,
    host: "vm",
    connector: async () => {
      throw new Error("Could not install the remote bootstrap.");
    },
  });
  expect(bootstrap.checks.map((check) => [check.id, check.status])).toEqual([
    ["openssh", "ok"],
    ["host-key", "ok"],
    ["sign-in", "ok"],
    ["platform", "ok"],
    ["glibc", "ok"],
    ["disk", "ok"],
    ["runtime", "fail"],
  ]);
  expect(bootstrap.command).toBeUndefined();
  expect(bootstrap.hostKeyConsentRequired).toBe(false);
  const slow = await testRemoteHost({
    ...base,
    host: "vm",
    timeoutMs: 10,
    connector: (input) =>
      new Promise((_, reject) =>
        input.signal.addEventListener("abort", () => reject(input.signal.reason)),
      ),
  });
  expect(slow.checks.find((check) => check.status === "fail")).toMatchObject({
    id: "runtime",
    detail: "The checks did not finish within a minute.",
  });
  expect(slow.command).toBeUndefined();
});

it("refuses a host F5 cannot pass to ssh before running anything", async () => {
  const connector = vi.fn();
  for (const host of ["dev box", "-oProxyCommand=x", "a;b", "$(id)", "host:22"])
    await expect(testRemoteHost({ ...base, host, connector })).rejects.toThrow(
      "Invalid SSH host or alias.",
    );
  expect(connector).not.toHaveBeenCalled();
});

it("needs no space or pin on an up-to-date host and marks estimates without a pin", async () => {
  const resolvePin = vi.fn(async () => pin());
  const current = await testRemoteHost({
    ...base,
    host: "devbox",
    resolvePin,
    connector: reporting({
      platform: "linux-x64",
      version: "99.0.0",
      environmentId: null,
      freeKb: 1024,
      layers: [],
    }),
  });
  expect(current.checks.find((check) => check.id === "disk")).toMatchObject({ status: "ok" });
  expect(resolvePin).not.toHaveBeenCalled();
  const offline = await testRemoteHost({
    ...base,
    host: "devbox",
    resolvePin: async () => {
      throw new Error("offline");
    },
    connector: reporting({
      platform: "linux-x64",
      version: null,
      environmentId: null,
      freeKb: 100 * 1024,
      layers: [],
    }),
  });
  expect(offline.checks.find((check) => check.id === "disk")).toMatchObject({
    status: "warn",
    detail: expect.stringContaining("(estimated)"),
  });
  expect(offline.checks.at(-1)?.detail).toContain("(estimated)");
});

it("fails the host-key check, not sign-in, when ssh -G cannot read the config", async () => {
  const result = await testRemoteHost({
    ...base,
    host: "vm",
    connector: async () => {
      const error = new RemoteRouteError({
        status: "refused",
        outcomeClass: "transport",
        reason: "SSH could not read the configuration for vm.",
      });
      error.configUnreadable = true;
      throw error;
    },
  });
  expect(result.checks.map((check) => [check.id, check.status])).toEqual([
    ["openssh", "ok"],
    ["host-key", "fail"],
    ["sign-in", "skipped"],
    ["platform", "skipped"],
    ["glibc", "skipped"],
    ["disk", "skipped"],
    ["runtime", "skipped"],
  ]);
  expect(result.command).toBe("ssh vm");
});

it("propagates a cancel during the pin lookup and never starts one after the deadline", async () => {
  const status: BootstrapStatus = {
    platform: "linux-x64",
    version: null,
    environmentId: null,
    freeKb: 1024 * 1024,
    layers: [],
  };
  const controller = new AbortController();
  const pending = testRemoteHost({
    ...base,
    host: "devbox",
    signal: controller.signal,
    resolvePin: () => {
      controller.abort(new Error("shutdown"));
      return new Promise(() => {});
    },
    connector: reporting(status),
  });
  await expect(pending).rejects.toThrow("shutdown");
  // The connector reports, then outlives the deadline while SSH cleans up.
  const resolvePin = vi.fn(async () => pin());
  const late = await testRemoteHost({
    ...base,
    host: "devbox",
    timeoutMs: 5,
    resolvePin,
    connector: async (input) => {
      input.onTest?.(status);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return undefined;
    },
  });
  expect(resolvePin).not.toHaveBeenCalled();
  expect(late.checks.at(-1)?.detail).toContain("(estimated)");
});

it("checks an older runtime against the full archive, warning when the app layer may fit", async () => {
  const older = (freeKb: number, layers: readonly string[]) =>
    testRemoteHost({
      ...base,
      host: "devbox",
      resolvePin: pin,
      connector: reporting({
        platform: "linux-x64",
        version: "0.0.1",
        environmentId: null,
        freeKb,
        layers,
      }),
    }).then((result) => result.checks.find((check) => check.id === "disk"));
  // No base layer: only the full archive can install, about 550 MB for a 100 MB pin.
  expect(await older(200 * 1024, [])).toMatchObject({
    status: "fail",
    detail: "200 MB free; about 550 MB needed",
  });
  // A base layer may let an upload send only the app layer, so it warns instead.
  expect(await older(200 * 1024, ["base"])).toMatchObject({
    status: "warn",
    detail: "200 MB free; about 550 MB needed, unless only the app layer is uploaded",
  });
  expect(await older(10 * 1024, ["base"])).toMatchObject({ status: "fail" });
  expect(await older(600 * 1024, [])).toMatchObject({ status: "ok" });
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
      // A "#" inside quotes is part of the path, and only the first "=" ends the keyword.
      'Include "extra/team #1.conf" # trailing comment',
      "Include=extra/team=work.conf",
    ].join("\n"),
  );
  await writeFile(join(home, ".ssh", "config.d", "work.conf"), "host=arm-vm\nHost x86-vm # note\n");
  await writeFile(join(home, ".ssh", "config.d", "ignored.txt"), "Host not-included\n");
  await mkdir(join(home, ".ssh", "extra"), { recursive: true });
  await writeFile(join(home, ".ssh", "extra", "team #1.conf"), "Host hash-vm\n");
  await writeFile(join(home, ".ssh", "extra", "team=work.conf"), "Host equals-vm\n");
  // A quoted alias with a space can never reach ssh through F5, so it is not offered.
  expect(await suggestSshHosts(home)).toEqual([
    "arm-vm",
    "devbox",
    "equals-vm",
    "hash-vm",
    "x86-vm",
  ]);
  expect(await suggestSshHosts(join(home, "absent"))).toEqual([]);
});
