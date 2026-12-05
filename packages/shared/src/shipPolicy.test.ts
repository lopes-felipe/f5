import { DEFAULT_SERVER_SETTINGS, ProjectId, ServerSettings, ShipPolicy } from "@t3tools/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { resolveProjectSettings } from "./projectSettings";
import { applyServerSettingsPatch } from "./serverSettings";
import {
  buildDeliveryPolicyLine,
  shipPolicyExclusion,
  shipPolicyMerges,
  shipPolicyReviews,
  withShipPolicyOverride,
  withoutShipPolicyField,
} from "./shipPolicy";

const decode = Schema.decodeUnknownSync(ShipPolicy);
const projectId = ProjectId.make("project-1");
const slot = { provider: "codex" as const, model: "gpt-6.2-sol" };

describe("ShipPolicy", () => {
  it("decodes defaults: off until opted in, three rounds, release and no-automerge excluded", () => {
    expect(decode({})).toEqual({
      mode: "off",
      reviewPreset: null,
      maxSweepRounds: 3,
      excludeLabels: ["no-automerge"],
      excludeBranchPrefixes: ["release/"],
    });
    expect(DEFAULT_SERVER_SETTINGS.shipPolicy.mode).toBe("off");
    expect(() => decode({ maxSweepRounds: 0 })).toThrow();
  });

  it("is never read from a checked-in file, but a project override wins", () => {
    const checkedIn = resolveProjectSettings({
      projectId,
      checkedIn: { shipPolicy: decode({ mode: "pr-review-merge" }) },
    });
    expect(checkedIn.settings.shipPolicy.mode).toBe("off");
    expect(checkedIn.sources.shipPolicy).toBe("default");

    const global = Schema.decodeUnknownSync(ServerSettings)({
      projectSettingsOverrides: { [projectId]: { shipPolicy: { mode: "pr-review-merge" } } },
    });
    const overridden = resolveProjectSettings({ global, projectId });
    expect(overridden.settings.shipPolicy.mode).toBe("pr-review-merge");
    expect(overridden.sources.shipPolicy).toBe("project");
  });

  it("replaces lists and the preset in a global patch instead of merging them by index", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      shipPolicy: decode({
        excludeLabels: ["a", "b"],
        reviewPreset: {
          reviewerA: { ...slot, modelOptions: { codex: { reasoningEffort: "high" } } },
          reviewerB: slot,
          consolidation: slot,
        },
      }),
    };
    const next = applyServerSettingsPatch(current, {
      shipPolicy: {
        excludeLabels: ["c"],
        reviewPreset: { reviewerA: slot, reviewerB: slot, consolidation: slot },
      },
    });
    expect(next.shipPolicy.excludeLabels).toEqual(["c"]);
    expect(next.shipPolicy.reviewPreset?.reviewerA).toEqual(slot);
    expect(next.shipPolicy.mode).toBe("off");
  });

  it("resolves a project override field by field, so unset fields follow the global policy", () => {
    const global = Schema.decodeUnknownSync(ServerSettings)({
      shipPolicy: { mode: "pr", maxSweepRounds: 5 },
      projectSettingsOverrides: {
        [projectId]: {
          shipPolicy: { reviewPreset: { reviewerA: slot, reviewerB: slot, consolidation: slot } },
        },
      },
    });
    const resolved = resolveProjectSettings({ global, projectId }).settings.shipPolicy;
    expect(resolved.mode).toBe("pr");
    expect(resolved.maxSweepRounds).toBe(5);
    expect(resolved.reviewPreset?.consolidation).toEqual(slot);

    // A global change still reaches the project, including turning delivery off.
    const off = applyServerSettingsPatch(global, { shipPolicy: { mode: "off" } });
    expect(resolveProjectSettings({ global: off, projectId }).settings.shipPolicy.mode).toBe("off");
  });

  it("changes one field of a project override and keeps the project's other overrides", () => {
    const overrides = {
      defaultRuntimeMode: "approval-required" as const,
      shipPolicy: { mode: "pr" as const },
    };
    const preset = { reviewerA: slot, reviewerB: slot, consolidation: slot };
    const next = withShipPolicyOverride(overrides, { reviewPreset: preset });
    expect(next).toEqual({
      defaultRuntimeMode: "approval-required",
      shipPolicy: { mode: "pr", reviewPreset: preset },
    });
    // Saved through the real patch path, the other override survives.
    const global = Schema.decodeUnknownSync(ServerSettings)({
      projectSettingsOverrides: { [projectId]: overrides },
    });
    const saved = applyServerSettingsPatch(global, {
      projectSettingsOverrides: { [projectId]: next },
    });
    expect(saved.projectSettingsOverrides[projectId]?.defaultRuntimeMode).toBe("approval-required");

    expect(withoutShipPolicyField(next, "mode")).toEqual({
      defaultRuntimeMode: "approval-required",
      shipPolicy: { reviewPreset: preset },
    });
    expect(withoutShipPolicyField({ shipPolicy: { mode: "pr" as const } }, "mode")).toEqual({});
  });
});

describe("buildDeliveryPolicyLine", () => {
  it("is absent when off and names the mode otherwise", () => {
    expect(buildDeliveryPolicyLine(undefined)).toBeNull();
    expect(buildDeliveryPolicyLine("off")).toBeNull();
    expect(buildDeliveryPolicyLine("pr")).toMatch(/^- Delivery policy \(pr\): /);
    expect(buildDeliveryPolicyLine("pr-review")).toContain("F5 starts a code review");
    expect(buildDeliveryPolicyLine("pr-review-merge")).toContain("Never merge release PRs");
  });

  it("never tells agents to skip hooks and scopes itself to approved work with a remote", () => {
    for (const mode of ["pr", "pr-review", "pr-review-merge"] as const) {
      const line = buildDeliveryPolicyLine(mode)!;
      expect(line).not.toContain("--no-verify");
      expect(line).toContain("a Git repository with a remote you can push to");
      expect(line).toContain("does not apply to questions, exploration");
    }
  });
});

describe("shipPolicyExclusion", () => {
  const policy = { excludeLabels: ["no-automerge"], excludeBranchPrefixes: ["release/"] };

  it("excludes by head branch prefix or label, case-insensitively for labels", () => {
    expect(shipPolicyExclusion(policy, { headBranch: "release/prepare-0.1.16" })).toContain(
      "release/",
    );
    expect(
      shipPolicyExclusion(policy, { headBranch: "f5/feat/x", labels: ["size:S", "No-AutoMerge"] }),
    ).toBe("labelled No-AutoMerge");
    expect(shipPolicyExclusion(policy, { headBranch: "f5/feat/x", labels: ["size:S"] })).toBeNull();
    expect(shipPolicyExclusion(policy, { headBranch: null })).toBeNull();
  });

  it("maps modes to review and merge", () => {
    expect([shipPolicyReviews("pr"), shipPolicyReviews("pr-review")]).toEqual([false, true]);
    expect([shipPolicyMerges("pr-review"), shipPolicyMerges("pr-review-merge")]).toEqual([
      false,
      true,
    ]);
  });
});
