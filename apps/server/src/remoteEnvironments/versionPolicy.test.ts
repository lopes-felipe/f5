import { F5_PROTOCOL_MIN_CLIENT, F5_PROTOCOL_VERSION } from "@t3tools/contracts";
import { expect, it } from "vitest";
import { protocolAccepted } from "../wsServer/protocol";
import { awaitRuntimeSwitch, RemoteRouteError, remoteVersionPolicy } from "./sshRoute";

const local = { protocolVersion: 60, minServerProtocolVersion: 57 };

it("connects any remote inside the window and names the side that must update", () => {
  expect(remoteVersionPolicy({ protocolVersion: 60, minClientProtocolVersion: 60 }, local)).toBe(
    "compatible",
  );
  // An older remote inside the window keeps working without an upload.
  expect(remoteVersionPolicy({ protocolVersion: 57, minClientProtocolVersion: 55 }, local)).toBe(
    "compatible",
  );
  expect(remoteVersionPolicy({ protocolVersion: 56, minClientProtocolVersion: 55 }, local)).toBe(
    "update-required",
  );
  // A newer remote that still accepts this client connects; one that does not asks for F5.
  expect(remoteVersionPolicy({ protocolVersion: 63, minClientProtocolVersion: 58 }, local)).toBe(
    "compatible",
  );
  expect(remoteVersionPolicy({ protocolVersion: 63, minClientProtocolVersion: 61 }, local)).toBe(
    "client-outdated",
  );
});

it("requires an exact match from a remote that reports no client floor", () => {
  // A pre-window runtime accepts only its own protocol, even inside this client's window.
  expect(remoteVersionPolicy({ protocolVersion: 58 }, local)).toBe("update-required");
  expect(remoteVersionPolicy({ protocolVersion: 62 }, local)).toBe("client-outdated");
  expect(remoteVersionPolicy({ protocolVersion: 60 }, local)).toBe("compatible");
});

it("admits clients inside the window only on a managed remote runtime", () => {
  const current = String(F5_PROTOCOL_VERSION);
  const remote = { window: true };
  expect(protocolAccepted(current, undefined, remote)).toBe(true);
  expect(protocolAccepted(current, String(F5_PROTOCOL_MIN_CLIENT), remote)).toBe(true);
  expect(protocolAccepted(String(F5_PROTOCOL_VERSION + 3), current, remote)).toBe(true);
  expect(protocolAccepted(String(F5_PROTOCOL_MIN_CLIENT - 1), "0", remote)).toBe(false);
  expect(protocolAccepted(current, String(F5_PROTOCOL_VERSION + 1), remote)).toBe(false);
  for (const bad of [undefined, "", "55.0", "-1", ["55"], "5".repeat(10)])
    expect(protocolAccepted(bad, undefined, remote)).toBe(false);
  expect(protocolAccepted(current, "x", remote)).toBe(false);
});

it("requires an exact match from pre-window clients, even inside the server's window", () => {
  const remote = { window: true };
  expect(protocolAccepted(String(F5_PROTOCOL_VERSION + 3), undefined, remote)).toBe(false);
  expect(protocolAccepted(String(F5_PROTOCOL_VERSION - 1), undefined, remote)).toBe(false);
});

it("keeps local admission exact so a stale renderer reloads", () => {
  const local = { window: false };
  const current = String(F5_PROTOCOL_VERSION);
  expect(protocolAccepted(current, String(F5_PROTOCOL_MIN_CLIENT), local)).toBe(true);
  expect(protocolAccepted(current, undefined, local)).toBe(true);
  expect(protocolAccepted(String(F5_PROTOCOL_VERSION + 1), current, local)).toBe(false);
  expect(protocolAccepted(String(F5_PROTOCOL_VERSION - 1), "0", local)).toBe(false);
});

it("fails an update when the old runtime keeps answering", async () => {
  let clock = 0;
  const old = { version: "0.1.14", platform: "linux-x64", activeTurns: 0 };
  const stalled = awaitRuntimeSwitch(
    old,
    "0.1.15",
    async () => {
      clock += 500;
      return old;
    },
    2_000,
    () => clock,
  );
  await expect(stalled).rejects.toBeInstanceOf(RemoteRouteError);
  await expect(stalled).rejects.toMatchObject({
    state: { status: "error", outcomeClass: "runtime", version: "0.1.14" },
  });
  const updated = { ...old, version: "0.1.15" };
  let polls = 0;
  await expect(
    awaitRuntimeSwitch(old, "0.1.15", async () => (++polls === 2 ? updated : undefined)),
  ).resolves.toBe(updated);
});
