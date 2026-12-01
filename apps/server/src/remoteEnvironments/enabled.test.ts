import { expect, it } from "vitest";
import { remoteEnvironmentsEnabled } from "./enabled";

it("is on by default on macOS, opt-in on Linux and off on Windows", () => {
  expect(remoteEnvironmentsEnabled("darwin", undefined)).toBe(true);
  expect(remoteEnvironmentsEnabled("darwin", "1")).toBe(true);
  expect(remoteEnvironmentsEnabled("darwin", "0")).toBe(false);
  expect(remoteEnvironmentsEnabled("linux", undefined)).toBe(false);
  expect(remoteEnvironmentsEnabled("linux", "1")).toBe(true);
  expect(remoteEnvironmentsEnabled("win32", "1")).toBe(false);
});
