import { CLAUDE_SUBAGENT_EFFORT_OPTIONS, type ClaudeSubagentEffort } from "@t3tools/contracts";

import {
  CLAUDE_SUBAGENT_MODEL_INHERIT,
  type ClaudeSubagentSettingsPatch,
  DEFAULT_CLAUDE_PROJECT_SETTINGS,
} from "../../appSettings";
import { resolveClaudeSubagentModel } from "../ChatView.logic";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsCard";
import { useClaudeSubagentModels } from "./useClaudeSubagentSettings";

const CLAUDE_SUBAGENT_EFFORT_DEFAULT = "default";
const CLAUDE_SUBAGENT_EFFORT_LABELS: Record<ClaudeSubagentEffort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/**
 * Sub-agent controls for one layer: the global defaults, or a project's override.
 * Shared by the global Threads page and the project-scope override page.
 */
export function ClaudeSubagentControls({
  value,
  onChange,
}: {
  readonly value: typeof DEFAULT_CLAUDE_PROJECT_SETTINGS;
  readonly onChange: (patch: ClaudeSubagentSettingsPatch) => void;
}) {
  const { claudeSubagentModelOptions, claudeSubagentModelLabel } = useClaudeSubagentModels();
  const effectiveModel = resolveClaudeSubagentModel(
    value.subagentModel,
    claudeSubagentModelOptions,
  );
  return (
    <>
      <SettingsRow
        settingId="threads.claude-subagents"
        title="Enable Claude sub-agents"
        description="Allow Claude to spawn helper agents for broad exploration and post-change verification."
        control={
          <Switch
            checked={value.subagentsEnabled}
            onCheckedChange={(checked) => onChange({ subagentsEnabled: checked })}
            aria-label="Enable Claude sub-agents"
          />
        }
      />
      <SettingsRow
        settingId="threads.claude-subagent-model"
        title="Claude sub-agent model"
        description={
          <>
            <span className="font-mono">Inherit</span> keeps sub-agents on the thread model. Any
            other choice overrides <span className="font-mono">CLAUDE_CODE_SUBAGENT_MODEL</span>.
          </>
        }
        control={
          <Select
            value={effectiveModel}
            onValueChange={(model) => (model ? onChange({ subagentModel: model }) : undefined)}
          >
            <SelectTrigger className="w-56" aria-label="Claude sub-agent model">
              <SelectValue>{claudeSubagentModelLabel(value.subagentModel)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              <SelectItem value={CLAUDE_SUBAGENT_MODEL_INHERIT}>Inherit from parent</SelectItem>
              {claudeSubagentModelOptions
                .filter((option) => option.slug !== CLAUDE_SUBAGENT_MODEL_INHERIT)
                .map((option) => (
                  <SelectItem key={option.slug} value={option.slug}>
                    {option.name}
                  </SelectItem>
                ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title="Claude sub-agent effort"
        description={
          <>
            <span className="font-mono">Default</span> lets a sub-agent on another model use that
            model&apos;s default effort. Any other choice sets{" "}
            <span className="font-mono">CLAUDE_CODE_SUBAGENT_EFFORT</span> at the next session
            start.
          </>
        }
        control={
          <Select
            value={value.subagentEffort ?? CLAUDE_SUBAGENT_EFFORT_DEFAULT}
            onValueChange={(effort) =>
              onChange({
                subagentEffort:
                  effort && effort !== CLAUDE_SUBAGENT_EFFORT_DEFAULT
                    ? (effort as ClaudeSubagentEffort)
                    : undefined,
              })
            }
          >
            <SelectTrigger className="w-56" aria-label="Claude sub-agent effort">
              <SelectValue>
                {value.subagentEffort
                  ? CLAUDE_SUBAGENT_EFFORT_LABELS[value.subagentEffort]
                  : "Default"}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              <SelectItem value={CLAUDE_SUBAGENT_EFFORT_DEFAULT}>Default</SelectItem>
              {CLAUDE_SUBAGENT_EFFORT_OPTIONS.map((effort) => (
                <SelectItem key={effort} value={effort}>
                  {CLAUDE_SUBAGENT_EFFORT_LABELS[effort]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </>
  );
}
