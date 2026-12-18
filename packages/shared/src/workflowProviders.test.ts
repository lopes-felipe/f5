import { describe, expect, it } from "vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import {
  READ_ONLY_WORKFLOW_UNCERTIFIED_ANTIGRAVITY_MESSAGE,
  driverSupportsReadOnlyWorkflowTurns,
  providerSupportsReadOnlyWorkflow,
  readOnlyWorkflowUnsupportedReason,
  runtimeBuildTarget,
  type WorkflowProviderSnapshot,
} from "./workflowProviders";

const antigravity = (readOnlyWorkflowTurns: boolean | undefined): WorkflowProviderSnapshot =>
  ({
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    ...(readOnlyWorkflowTurns === undefined
      ? {}
      : { runtimeCapabilities: { readOnlyWorkflowTurns } }),
  }) as WorkflowProviderSnapshot;

describe("read-only workflow providers", () => {
  it("never certifies Grok or Muse, and certifies Antigravity 1.5.15–1.5.25 on darwin-arm64 only", () => {
    expect(driverSupportsReadOnlyWorkflowTurns("grok", "1.0.0", "darwin-arm64")).toBe(false);
    expect(driverSupportsReadOnlyWorkflowTurns("muse", "1.0.0", "darwin-arm64")).toBe(false);
    expect(driverSupportsReadOnlyWorkflowTurns("antigravity", "1.5.15", "darwin-arm64")).toBe(true);
    expect(driverSupportsReadOnlyWorkflowTurns("antigravity", "1.5.25", "darwin-arm64")).toBe(true);
    for (const version of ["1.5.26", "1.5.26-beta", "1.5.32", "1.6.0", "2.0.0"])
      expect(driverSupportsReadOnlyWorkflowTurns("antigravity", version, "darwin-arm64")).toBe(
        false,
      );
    expect(driverSupportsReadOnlyWorkflowTurns("antigravity", "1.5.13", "darwin-arm64")).toBe(
      false,
    );
    expect(driverSupportsReadOnlyWorkflowTurns("antigravity", "1.5.15", "darwin-x64")).toBe(false);
    expect(driverSupportsReadOnlyWorkflowTurns("antigravity", "1.5.15", "linux-arm64")).toBe(false);
    expect(driverSupportsReadOnlyWorkflowTurns("antigravity", null, "darwin-arm64")).toBe(false);
    expect(driverSupportsReadOnlyWorkflowTurns("codex", null, undefined)).toBe(true);
  });

  it("keys certification on platform and architecture", () => {
    expect(runtimeBuildTarget()).toBe(`${process.platform}-${process.arch}`);
  });

  it("follows the Antigravity instance's reported capability", () => {
    expect(providerSupportsReadOnlyWorkflow("antigravity", [antigravity(true)])).toBe(true);
    expect(providerSupportsReadOnlyWorkflow("antigravity", [antigravity(false)])).toBe(false);
    expect(providerSupportsReadOnlyWorkflow("antigravity", [antigravity(undefined)])).toBe(false);
    expect(providerSupportsReadOnlyWorkflow("antigravity", [])).toBe(false);
    expect(providerSupportsReadOnlyWorkflow("codex", [])).toBe(true);
    expect(providerSupportsReadOnlyWorkflow("grok", [])).toBe(false);
  });

  it("explains why a provider is unavailable", () => {
    expect(readOnlyWorkflowUnsupportedReason("antigravity", [antigravity(false)])).toBe(
      READ_ONLY_WORKFLOW_UNCERTIFIED_ANTIGRAVITY_MESSAGE,
    );
    expect(readOnlyWorkflowUnsupportedReason("muse", [])).toBe(
      "This provider cannot enforce read-only workflow turns.",
    );
    expect(readOnlyWorkflowUnsupportedReason("claudeAgent", [])).toBeNull();
  });
});
