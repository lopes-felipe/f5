import {
  DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER,
  type ServerConfig,
  THREAD_TITLE_INSTRUCTIONS_MAX_CHARS,
} from "@t3tools/contracts";
import { useQuery } from "@tanstack/react-query";

import {
  DEFAULT_CLAUDE_PROJECT_SETTINGS,
  getAppModelOptions,
  resolveAuxiliaryAppModelSelection,
} from "../../../appSettings";
import { useSettings, useUpdateSettings } from "../../../hooks/useSettings";
import { DEFAULT_UNIFIED_WEB_SETTINGS, pickSettings } from "../../../hooks/settingsSelection";
import { serverConfigQueryOptions } from "../../../lib/serverReactQuery";
import { ClaudeSubagentControls } from "../ClaudeSubagentControls";
import {
  RUNTIME_MODE_LABELS,
  THREAD_TITLE_INSTRUCTIONS_HINT,
  THREAD_TITLE_INSTRUCTIONS_PLACEHOLDER,
} from "../threadsSettingsShared";
import { useClaudeSubagentSettings } from "../useClaudeSubagentSettings";
import { SettingsCard, SettingsRow } from "../SettingsCard";
import { SessionNotesSettings } from "../SessionNotesSettings";
import { KeepAwakeSettings } from "../KeepAwakeSettings";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { useCommitOnBlur } from "../../../hooks/useCommitOnBlur";

export { THREADS_SETTINGS_DESCRIPTORS } from "./ThreadsSettings.descriptors";

type RuntimeModeOption = keyof typeof RUNTIME_MODE_LABELS;
const RUNTIME_MODE_OPTIONS = Object.keys(RUNTIME_MODE_LABELS) as RuntimeModeOption[];
const isRuntimeModeOption = (value: unknown): value is RuntimeModeOption =>
  typeof value === "string" && value in RUNTIME_MODE_LABELS;

export const THREAD_ENV_MODE_LABELS = {
  local: "Local",
  worktree: "New worktree",
} as const;

const FOLLOW_UP_BEHAVIOR_LABELS = {
  queue: "Queue",
  steer: "Steer the active turn",
} as const;

export function ThreadsSettings() {
  return (
    <>
      <NewThreadDefaults />
      <KeepAwakeCard />
      <RuntimeSettings />
      <HelperSettings />
    </>
  );
}

const selectThreadsPageSettings = pickSettings([
  "autoResumeUsageLimitedThreads",
  "codexThreadTitleModel",
  "customCodexModels",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "endpointSafeCommands",
  "followUpBehavior",
  "keepAwakeWhileAgentsWork",
  "resumeActiveTurnsAfterRestart",
  "threadTitleInstructions",
  "usageBackgroundSampling",
]);

const EMPTY_PROVIDERS: ServerConfig["providers"] = [];
const selectProviders = (config: ServerConfig) => config.providers;

function NewThreadDefaults() {
  const settings = useSettings(selectThreadsPageSettings);
  const { updateSettings } = useUpdateSettings();
  const defaults = DEFAULT_UNIFIED_WEB_SETTINGS;
  const changed =
    settings.defaultRuntimeMode !== defaults.defaultRuntimeMode ||
    settings.defaultThreadEnvMode !== defaults.defaultThreadEnvMode;

  return (
    <SettingsCard
      title="New thread defaults"
      description="Defaults for new threads. Existing threads keep their own. Projects can override permissions and workspace."
      actions={
        changed ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              updateSettings({
                defaultRuntimeMode: defaults.defaultRuntimeMode,
                defaultThreadEnvMode: defaults.defaultThreadEnvMode,
              })
            }
          >
            Restore defaults
          </Button>
        ) : null
      }
    >
      <SettingsRow
        settingId="threads.default-permissions"
        title="Default permissions"
        description="What agents may do without asking first."
        control={
          <Select
            value={settings.defaultRuntimeMode}
            onValueChange={(value) => {
              if (isRuntimeModeOption(value)) updateSettings({ defaultRuntimeMode: value });
            }}
          >
            <SelectTrigger className="w-56" aria-label="Default permissions">
              <SelectValue>{RUNTIME_MODE_LABELS[settings.defaultRuntimeMode]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              {RUNTIME_MODE_OPTIONS.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {RUNTIME_MODE_LABELS[mode]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        settingId="threads.default-workspace"
        title="Default workspace"
        description="Whether new threads run in the project folder or in a new git worktree."
        control={
          <Select
            value={settings.defaultThreadEnvMode}
            onValueChange={(value) => {
              if (value === "local" || value === "worktree")
                updateSettings({ defaultThreadEnvMode: value });
            }}
          >
            <SelectTrigger className="w-56" aria-label="Default workspace">
              <SelectValue>{THREAD_ENV_MODE_LABELS[settings.defaultThreadEnvMode]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              <SelectItem value="local">{THREAD_ENV_MODE_LABELS.local}</SelectItem>
              <SelectItem value="worktree">{THREAD_ENV_MODE_LABELS.worktree}</SelectItem>
            </SelectPopup>
          </Select>
        }
      />
    </SettingsCard>
  );
}

/**
 * Both ways to keep the machine awake: the desktop app's mode (desktop only) and the
 * server flag standalone servers use while agents work.
 */
function KeepAwakeCard() {
  const keepAwakeWhileAgentsWork = useSettings((settings) => settings.keepAwakeWhileAgentsWork);
  const { updateSettings: updateServerSettings } = useUpdateSettings();
  return (
    <SettingsCard
      title="Keep awake"
      description="Stop the computer from sleeping while agents work."
    >
      {typeof window !== "undefined" && window.desktopBridge ? <KeepAwakeSettings /> : null}
      <SettingsRow
        settingId="threads.keep-awake"
        title="Keep the server awake while agents work"
        description="Keep standalone servers awake during active runs, releasing one minute after the last run ends. Desktop servers use the desktop Keep Awake controls. On Linux, this also blocks manual suspend while active."
        control={
          <Switch
            aria-label="Keep the server awake while agents work"
            checked={keepAwakeWhileAgentsWork}
            onCheckedChange={(value) =>
              void updateServerSettings({ keepAwakeWhileAgentsWork: value })
            }
          />
        }
      />
    </SettingsCard>
  );
}

const selectFollowUpBehavior = pickSettings(["followUpBehavior"]);

/** What sending does while a turn runs; shown on the Chat page. */
export function FollowUpBehaviorRow() {
  const settings = useSettings(selectFollowUpBehavior);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      settingId="threads.follow-up"
      title="Follow-up behavior"
      description="What sending a message does while a turn is running."
      control={
        <Select
          value={settings.followUpBehavior}
          onValueChange={(value) => {
            if (value === "queue" || value === "steer") updateSettings({ followUpBehavior: value });
          }}
        >
          <SelectTrigger className="w-56" aria-label="Follow-up behavior">
            <SelectValue>{FOLLOW_UP_BEHAVIOR_LABELS[settings.followUpBehavior]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end">
            <SelectItem value="queue">{FOLLOW_UP_BEHAVIOR_LABELS.queue}</SelectItem>
            <SelectItem value="steer">{FOLLOW_UP_BEHAVIOR_LABELS.steer}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

function RuntimeSettings() {
  const resumeActiveTurnsAfterRestart = useSettings(
    (settings) => settings.resumeActiveTurnsAfterRestart,
  );
  const autoResumeUsageLimitedThreads = useSettings(
    (settings) => settings.autoResumeUsageLimitedThreads,
  );
  const usageBackgroundSampling = useSettings((settings) => settings.usageBackgroundSampling);
  const endpointSafeCommands = useSettings((settings) => settings.endpointSafeCommands);
  const { updateSettings: updateServerSettings } = useUpdateSettings();

  return (
    <SettingsCard
      title="Runtime"
      description="What happens to running turns when F5 restarts or a provider limit is hit."
    >
      <SettingsRow
        settingId="threads.resume-turns"
        title="Resume active turns after restart"
        description="Continue turns that were running when the app restarted."
        control={
          <Switch
            aria-label="Resume active turns after restart"
            checked={resumeActiveTurnsAfterRestart}
            onCheckedChange={(value) =>
              void updateServerSettings({ resumeActiveTurnsAfterRestart: value })
            }
          />
        }
      />
      <SettingsRow
        settingId="threads.auto-continue"
        title="Auto-continue after usage limits"
        description="When a Codex or Claude usage limit stops a thread, send continue automatically after the limit resets."
        control={
          <Switch
            aria-label="Auto-continue after usage limits"
            checked={autoResumeUsageLimitedThreads}
            onCheckedChange={(value) =>
              void updateServerSettings({ autoResumeUsageLimitedThreads: value })
            }
          />
        }
      />
      <SettingsRow
        settingId="threads.usage-sampling"
        title="Sample account limits in the background"
        description="Periodically read account limits, even with the Usage page closed, to keep quota history and forecasts. Off: limits refresh only while you view them."
        control={
          <Switch
            aria-label="Sample account limits in the background"
            checked={usageBackgroundSampling}
            onCheckedChange={(value) =>
              void updateServerSettings({ usageBackgroundSampling: value })
            }
          />
        }
      />
      <SettingsRow
        title="Endpoint-safe commands"
        description="F5 refuses commands that endpoint-security software tends to flag when a Claude, Cursor, Antigravity, Grok or custom ACP agent asks to run them: listing every process, scanning another vendor's binary, reading ~/.ssh, ~/.claude or ~/.codex, or bulk-deleting outside the thread's folder. A refused command does not run. Claude is told why; the other agents only learn that the request was rejected. This is a guardrail, not a sandbox: it does not see commands an agent runs without asking F5, and Codex, OpenCode, Pi and Muse are not covered."
        control={
          <Switch
            aria-label="Endpoint-safe commands"
            checked={endpointSafeCommands}
            onCheckedChange={(value) => void updateServerSettings({ endpointSafeCommands: value })}
          />
        }
      />
    </SettingsCard>
  );
}

function HelperSettings() {
  const settings = useSettings(selectThreadsPageSettings);
  const { updateSettings } = useUpdateSettings();
  const { data: liveProviders = EMPTY_PROVIDERS } = useQuery({
    ...serverConfigQueryOptions(),
    select: selectProviders,
  });
  const threadTitleModelOptions = getAppModelOptions(
    "codex",
    settings.customCodexModels,
    settings.codexThreadTitleModel,
  );
  const effectiveThreadTitleModel = resolveAuxiliaryAppModelSelection(
    "codex",
    settings.customCodexModels,
    settings.codexThreadTitleModel,
    DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex,
  );

  return (
    <>
      <SessionNotesSettings providers={liveProviders} />
      <SettingsCard
        title="Thread titles"
        description="How a thread is named after its first message."
      >
        <label className="block space-y-1">
          <span className="text-xs font-medium text-foreground">Thread title model</span>
          <Input
            aria-label="Thread title model"
            list="thread-title-model-options"
            value={settings.codexThreadTitleModel}
            onChange={(event) => updateSettings({ codexThreadTitleModel: event.target.value })}
            placeholder={DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex}
            spellCheck={false}
          />
          <datalist id="thread-title-model-options">
            {threadTitleModelOptions.map((option) => (
              <option key={option.slug} value={option.slug}>
                {option.name}
              </option>
            ))}
          </datalist>
          <span className="block text-xs text-muted-foreground">
            Enter any model slug or pick a suggestion. Invalid or removed slugs fall back to{" "}
            <code>{DEFAULT_THREAD_TITLE_MODEL_BY_PROVIDER.codex}</code>. Effective model:{" "}
            <code>{effectiveThreadTitleModel}</code>
          </span>
        </label>
        <ThreadTitleInstructionsField />
      </SettingsCard>
      <ClaudeSubagentSettings />
    </>
  );
}

function reportThreadTitleInstructionsError(error: unknown) {
  toastManager.add({
    type: "error",
    title: "Could not save thread title instructions",
    description: error instanceof Error ? error.message : String(error),
  });
}

function ThreadTitleInstructionsField() {
  const threadTitleInstructions = useSettings((settings) => settings.threadTitleInstructions);
  const { updateSettings: updateServerSettings } = useUpdateSettings();
  const save = (value: string) =>
    updateServerSettings({ threadTitleInstructions: value }, { reportErrors: false });
  const draft = useCommitOnBlur(threadTitleInstructions, save, {
    multiline: true,
    trim: true,
    onError: reportThreadTitleInstructionsError,
  });
  return (
    <div className="mt-4 space-y-1" data-settings-search-target="threads.title-instructions">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">Thread title instructions</span>
        {threadTitleInstructions !== "" ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void save("").catch(reportThreadTitleInstructionsError)}
          >
            Clear
          </Button>
        ) : null}
      </div>
      <Textarea
        aria-label="Thread title instructions"
        rows={3}
        maxLength={THREAD_TITLE_INSTRUCTIONS_MAX_CHARS}
        placeholder={THREAD_TITLE_INSTRUCTIONS_PLACEHOLDER}
        {...draft}
      />
      <span className="block text-xs text-muted-foreground">
        Added to the prompt for new and regenerated thread titles, such as a length limit or an
        identifier to put first. Projects can set their own. {THREAD_TITLE_INSTRUCTIONS_HINT}
      </span>
    </div>
  );
}

function ClaudeSubagentSettings() {
  const { claudeSubagentDefaults, updateClaudeSubagentDefaults } = useClaudeSubagentSettings();
  const changed =
    claudeSubagentDefaults.subagentsEnabled !== DEFAULT_CLAUDE_PROJECT_SETTINGS.subagentsEnabled ||
    claudeSubagentDefaults.subagentModel !== DEFAULT_CLAUDE_PROJECT_SETTINGS.subagentModel ||
    claudeSubagentDefaults.subagentEffort !== undefined;
  return (
    <SettingsCard
      title="Claude sub-agents"
      description="Defaults for Claude exploration and verification agents. Projects can override them."
      actions={
        changed ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              updateClaudeSubagentDefaults({
                ...DEFAULT_CLAUDE_PROJECT_SETTINGS,
                subagentEffort: undefined,
              })
            }
          >
            Restore defaults
          </Button>
        ) : null
      }
    >
      <ClaudeSubagentControls
        value={claudeSubagentDefaults}
        onChange={updateClaudeSubagentDefaults}
      />
    </SettingsCard>
  );
}
