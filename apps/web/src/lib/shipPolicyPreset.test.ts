import { DEFAULT_SERVER_SETTINGS, ProjectId } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vitest";

import { autoReviewPresetPatch } from "./shipPolicyPreset";

const projectId = ProjectId.make("project-1");
const slot = { provider: "codex" as const, model: "gpt-6.2-sol" };
const preset = { reviewerA: slot, reviewerB: slot, consolidation: slot };

describe("autoReviewPresetPatch", () => {
  it("keeps the project's other overrides and pins only the preset", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      shipPolicy: { ...DEFAULT_SERVER_SETTINGS.shipPolicy, mode: "pr" as const },
      projectSettingsOverrides: {
        [projectId]: {
          defaultRuntimeMode: "approval-required" as const,
          autoPullDefaultBranch: true,
        },
      },
    };
    const next = applyServerSettingsPatch(
      current,
      autoReviewPresetPatch(projectId, current.projectSettingsOverrides[projectId]!, preset),
    );
    expect(next.projectSettingsOverrides[projectId]).toEqual({
      defaultRuntimeMode: "approval-required",
      autoPullDefaultBranch: true,
      shipPolicy: { reviewPreset: preset },
    });
    // Mode is not pinned, so a later global change still reaches the project.
    const off = applyServerSettingsPatch(next, { shipPolicy: { mode: "off" } });
    const resolved = resolveProjectSettings({ global: off, projectId }).settings.shipPolicy;
    expect(resolved.mode).toBe("off");
    expect(resolved.reviewPreset).toEqual(preset);
  });
});
