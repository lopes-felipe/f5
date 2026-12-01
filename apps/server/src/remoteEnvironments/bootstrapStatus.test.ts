import { expect, it } from "vitest";
import { parseBootstrapStatus, RemoteRouteError, requiredInstallBytes } from "./sshRoute";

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
});
