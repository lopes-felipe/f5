import { F5_PROTOCOL_MIN_CLIENT, F5_PROTOCOL_VERSION } from "@t3tools/contracts";
import { expect, it } from "vitest";
import { protocolAccepted } from "../wsServer/protocol";
import { remoteVersionPolicy } from "./sshRoute";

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

it("accepts clients inside the window and pre-window clients only on an exact match", () => {
  const current = String(F5_PROTOCOL_VERSION);
  expect(protocolAccepted(current)).toBe(true);
  expect(protocolAccepted(current, String(F5_PROTOCOL_MIN_CLIENT))).toBe(true);
  expect(protocolAccepted(String(F5_PROTOCOL_VERSION + 3), current)).toBe(true);
  expect(protocolAccepted(String(F5_PROTOCOL_VERSION + 3))).toBe(false);
  expect(protocolAccepted(String(F5_PROTOCOL_MIN_CLIENT - 1), "0")).toBe(false);
  expect(protocolAccepted(current, String(F5_PROTOCOL_VERSION + 1))).toBe(false);
  for (const bad of [undefined, "", "55.0", "-1", ["55"], "5".repeat(10)])
    expect(protocolAccepted(bad)).toBe(false);
});
