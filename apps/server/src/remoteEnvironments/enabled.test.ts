import { describe, expect, it } from "vitest";
import { remoteEnvironmentsEnabled, remoteEnvironmentsFlag } from "./enabled";

// Every case passes its own environment, so the launcher's variables never leak in.
describe("remoteEnvironmentsEnabled", () => {
  it("is on by default on macOS, opt-in on Linux and off on Windows", () => {
    expect(remoteEnvironmentsEnabled("darwin", {})).toBe(true);
    expect(remoteEnvironmentsEnabled("darwin", { F5_REMOTE_ENVIRONMENTS: "0" })).toBe(false);
    expect(remoteEnvironmentsEnabled("linux", {})).toBe(false);
    expect(remoteEnvironmentsEnabled("linux", { F5_REMOTE_ENVIRONMENTS: "1" })).toBe(true);
    expect(remoteEnvironmentsEnabled("win32", { F5_REMOTE_ENVIRONMENTS: "1" })).toBe(false);
  });

  it("accepts the usual spellings and keeps the experimental name as an alias", () => {
    for (const value of ["0", "false", "OFF", " no "])
      expect(remoteEnvironmentsEnabled("darwin", { F5_REMOTE_ENVIRONMENTS: value })).toBe(false);
    for (const value of ["1", "true", "On", "yes"])
      expect(remoteEnvironmentsEnabled("linux", { F5_REMOTE_ENVIRONMENTS: value })).toBe(true);
    expect(remoteEnvironmentsEnabled("darwin", { F5_EXPERIMENTAL_REMOTE_ENVIRONMENTS: "0" })).toBe(
      false,
    );
    expect(remoteEnvironmentsEnabled("linux", { F5_EXPERIMENTAL_REMOTE_ENVIRONMENTS: "1" })).toBe(
      true,
    );
  });

  it("prefers the neutral name and ignores empty or unknown values", () => {
    expect(
      remoteEnvironmentsFlag({
        F5_REMOTE_ENVIRONMENTS: "1",
        F5_EXPERIMENTAL_REMOTE_ENVIRONMENTS: "0",
      }),
    ).toBe(true);
    expect(remoteEnvironmentsFlag({ F5_REMOTE_ENVIRONMENTS: "" })).toBeUndefined();
    expect(remoteEnvironmentsFlag({ F5_REMOTE_ENVIRONMENTS: "maybe" })).toBeUndefined();
    expect(
      remoteEnvironmentsFlag({
        F5_REMOTE_ENVIRONMENTS: " ",
        F5_EXPERIMENTAL_REMOTE_ENVIRONMENTS: "0",
      }),
    ).toBe(false);
  });
});
