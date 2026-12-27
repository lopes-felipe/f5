import "../../index.css";

import type { ComponentProps, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const disabledReasons = vi.hoisted(() => new Map<string, string | undefined>());
const coordinator = vi.hoisted(() => ({ enabled: false, open: vi.fn() }));
vi.mock("./ThreadOrchestrator", () => ({
  useCoordinatorEnabled: () => coordinator.enabled,
  openCoordinator: coordinator.open,
}));

vi.mock("../ui/toolbar-toggle", async (importOriginal) => {
  const original = await importOriginal<typeof import("../ui/toolbar-toggle")>();
  return {
    ToolbarToggle: (props: ComponentProps<typeof original.ToolbarToggle>) => {
      if (props.disabled) disabledReasons.set(props.label, props.disabledReason);
      return <original.ToolbarToggle {...props} />;
    },
  };
});

vi.mock("../GitActionsControl", () => ({
  default: () => <span data-testid="git-actions" />,
}));

vi.mock("../ProjectScriptsControl", () => ({
  default: () => <span data-testid="project-scripts" />,
}));

vi.mock("./OpenInPicker", () => ({
  OpenInPicker: () => null,
}));

vi.mock("../ui/sidebar", () => ({
  SidebarTrigger: (props: Record<string, unknown>) => <button type="button" {...props} />,
}));

import { ChatHeader } from "./ChatHeader";
import {
  displayProfilePatchFor,
  getDisplayProfile,
  readAppSettingsSnapshot,
  updateAppSettings,
} from "../../appSettings";

type ChatHeaderProps = ComponentProps<typeof ChatHeader>;

function makeProps(overrides: Partial<ChatHeaderProps> = {}): ChatHeaderProps {
  return {
    isServerThread: true,
    activeThreadId: "thread-1" as never,
    activeThreadTitle: "Thread",
    activeProjectName: undefined,
    workflowTitle: undefined,
    onOpenWorkflow: undefined,
    isGitRepo: true,
    openInCwd: null,
    openInShortcutEnabled: true,
    activeProjectScripts: undefined,
    preferredScriptId: null,
    keybindings: [],
    availableEditors: [],
    terminalAvailable: false,
    terminalOpen: false,
    workspaceFilesAvailable: false,
    filesState: "closed",
    agentsState: "closed",
    previewState: "closed",
    previewAvailable: false,
    liveAgentCount: 0,
    terminalToggleShortcutLabel: null,
    agentsToggleShortcutLabel: null,
    diffToggleShortcutLabel: null,
    gitCwd: null,
    diffState: "closed",
    threadActionItems: [],
    onThreadAction: () => {},
    onRenameThread: () => {},
    onRunProjectScript: () => {},
    onAddProjectScript: async () => {},
    onUpdateProjectScript: async () => {},
    onDeleteProjectScript: async () => {},
    onToggleTerminal: () => {},
    onToggleFiles: () => {},
    onToggleAgents: () => {},
    onTogglePreview: () => {},
    onToggleDiff: () => {},
    ...overrides,
  };
}

const queryClients: QueryClient[] = [];
/** The default width fits the inline panel toggles (they collapse into a menu below 36rem). */
function renderHeader(overrides: Partial<ChatHeaderProps> = {}, width = 900) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClients.push(client);
  return render(
    <div style={{ width }}>
      <ChatHeader {...makeProps(overrides)} />
    </div>,
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
}

describe("ChatHeader", () => {
  it.each([false, true])("offers coordination only when enabled (%s)", async (enabled) => {
    coordinator.enabled = enabled;
    await page.viewport(900, 680);
    const screen = await renderHeader({
      threadActionItems: [
        { id: "rename", label: "Rename thread" },
        { id: "regenerate-title", label: "Regenerate title" },
      ],
    });
    try {
      await page.getByRole("button", { name: "Thread actions" }).click();
      await expect.element(page.getByRole("menuitem", { name: "Rename thread" })).toBeVisible();
      await expect.poll(() => getComputedStyle(page.getByRole("menu").element()).opacity).toBe("1");
      await page.screenshot({
        path: "../../../.playwright/screenshots/header-" + (enabled ? "after" : "before") + ".png",
      });
      const item = page.getByRole("menuitem", { name: "Start orchestrator…" });
      if (enabled) {
        await item.click();
        expect(coordinator.open).toHaveBeenCalledWith("thread-1");
      } else await expect.element(item).not.toBeInTheDocument();
    } finally {
      coordinator.enabled = false;
      await screen.unmount();
    }
  });
  it("changes display density from the header", async () => {
    const previousSettings = readAppSettingsSnapshot();
    updateAppSettings(displayProfilePatchFor("detailed"));
    const screen = await renderHeader();
    try {
      await page
        .getByRole("group", { name: "Conversation view" })
        .getByRole("button", { name: "Display density" })
        .click();
      await expect.element(page.getByRole("menuitemcheckbox", { name: "Detailed" })).toBeChecked();
      await page.getByRole("menuitemcheckbox", { name: "Minimal" }).click();
      expect(getDisplayProfile(readAppSettingsSnapshot())).toBe("minimal");
    } finally {
      await screen.unmount();
      updateAppSettings(previousSettings);
    }
  });

  it.each([
    ["scratch", "after the first message creates the thread's folder."],
    ["standard", "because the project's folder is missing."],
  ] as const)("explains unavailable workspace controls for %s threads", async (kind, reason) => {
    await renderHeader({ activeProjectKind: kind });
    expect(disabledReasons.get("Files")).toBe(
      `Workspace files are ${kind === "scratch" ? "available" : "unavailable"} ${reason}`,
    );
    expect(disabledReasons.get("Terminal")).toBe(
      `Terminal is ${kind === "scratch" ? "available" : "unavailable"} ${reason}`,
    );
  });

  it("shows scratch breadcrumbs without project settings or scripts, with terminal available after allocation", async () => {
    const base = {
      activeProjectId: "scratch" as never,
      activeProjectKind: "scratch" as const,
      activeProjectName: "No project",
      isGitRepo: false,
      activeProjectScripts: undefined,
      onNewThreadInProject: () => {},
      onOpenProjectSettings: undefined,
    };
    const view = await renderHeader(base);
    await expect.element(page.getByText("No project", { exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: "Project actions for No project" }).all()).toHaveLength(
      0,
    );
    expect(document.querySelector('[data-testid="project-scripts"]')).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    await expect
      .element(page.getByRole("button", { name: "Toggle terminal drawer" }))
      .toBeDisabled();
    await view.unmount();
    await renderHeader({
      ...base,
      openInCwd: "/state/scratch/own",
      terminalAvailable: true,
      workspaceFilesAvailable: true,
    });
    await expect
      .element(page.getByRole("button", { name: "Toggle terminal drawer" }))
      .toBeEnabled();
  });
  afterEach(() => {
    disabledReasons.clear();
    for (const client of queryClients.splice(0)) client.clear();
    document.body.innerHTML = "";
  });

  it("renders provider-native goal status in the header", async () => {
    const screen = await renderHeader({ nativeGoalSummary: "Goal: All tests pass · active" });
    try {
      await expect
        .element(page.getByText("Goal: All tests pass · active", { exact: true }))
        .toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("collapses the panel toggles into a Panels menu when the header is narrow", async () => {
    const onToggleDiff = vi.fn();
    const screen = await renderHeader({ diffToggleShortcutLabel: "Mod+D", onToggleDiff }, 320);

    try {
      expect(document.querySelector('[aria-label="Toggle diff panel"]')).not.toBeNull();
      await expect
        .element(page.getByRole("button", { name: "Toggle diff panel" }))
        .not.toBeInTheDocument();
      await page.getByRole("button", { name: "Panels" }).click();
      await page.getByRole("menuitemcheckbox", { name: "Toggle diff panel" }).click();
      expect(onToggleDiff).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });

  it("renders a workspace files toggle when file browsing is available", async () => {
    const onToggleFiles = vi.fn();
    const screen = await renderHeader({
      activeProjectName: "Project",
      workspaceFilesAvailable: true,
      onToggleFiles,
    });

    try {
      const filesToggle = page.getByRole("button", { name: "Toggle workspace files" });
      await expect.element(filesToggle).toBeEnabled();
      await filesToggle.click();
      expect(onToggleFiles).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });

  it("shows the working-tree change breakdown on the Diff button", async () => {
    const screen = await renderHeader({
      workingTree: {
        files: [
          { path: "src/main.ts", insertions: 3, deletions: 1 },
          { path: "src/main.test.ts", insertions: 5, deletions: 0 },
          { path: "README.md", insertions: 2, deletions: 1 },
        ],
        insertions: 10,
        deletions: 2,
      },
    });
    try {
      await page.getByRole("button", { name: "Toggle diff panel" }).hover();
      await expect.element(page.getByText("tests", { exact: true })).toBeVisible();
      await expect.element(page.getByText("docs", { exact: true })).toBeVisible();
      await expect.element(page.getByText("+10", { exact: true })).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("shows the live agent count and toggles the Agents panel", async () => {
    const onToggleAgents = vi.fn();
    const screen = await renderHeader({ liveAgentCount: 3, onToggleAgents });

    try {
      const agentsToggle = page.getByRole("button", {
        name: "Toggle Agents panel, 3 agents working",
      });
      await expect.element(agentsToggle).toBeEnabled();
      expect(agentsToggle.element().textContent).toContain("3");
      await agentsToggle.click();
      expect(onToggleAgents).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });

  it("groups side-panel toggles, including Preview, apart from the terminal", async () => {
    const onTogglePreview = vi.fn();
    const screen = await renderHeader({
      previewAvailable: true,
      previewState: "active",
      agentsState: "background",
      onTogglePreview,
    });

    try {
      const sideGroup = page.getByRole("group", { name: "Side panel" });
      const previewToggle = sideGroup.getByRole("button", { name: "Toggle preview" });
      await expect.element(previewToggle).toHaveAttribute("aria-pressed", "true");
      await previewToggle.click();
      expect(onTogglePreview).toHaveBeenCalledTimes(1);

      const agentsToggle = sideGroup.getByRole("button", {
        name: "Toggle Agents panel, open in background",
        exact: true,
      });
      await expect.element(agentsToggle).toHaveAttribute("aria-pressed", "false");
      await expect.element(agentsToggle).toHaveAttribute("data-in-background", "");
      await agentsToggle.hover();
      await expect.element(page.getByText("Agents · open in background")).toBeVisible();

      await expect
        .element(sideGroup.getByRole("button", { name: "Toggle terminal drawer" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Toggle terminal drawer" }))
        .toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("hides the Preview toggle when the preview host is unavailable", async () => {
    const screen = await renderHeader({ previewAvailable: false }, 320);

    try {
      expect(document.querySelector('[aria-label="Toggle preview"]')).toBeNull();
      await page.getByRole("button", { name: "Panels" }).click();
      await expect
        .element(page.getByRole("menuitemcheckbox", { name: "Toggle diff panel" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("menuitemcheckbox", { name: "Toggle preview" }))
        .not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("groups the narrow Panels menu by side panel and bottom drawer", async () => {
    const screen = await renderHeader(
      { previewAvailable: true, previewState: "active", agentsState: "background" },
      320,
    );

    try {
      await page.getByRole("button", { name: "Panels" }).click();
      await expect.element(page.getByText("Side panel", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Bottom", { exact: true })).toBeVisible();
      await expect
        .element(page.getByRole("menuitemcheckbox", { name: "Toggle preview" }))
        .toHaveAttribute("aria-checked", "true");
      const agentsItem = page.getByRole("menuitemcheckbox", {
        name: "Toggle Agents panel, open in background",
        exact: true,
      });
      await expect.element(agentsItem).toHaveAttribute("aria-checked", "false");
      expect(agentsItem.element().textContent).toContain("in background");
    } finally {
      await screen.unmount();
    }
  });

  it("offers thread actions and commits an IME-safe inline rename", async () => {
    const onThreadAction = vi.fn();
    const onRenameThread = vi.fn();
    const screen = await renderHeader({
      threadActionItems: [
        { id: "rename", label: "Rename thread" },
        { id: "regenerate-title", label: "Regenerate title" },
      ],
      onThreadAction,
      onRenameThread,
    });

    try {
      await page.getByRole("button", { name: "Thread actions" }).click();
      await page.getByRole("menuitem", { name: "Regenerate title" }).click();
      expect(onThreadAction).toHaveBeenCalledWith("regenerate-title");

      await page.getByRole("button", { name: "Thread actions" }).click();
      await page.getByRole("menuitem", { name: "Rename thread" }).click();
      const input = document.querySelector<HTMLInputElement>('[aria-label="Rename thread"]');
      expect(input).not.toBeNull();
      if (!input) return;
      await page.getByRole("textbox", { name: "Rename thread" }).fill("Renamed thread");

      const composingEnter = new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Enter",
      });
      Object.defineProperty(composingEnter, "isComposing", { value: true });
      input.dispatchEvent(composingEnter);
      expect(onRenameThread).not.toHaveBeenCalled();

      input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
      expect(onRenameThread).toHaveBeenCalledWith("Renamed thread");
    } finally {
      await screen.unmount();
    }
  });

  it("offers project-scoped actions from the project badge", async () => {
    const onNewThreadInProject = vi.fn();
    const onOpenProjectSettings = vi.fn();
    const onOpenProjectActions = vi.fn();
    const screen = await renderHeader({
      activeProjectName: "Project Alpha",
      onNewThreadInProject,
      onOpenProjectSettings,
      onOpenProjectActions,
    });

    try {
      await page.getByRole("button", { name: "Project actions for Project Alpha" }).click();
      await page.getByRole("menuitem", { name: "New thread in Project Alpha" }).click();
      expect(onNewThreadInProject).toHaveBeenCalledTimes(1);

      await page.getByRole("button", { name: "Project actions for Project Alpha" }).click();
      await page.getByRole("menuitem", { name: "Project settings" }).click();
      expect(onOpenProjectSettings).toHaveBeenCalledTimes(1);

      await page.getByRole("button", { name: "Project actions for Project Alpha" }).click();
      await page.getByRole("menuitem", { name: "Manage actions" }).click();
      expect(onOpenProjectActions).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });

  it("replaces the project actions with a project picker on an unsent draft", async () => {
    const onSelect = vi.fn();
    const project = (id: string, name: string) => ({
      id: id as never,
      name,
      cwd: `/repo/${id}`,
      model: "gpt-5.1",
      createdAt: "2026-11-01T00:00:00.000Z",
      expanded: true,
      scripts: [],
      memories: [],
    });
    const screen = await renderHeader({
      isServerThread: false,
      activeProjectId: "alpha" as never,
      activeProjectName: "Project Alpha",
      onNewThreadInProject: () => {},
      onOpenProjectSettings: () => {},
      projectPicker: {
        projects: [project("alpha", "Project Alpha"), project("beta", "Project Beta")],
        selection: { kind: "project", projectId: "alpha" as never },
        onSelect,
      },
    });

    try {
      expect(
        page.getByRole("button", { name: "Project actions for Project Alpha" }).elements(),
      ).toHaveLength(0);
      await page.getByRole("combobox", { name: "Project: Project Alpha" }).click();
      await page.getByRole("option", { name: "Project Beta" }).getByText("Project Beta").click();
      expect(onSelect).toHaveBeenCalledWith({ kind: "project", projectId: "beta" });

      await page.getByRole("combobox", { name: "Project: Project Alpha" }).click();
      await page.getByTestId("project-picker-no-project").click();
      expect(onSelect).toHaveBeenLastCalledWith({ kind: "none" });
    } finally {
      await screen.unmount();
    }
  });
});
