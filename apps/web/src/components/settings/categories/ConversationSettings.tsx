import {
  DISPLAY_PROFILE_KEYS,
  RUNTIME_WARNING_VISIBILITY_OPTIONS,
  WORK_LOG_FILTER_OPTIONS,
  WORK_LOG_MODE_OPTIONS,
  SCREEN_READER_ANNOUNCEMENT_OPTIONS,
  TIMELINE_FOLLOW_MOTION_OPTIONS,
  type AppSettings,
  buildAppSettingsPatch,
  parsePersistedAppSettings,
} from "../../../appSettings";
import { useServerCapability } from "../../../protocolState";
import { isElectron } from "../../../env";
import { DisplayProfileSelector } from "../DisplayProfileSelector";
import { ChatMathSettings } from "./AppearanceSettings";
import { FollowUpBehaviorRow } from "./ThreadsSettings";
import { SettingsCard, SettingsRow } from "../SettingsCard";
import { Button } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { useSettings, useUpdateSettings } from "../../../hooks/useSettings";
import { DEFAULT_UNIFIED_WEB_SETTINGS, pickSettings } from "../../../hooks/settingsSelection";

const selectConversationSettings = pickSettings([
  "alwaysExpandAgentCommandTranscripts",
  "collapseCompletedWorkLogs",
  "compactChatLayout",
  "composerCollapseOnScroll",
  "composerRichTextEnabled",
  "diffFileDefaultState",
  "diffWordWrap",
  "enableAssistantStreaming",
  "expandMcpToolCallCardsByDefault",
  "expandMcpToolCalls",
  "expandWorkflowThreadsByDefault",
  "htmlRenderInteractivity",
  "keepEarlierTurnWork",
  "keepRunningThreadsSynced",
  "loadRemoteImagesInChat",
  "persistentUsageLimits",
  "proactivePanelsEnabled",
  "runtimeWarningVisibility",
  "screenReaderAnnouncements",
  "sendShortcut",
  "showAgentCommandTranscripts",
  "showFileChangeDiffsInline",
  "showPromptCacheIndicator",
  "showProviderRuntimeMetadata",
  "showReasoningExpanded",
  "timelineFollowMotion",
  "workLogFilter",
  "workLogMode",
]);

export { CONVERSATION_SETTINGS_DESCRIPTORS } from "./ConversationSettings.descriptors";

const SEND_SHORTCUT_LABELS = {
  enter: "Enter",
  "mod-enter": "Command/Ctrl+Enter",
  "mod-enter-multiline": "Command/Ctrl+Enter for multiline prompts",
} as const;
const RUNTIME_WARNING_VISIBILITY_LABELS = {
  hidden: "Hidden",
  summarized: "Compact",
  full: "Full",
} as const;
const WORK_LOG_MODE_LABELS = {
  essential: "Essential",
  diagnostics: "Diagnostics",
} as const;
const SCREEN_READER_ANNOUNCEMENT_LABELS = {
  status: "Status only",
  messages: "Status and messages",
  everything: "Everything",
} as const;
const WORK_LOG_FILTER_LABELS = {
  all: "All activity",
  tools: "Tools",
  hooks: "Hooks",
  issues: "Issues",
} as const;

const COMPOSER_KEYS = [
  "persistentUsageLimits",
  "sendShortcut",
  "composerRichTextEnabled",
  "composerCollapseOnScroll",
  "compactChatLayout",
] as const;
const TIMELINE_FOLLOW_MOTION_LABELS = {
  smooth: "Smooth",
  instant: "Instant",
} as const;

const MESSAGE_KEYS = [
  "enableAssistantStreaming",
  "loadRemoteImagesInChat",
  "diffWordWrap",
  "diffFileDefaultState",
] as const;
const WORK_LOG_KEYS = ["workLogMode", "workLogFilter", "keepEarlierTurnWork"] as const;

function hasSettingsChanges<K extends keyof AppSettings>(
  keys: readonly K[],
  current: Pick<AppSettings, K>,
  baseline: Pick<AppSettings, K>,
) {
  return keys.some((key) => current[key] !== baseline[key]);
}

function isRuntimeWarningVisibility(
  value: string | null,
): value is AppSettings["runtimeWarningVisibility"] {
  return RUNTIME_WARNING_VISIBILITY_OPTIONS.some((option) => option === value);
}

function isWorkLogMode(value: string | null): value is AppSettings["workLogMode"] {
  return WORK_LOG_MODE_OPTIONS.some((option) => option === value);
}

function isWorkLogFilter(value: string | null): value is AppSettings["workLogFilter"] {
  return WORK_LOG_FILTER_OPTIONS.some((option) => option === value);
}

function RestoreDefaultsButton({ onClick }: { readonly onClick: () => void }) {
  return (
    <Button size="xs" variant="outline" onClick={onClick}>
      Restore defaults
    </Button>
  );
}

export function ConversationSettings() {
  const composerRedesign = useServerCapability("composer-redesign");
  const settings = useSettings(selectConversationSettings);
  const { updateSettings } = useUpdateSettings();
  const defaults = DEFAULT_UNIFIED_WEB_SETTINGS;
  const defaultDisplaySettings = parsePersistedAppSettings(null);
  const activityChanged =
    hasSettingsChanges(WORK_LOG_KEYS, settings, defaults) ||
    hasSettingsChanges(DISPLAY_PROFILE_KEYS, settings, defaultDisplaySettings);

  return (
    <>
      <SettingsCard
        title="Composer"
        description="How the message composer behaves."
        actions={
          hasSettingsChanges(COMPOSER_KEYS, settings, defaults) ? (
            <RestoreDefaultsButton
              onClick={() => updateSettings(buildAppSettingsPatch(COMPOSER_KEYS, defaults))}
            />
          ) : null
        }
      >
        <SettingsRow
          settingId="conversation.persistent-usage-limits"
          title="Keep usage limits visible"
          description="Keep the selected provider's 5-hour and weekly limits and this thread's context usage above the composer."
          control={
            <Switch
              aria-label="Keep usage limits visible"
              checked={settings.persistentUsageLimits}
              onCheckedChange={(persistentUsageLimits) => updateSettings({ persistentUsageLimits })}
            />
          }
        />
        <SettingsRow
          settingId="conversation.send-shortcut"
          title="Send shortcut"
          description="Shift+Enter always inserts a new line."
          control={
            <Select
              value={settings.sendShortcut}
              onValueChange={(value) => {
                if (value === "enter" || value === "mod-enter" || value === "mod-enter-multiline")
                  updateSettings({ sendShortcut: value });
              }}
            >
              <SelectTrigger className="w-48" aria-label="Send shortcut">
                <SelectValue>{SEND_SHORTCUT_LABELS[settings.sendShortcut]}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end">
                <SelectItem value="enter">{SEND_SHORTCUT_LABELS.enter}</SelectItem>
                <SelectItem value="mod-enter">{SEND_SHORTCUT_LABELS["mod-enter"]}</SelectItem>
                <SelectItem value="mod-enter-multiline">
                  {SEND_SHORTCUT_LABELS["mod-enter-multiline"]}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
        <FollowUpBehaviorRow />
        <SettingsRow
          settingId="conversation.composer-editor"
          title="Rich text editor"
          description="Style Markdown while keeping its source editable. Turn off for plain text."
          control={
            <Switch
              aria-label="Rich text editor"
              checked={settings.composerRichTextEnabled}
              onCheckedChange={(checked) => updateSettings({ composerRichTextEnabled: checked })}
            />
          }
        />
        {composerRedesign && (
          <SettingsRow
            settingId="conversation.composer-collapse"
            title="Collapse composer while scrolling"
            description="Make room for the conversation when you scroll. Typing or clicking the editor expands it; leaving the editor never collapses it."
            control={
              <Switch
                aria-label="Collapse composer while scrolling"
                checked={settings.composerCollapseOnScroll}
                onCheckedChange={(checked) => updateSettings({ composerCollapseOnScroll: checked })}
              />
            }
          />
        )}
        <SettingsRow
          settingId="conversation.compact-layout"
          title="Compact chat layout"
          description="Show tasks, queued turns and non-critical notices as chips above the composer, and runtime info in the header."
          control={
            <Switch
              aria-label="Compact chat layout"
              checked={settings.compactChatLayout}
              onCheckedChange={(checked) => updateSettings({ compactChatLayout: checked })}
            />
          }
        />
      </SettingsCard>

      <SettingsCard
        title="Messages"
        description="How assistant replies, code, and diffs render."
        actions={
          MESSAGE_KEYS.some((key) => settings[key] !== defaults[key]) ? (
            <RestoreDefaultsButton
              onClick={() =>
                updateSettings({
                  enableAssistantStreaming: defaults.enableAssistantStreaming,
                  loadRemoteImagesInChat: defaults.loadRemoteImagesInChat,
                  diffWordWrap: defaults.diffWordWrap,
                  diffFileDefaultState: defaults.diffFileDefaultState,
                })
              }
            />
          ) : null
        }
      >
        <SettingsRow
          settingId="conversation.streaming"
          title="Stream assistant messages"
          description="Show token-by-token output while a response is in progress."
          control={
            <Switch
              checked={settings.enableAssistantStreaming}
              onCheckedChange={(checked) =>
                updateSettings({ enableAssistantStreaming: Boolean(checked) })
              }
              aria-label="Stream assistant messages"
            />
          }
        />
        <SettingsRow
          settingId="conversation.remote-images"
          title="Load remote images in chat"
          description="Allow HTTPS images from external websites, and HTTPS images and scripts in HTML pages agents show. Even when off, an HTML page opened in a web browser rather than the desktop app can still navigate away, taking what it shows with it."
          control={
            <Switch
              aria-label="Load remote images in chat"
              checked={settings.loadRemoteImagesInChat}
              onCheckedChange={(checked) => updateSettings({ loadRemoteImagesInChat: checked })}
            />
          }
        />
        <SettingsRow
          settingId="conversation.interactive-html-pages"
          title="Interactive HTML pages"
          description="Let HTML pages agents show send a message, after you confirm it, and tell the agent what you chose in them. Off, pages only display."
          control={
            <Switch
              aria-label="Interactive HTML pages"
              checked={settings.htmlRenderInteractivity === true}
              onCheckedChange={(checked) =>
                updateSettings({ htmlRenderInteractivity: Boolean(checked) })
              }
            />
          }
        />
        <SettingsRow
          settingId="conversation.word-wrap"
          title="Wrap long code and table lines"
          description="Wrap chat code blocks, tables, diffs, and file previews instead of scrolling sideways."
          control={
            <Switch
              checked={settings.diffWordWrap}
              onCheckedChange={(checked) => updateSettings({ diffWordWrap: Boolean(checked) })}
              aria-label="Wrap long code and table lines"
            />
          }
        />
        <SettingsRow
          settingId="conversation.diff-default"
          title="Default diff file state"
          description="Whether files in a diff start expanded, collapsed, or sized automatically."
          control={
            <Select
              value={settings.diffFileDefaultState}
              onValueChange={(value) => {
                if (value === "auto" || value === "expanded" || value === "collapsed")
                  updateSettings({ diffFileDefaultState: value });
              }}
            >
              <SelectTrigger className="w-36" aria-label="Default diff file state">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup align="end">
                <SelectItem value="auto">Automatic</SelectItem>
                <SelectItem value="expanded">Expanded</SelectItem>
                <SelectItem value="collapsed">Collapsed</SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      </SettingsCard>

      <ChatMathSettings />

      <SettingsCard
        title="Activity detail"
        searchTarget="conversation.display-density"
        description="How much of the agent's work appears in each thread."
        actions={
          activityChanged ? (
            <RestoreDefaultsButton
              onClick={() =>
                updateSettings({
                  ...buildAppSettingsPatch(DISPLAY_PROFILE_KEYS, defaultDisplaySettings),
                  ...buildAppSettingsPatch(WORK_LOG_KEYS, defaults),
                })
              }
            />
          ) : null
        }
      >
        <div className="space-y-4">
          <div>
            <SettingsRow
              settingId="conversation.work-log-detail"
              title="Work log detail level"
              description="Essential hides successful hooks and reviews. Diagnostics shows the full activity history."
              control={
                <Select
                  value={settings.workLogMode}
                  onValueChange={(value) => {
                    if (isWorkLogMode(value)) updateSettings({ workLogMode: value });
                  }}
                >
                  <SelectTrigger className="w-36" aria-label="Work log detail level">
                    <SelectValue>{WORK_LOG_MODE_LABELS[settings.workLogMode]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end">
                    {WORK_LOG_MODE_OPTIONS.map((option) => (
                      <SelectItem key={option} value={option}>
                        {WORK_LOG_MODE_LABELS[option]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
            <SettingsRow
              settingId="conversation.work-log-category"
              title="Work log category"
              description="The category every chat's work log starts on. Each chat can switch its own from the work log header."
              control={
                <Select
                  value={settings.workLogFilter}
                  onValueChange={(value) => {
                    if (isWorkLogFilter(value)) updateSettings({ workLogFilter: value });
                  }}
                >
                  <SelectTrigger className="w-36" aria-label="Work log category">
                    <SelectValue>{WORK_LOG_FILTER_LABELS[settings.workLogFilter]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end">
                    {WORK_LOG_FILTER_OPTIONS.map((option) => (
                      <SelectItem key={option} value={option}>
                        {WORK_LOG_FILTER_LABELS[option]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
            <SettingsRow
              settingId="conversation.work-log-earlier-turns"
              title="Keep earlier turns' work"
              description="Show reads, searches and tool calls from finished turns, not only their edits. Finished turns still collapse when “Collapse finished work logs” is on."
              control={
                <Switch
                  checked={settings.keepEarlierTurnWork}
                  onCheckedChange={(checked) =>
                    updateSettings({ keepEarlierTurnWork: Boolean(checked) })
                  }
                  aria-label="Keep earlier turns' work"
                />
              }
            />
          </div>

          <DisplayProfileSelector settings={settings} updateSettings={updateSettings}>
            <SettingsRow
              settingId="conversation.workflow-expand"
              title="Auto-expand workflows in sidebar"
              description="Show subthreads nested under each workflow without clicking to open."
              control={
                <Switch
                  checked={settings.expandWorkflowThreadsByDefault}
                  onCheckedChange={(checked) =>
                    updateSettings({ expandWorkflowThreadsByDefault: Boolean(checked) })
                  }
                  aria-label="Auto-expand workflows in sidebar"
                />
              }
            />
            <SettingsRow
              settingId="conversation.command-output"
              title="Show command output in thread"
              description="Display the commands agents run and their output inline. When off, only a summary appears in the work log."
              control={
                <Switch
                  checked={settings.showAgentCommandTranscripts}
                  onCheckedChange={(checked) =>
                    updateSettings({ showAgentCommandTranscripts: Boolean(checked) })
                  }
                  aria-label="Show command output in thread"
                />
              }
            />
            <SettingsRow
              settingId="conversation.command-expand"
              title="Auto-expand command output"
              description={`Open command output automatically instead of requiring a click.${
                !settings.showAgentCommandTranscripts
                  ? " Enable “Show command output in thread” first."
                  : ""
              }`}
              control={
                <Switch
                  checked={settings.alwaysExpandAgentCommandTranscripts}
                  disabled={!settings.showAgentCommandTranscripts}
                  onCheckedChange={(checked) =>
                    updateSettings({ alwaysExpandAgentCommandTranscripts: Boolean(checked) })
                  }
                  aria-label="Auto-expand command output"
                />
              }
            />
            <SettingsRow
              settingId="conversation.mcp-details"
              title="Show MCP tool call details"
              description="Display inputs and results as expandable cards. When off, only the server and tool name appear."
              control={
                <Switch
                  checked={settings.expandMcpToolCalls}
                  onCheckedChange={(checked) =>
                    updateSettings({ expandMcpToolCalls: Boolean(checked) })
                  }
                  aria-label="Show MCP tool call details"
                />
              }
            />
            <SettingsRow
              settingId="conversation.mcp-expand"
              title="Auto-expand MCP cards"
              description={`Open MCP cards automatically when they appear.${
                !settings.expandMcpToolCalls ? " Enable “Show MCP tool call details” first." : ""
              }`}
              control={
                <Switch
                  checked={settings.expandMcpToolCallCardsByDefault}
                  disabled={!settings.expandMcpToolCalls}
                  onCheckedChange={(checked) =>
                    updateSettings({ expandMcpToolCallCardsByDefault: Boolean(checked) })
                  }
                  aria-label="Auto-expand MCP cards"
                />
              }
            />
            <SettingsRow
              settingId="conversation.reasoning"
              title="Auto-expand reasoning"
              description="Show the model's thinking inline instead of collapsed, including thoughts between tool calls."
              control={
                <Switch
                  checked={settings.showReasoningExpanded}
                  onCheckedChange={(checked) =>
                    updateSettings({ showReasoningExpanded: Boolean(checked) })
                  }
                  aria-label="Auto-expand reasoning"
                />
              }
            />
            <SettingsRow
              settingId="conversation.collapse-work-logs"
              title="Collapse finished work logs"
              description="Fold a turn's tool calls into a one-line summary once you send the next message. The latest turn always stays open."
              control={
                <Switch
                  checked={settings.collapseCompletedWorkLogs}
                  onCheckedChange={(checked) =>
                    updateSettings({ collapseCompletedWorkLogs: Boolean(checked) })
                  }
                  aria-label="Collapse finished work logs"
                />
              }
            />
            <SettingsRow
              settingId="conversation.prompt-cache"
              title="Show prompt cache misses"
              description="Flag replies whose turn re-sent most of its context instead of reading it from the provider's cache, and show the thread's cache history in the context meter."
              control={
                <Switch
                  checked={settings.showPromptCacheIndicator}
                  onCheckedChange={(checked) =>
                    updateSettings({ showPromptCacheIndicator: Boolean(checked) })
                  }
                  aria-label="Show prompt cache misses"
                />
              }
            />
            <SettingsRow
              settingId="conversation.proactive-panels"
              title="Proactive panels"
              description="Open linked pull requests and completed turn diffs in the side panel. Your manual panel choices take priority."
              control={
                <Switch
                  checked={settings.proactivePanelsEnabled}
                  onCheckedChange={(checked) =>
                    updateSettings({ proactivePanelsEnabled: Boolean(checked) })
                  }
                  aria-label="Proactive panels"
                />
              }
            />
            <SettingsRow
              settingId="conversation.running-thread-sync"
              title="Keep running threads synced"
              description="On desktop, keep active conversations ready to open without a message-sync flash. Uses additional memory for running threads."
              control={
                <Switch
                  checked={settings.keepRunningThreadsSynced}
                  disabled={!isElectron}
                  onCheckedChange={(checked) =>
                    updateSettings({ keepRunningThreadsSynced: Boolean(checked) })
                  }
                  aria-label="Keep running threads synced"
                />
              }
            />
            <SettingsRow
              settingId="conversation.inline-diffs"
              title="Show file diffs inline"
              description="Display the full diff for each file change. When off, only the file name and line counts appear."
              control={
                <Switch
                  checked={settings.showFileChangeDiffsInline}
                  onCheckedChange={(checked) =>
                    updateSettings({ showFileChangeDiffsInline: Boolean(checked) })
                  }
                  aria-label="Show file diffs inline"
                />
              }
            />
            <SettingsRow
              settingId="conversation.runtime-warnings"
              title="Runtime warnings"
              description="Choose how much detail to show for runtime warnings from providers."
              control={
                <Select
                  value={settings.runtimeWarningVisibility}
                  onValueChange={(value) => {
                    if (isRuntimeWarningVisibility(value))
                      updateSettings({ runtimeWarningVisibility: value });
                  }}
                >
                  <SelectTrigger className="w-40" aria-label="Runtime warnings">
                    <SelectValue>
                      {RUNTIME_WARNING_VISIBILITY_LABELS[settings.runtimeWarningVisibility]}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end">
                    {RUNTIME_WARNING_VISIBILITY_OPTIONS.map((option) => (
                      <SelectItem key={option} value={option}>
                        {RUNTIME_WARNING_VISIBILITY_LABELS[option]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
            <SettingsRow
              settingId="conversation.provider-metadata"
              title="Show provider metadata"
              description="Display the active model, CLI version, and session details above the thread."
              control={
                <Switch
                  checked={settings.showProviderRuntimeMetadata}
                  onCheckedChange={(checked) =>
                    updateSettings({ showProviderRuntimeMetadata: Boolean(checked) })
                  }
                  aria-label="Show provider metadata"
                />
              }
            />
          </DisplayProfileSelector>
        </div>
      </SettingsCard>
    </>
  );
}

const selectScrollMotion = pickSettings(["timelineFollowMotion"]);
const selectScreenReaderAnnouncements = pickSettings(["screenReaderAnnouncements"]);

/** Scroll motion for new messages; shown in Appearance's Accessibility section. */
export function ScrollMotionRow() {
  const settings = useSettings(selectScrollMotion);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      settingId="conversation.follow-motion"
      title="Scroll to new messages"
      description="Glide smoothly to new content, or jump instantly. Reduce Motion always jumps."
      control={
        <Select
          value={settings.timelineFollowMotion}
          onValueChange={(value) => {
            if (value === "smooth" || value === "instant")
              updateSettings({ timelineFollowMotion: value });
          }}
        >
          <SelectTrigger className="w-36" aria-label="Scroll to new messages">
            <SelectValue>
              {TIMELINE_FOLLOW_MOTION_LABELS[settings.timelineFollowMotion]}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end">
            {TIMELINE_FOLLOW_MOTION_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {TIMELINE_FOLLOW_MOTION_LABELS[option]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/** How much the screen reader announces; shown in Appearance's Accessibility section. */
export function ScreenReaderAnnouncementsRow() {
  const settings = useSettings(selectScreenReaderAnnouncements);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      settingId="conversation.screen-reader-announcements"
      title="Screen reader announcements"
      description="Status only reads turn transitions. Status and messages also reads finished messages during a turn. Everything adds the agent's current step. This setting applies to this device."
      control={
        <Select
          value={settings.screenReaderAnnouncements}
          onValueChange={(value) => {
            if (SCREEN_READER_ANNOUNCEMENT_OPTIONS.some((option) => option === value))
              updateSettings({
                screenReaderAnnouncements: value as AppSettings["screenReaderAnnouncements"],
              });
          }}
        >
          <SelectTrigger className="w-48" aria-label="Screen reader announcements">
            <SelectValue>
              {SCREEN_READER_ANNOUNCEMENT_LABELS[settings.screenReaderAnnouncements]}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {SCREEN_READER_ANNOUNCEMENT_OPTIONS.map((value) => (
              <SelectItem key={value} value={value}>
                {SCREEN_READER_ANNOUNCEMENT_LABELS[value]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
