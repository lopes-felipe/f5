import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ServerConfig,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";

import {
  CLAUDE_SUBAGENT_MODEL_INHERIT,
  type ClaudeSubagentSettingsPatch,
  DEFAULT_CLAUDE_PROJECT_SETTINGS,
  getClaudeProjectSettings,
  getClaudeSubagentDefaults,
} from "../../appSettings";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { pickSettings } from "../../hooks/settingsSelection";
import { serverConfigQueryOptions } from "../../lib/serverReactQuery";
import { resolveClaudeSubagentModel } from "../ChatView.logic";

const EMPTY_MODELS: ReadonlyArray<ServerProviderModel> = [];
const DEFAULT_CLAUDE_INSTANCE_ID = defaultInstanceIdForDriver(
  ProviderDriverKind.make("claudeAgent"),
);

const selectClaudeSubagentSettings = pickSettings([
  "claudeSubagentDefaults",
  "claudeProjectSettings",
]);

function selectClaudeModels(config: ServerConfig): ReadonlyArray<ServerProviderModel> {
  return (
    config.providers.find((provider) => provider.instanceId === DEFAULT_CLAUDE_INSTANCE_ID)
      ?.models ?? EMPTY_MODELS
  );
}

function normalizeClaudeSubagentPatch(
  patch: ClaudeSubagentSettingsPatch,
  current: typeof DEFAULT_CLAUDE_PROJECT_SETTINGS,
): typeof DEFAULT_CLAUDE_PROJECT_SETTINGS {
  return {
    subagentsEnabled:
      ("subagentsEnabled" in patch ? patch.subagentsEnabled : current.subagentsEnabled) !== false,
    subagentModel:
      "subagentModel" in patch
        ? typeof patch.subagentModel === "string" && patch.subagentModel.trim().length > 0
          ? patch.subagentModel.trim()
          : CLAUDE_SUBAGENT_MODEL_INHERIT
        : current.subagentModel,
    // An explicit undefined in the patch returns to Claude's default effort.
    ...("subagentEffort" in patch
      ? patch.subagentEffort
        ? { subagentEffort: patch.subagentEffort }
        : {}
      : current.subagentEffort
        ? { subagentEffort: current.subagentEffort }
        : {}),
  };
}

/** The Claude models sub-agents can pick, and a label for a stored sub-agent model value. */
export function useClaudeSubagentModels() {
  const { data: claudeSubagentModelOptions = EMPTY_MODELS } = useQuery({
    ...serverConfigQueryOptions(),
    select: selectClaudeModels,
  });
  const claudeSubagentModelLabel = useCallback(
    (model: string) => {
      const effective = resolveClaudeSubagentModel(model, claudeSubagentModelOptions);
      return effective === CLAUDE_SUBAGENT_MODEL_INHERIT
        ? "Inherit from parent"
        : (claudeSubagentModelOptions.find((option) => option.slug === effective)?.name ??
            effective);
    },
    [claudeSubagentModelOptions],
  );
  return { claudeSubagentModelOptions, claudeSubagentModelLabel } as const;
}

/**
 * Claude sub-agent defaults, plus the selected project's own sub-agent settings when a
 * project is in scope.
 */
export function useClaudeSubagentSettings(selectedProjectId: string | null = null) {
  const settings = useSettings(selectClaudeSubagentSettings);
  const { updateSettings } = useUpdateSettings();
  const claudeSubagentDefaults = getClaudeSubagentDefaults(settings);
  const selectedProjectClaudeSettings = getClaudeProjectSettings(settings, selectedProjectId);
  const selectedProjectHasClaudeOverride =
    selectedProjectId !== null && Object.hasOwn(settings.claudeProjectSettings, selectedProjectId);

  const updateClaudeSubagentDefaults = useCallback(
    (patch: ClaudeSubagentSettingsPatch) => {
      void updateSettings({
        claudeSubagentDefaults: normalizeClaudeSubagentPatch(patch, claudeSubagentDefaults),
      });
    },
    [claudeSubagentDefaults, updateSettings],
  );

  /** Sets the project's own sub-agent settings; `null` returns it to the global defaults. */
  const updateSelectedProjectClaudeSettings = useCallback(
    (patch: ClaudeSubagentSettingsPatch | null) => {
      if (!selectedProjectId) {
        return;
      }
      const nextProjectSettings = { ...settings.claudeProjectSettings };
      if (patch === null) {
        delete nextProjectSettings[selectedProjectId];
      } else {
        nextProjectSettings[selectedProjectId] = normalizeClaudeSubagentPatch(
          patch,
          selectedProjectClaudeSettings,
        );
      }
      void updateSettings({ claudeProjectSettings: nextProjectSettings });
    },
    [
      selectedProjectId,
      selectedProjectClaudeSettings,
      settings.claudeProjectSettings,
      updateSettings,
    ],
  );

  return {
    claudeSubagentDefaults,
    updateClaudeSubagentDefaults,
    selectedProjectClaudeSettings,
    selectedProjectHasClaudeOverride,
    updateSelectedProjectClaudeSettings,
  } as const;
}
