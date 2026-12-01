import { LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { expect, it } from "vitest";
import {
  environmentAllows,
  environmentUnavailableReason,
  REMOTE_SURFACE_UNAVAILABLE,
  type EnvironmentSurface,
} from "./environmentCapabilities";

/** The capability matrix for a remote project; locally every surface is available. */
const REMOTE_MATRIX: Record<EnvironmentSurface, boolean> = {
  localPath: false,
  preview: false,
  workflows: false,
  computer: false,
  providers: true,
  providerSignIn: false,
  terminal: true,
  files: true,
  git: true,
  prHub: false,
  scheduledTasks: false,
  search: false,
  storage: false,
  sessionImport: false,
  phone: false,
};
const SURFACES = Object.keys(REMOTE_MATRIX) as EnvironmentSurface[];

it("allows every surface locally and only remote-capable surfaces on a remote", () => {
  for (const surface of SURFACES) {
    expect(environmentAllows(undefined, surface)).toBe(true);
    expect(environmentAllows(LOCAL_ENVIRONMENT_ID, surface)).toBe(true);
  }
  expect(
    Object.fromEntries(
      SURFACES.map((surface) => [surface, environmentAllows("a".repeat(32), surface)]),
    ),
  ).toEqual(REMOTE_MATRIX);
});

it("explains unavailable surfaces for the disabled-with-tooltip treatment", () => {
  expect(environmentUnavailableReason("a".repeat(32), "scheduledTasks")).toBe(
    REMOTE_SURFACE_UNAVAILABLE,
  );
  expect(environmentUnavailableReason("a".repeat(32), "terminal")).toBeUndefined();
  expect(environmentUnavailableReason(LOCAL_ENVIRONMENT_ID, "scheduledTasks")).toBeUndefined();
});
