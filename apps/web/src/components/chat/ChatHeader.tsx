import { ScheduledOriginBadge } from "../scheduled/ScheduledOriginBadge";
import type { ContinuationDestination } from "../../lib/workflowContinuation";
import { ContinueWithMenuItems } from "../workflow/ContinueWithMenu";
import { ContextMenuIcon } from "../ContextMenuIcon";
import { ThreadSettlementControl } from "../thread/ThreadSettlementControl";
import { ThreadAutomationsButton } from "../scheduled/ThreadAutomationsButton";
import { ThreadPrLinks } from "../prHub/ThreadPrLinks";
import {
  type EditorId,
  type GitStatusResult,
  type ProjectId,
  type ProjectKind,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ThreadId,
} from "@t3tools/contracts";
import { memo, useState, type ComponentType, type MouseEvent, type ReactNode } from "react";
import { classifyChangedFile } from "@t3tools/shared/changedFileKind";
import { ChangeBreakdownGrid } from "../prHub/ChangeBreakdownGrid";
import GitActionsControl from "../GitActionsControl";
import {
  BotIcon,
  ChevronRightIcon,
  DiffIcon,
  EllipsisIcon,
  FilesIcon,
  Globe2Icon,
  MessageSquareShareIcon,
  PanelRightIcon,
  PlayIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
  TerminalSquareIcon,
} from "lucide-react";
import ProjectScriptsControl, { type NewProjectScriptInput } from "../ProjectScriptsControl";
import { OpenInPicker } from "./OpenInPicker";
import { ThreadQueueCountBadge } from "../thread/ThreadQueueCountBadge";
import { ThreadStatusPillBadge } from "../thread/ThreadStatusPillBadge";
import { ChromeStatusChip } from "./ChromeStatusChip";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Separator } from "../ui/separator";
import { ToolbarToggle } from "../ui/toolbar-toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { InlineTitleEditor } from "../InlineTitleEditor";
import { ProjectIcon } from "../ProjectIcon";
import type { ThreadActionId, ThreadActionMenuItem } from "../../hooks/useThreadActionController";
import {
  WORKFLOW_TYPE_ICON,
  WORKFLOW_TYPE_ICON_CLASS,
  type WorkflowTypeValue,
} from "../../lib/workflowType";
import { cn } from "../../lib/utils";
import { showLocalPathContextMenu } from "../../lib/localPathContextMenu";
import type { ThreadStatusPill } from "../../threadStatus";
import type { Project } from "../../types";
import { ProjectPicker } from "../ProjectPicker";
import type { ComposerProjectPickerControls } from "./composer/composerControls";
import type { RightPanelSurfaceHeaderState } from "../../rightPanelStore";
import { EnvironmentLocationBadge } from "../EnvironmentLocationBadge";
import {
  DISPLAY_PROFILE_CUSTOM_WARNING,
  DISPLAY_PROFILE_LABELS,
  DISPLAY_PROFILE_NAMES,
  displayProfilePatchFor,
  getDisplayProfile,
  updateAppSettings,
  useAppSettingsSelector,
} from "../../appSettings";

interface ChatHeaderProps {
  activeThreadId: ThreadId;
  isServerThread: boolean;
  activeThreadTitle: string;
  nativeGoalSummary?: string | undefined;
  scheduledOrigin?: import("@t3tools/contracts").ScheduledOrigin | null | undefined;
  activeProjectId?: ProjectId | undefined;
  activeProjectKind?: ProjectKind | undefined;
  activeProjectIcon?: Project["icon"] | undefined;
  activeProjectName: string | undefined;
  activeProjectCwd?: string | undefined;
  /** A remote environment id puts an "on <remote>" chip after the project crumb. */
  activeEnvironmentId?: string | undefined;
  /**
   * Unsent drafts can still change project: the crumb becomes a project picker
   * instead of the project actions menu.
   */
  projectPicker?: ComposerProjectPickerControls | undefined;
  onNewThreadInProject?: (() => void) | undefined;
  onOpenProjectSettings?: (() => void) | undefined;
  /** Opens Settings → Project → Actions, the only entry point while a project has no actions. */
  onOpenProjectActions?: (() => void) | undefined;
  workflowTitle?: string | undefined;
  workflowType?: WorkflowTypeValue | undefined;
  onOpenWorkflow?: (() => void) | undefined;
  onContinue?: ((destination: ContinuationDestination) => void) | undefined;
  threadStatus?: ThreadStatusPill | null | undefined;
  /** Runtime info and details, folded in from their own row (compact chat layout). */
  runtimeControls?: ReactNode;
  isGitRepo: boolean;
  openInCwd: string | null;
  openInShortcutEnabled: boolean;
  activeProjectScripts: ProjectScript[] | undefined;
  preferredScriptId: string | null;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  terminalAvailable: boolean;
  terminalOpen: boolean;
  workspaceFilesAvailable: boolean;
  filesState: RightPanelSurfaceHeaderState;
  agentsState: RightPanelSurfaceHeaderState;
  previewState: RightPanelSurfaceHeaderState;
  previewAvailable: boolean;
  liveAgentCount: number;
  terminalToggleShortcutLabel: string | null;
  diffToggleShortcutLabel: string | null;
  agentsToggleShortcutLabel: string | null;
  gitCwd: string | null;
  workingTree?: GitStatusResult["workingTree"] | undefined;
  diffState: RightPanelSurfaceHeaderState;
  threadActionItems: ReadonlyArray<ThreadActionMenuItem>;
  onThreadAction: (actionId: ThreadActionId) => void;
  onRenameThread: (title: string) => void;
  onRunProjectScript: (script: ProjectScript) => void;
  onAddProjectScript: (input: NewProjectScriptInput) => Promise<void>;
  onUpdateProjectScript: (scriptId: string, input: NewProjectScriptInput) => Promise<void>;
  onDeleteProjectScript: (scriptId: string) => Promise<void>;
  onToggleTerminal: () => void;
  onToggleFiles: () => void;
  onToggleAgents: () => void;
  onTogglePreview: () => void;
  onToggleDiff: () => void;
  /**
   * Receives the stable element the timeline portals its "Conversation
   * navigation" control into, so turn data never flows through header props.
   */
  navigationHostRef?: ((node: HTMLElement | null) => void) | undefined;
}

interface PanelToggleSpec {
  key: string;
  icon: ComponentType<{ className?: string }>;
  label: string;
  ariaLabel: string;
  shortcutLabel: string | null;
  state: RightPanelSurfaceHeaderState;
  disabled: boolean;
  disabledReason: string;
  badgeCount?: number;
  tooltipDetails?: ReactNode;
  onToggle: () => void;
}

const CRUMB_SEPARATOR = (
  <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-faint-foreground" />
);

export const ChatHeader = memo(function ChatHeader({
  activeThreadId,
  isServerThread,
  activeThreadTitle,
  nativeGoalSummary,
  scheduledOrigin,
  activeProjectId,
  activeProjectKind,
  activeProjectIcon,
  activeProjectName,
  activeProjectCwd,
  activeEnvironmentId,
  projectPicker,
  onNewThreadInProject,
  onOpenProjectSettings,
  onOpenProjectActions,
  workflowTitle,
  workflowType,
  onOpenWorkflow,
  onContinue,
  threadStatus,
  runtimeControls,
  isGitRepo,
  openInCwd,
  openInShortcutEnabled,
  activeProjectScripts,
  preferredScriptId,
  keybindings,
  availableEditors,
  terminalAvailable,
  terminalOpen,
  workspaceFilesAvailable,
  filesState,
  agentsState,
  previewState,
  previewAvailable,
  liveAgentCount,
  terminalToggleShortcutLabel,
  diffToggleShortcutLabel,
  agentsToggleShortcutLabel,
  gitCwd,
  diffState,
  threadActionItems,
  onThreadAction,
  onRenameThread,
  onRunProjectScript,
  onAddProjectScript,
  onUpdateProjectScript,
  onDeleteProjectScript,
  onToggleTerminal,
  onToggleFiles,
  onToggleAgents,
  onTogglePreview,
  onToggleDiff,
  workingTree,
  navigationHostRef,
}: ChatHeaderProps) {
  "use memo";
  const [renamingThreadId, setRenamingThreadId] = useState<ThreadId | null>(null);
  const isRenaming = renamingThreadId === activeThreadId;
  const agentsWorkingLabel =
    liveAgentCount > 0
      ? `${liveAgentCount} ${liveAgentCount === 1 ? "agent" : "agents"} working`
      : null;

  // Right-panel tabs: clicking a background tab brings it to front rather than closing it.
  const sidePanels: PanelToggleSpec[] = [
    {
      key: "files",
      icon: FilesIcon,
      label: "Files",
      ariaLabel: "Toggle workspace files",
      shortcutLabel: null,
      state: filesState,
      disabled: !workspaceFilesAvailable,
      disabledReason:
        activeProjectKind === "scratch"
          ? "Workspace files are available after the first message creates the thread's folder."
          : "Workspace files are unavailable because the project's folder is missing.",
      onToggle: onToggleFiles,
    },
    {
      key: "diff",
      icon: DiffIcon,
      label: "Diff",
      ariaLabel: "Toggle diff panel",
      shortcutLabel: diffToggleShortcutLabel,
      tooltipDetails:
        workingTree &&
        !workingTree.countUnavailableReason &&
        (workingTree.insertions > 0 || workingTree.deletions > 0) ? (
          <WorkingTreeBreakdown workingTree={workingTree} />
        ) : null,
      state: diffState,
      disabled: !isGitRepo && diffState === "closed",
      disabledReason: "Diff panel is unavailable because this project is not a git repository.",
      onToggle: onToggleDiff,
    },
    ...(previewAvailable
      ? [
          {
            key: "preview",
            icon: Globe2Icon,
            label: "Preview",
            ariaLabel: "Toggle preview",
            shortcutLabel: null,
            state: previewState,
            disabled: false,
            disabledReason: "",
            onToggle: onTogglePreview,
          } satisfies PanelToggleSpec,
        ]
      : []),
    {
      key: "agents",
      icon: BotIcon,
      label: agentsWorkingLabel ? `Agents · ${agentsWorkingLabel}` : "Agents",
      ariaLabel: agentsWorkingLabel
        ? `Toggle Agents panel, ${agentsWorkingLabel}`
        : "Toggle Agents panel",
      shortcutLabel: agentsToggleShortcutLabel,
      state: agentsState,
      disabled: false,
      disabledReason: "",
      badgeCount: liveAgentCount,
      onToggle: onToggleAgents,
    },
  ];
  // The terminal is a bottom drawer, so it sits apart from the side-panel tabs.
  const terminalPanel: PanelToggleSpec = {
    key: "terminal",
    icon: TerminalSquareIcon,
    label: "Terminal",
    ariaLabel: "Toggle terminal drawer",
    shortcutLabel: terminalToggleShortcutLabel,
    state: terminalOpen ? "active" : "closed",
    disabled: !terminalAvailable,
    disabledReason:
      activeProjectKind === "scratch"
        ? "Terminal is available after the first message creates the thread's folder."
        : "Terminal is unavailable because the project's folder is missing.",
    onToggle: onToggleTerminal,
  };

  const WorkflowIcon = workflowType ? WORKFLOW_TYPE_ICON[workflowType] : null;
  const handleProjectContextMenu = (event: MouseEvent<HTMLElement>) => {
    if (!activeProjectCwd || activeProjectKind === "scratch") return;
    event.preventDefault();
    event.stopPropagation();
    void showLocalPathContextMenu(activeProjectCwd, { x: event.clientX, y: event.clientY });
  };

  return (
    <div className="@container/header-actions flex min-w-0 flex-1 items-center gap-2">
      <nav
        aria-label="Breadcrumb"
        className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
      >
        {projectPicker ? (
          <ProjectPicker
            projects={projectPicker.projects}
            selection={projectPicker.selection}
            onSelect={projectPicker.onSelect}
            disabled={projectPicker.disabled ?? false}
            allowNone
            trigger="crumb"
            onContextMenu={handleProjectContextMenu}
          />
        ) : activeProjectName && onNewThreadInProject && onOpenProjectSettings ? (
          <Menu>
            <MenuTrigger
              onContextMenu={handleProjectContextMenu}
              render={
                <button
                  type="button"
                  className="flex min-w-0 max-w-44 shrink cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-ui text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={`Project actions for ${activeProjectName}`}
                />
              }
            >
              {activeProjectId ? (
                <ProjectIcon
                  projectId={activeProjectId}
                  kind={activeProjectKind}
                  name={activeProjectName}
                  icon={activeProjectIcon}
                  className="size-4 shrink-0"
                />
              ) : null}
              <span className="hidden truncate @md/header-actions:inline">{activeProjectName}</span>
            </MenuTrigger>
            <MenuPopup side="bottom" align="start">
              <MenuItem onClick={onNewThreadInProject}>
                <SquarePenIcon aria-hidden="true" />
                New thread in {activeProjectName}
              </MenuItem>
              <MenuItem onClick={onOpenProjectSettings}>
                <SettingsIcon aria-hidden="true" />
                Project settings
              </MenuItem>
              {onOpenProjectActions ? (
                <MenuItem onClick={onOpenProjectActions}>
                  <PlayIcon aria-hidden="true" />
                  Manage actions
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : activeProjectName ? (
          <span
            className="flex min-w-0 shrink items-center gap-1.5 px-1 text-ui text-muted-foreground"
            onContextMenu={handleProjectContextMenu}
          >
            {activeProjectId ? (
              <ProjectIcon
                projectId={activeProjectId}
                kind={activeProjectKind}
                name={activeProjectName}
                icon={activeProjectIcon}
                className="size-4 shrink-0"
              />
            ) : null}
            <span className="truncate">{activeProjectName}</span>
          </span>
        ) : null}
        <EnvironmentLocationBadge environmentId={activeEnvironmentId} prefix="on" />
        {projectPicker || activeProjectName ? CRUMB_SEPARATOR : null}
        {workflowTitle && onOpenWorkflow ? (
          <>
            <button
              type="button"
              onClick={onOpenWorkflow}
              title={workflowTitle}
              className="flex min-w-0 max-w-40 shrink items-center gap-1.5 rounded-md px-1 py-0.5 text-ui text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {WorkflowIcon && workflowType ? (
                <WorkflowIcon
                  aria-hidden="true"
                  className={cn("size-4 shrink-0", WORKFLOW_TYPE_ICON_CLASS[workflowType])}
                />
              ) : null}
              <span className="truncate">{workflowTitle}</span>
            </button>
            {CRUMB_SEPARATOR}
          </>
        ) : null}
        {isRenaming ? (
          <InlineTitleEditor
            key={activeThreadId}
            ariaLabel="Rename thread"
            className="min-w-24 max-w-72 flex-1 truncate rounded-sm border border-ring bg-transparent px-1 text-sm font-medium text-foreground outline-none"
            initialValue={activeThreadTitle}
            onCancel={() => setRenamingThreadId(null)}
            onCommit={(title) => {
              setRenamingThreadId(null);
              onRenameThread(title);
            }}
          />
        ) : (
          <h2
            className="min-w-0 shrink truncate px-1 text-sm font-medium text-foreground"
            title={activeThreadTitle}
            onDoubleClick={() => {
              if (threadActionItems.some((item) => item.id === "rename" && !item.disabled))
                setRenamingThreadId(activeThreadId);
            }}
          >
            {activeThreadTitle}
          </h2>
        )}
        <ScheduledOriginBadge origin={scheduledOrigin} />
        {nativeGoalSummary && (
          <span
            className="max-w-64 truncate text-xs text-muted-foreground"
            title={nativeGoalSummary}
          >
            {nativeGoalSummary}
          </span>
        )}
        {isServerThread ? (
          <>
            <ThreadPrLinks threadId={activeThreadId} />
            <ThreadAutomationsButton threadId={activeThreadId} />
            <ThreadSettlementControl threadId={activeThreadId} />
          </>
        ) : null}
        {threadStatus ? (
          <ThreadStatusPillBadge
            pill={threadStatus}
            variant="chip"
            live={false}
            hideLabelBelowMd
            className="shrink-0"
          />
        ) : null}
        <ChromeStatusChip activeThreadId={activeThreadId} />
        {/* Full wording when there is room; icon and count when the header is narrow. */}
        <ThreadQueueCountBadge
          threadId={activeThreadId}
          className="hidden @xl/header-actions:inline-flex"
        />
        <ThreadQueueCountBadge
          compact
          threadId={activeThreadId}
          className="@xl/header-actions:hidden"
        />
        {runtimeControls ? (
          <div data-slot="header-runtime-controls" className="flex shrink-0 items-center gap-1">
            {runtimeControls}
          </div>
        ) : null}
      </nav>
      <div className="flex shrink-0 items-center justify-end gap-px @xs/header-actions:gap-1 @sm/header-actions:gap-2">
        {activeProjectScripts && (
          <ProjectScriptsControl
            scripts={activeProjectScripts}
            keybindings={keybindings}
            preferredScriptId={preferredScriptId}
            onRunScript={onRunProjectScript}
            onAddScript={onAddProjectScript}
            onUpdateScript={onUpdateProjectScript}
            onDeleteScript={onDeleteProjectScript}
          />
        )}
        {activeProjectName && (
          <OpenInPicker
            keybindings={keybindings}
            availableEditors={availableEditors}
            openInCwd={openInCwd}
            enableShortcut={openInShortcutEnabled}
          />
        )}
        {activeProjectName && (
          <GitActionsControl
            gitCwd={gitCwd}
            activeThreadId={activeThreadId}
            isServerThread={isServerThread}
          />
        )}
        {activeProjectName ? (
          <Separator
            orientation="vertical"
            className="mx-0.5 h-4 self-center @max-[18rem]/header-actions:hidden"
          />
        ) : null}
        <div
          role="group"
          aria-label="Conversation view"
          className="flex items-center gap-px rounded-lg border border-border/70 bg-muted/40 p-0.5"
        >
          {navigationHostRef ? (
            <span ref={navigationHostRef} className="contents" data-conversation-navigation-host />
          ) : null}
          <ConversationMenu label="Display density" icon={SlidersHorizontalIcon}>
            <DisplayDensityMenu />
          </ConversationMenu>
          {onContinue && (
            <ConversationMenu label="Continue with…" icon={MessageSquareShareIcon}>
              <MenuPopup side="bottom" align="end">
                <ContinueWithMenuItems onSelect={onContinue} />
              </MenuPopup>
            </ConversationMenu>
          )}
        </div>
        <Separator
          orientation="vertical"
          className="mx-0.5 h-4 self-center @max-[18rem]/header-actions:hidden"
        />
        <div className="hidden items-center gap-2 @xl/header-actions:flex">
          <div
            role="group"
            aria-label="Side panel"
            className="flex items-center gap-px rounded-lg border border-border/70 bg-muted/40 p-0.5"
          >
            {sidePanels.map((panel) => (
              <PanelToggle key={panel.key} panel={panel} variant="segmented" />
            ))}
          </div>
          <Separator orientation="vertical" className="mx-0.5 h-4 self-center" />
          <PanelToggle panel={terminalPanel} />
        </div>
        <Menu>
          <Tooltip>
            <MenuTrigger
              render={
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label="Panels"
                      className="relative text-muted-foreground @xl/header-actions:hidden"
                    />
                  }
                />
              }
            >
              <PanelRightIcon aria-hidden="true" className="size-4" />
              {liveAgentCount > 0 ? (
                <span
                  aria-hidden="true"
                  className="absolute -top-1 -right-1 size-2 rounded-full bg-info"
                />
              ) : null}
            </MenuTrigger>
            <TooltipPopup side="bottom">Panels</TooltipPopup>
          </Tooltip>
          <MenuPopup side="bottom" align="end" className="min-w-52">
            <MenuGroup>
              <MenuGroupLabel>Side panel</MenuGroupLabel>
              {sidePanels.map((panel) => (
                <PanelMenuItem key={panel.key} panel={panel} />
              ))}
            </MenuGroup>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>Bottom</MenuGroupLabel>
              <PanelMenuItem panel={terminalPanel} />
            </MenuGroup>
          </MenuPopup>
        </Menu>
        <Menu>
          <Tooltip>
            <MenuTrigger
              render={
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label="Thread actions"
                      className="text-muted-foreground"
                    />
                  }
                />
              }
            >
              <EllipsisIcon aria-hidden="true" className="size-4" />
            </MenuTrigger>
            <TooltipPopup side="bottom">Thread actions</TooltipPopup>
          </Tooltip>
          <MenuPopup side="bottom" align="end">
            {threadActionItems.map((item) => (
              <ThreadActionMenuEntry
                key={item.id}
                item={item}
                separatorBefore={item.separatorBefore === true}
                onSelect={(id) => {
                  if (id === "rename") {
                    setRenamingThreadId(activeThreadId);
                    return;
                  }
                  onThreadAction(id);
                }}
              />
            ))}
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
});

function ConversationMenu({
  label,
  icon: Icon,
  children,
}: {
  label: string;
  icon: ComponentType<{ className?: string }>;
  children: ReactNode;
}) {
  return (
    <Menu>
      <Tooltip>
        <MenuTrigger
          render={
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={label}
                  className="text-muted-foreground"
                />
              }
            />
          }
        >
          <Icon aria-hidden="true" className="size-4" />
        </MenuTrigger>
        <TooltipPopup side="bottom">{label}</TooltipPopup>
      </Tooltip>
      {children}
    </Menu>
  );
}

function DisplayDensityMenu() {
  const profile = useAppSettingsSelector(getDisplayProfile);
  return (
    <MenuPopup side="bottom" align="end">
      <MenuGroup>
        <MenuGroupLabel>Display density{profile === "custom" ? " · Custom" : ""}</MenuGroupLabel>
        {profile === "custom" ? (
          <p className="max-w-56 px-2 py-1 text-xs text-muted-foreground">
            {DISPLAY_PROFILE_CUSTOM_WARNING}
          </p>
        ) : null}
        {DISPLAY_PROFILE_NAMES.map((name) => (
          <MenuCheckboxItem
            key={name}
            checked={profile === name}
            onCheckedChange={() => updateAppSettings(displayProfilePatchFor(name))}
          >
            {DISPLAY_PROFILE_LABELS[name]}
          </MenuCheckboxItem>
        ))}
      </MenuGroup>
    </MenuPopup>
  );
}

function PanelToggle(props: { panel: PanelToggleSpec; variant?: "default" | "segmented" }) {
  const { panel } = props;
  return (
    <ToolbarToggle
      icon={panel.icon}
      label={panel.label}
      ariaLabel={panel.ariaLabel}
      shortcutLabel={panel.shortcutLabel}
      tooltipDetails={panel.tooltipDetails}
      pressed={panel.state === "active"}
      inBackground={panel.state === "background"}
      variant={props.variant}
      onPressedChange={() => panel.onToggle()}
      disabled={panel.disabled}
      disabledReason={panel.disabledReason}
      badgeCount={panel.badgeCount}
    />
  );
}

const WorkingTreeBreakdown = memo(function WorkingTreeBreakdown({
  workingTree,
}: {
  workingTree: GitStatusResult["workingTree"];
}) {
  const breakdown = {
    code: { additions: 0, deletions: 0 },
    tests: { additions: 0, deletions: 0 },
    mocks: { additions: 0, deletions: 0 },
    generated: { additions: 0, deletions: 0 },
    docs: { additions: 0, deletions: 0 },
  };
  for (const file of workingTree.files) {
    const counts = breakdown[classifyChangedFile(file.path)];
    counts.additions += file.insertions;
    counts.deletions += file.deletions;
  }
  return (
    <ChangeBreakdownGrid
      breakdown={breakdown}
      additions={workingTree.insertions}
      deletions={workingTree.deletions}
    />
  );
});

function PanelMenuItem(props: { panel: PanelToggleSpec }) {
  const { panel } = props;
  const Icon = panel.icon;
  return (
    <MenuCheckboxItem
      checked={panel.state === "active"}
      disabled={panel.disabled}
      aria-label={`${panel.ariaLabel}${panel.state === "background" ? ", open in background" : ""}`}
      onCheckedChange={() => panel.onToggle()}
    >
      <span className="flex w-full items-center gap-2">
        <Icon aria-hidden="true" className="size-4 text-muted-foreground" />
        <span className="truncate">{panel.label}</span>
        {panel.state === "background" ? (
          <span className="ml-auto pl-3 text-xs text-muted-foreground">in background</span>
        ) : null}
        {panel.badgeCount && panel.badgeCount > 0 ? (
          <span
            aria-hidden="true"
            className={cn(
              "flex h-4 min-w-4 items-center justify-center rounded-full bg-info px-1 text-2xs leading-none font-semibold text-white tabular-nums",
              panel.state !== "background" && "ml-auto",
            )}
          >
            {panel.badgeCount}
          </span>
        ) : null}
      </span>
    </MenuCheckboxItem>
  );
}

function ThreadActionMenuEntry(props: {
  item: ThreadActionMenuItem;
  separatorBefore: boolean;
  onSelect: (id: ThreadActionId) => void;
}) {
  return (
    <>
      {props.separatorBefore ? <MenuSeparator /> : null}
      {props.item.children ? (
        <MenuSub>
          <MenuSubTrigger disabled={props.item.disabled}>
            <ContextMenuIcon name={props.item.icon} />
            {props.item.label}
          </MenuSubTrigger>
          <MenuSubPopup>
            {props.item.children.map((item) => (
              <ThreadActionMenuEntry
                key={item.id}
                item={item}
                separatorBefore={item.separatorBefore === true}
                onSelect={props.onSelect}
              />
            ))}
          </MenuSubPopup>
        </MenuSub>
      ) : (
        <MenuItem
          disabled={props.item.disabled}
          variant={props.item.destructive ? "destructive" : "default"}
          onClick={() => props.onSelect(props.item.id)}
        >
          <ContextMenuIcon name={props.item.icon} />
          {props.item.label}
        </MenuItem>
      )}
    </>
  );
}
