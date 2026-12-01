import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteEnvironmentView } from "@t3tools/contracts";
import { expect, it } from "vitest";
import { readRemoteEnvironmentDiagnostics, remoteEnvironmentDoctorChecks } from "./doctor";

const row = (overrides: Partial<RemoteEnvironmentView>): RemoteEnvironmentView => ({
  id: "a".repeat(32),
  name: "build box",
  routes: [{ kind: "ssh", host: "build" }],
  status: "disconnected",
  ...overrides,
});

it("reports OpenSSH, the agent socket and each remote's last state", () => {
  const checks = remoteEnvironmentDoctorChecks({
    rows: [
      row({ status: "connected", version: "0.1.14", lastConnectedAt: "2026-12-01T10:00:00Z" }),
      row({
        id: "b".repeat(32),
        name: "old box",
        status: "refused",
        reason: "Host-key verification failed.",
        outcomeClass: "host-key",
      }),
      row({ id: "c".repeat(32), name: "stale", status: "update-required" }),
    ],
    localVersion: "0.1.15",
    sshVersionOutput: "OpenSSH_9.8p1, LibreSSL 3.3.6",
    env: { SSH_AUTH_SOCK: "/tmp/agent" },
  });
  expect(checks.map(({ id, status }) => [id, status])).toEqual([
    ["remote.openssh", "ok"],
    ["remote.ssh-agent", "ok"],
    ["remote.environment." + "a".repeat(32), "ok"],
    ["remote.environment." + "b".repeat(32), "error"],
    ["remote.environment." + "c".repeat(32), "warn"],
  ]);
  expect(checks[2]?.summary).toBe(
    "build: connected, last connected 2026-12-01T10:00:00Z, host v0.1.14, local v0.1.15.",
  );
  expect(checks[3]).toMatchObject({ hint: "Host-key verification failed." });
  expect(checks[3]?.summary).toContain("last outcome host-key");
});

it("flags an old or missing OpenSSH as an error only when remotes exist", () => {
  const without = remoteEnvironmentDoctorChecks({
    rows: [],
    localVersion: "1",
    sshVersionOutput: null,
    env: {},
  });
  expect(without.map((check) => check.status)).toEqual(["warn", "ok"]);
  const withRemote = remoteEnvironmentDoctorChecks({
    rows: [row({})],
    localVersion: "1",
    sshVersionOutput: "OpenSSH_8.6p1",
    env: {},
  });
  expect(withRemote.slice(0, 2).map((check) => check.status)).toEqual(["error", "warn"]);
});

it("collects records and transitions for a support bundle", async () => {
  const directory = await mkdtemp(join(tmpdir(), "f5-remote-doctor-"));
  try {
    expect(await readRemoteEnvironmentDiagnostics(directory)).toBeUndefined();
    await writeFile(join(directory, "remote-environments.json"), JSON.stringify([{ id: "x" }]));
    await mkdir(join(directory, "remote"));
    await writeFile(
      join(directory, "remote", "transitions.json"),
      JSON.stringify([{ id: "x", status: "connected" }]),
    );
    expect(await readRemoteEnvironmentDiagnostics(directory)).toEqual({
      records: [{ id: "x" }],
      transitions: [{ id: "x", status: "connected" }],
    });
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
