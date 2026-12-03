import { describe, expect, it } from "vitest";
import {
  parseBootstrapStatus,
  parseUpdateOutcome,
  planRuntimeUpdate,
  RemoteRouteError,
  requiredInstallBytes,
} from "./sshRoute";

const LAYER = "a".repeat(64);
const report = (fields: Record<string, unknown>) =>
  JSON.stringify({
    platform: "linux-x64",
    version: "1.0.0",
    environmentId: null,
    glibc: "2.35",
    freeKb: 1024,
    layers: [LAYER],
    staged: null,
    ...fields,
  });
const refusal = (fields: Record<string, unknown>) => {
  try {
    parseBootstrapStatus(report(fields));
  } catch (error) {
    return error instanceof RemoteRouteError ? error.state : error;
  }
  return undefined;
};

it("reads layers, free space and a staged runtime from the bootstrap status", () => {
  expect(parseBootstrapStatus(report({ staged: "1.0.1" }))).toEqual({
    platform: "linux-x64",
    version: "1.0.0",
    environmentId: null,
    glibc: "2.35",
    freeKb: 1024,
    layers: [LAYER],
    staged: "1.0.1",
  });
  // Bootstraps before layered installs report none of the new fields.
  expect(
    parseBootstrapStatus(
      JSON.stringify({ platform: "linux-arm64", version: null, environmentId: null }),
    ),
  ).toEqual({ platform: "linux-arm64", version: null, environmentId: null, layers: [] });
  expect(parseBootstrapStatus(report({ layers: ["../x", 3], freeKb: -1 })).layers).toEqual([]);
});

it("refuses glibc older than the bundled Node needs", () => {
  expect(refusal({ glibc: "2.27" })).toMatchObject({ status: "refused", outcomeClass: "glibc" });
  expect(refusal({ glibc: "1.99" })).toMatchObject({ outcomeClass: "glibc" });
  expect(refusal({ glibc: "2.28" })).toBeUndefined();
  expect(refusal({ glibc: "3.0" })).toBeUndefined();
  // An unreadable version is left to the runtime preflight.
  expect(refusal({ glibc: "unknown" })).toBeUndefined();
});

it("refuses unsupported platforms and malformed reports", () => {
  expect(refusal({ platform: "linux-riscv64" })).toMatchObject({ outcomeClass: "platform" });
  expect(() => parseBootstrapStatus("not json")).toThrow(RemoteRouteError);
});

it("estimates install space from transfer and expanded bytes plus 10%", () => {
  expect(requiredInstallBytes(100, 300)).toBe(550);
  expect(requiredInstallBytes(10, 0)).toBe(22);
  // Resumed chunks already take space on the host, so only the missing part is budgeted.
  expect(requiredInstallBytes(100, 300, 60)).toBe(484);
  expect(requiredInstallBytes(100, 300, 500)).toBe(440);
});

it("reports the last rolled-back version", () => {
  expect(parseBootstrapStatus(report({ rolledBack: "1.2.0" })).rolledBack).toBe("1.2.0");
  expect(parseBootstrapStatus(report({ rolledBack: null })).rolledBack).toBeUndefined();
});

it("reads the launcher outcome from update-status output", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  expect(
    parseUpdateOutcome(
      `pending.json: {}\noutcome.json: {"id":"${id}","outcome":"rolled-back","version":"1.2.0"}\n`,
    ),
  ).toEqual({ id, outcome: "rolled-back", version: "1.2.0" });
  expect(parseUpdateOutcome("outcome.json: not json")).toBeUndefined();
  expect(parseUpdateOutcome("")).toBeUndefined();
});

describe("planRuntimeUpdate", () => {
  const base = {
    reconnect: false,
    autoUpdate: "idle" as const,
    serverVersion: "1.0.0",
    pinnedVersion: "1.1.0",
    policy: "compatible" as const,
  };

  it("never downgrades or touches an up-to-date remote", () => {
    expect(planRuntimeUpdate({ ...base, pinnedVersion: "1.0.0" })).toEqual({ kind: "none" });
    expect(planRuntimeUpdate({ ...base, pinnedVersion: "0.9.0", action: "update" })).toEqual({
      kind: "none",
    });
  });

  it("applies this build's staged runtime only after the host confirms it is idle", () => {
    expect(planRuntimeUpdate({ ...base, staged: "1.1.0" })).toEqual({
      kind: "apply",
      version: "1.1.0",
      mode: "auto",
    });
    // A compatible remote without a staged runtime connects and stages in the background.
    expect(planRuntimeUpdate(base)).toEqual({ kind: "none" });
  });

  it("never applies another build's staged runtime", () => {
    // A newer runtime staged by another workstation may not accept this client.
    expect(planRuntimeUpdate({ ...base, staged: "2.0.0" })).toEqual({ kind: "none" });
    // An older staged runtime would need a second restart to reach this build.
    expect(planRuntimeUpdate({ ...base, staged: "1.0.5", policy: "update-required" })).toEqual({
      kind: "install",
      mode: "auto",
    });
  });

  it("does not update automatically on a retry, when off, or to a rolled-back version", () => {
    const staged = { ...base, staged: "1.1.0", policy: "update-required" as const };
    expect(planRuntimeUpdate({ ...staged, reconnect: true })).toEqual({ kind: "none" });
    expect(planRuntimeUpdate({ ...staged, autoUpdate: "off" })).toEqual({ kind: "none" });
    expect(planRuntimeUpdate({ ...staged, rolledBack: "1.1.0" })).toEqual({ kind: "none" });
  });

  it("stages and then applies when idle for a remote below the window", () => {
    expect(planRuntimeUpdate({ ...base, policy: "update-required" })).toEqual({
      kind: "install",
      mode: "auto",
    });
  });

  it("updates on request, reusing this build's staged runtime", () => {
    expect(planRuntimeUpdate({ ...base, action: "update", staged: "1.1.0" })).toEqual({
      kind: "apply",
      version: "1.1.0",
      mode: "now",
    });
    // An explicit update may retry a version that rolled back once, and works on a retry.
    expect(
      planRuntimeUpdate({ ...base, action: "update", rolledBack: "1.1.0", reconnect: true }),
    ).toEqual({ kind: "install", mode: "now" });
    expect(planRuntimeUpdate({ ...base, action: "stop", staged: "1.1.0" })).toEqual({
      kind: "none",
    });
  });
});
