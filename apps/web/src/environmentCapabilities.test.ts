import { LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { expect, it } from "vitest";
import { environmentAllows } from "./environmentCapabilities";

const SURFACES = [
  "localPath",
  "preview",
  "workflows",
  "computer",
  "providers",
  "terminal",
  "files",
  "git",
] as const;

it("allows every surface locally and only remote-capable surfaces on a remote", () => {
  for (const surface of SURFACES) {
    expect(environmentAllows(undefined, surface)).toBe(true);
    expect(environmentAllows(LOCAL_ENVIRONMENT_ID, surface)).toBe(true);
  }
  expect(
    Object.fromEntries(
      SURFACES.map((surface) => [surface, environmentAllows("a".repeat(32), surface)]),
    ),
  ).toEqual({
    localPath: false,
    preview: false,
    workflows: false,
    computer: false,
    providers: true,
    terminal: true,
    files: true,
    git: true,
  });
});
