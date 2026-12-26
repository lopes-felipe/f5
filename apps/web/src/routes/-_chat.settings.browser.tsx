import {
  DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  DEFAULT_SERVER_SETTINGS,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import "../index.css";

import type { NativeApi, ProjectId, ServerConfig } from "@t3tools/contracts";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { parsePersistedAppSettings } from "../appSettings";
import { migrateLegacyClientSetting } from "../hooks/useMigrateClientSettings";
import { resetPendingServerSettingsForTests } from "../hooks/pendingServerSettings";
import { getRouter } from "../router";
import { useStore } from "../store";
import { createTestServerProvider } from "../testServerProvider";

vi.mock("../components/CommandPalette", () => ({
  CommandPalette: ({ children }: { children?: ReactNode }) => children ?? null,
}));

vi.mock("../components/DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => children ?? null,
}));

vi.mock("../components/ModelRecencyController", () => ({
  default: () => null,
}));

vi.mock("../components/ThreadRecencyController", () => ({
  default: () => null,
}));

vi.mock("../components/ThreadStatusNotificationController", () => ({
  default: () => null,
}));

vi.mock("../components/Sidebar", () => ({
  __esModule: true,
  default: () => <div data-testid="mock-thread-sidebar">Mock sidebar</div>,
}));

vi.mock("../components/WebSocketConnectionSurface", () => ({
  SlowRpcWarningToastCoordinator: () => null,
  WebSocketConnectionSurface: ({ children }: { children?: ReactNode }) => children ?? null,
}));

const { nativeApiRef } = vi.hoisted(() => ({
  nativeApiRef: {
    current: undefined as NativeApi | undefined,
  },
}));

vi.mock("../nativeApi", () => ({
  ensureNativeApi: () => {
    if (!nativeApiRef.current) {
      throw new Error("Native API not found");
    }
    return nativeApiRef.current;
  },
  readNativeApi: () => nativeApiRef.current,
}));

const APP_SETTINGS_STORAGE_KEY = "t3code:app-settings:v1";
const NOW_ISO = "2026-04-22T12:00:00.000Z";
const PROJECT_ONE = "project-settings-1" as ProjectId;
const PROJECT_TWO = "project-settings-2" as ProjectId;
const MOD_N_SHORTCUT = {
  key: "n",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: true,
} as const;

function fillInput(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector);
  if (!input) {
    throw new Error(`Missing input: ${selector}`);
  }
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  valueSetter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function getCategoryPanel(category: string): HTMLElement {
  const panel = document.querySelector<HTMLElement>(`[data-settings-category-panel="${category}"]`);
  if (!panel) {
    throw new Error(`Missing settings category panel: ${category}`);
  }
  return panel;
}

function expectCategoryVisible(category: string) {
  expect(getCategoryPanel(category).hasAttribute("hidden")).toBe(false);
}

function getCategoryPanelText(category: string): string {
  return getCategoryPanel(category).textContent ?? "";
}

async function selectScopeProject(projectName: string) {
  await page.getByRole("combobox", { name: "Settings scope" }).click();
  await page.getByRole("combobox", { name: "Search projects" }).fill(projectName);
  await page.getByRole("option", { name: projectName, exact: true }).click();
  await vi.waitFor(() => {
    expect(
      document.querySelector<HTMLElement>('[aria-label="Settings scope"]')?.textContent,
    ).toContain(projectName);
  });
}

function seedAppSettings(settings: Record<string, unknown> = {}) {
  localStorage.setItem(
    APP_SETTINGS_STORAGE_KEY,
    JSON.stringify({
      ...parsePersistedAppSettings(null),
      ...settings,
    }),
  );
}

function seedProjects() {
  useStore.setState({
    projects: [
      {
        id: PROJECT_ONE,
        name: "Project One",
        cwd: "/repo/project-one",
        model: "gpt-5.4",
        createdAt: NOW_ISO,
        expanded: true,
        scripts: [],
        skills: [],
        memories: [
          {
            id: "memory-1",
            projectId: PROJECT_ONE,
            scope: "project",
            type: "project",
            name: "Build rule",
            description: "Keep changes small.",
            body: "Prefer small, reviewable changes.",
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
      },
      {
        id: PROJECT_TWO,
        name: "Project Two",
        cwd: "/repo/project-two",
        model: "gpt-5.4",
        createdAt: NOW_ISO,
        expanded: true,
        scripts: [],
        skills: [],
        memories: [],
      },
    ],
    threads: [],
    threadsHydrated: true,
    planningWorkflows: [],
    codeReviewWorkflows: [],
    investigationWorkflows: [],
  });
}

function createNativeApiMock(options?: { serverConfig?: Partial<ServerConfig> }) {
  let serverConfig: ServerConfig = {
    cwd: "/repo/project-one",
    keybindingsConfigPath: "/repo/project-one/.t3code-keybindings.json",
    keybindings: [],
    customKeybindings: [],
    issues: [],
    providers: [createTestServerProvider("codex", { checkedAt: NOW_ISO })],
    availableEditors: [],
    ...options?.serverConfig,
  };

  nativeApiRef.current = {
    // The Data page's storage panels only need to mount here: subscriptions are no-ops and
    // requests stay pending.
    storage: new Proxy(
      {},
      {
        get: (_target, property) =>
          typeof property === "string" && property.startsWith("on")
            ? () => () => undefined
            : () => new Promise(() => undefined),
      },
    ),
    server: {
      getConfig: vi.fn(async () => serverConfig),
      reportClientDiagnostics: vi.fn(async () => undefined),
      updateSettings: vi.fn(async (patch) => {
        serverConfig = {
          ...serverConfig,
          settings: applyServerSettingsPatch(
            serverConfig.settings ?? DEFAULT_SERVER_SETTINGS,
            patch,
          ),
        };
        return serverConfig.settings;
      }),
      getProjectSettings: vi.fn(async ({ projectId }) =>
        resolveProjectSettings({
          projectId,
          global: serverConfig.settings ?? DEFAULT_SERVER_SETTINGS,
        }),
      ),
      migrateClientSetting: vi.fn(async ({ value }) => ({ applied: true, currentValue: value })),
    },
    shell: {
      openInEditor: vi.fn(async () => undefined),
      openExternal: vi.fn(async () => undefined),
    },
    mcp: {
      getCommonConfig: vi.fn(async () => ({
        version: "common-v1",
        servers: {
          filesystem: {
            type: "stdio",
            command: "npx",
          },
        },
      })),
      getProjectConfig: vi.fn(async ({ projectId }: { projectId: ProjectId }) => ({
        projectId,
        version: `project-${projectId}`,
        servers: {
          [`project-${projectId}`]: {
            type: "stdio",
            command: "project-command",
          },
        },
      })),
      getEffectiveConfig: vi.fn(async ({ projectId }: { projectId: ProjectId }) => ({
        projectId,
        commonVersion: "common-v1",
        projectVersion: `project-${projectId}`,
        effectiveVersion: `effective-${projectId}`,
        servers: {
          filesystem: {
            type: "stdio",
            command: "npx",
          },
          [`project-${projectId}`]: {
            type: "stdio",
            command: "project-command",
          },
        },
      })),
      getProviderStatus: vi.fn(
        async ({
          provider,
          projectId,
        }: {
          provider: "codex" | "claudeAgent";
          projectId: ProjectId;
        }) => ({
          provider,
          projectId,
          support: "supported" as const,
          available: true,
          authStatus: "authenticated" as const,
          configVersion: `effective-${projectId}`,
        }),
      ),
      getServerStatuses: vi.fn(
        async ({
          provider,
          projectId,
        }: {
          provider: "codex" | "claudeAgent";
          projectId: ProjectId;
        }) => ({
          provider,
          projectId,
          support: "supported" as const,
          configVersion: `effective-${projectId}`,
          statuses: [
            {
              name: "filesystem",
              state: "ready" as const,
              authStatus: "authenticated" as const,
              toolCount: 1,
              resourceCount: 0,
              resourceTemplateCount: 0,
            },
            {
              name: `project-${projectId}`,
              state: "ready" as const,
              authStatus: "authenticated" as const,
              toolCount: 1,
              resourceCount: 0,
              resourceTemplateCount: 0,
            },
          ],
        }),
      ),
      getLoginStatus: vi.fn(
        async ({
          provider,
          projectId,
          serverName,
        }: {
          provider: "codex" | "claudeAgent";
          projectId: ProjectId;
          serverName?: string;
        }) => ({
          target: serverName ? ("server" as const) : ("provider" as const),
          mode: "cli" as const,
          provider,
          projectId,
          ...(serverName ? { serverName } : {}),
          status: "idle" as const,
        }),
      ),
      applyToLiveSessions: vi.fn(async () => ({
        scope: "project",
        projectId: PROJECT_ONE,
        codexReloaded: 0,
        claudeRestarted: 0,
        skipped: 0,
        configVersion: "effective",
      })),
      replaceCommonConfig: vi.fn(),
      replaceProjectConfig: vi.fn(),
      startLogin: vi.fn(),
      onStatusUpdated: vi.fn(() => () => {}),
    },
    orchestration: {
      getSnapshot: vi.fn(async () => ({
        snapshotSequence: 1,
        projects: [],
        planningWorkflows: [],
        codeReviewWorkflows: [],
        investigationWorkflows: [],
        threads: [],
        updatedAt: NOW_ISO,
      })),
      dispatchCommand: vi.fn(async () => undefined),
      onDomainEvent: vi.fn(() => () => {}),
    },
    projects: {
      listRepositories: vi.fn(async () => []),
      getCheckedInConfig: vi.fn(async ({ projectId }: { projectId: ProjectId }) => ({
        projectId,
        sourceFile: null,
        defaultThreadEnvMode: null,
        iconPath: null,
        diagnostics: [],
      })),
    },
    terminal: {
      onEvent: vi.fn(() => () => {}),
    },
    git: {
      onStatusInvalidated: vi.fn(() => () => {}),
    },
    agentBridge: {
      getState: vi.fn(async () => ({
        revision: 0,
        enabled: false,
        local: { status: "stopped", port: null, detail: null },
        stdio: { desktop: null, cli: { command: "f5", args: ["bridge"], env: {} } },
        clients: [],
      })),
      onStateChanged: vi.fn(() => () => {}),
    },
    // The chat layout subscribes to scheduled-task changes.
    scheduledTasks: {
      onChanged: vi.fn(() => () => {}),
    },
  } as unknown as NativeApi;
}

async function renderSettingsRoute(
  initialEntry = "/settings",
  options?: {
    serverConfig?: Partial<ServerConfig>;
    appSettings?: Record<string, unknown>;
    /** Text that shows the page has rendered; pages outside Settings pass their own. */
    ready?: RegExp;
  },
) {
  createNativeApiMock(options);
  seedProjects();
  seedAppSettings(options?.appSettings);

  const history = createMemoryHistory({
    initialEntries: [initialEntry],
  });
  const router = getRouter(history);
  await router.load();
  const screen = await render(<RouterProvider router={router} />);

  await vi.waitFor(() => {
    expect(document.body.textContent).toMatch(options?.ready ?? /settings/i);
  });

  return { screen, router, history, queryClient: router.options.context.queryClient };
}

describe("settings route", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetPendingServerSettingsForTests();
    nativeApiRef.current = undefined;
    localStorage.clear();
    document.body.innerHTML = "";
    document.documentElement.removeAttribute("style");
    useStore.setState({
      projects: [],
      threads: [],
      threadsHydrated: false,
      planningWorkflows: [],
      codeReviewWorkflows: [],
      investigationWorkflows: [],
    });
  });

  it("invalidates cached workflow details when project settings refresh the startup snapshot", async () => {
    const { screen, router } = await renderSettingsRoute(
      `/settings?category=project&project=${PROJECT_ONE}`,
    );
    const client = router.options.context.queryClient;
    const key = ["workflow-platform", "details", "planning", "cached-run"];
    try {
      client.setQueryData(key, { detail: "old" });
      nativeApiRef.current!.orchestration.getStartupSnapshot = vi.fn(async () => ({
        snapshot: {
          snapshotSequence: 1,
          pinRevision: 0,
          projects: [],
          threads: [],
          planningWorkflows: [],
          codeReviewWorkflows: [],
          investigationWorkflows: [],
          updatedAt: NOW_ISO,
        },
        threadTailDetails: null,
      }));
      await page.getByRole("combobox", { name: "Project icon source" }).click();
      await page.getByRole("option", { name: "Emoji", exact: true }).click();
      await vi.waitFor(() => expect(client.getQueryState(key)?.isInvalidated).toBe(true));
      expect(nativeApiRef.current!.orchestration.getStartupSnapshot).toHaveBeenCalled();
    } finally {
      await screen.unmount();
      client.clear();
    }
  });

  it("lists runtime providers and resets model options when switching the project text-generation account", async () => {
    const { screen } = await renderSettingsRoute(`/settings?category=git&project=${PROJECT_ONE}`, {
      serverConfig: {
        providers: [createTestServerProvider("codex"), createTestServerProvider("claudeAgent")],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: {
            [PROJECT_ONE]: {
              textGenerationModelSelection: {
                instanceId: "codex" as never,
                model: "gpt-5.4",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            },
          },
        },
      },
    });
    try {
      await page
        .getByRole("combobox", { name: "Text generation provider" })
        .selectOptions("claudeAgent");
      await vi.waitFor(() =>
        expect(nativeApiRef.current!.server.updateSettings).toHaveBeenCalledWith({
          projectSettingsOverrides: {
            [PROJECT_ONE]: {
              textGenerationModelSelection: {
                instanceId: "claudeAgent",
                model: DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER.claudeAgent,
              },
            },
          },
        }),
      );
    } finally {
      await screen.unmount();
    }
  });

  it("drops the old model's options when changing the project text-generation model", async () => {
    const { screen } = await renderSettingsRoute(`/settings?category=git&project=${PROJECT_ONE}`, {
      serverConfig: {
        providers: [createTestServerProvider("codex")],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: {
            [PROJECT_ONE]: {
              textGenerationModelSelection: {
                instanceId: "codex" as never,
                model: "gpt-5.4",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            },
          },
        },
      },
    });
    try {
      const input = page.getByRole("textbox", { name: "Text generation model" });
      await input.fill("gpt-5.4-mini");
      (input.element() as HTMLInputElement).blur();
      await vi.waitFor(() =>
        expect(nativeApiRef.current!.server.updateSettings).toHaveBeenCalledWith({
          projectSettingsOverrides: {
            [PROJECT_ONE]: {
              textGenerationModelSelection: { instanceId: "codex", model: "gpt-5.4-mini" },
            },
          },
        }),
      );
    } finally {
      await screen.unmount();
    }
  });

  it("searches project scopes, keeps the selected scope in the URL, and shows only project pages", async () => {
    const { screen, router } = await renderSettingsRoute("/settings?category=git");
    try {
      await selectScopeProject("Project Two");
      await vi.waitFor(() => {
        expect(router.state.location.search).toMatchObject({
          category: "git",
          project: PROJECT_TWO,
        });
        expect(document.body.textContent).toContain("Overrides for Project Two.");
      });
      const nav = document.querySelector('nav[aria-label="Settings categories"]');
      const pages = Array.from(nav?.querySelectorAll("button") ?? []).map((button) =>
        button.textContent?.trim(),
      );
      expect(pages).toEqual(["Project", "Agents", "Tools & access", "Git & PRs"]);

      await page.getByRole("button", { name: "Global", exact: true }).click();
      await vi.waitFor(() => {
        expect(router.state.location.search.project).toBeUndefined();
        expect(router.state.location.search.category).toBe("git");
        expect(document.body.textContent).toContain("Settings for this profile.");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("shows a pending browser workspace default on the global and project pages", async () => {
    createNativeApiMock({ serverConfig: { settings: DEFAULT_SERVER_SETTINGS } });
    const migrate = vi.mocked(nativeApiRef.current!.server.migrateClientSetting);
    // Startup sync keeps rejecting the migration, so the browser value stays pending.
    migrate.mockRejectedValue(new Error("Sync pending"));
    seedProjects();
    seedAppSettings({ defaultThreadEnvMode: "worktree" });
    const router = getRouter(
      createMemoryHistory({ initialEntries: ["/settings?category=agents"] }),
    );
    const screen = await render(<RouterProvider router={router} />);
    try {
      await vi.waitFor(() => expect(getCategoryPanelText("agents")).toContain("New worktree"));
      await selectScopeProject("Project One");
      await expect
        .element(page.getByRole("combobox", { name: "Default workspace", exact: true }))
        .toHaveValue("worktree");
      expect(getCategoryPanelText("agents")).toContain("From global");
    } finally {
      migrate.mockResolvedValue({ applied: true, currentValue: "worktree" });
      await migrateLegacyClientSetting();
      await screen.unmount();
    }
  });

  it("persists and resets project overrides while hiding global-only controls", async () => {
    const { screen, router } = await renderSettingsRoute(
      `/settings?category=agents&project=${PROJECT_ONE}`,
    );
    try {
      await expect
        .element(page.getByRole("button", { name: "Appearance", exact: true }))
        .not.toBeInTheDocument();
      await page
        .getByRole("combobox", { name: "Default permissions", exact: true })
        .selectOptions("approval-required");
      await expect
        .element(page.getByRole("combobox", { name: "Default permissions", exact: true }))
        .toHaveValue("approval-required");
      await vi.waitFor(() => expect(getCategoryPanelText("agents")).toContain("Project override"));
      expect(nativeApiRef.current!.server.updateSettings).toHaveBeenCalledWith({
        projectSettingsOverrides: { [PROJECT_ONE]: { defaultRuntimeMode: "approval-required" } },
      });

      await page.getByRole("button", { name: "Project", exact: true }).click();
      await page.getByRole("button", { name: "Reset all project overrides" }).click();
      await page.getByRole("button", { name: "Agents", exact: true }).click();
      await expect
        .element(page.getByRole("combobox", { name: "Default permissions", exact: true }))
        .toHaveValue("full-access");
      expect(router.state.location.search.project).toBe(PROJECT_ONE);

      await page.getByRole("button", { name: "Global", exact: true }).click();
      await expect
        .element(page.getByRole("button", { name: "Appearance", exact: true }))
        .toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("shows which layer wins for the project default workspace", async () => {
    const { screen } = await renderSettingsRoute(
      `/settings?category=agents&project=${PROJECT_ONE}`,
      {
        serverConfig: {
          settings: { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
        },
      },
    );
    try {
      const workspace = page.getByRole("combobox", { name: "Default workspace", exact: true });
      await expect.element(workspace).toHaveValue("worktree");
      await vi.waitFor(() => expect(getCategoryPanelText("agents")).toContain("From global"));

      await workspace.selectOptions("local");
      await vi.waitFor(() => {
        expect(nativeApiRef.current!.server.updateSettings).toHaveBeenCalledWith({
          projectSettingsOverrides: { [PROJECT_ONE]: { defaultThreadEnvMode: "local" } },
        });
        expect(getCategoryPanelText("agents")).toContain("Project override");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("renders the category nav, updates the URL, and supports back/forward", async () => {
    const { screen, router, history } = await renderSettingsRoute("/settings?category=general");

    try {
      for (const name of [
        "General",
        "Appearance",
        "Chat",
        "Notifications",
        "Keyboard",
        "Agents",
        "Tools & access",
        "Projects",
        "Git & PRs",
        "Data & backup",
        "Account & devices",
        "About",
      ]) {
        await expect.element(page.getByRole("button", { name, exact: true })).toBeVisible();
      }
      expect(router.state.location.search.category).toBe("general");
      // Pages load on first open, so wait for General's content.
      await vi.waitFor(() => {
        expectCategoryVisible("general");
        expect(getCategoryPanelText("general")).toContain("Sidebar & panels");
      });

      await page.getByRole("button", { name: "Chat", exact: true }).click();

      await vi.waitFor(() => {
        expect(router.state.location.search.category).toBe("chat");
        expectCategoryVisible("chat");
        expect(getCategoryPanelText("chat")).toContain("Activity detail");
      });

      await page.getByRole("button", { name: "Git & PRs", exact: true }).click();

      await vi.waitFor(() => {
        expect(router.state.location.search.category).toBe("git");
        expectCategoryVisible("git");
        expect(getCategoryPanelText("git")).toContain("Pull requests");
      });

      history.back();

      await vi.waitFor(() => {
        expect(router.state.location.search.category).toBe("chat");
        expectCategoryVisible("chat");
      });

      history.forward();

      await vi.waitFor(() => {
        expect(router.state.location.search.category).toBe("git");
        expectCategoryVisible("git");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("mounts only the opened page and keeps visited pages mounted", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=general");
    const api = nativeApiRef.current as unknown as {
      mcp: { getCommonConfig: ReturnType<typeof vi.fn> };
    };

    try {
      await vi.waitFor(() => {
        expect(getCategoryPanelText("general")).toContain("Sidebar & panels");
      });
      // Other pages neither render nor start their requests until they are opened.
      expect(document.querySelector('[data-settings-category-panel="tools"]')).toBeNull();
      expect(document.querySelector('[data-settings-category-panel="agents"]')).toBeNull();
      expect(api.mcp.getCommonConfig).not.toHaveBeenCalled();

      await page.getByRole("button", { name: "Tools & access", exact: true }).click();
      await vi.waitFor(() => {
        expectCategoryVisible("tools");
        expect(api.mcp.getCommonConfig).toHaveBeenCalled();
      });

      await page.getByRole("button", { name: "General", exact: true }).click();
      await vi.waitFor(() => expectCategoryVisible("general"));
      // The visited page stays mounted (hidden), so its drafts survive the switch.
      expect(getCategoryPanel("tools").hasAttribute("hidden")).toBe(true);
    } finally {
      await screen.unmount();
    }
  });

  it("flips a server-backed switch before the server answers and rolls back on failure", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=agents");
    const api = nativeApiRef.current as unknown as {
      server: { updateSettings: ReturnType<typeof vi.fn> };
    };
    const toggle = () =>
      document.querySelector<HTMLElement>('[aria-label="Keep the server awake while agents work"]');

    try {
      await vi.waitFor(() => expect(toggle()).not.toBeNull());
      expect(toggle()!.getAttribute("aria-checked")).toBe("false");

      let rejectWrite: (error: Error) => void = () => {};
      api.server.updateSettings.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectWrite = reject;
          }),
      );
      toggle()!.click();

      // Shown immediately, while the write is still in flight.
      await vi.waitFor(() => expect(toggle()!.getAttribute("aria-checked")).toBe("true"));
      expect(api.server.updateSettings).toHaveBeenCalledWith({ keepAwakeWhileAgentsWork: true });

      rejectWrite(new Error("Disk full"));
      await vi.waitFor(() => {
        expect(toggle()!.getAttribute("aria-checked")).toBe("false");
        expect(document.body.textContent).toContain("Couldn't save setting");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("scrolls the category nav on short desktop windows", async () => {
    await page.viewport(1280, 480);
    const { screen } = await renderSettingsRoute("/settings?category=general");

    try {
      const about = page.getByRole("button", { name: "About", exact: true });
      await vi.waitFor(() => expect(about.element()).toBeTruthy());
      const list = about.element().closest<HTMLElement>(".lg\\:overflow-y-auto");
      expect(list).not.toBeNull();
      expect(list!.scrollHeight).toBeGreaterThan(list!.clientHeight);

      about.element().scrollIntoView({ block: "nearest" });
      await about.click();
      await vi.waitFor(() => expectCategoryVisible("about"));
    } finally {
      await screen.unmount();
      // vitest's default browser viewport.
      await page.viewport(414, 896);
    }
  });

  it("falls back to General when the category search param is invalid", async () => {
    const { screen, router } = await renderSettingsRoute("/settings?category=foo");

    try {
      await vi.waitFor(() => {
        expect(router.state.location.search.category).toBe("general");
        expectCategoryVisible("general");
        expect(getCategoryPanelText("general")).toContain("Sidebar & panels");
      });
    } finally {
      await screen.unmount();
    }
  });

  it.each([
    ["/settings?category=display", "chat", undefined],
    ["/settings?category=integrations", "tools", undefined],
    ["/settings?category=profiles", "accounts", undefined],
    ["/settings?category=conversation", "chat", undefined],
    ["/settings?category=providers", "agents", undefined],
    ["/settings?category=threads", "agents", undefined],
    ["/settings?category=browser", "tools", undefined],
    ["/settings?category=phone", "accounts", undefined],
    ["/settings?item=threads.keep-awake", "agents", "threads.keep-awake"],
    ["/settings?item=integrations.keybindings", "keyboard", "keyboard.keybindings"],
    ["/settings?item=notifications.pr-refresh", "git", "git.pr-refresh"],
    ["/settings?item=general.pr-merge-method", "git", "git.merge-method"],
    ["/settings?category=tools&item=tools.agent-bridge", "tools", "tools.agent-bridge"],
    [
      "/settings?category=integrations&item=integrations.agent-bridge",
      "tools",
      "tools.agent-bridge",
    ],
  ])("redirects the legacy deep link %s", async (url, category, item) => {
    const { screen, router } = await renderSettingsRoute(url);
    try {
      await vi.waitFor(() => {
        expect(router.state.location.search.category).toBe(category);
        expect(router.state.location.search.item).toBe(item);
        expectCategoryVisible(category);
      });
    } finally {
      await screen.unmount();
    }
  });

  it.each([
    ["/settings?category=performance", "/system", { tab: "performance" }, "System status"],
    [
      "/settings?item=performance.groups",
      "/system",
      { tab: "performance", item: "performance.groups" },
      "System status",
    ],
    ["/settings?category=archive", "/archive", {}, "Archive"],
    ["/settings?category=storage", "/system", { tab: "storage" }, "System status"],
    // A legacy item id is forwarded as its canonical id, so the destination finds the card.
    [
      "/settings?item=general.server-health",
      "/system",
      { tab: "health", item: "performance.server-health" },
      "System status",
    ],
  ])("sends %s out of Settings", async (url, pathname, search, heading) => {
    const { screen, router } = await renderSettingsRoute(url, { ready: new RegExp(heading) });
    try {
      await vi.waitFor(() => {
        expect(router.state.location.pathname).toBe(pathname);
        expect(router.state.location.search).toEqual(search);
      });
      // The titlebar repeats the page name, so take the page's own heading.
      await expect
        .element(page.getByRole("heading", { level: 1, name: heading, exact: true }).last())
        .toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("forwards an archive item and focuses the archive search", async () => {
    const { screen, router } = await renderSettingsRoute("/settings?item=archive.search", {
      ready: /Archive/,
    });
    try {
      await vi.waitFor(() => {
        expect(router.state.location.pathname).toBe("/archive");
        expect(router.state.location.search).toEqual({ item: "archive.search" });
        expect(document.activeElement).toBe(
          document.querySelector('[placeholder="Search archived threads and workflows"]'),
        );
      });
    } finally {
      await screen.unmount();
    }
  });

  it("redirects the legacy project icon deep link into the project scope", async () => {
    const { screen, router } = await renderSettingsRoute(
      `/settings?category=projects&item=projects.icon&projectId=${PROJECT_TWO}`,
    );
    try {
      await vi.waitFor(() => {
        expect(router.state.location.search).toMatchObject({
          category: "project",
          item: "project.icon",
          project: PROJECT_TWO,
        });
        expect(router.state.location.search).not.toHaveProperty("projectId");
        expectCategoryVisible("project");
        const target = document.querySelector<HTMLElement>(
          '[data-settings-search-target="project.icon"]',
        );
        expect(target?.dataset.settingsSearchHighlighted).toBe("true");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("opens an item deep link, focuses its control, and respects reduced motion", async () => {
    const originalMatchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => {
      if (query !== "(prefers-reduced-motion: reduce)") return originalMatchMedia(query);
      return {
        matches: true,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(() => true),
      };
    });
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    const { screen, router } = await renderSettingsRoute(
      "/settings?category=general&item=projects.base-directory",
    );

    try {
      await vi.waitFor(() => {
        const target = document.querySelector<HTMLElement>("#add-project-base-directory");
        expect(router.state.location.search.category).toBe("projects");
        expect(router.state.location.search.item).toBe("projects.base-directory");
        expect(document.activeElement).toBe(target);
        expect(target?.dataset.settingsSearchHighlighted).toBe("true");
      });
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "auto", block: "center" });
    } finally {
      await screen.unmount();
    }
  });

  it("deep-links to the idle-thread folding setting and persists a new age", async () => {
    const { screen, router } = await renderSettingsRoute(
      "/settings?category=general&item=general.sidebar-older-threads",
    );

    try {
      const trigger = await vi.waitFor(() => {
        const target = document.querySelector<HTMLElement>(
          '[aria-label="Fold idle sidebar threads"]',
        );
        expect(router.state.location.search.category).toBe("general");
        expect(document.activeElement).toBe(target);
        expect(target?.textContent).toContain("7 days");
        return target!;
      });
      trigger.click();
      await page.getByRole("option", { name: "Off", exact: true }).click();
      await vi.waitFor(() =>
        expect(
          parsePersistedAppSettings(localStorage.getItem(APP_SETTINGS_STORAGE_KEY))
            .sidebarOlderThreadDays,
        ).toBe(0),
      );
      expect(trigger.textContent).toContain("Off");
    } finally {
      await screen.unmount();
    }
  });

  it("marks changed settings, lists them under Changed and resets one to its default", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=general", {
      appSettings: { confirmThreadDelete: false, timestampFormat: "24-hour" },
    });

    try {
      const generalButton = page.getByRole("button", { name: /^General/ });
      await vi.waitFor(() => {
        expect(
          document
            .querySelector('[data-settings-category-button="general"]')
            ?.querySelector("[data-settings-category-changed-count]")?.textContent,
        ).toBe("2");
      });
      await expect.element(generalButton).toBeVisible();

      await page.getByRole("button", { name: /^Changed/ }).click();
      const results = page.getByRole("listbox", { name: "Settings search results" });
      await expect
        .element(results.getByRole("option", { name: /Confirm thread deletion/ }))
        .toBeVisible();
      await expect.element(results.getByRole("option", { name: /Timestamp format/ })).toBeVisible();
      await expect.element(results.getByRole("group", { name: "General" })).toBeVisible();
      await results.getByRole("option", { name: /Confirm thread deletion/ }).click();

      const reset = page.getByRole("button", { name: "Reset Confirm thread deletion to default" });
      await reset.click();
      await vi.waitFor(() =>
        expect(
          parsePersistedAppSettings(localStorage.getItem(APP_SETTINGS_STORAGE_KEY))
            .confirmThreadDelete,
        ).toBe(true),
      );
      await expect.element(reset).not.toBeInTheDocument();
      await vi.waitFor(() => {
        expect(
          document
            .querySelector('[data-settings-category-button="general"]')
            ?.querySelector("[data-settings-category-changed-count]")?.textContent,
        ).toBe("1");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("narrows a typed query with Changed, and turns Changed off again", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=general", {
      appSettings: { confirmThreadDelete: false, timestampFormat: "24-hour" },
    });

    try {
      const search = page.getByRole("combobox", { name: "Search settings" });
      await search.fill("thread");
      const results = page.getByRole("listbox", { name: "Settings search results" });
      await expect.element(results).toBeVisible();
      const changed = page.getByRole("button", { name: /^Changed/ });
      await changed.click();
      await expect.element(changed).toHaveAttribute("aria-pressed", "true");
      // The query survives, and only changed matches remain.
      await expect.element(search).toHaveValue("thread");
      await expect
        .element(results.getByRole("option", { name: /Confirm thread deletion/ }))
        .toBeVisible();
      await expect
        .element(results.getByRole("option", { name: /Timestamp format/ }))
        .not.toBeInTheDocument();
      await changed.click();
      await expect.element(changed).toHaveAttribute("aria-pressed", "false");
      await expect.element(search).toHaveValue("thread");
    } finally {
      await screen.unmount();
    }
  });

  it("counts turning git auto-refresh off as one change, and resets it", async () => {
    // The item link shows the advanced row.
    const { screen } = await renderSettingsRoute("/settings?item=git.status-refresh", {
      appSettings: { gitStatusAutoRefreshIntervalSeconds: 0 },
    });

    try {
      await vi.waitFor(() => {
        expect(
          document
            .querySelector('[data-settings-category-button="git"]')
            ?.querySelector("[data-settings-category-changed-count]")?.textContent,
        ).toBe("1");
      });
      await page.getByRole("button", { name: "Reset Auto-refresh git status to default" }).click();
      await vi.waitFor(() => {
        const stored = parsePersistedAppSettings(localStorage.getItem(APP_SETTINGS_STORAGE_KEY));
        expect(stored.gitStatusAutoRefreshIntervalSeconds).toBeGreaterThan(0);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("groups search results under their page", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=general");

    try {
      await page.getByRole("combobox", { name: "Search settings" }).fill("diff");
      const results = page.getByRole("listbox", { name: "Settings search results" });
      await expect.element(results.getByRole("group", { name: "Appearance" })).toBeVisible();
      await expect.element(results.getByRole("group", { name: "Chat" })).toBeVisible();
      // Each page's results stay together, so the headings never repeat.
      const headings = [
        ...document.querySelectorAll('#settings-search-results [role="group"]'),
      ].map((group) => group.getAttribute("aria-label"));
      expect(new Set(headings).size).toBe(headings.length);
    } finally {
      await screen.unmount();
    }
  });

  it("hides advanced rows until Show advanced is on and shows them for a search pick", async () => {
    const { screen, router } = await renderSettingsRoute("/settings?category=git");

    try {
      await vi.waitFor(() => expect(getCategoryPanelText("git")).toContain("Default merge method"));
      expect(getCategoryPanelText("git")).not.toContain("Excluded repositories");
      const toggle = page.getByRole("switch", { name: /Show advanced settings/ });
      await expect.element(toggle).not.toBeChecked();

      await page.getByRole("combobox", { name: "Search settings" }).fill("excluded repositories");
      const results = page.getByRole("listbox", { name: "Settings search results" });
      const option = results.getByRole("option", { name: /Excluded repositories/ });
      await expect.element(option).toHaveTextContent("Advanced");
      await option.click();
      await vi.waitFor(() => {
        expect(router.state.location.search.item).toBe("git.pr-exclude");
        expect(getCategoryPanelText("git")).toContain("Excluded repositories");
      });
      await expect.element(toggle).toBeChecked();

      await toggle.click();
      await vi.waitFor(() =>
        expect(getCategoryPanelText("git")).not.toContain("Excluded repositories"),
      );

      // Picking the same, still-routed result again shows the rows again.
      await page.getByRole("combobox", { name: "Search settings" }).fill("excluded repositories");
      await results.getByRole("option", { name: /Excluded repositories/ }).click();
      await vi.waitFor(() =>
        expect(getCategoryPanelText("git")).toContain("Excluded repositories"),
      );
      await expect.element(toggle).toBeChecked();
    } finally {
      await screen.unmount();
    }
  });

  it("jumps to a display detail row without a nested disclosure", async () => {
    const { screen } = await renderSettingsRoute("/settings?item=conversation.reasoning");
    try {
      await vi.waitFor(() => {
        expect(getCategoryPanelText("chat")).toContain("Auto-expand reasoning");
        expect(
          document.activeElement?.closest('[data-settings-search-target="conversation.reasoning"]'),
        ).not.toBeNull();
      });
      expect(getCategoryPanelText("chat")).not.toContain("Show individual settings");
    } finally {
      await screen.unmount();
    }
  });

  it("hides the whole Claude sub-agents card with advanced rows", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=agents");
    try {
      await vi.waitFor(() => expect(getCategoryPanelText("agents")).toContain("New thread"));
      expect(getCategoryPanelText("agents")).not.toContain("Claude sub-agent effort");
      await page.getByRole("switch", { name: /Show advanced settings/ }).click();
      await vi.waitFor(() =>
        expect(getCategoryPanelText("agents")).toContain("Claude sub-agent effort"),
      );
    } finally {
      await screen.unmount();
    }
  });

  it("imports a settings file after a preview, leaving unchecked pages alone, and undoes it", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=data");
    const api = nativeApiRef.current as unknown as {
      server: { updateSettings: ReturnType<typeof vi.fn> };
    };
    try {
      await expect.element(page.getByRole("heading", { name: "Transfer settings" })).toBeVisible();
      const input = document.querySelector<HTMLInputElement>(
        'input[aria-label="Settings file to import"]',
      );
      if (!input) throw new Error("Missing import input");
      const file = new File(
        [
          JSON.stringify({
            format: "f5-settings",
            version: 1,
            exportedAt: "2026-12-01T00:00:00.000Z",
            appVersion: "0.1.20",
            client: { composerRichTextEnabled: false, notARealSetting: 1 },
            server: { keepAwakeWhileAgentsWork: true },
          }),
        ],
        "work.json",
        { type: "application/json" },
      );
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));

      const dialog = page.getByRole("dialog");
      await expect.element(dialog.getByText("Import settings from work.json")).toBeVisible();
      await expect.element(dialog.getByText("Skipped (1)")).toBeVisible();
      await dialog.getByRole("checkbox", { name: "Agents" }).click();
      await dialog.getByRole("button", { name: "Apply 1 change" }).click();

      await vi.waitFor(() =>
        expect(
          parsePersistedAppSettings(localStorage.getItem(APP_SETTINGS_STORAGE_KEY))
            .composerRichTextEnabled,
        ).toBe(false),
      );
      expect(api.server.updateSettings).not.toHaveBeenCalledWith(
        expect.objectContaining({ keepAwakeWhileAgentsWork: true }),
      );
      await page.getByRole("button", { name: "Undo" }).click();
      await vi.waitFor(() =>
        expect(
          parsePersistedAppSettings(localStorage.getItem(APP_SETTINGS_STORAGE_KEY))
            .composerRichTextEnabled,
        ).toBe(true),
      );
    } finally {
      await screen.unmount();
    }
  });

  it("reports a failed import save once, without a success toast", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=data");
    const api = nativeApiRef.current as unknown as {
      server: { updateSettings: ReturnType<typeof vi.fn> };
    };
    api.server.updateSettings.mockRejectedValueOnce(new Error("Server unavailable"));
    try {
      await expect.element(page.getByRole("heading", { name: "Transfer settings" })).toBeVisible();
      const input = document.querySelector<HTMLInputElement>(
        'input[aria-label="Settings file to import"]',
      );
      if (!input) throw new Error("Missing import input");
      const file = new File(
        [
          JSON.stringify({
            format: "f5-settings",
            version: 1,
            exportedAt: "2026-12-01T00:00:00.000Z",
            appVersion: "0.1.20",
            client: { composerRichTextEnabled: false },
            server: { keepAwakeWhileAgentsWork: true },
          }),
        ],
        "work.json",
        { type: "application/json" },
      );
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));

      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Apply 2 changes" }).click();
      await expect.element(page.getByText("Couldn't import all settings")).toBeVisible();
      await expect.element(page.getByText(/1 interface setting was changed/)).toBeVisible();
      expect(document.body.textContent).not.toContain("Changed 2 settings");
      expect(document.body.textContent).not.toContain("Couldn't save setting");
    } finally {
      await screen.unmount();
    }
  });

  it("recommends automatic cleanup from a cached storage scan without starting one", async () => {
    const { screen, queryClient } = await renderSettingsRoute("/settings?category=general", {
      serverConfig: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          scheduledBackupsEnabled: true,
          storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, enabled: false },
        },
      },
    });
    try {
      queryClient.setQueryData(["storage", "usage"], {
        report: { reclaimableBytes: 6 * 1024 ** 3 },
      });
      await expect.element(page.getByText("Turn on automatic cleanup")).toBeVisible();
      expect(document.body.textContent).not.toContain("Turn on scheduled backups");
    } finally {
      await screen.unmount();
    }
  });

  it("lists settings that live outside Settings under their page and opens them there", async () => {
    const { screen, router } = await renderSettingsRoute("/settings?category=general");

    try {
      await page.getByRole("combobox", { name: "Search settings" }).fill("monthly budget");
      const results = page.getByRole("listbox", { name: "Settings search results" });
      await expect.element(results.getByRole("group", { name: "Usage" })).toBeVisible();
      await results.getByRole("option", { name: /Monthly budget/ }).click();
      await vi.waitFor(() => {
        expect(router.state.location.pathname).toBe("/usage");
        expect(router.state.location.search).toMatchObject({ tab: "pricing" });
      });
    } finally {
      await screen.unmount();
    }
  });

  it("searches unmounted categories and restores item deep links with back and forward", async () => {
    const { screen, router, history } = await renderSettingsRoute("/settings?category=general");

    try {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(
          document.querySelector<HTMLInputElement>('[aria-label="Search settings"]'),
        );
      });

      await page.getByRole("combobox", { name: "Search settings" }).fill("base directory");
      await page.getByRole("option", { name: /Add-project base directory/ }).click();

      await vi.waitFor(() => {
        expect(router.state.location.search).toMatchObject({
          category: "projects",
          item: "projects.base-directory",
        });
        expect(document.activeElement).toBe(
          document.querySelector<HTMLElement>("#add-project-base-directory"),
        );
      });

      await page.getByRole("combobox", { name: "Search settings" }).fill("theme preference");
      await page.getByRole("option", { name: /Theme preference/ }).click();

      await vi.waitFor(() => {
        expect(router.state.location.search).toMatchObject({
          category: "appearance",
          item: "appearance.theme",
        });
      });

      history.back();
      await vi.waitFor(() => {
        expect(router.state.location.search).toMatchObject({
          category: "projects",
          item: "projects.base-directory",
        });
      });

      history.forward();
      await vi.waitFor(() => {
        expect(router.state.location.search).toMatchObject({
          category: "appearance",
          item: "appearance.theme",
        });
      });
    } finally {
      await screen.unmount();
    }
  });

  it("counts only project overrides this version can show", async () => {
    const { screen } = await renderSettingsRoute(
      `/settings?category=project&project=${PROJECT_ONE}`,
      {
        serverConfig: {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [PROJECT_ONE]: {
                defaultRuntimeMode: "approval-required",
                addedByNewerServer: 3,
              } as never,
            },
          },
        },
      },
    );
    try {
      await expect
        .element(page.getByText("This project overrides 1 setting.", { exact: false }))
        .toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("sends project-scope search results to the project version of an item", async () => {
    const { screen, router } = await renderSettingsRoute(
      `/settings?category=project&project=${PROJECT_ONE}`,
    );

    try {
      await page.getByRole("combobox", { name: "Search settings" }).fill("timestamp");
      await expect.element(page.getByText("No settings found.")).toBeVisible();

      await page.getByRole("combobox", { name: "Search settings" }).fill("merge method");
      await page.getByRole("option", { name: /Default PR merge method/ }).click();

      await vi.waitFor(() => {
        expect(router.state.location.search).toMatchObject({
          category: "git",
          item: "git.merge-method",
          project: PROJECT_ONE,
        });
        const target = getCategoryPanel("git").querySelector<HTMLElement>(
          '[aria-label="Default PR merge method"]',
        );
        expect(document.activeElement).toBe(target);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("applies validated font choices and sizes live", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=appearance");

    try {
      expectCategoryVisible("appearance");

      const interfaceFont = page.getByRole("combobox", { name: "Interface font family" });
      await interfaceFont.fill("Inter");
      interfaceFont
        .element()
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

      const interfaceSize = page.getByRole("slider", { name: "Interface font size" });
      await interfaceSize.fill("18");

      const chatFont = page.getByRole("combobox", { name: "Chat font family" });
      await chatFont.fill("Arial; color: red");
      chatFont.element().blur();

      await vi.waitFor(() => {
        expect(document.documentElement.style.fontSize).toBe("1.125em");
        expect(document.documentElement.style.getPropertyValue("--font-sans")).toContain('"Inter"');
        expect(
          parsePersistedAppSettings(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)),
        ).toMatchObject({
          uiFontFamily: "Inter",
          uiFontSize: 18,
          chatFontFamily: "",
        });
        expect(chatFont.element().getAttribute("aria-invalid")).toBe("true");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("applies a color palette live and duplicates it into the local theme library", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=appearance");

    try {
      expectCategoryVisible("appearance");
      const originalPrimary = document.documentElement.style.getPropertyValue("--primary");

      await page.getByRole("button", { name: /Ocean Built in/ }).click();

      await vi.waitFor(() => {
        expect(
          parsePersistedAppSettings(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)).themeId,
        ).toBe("f5-ocean");
        expect(document.documentElement.dataset.themeId).toBe("f5-ocean");
        expect(document.documentElement.style.getPropertyValue("--primary")).not.toBe(
          originalPrimary,
        );
      });

      await page.getByRole("button", { name: "Duplicate Ocean" }).click();

      await vi.waitFor(() => {
        const persisted = parsePersistedAppSettings(localStorage.getItem(APP_SETTINGS_STORAGE_KEY));
        expect(persisted.customThemes).toHaveLength(1);
        expect(persisted.themeId).toMatch(/^custom-ocean-/);
        expect(document.body.textContent).toContain("Ocean copy");
        expect(document.querySelector('[aria-label="Edit Ocean copy"]')).not.toBeNull();
      });
    } finally {
      await screen.unmount();
    }
  });

  it("keeps an unavailable project scope explicit instead of falling back", async () => {
    const { screen, router } = await renderSettingsRoute(
      "/settings?category=project&project=deleted-project",
    );

    try {
      await vi.waitFor(() => {
        expect(router.state.location.search.project).toBe("deleted-project");
        expect(getCategoryPanelText("project")).toContain(
          "This project is unavailable or was deleted.",
        );
        expect(
          document.querySelector<HTMLElement>('[aria-label="Settings scope"]')?.textContent,
        ).toContain("Unavailable project");
      });

      // Override pages must not write overrides for a project that no longer exists.
      await page.getByRole("button", { name: "Agents", exact: true }).click();
      await vi.waitFor(() => {
        expectCategoryVisible("agents");
        expect(getCategoryPanelText("agents")).toContain("so its overrides can't be edited");
        expect(
          getCategoryPanel("agents").querySelector('[aria-label="Default permissions"]'),
        ).toBeNull();
      });
    } finally {
      await screen.unmount();
    }
  });

  it("moves a legacy Codex binary into a never-edited default instance", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=agents", {
      appSettings: { codexBinaryPath: "/opt/homebrew/bin/codex" },
    });
    const updateSettings = vi.mocked(nativeApiRef.current!.server.updateSettings);

    try {
      await vi.waitFor(() => {
        expect(getCategoryPanelText("agents")).toContain("binary /opt/homebrew/bin/codex");
      });
      await page.getByRole("button", { name: "Move to default instance" }).click();

      await vi.waitFor(() => {
        expect(updateSettings).toHaveBeenCalledWith(
          expect.objectContaining({
            providerInstances: expect.objectContaining({
              codex: expect.objectContaining({
                config: expect.objectContaining({ binaryPath: "/opt/homebrew/bin/codex" }),
              }),
            }),
          }),
        );
        expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!).codexBinaryPath).toBe(
          "",
        );
      });
    } finally {
      await screen.unmount();
    }
  });

  it("keeps legacy overrides when moving them to the instance fails", async () => {
    const { screen } = await renderSettingsRoute("/settings?item=providers.legacy-overrides", {
      appSettings: { codexBinaryPath: "/opt/homebrew/bin/codex" },
    });
    const updateSettings = vi.mocked(nativeApiRef.current!.server.updateSettings);
    updateSettings.mockRejectedValueOnce(new Error("socket closed"));

    try {
      await vi.waitFor(() => {
        expect(getCategoryPanelText("agents")).toContain("binary /opt/homebrew/bin/codex");
      });
      await page.getByRole("button", { name: "Move to default instance" }).click();

      await vi.waitFor(() => {
        expect(updateSettings).toHaveBeenCalledTimes(1);
        expect(
          page.getByRole("button", { name: "Move to default instance" }).element(),
        ).not.toBeDisabled();
      });
      expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!).codexBinaryPath).toBe(
        "/opt/homebrew/bin/codex",
      );
      expect(getCategoryPanelText("agents")).toContain("binary /opt/homebrew/bin/codex");
    } finally {
      await screen.unmount();
    }
  });

  it("opens a project's settings from the Projects list", async () => {
    const { screen, router } = await renderSettingsRoute("/settings?category=projects");

    try {
      await page.getByRole("link", { name: "Configure Project Two" }).click();
      await vi.waitFor(() => {
        expect(router.state.location.search).toMatchObject({
          category: "project",
          project: PROJECT_TWO,
        });
        expect(
          document.querySelector<HTMLElement>('[aria-label="Settings scope"]')?.textContent,
        ).toContain("Project Two");
      });
      expect(document.querySelector('[aria-label="Settings project"]')).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("preserves Show advanced, project memory drafts, and keybinding errors across category switches", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=chat");

    try {
      await page.getByRole("switch", { name: /Show advanced settings/ }).click();
      await page.getByRole("button", { name: "General", exact: true }).click();
      await page.getByRole("button", { name: "Chat", exact: true }).click();

      await vi.waitFor(() => {
        expect(getCategoryPanelText("chat")).toContain("Auto-expand reasoning");
      });

      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.getByRole("button", { name: "Open keybindings.json" }).click();

      await vi.waitFor(() => {
        expect(getCategoryPanelText("keyboard")).toContain("No available editors found.");
      });

      await page.getByRole("button", { name: "General", exact: true }).click();
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();

      await vi.waitFor(() => {
        expect(getCategoryPanelText("keyboard")).toContain("No available editors found.");
      });
    } finally {
      await screen.unmount();
    }

    const projectScope = await renderSettingsRoute(
      `/settings?category=project&project=${PROJECT_ONE}`,
    );
    try {
      await vi.waitFor(() =>
        expect(document.querySelector('input[placeholder="Avoid extra comments"]')).not.toBeNull(),
      );
      fillInput('input[placeholder="Avoid extra comments"]', "Drafted memory");
      await page.getByRole("button", { name: "Agents", exact: true }).click();
      await page.getByRole("button", { name: "Project", exact: true }).click();

      await vi.waitFor(() => {
        expect(
          document.querySelector<HTMLInputElement>('input[placeholder="Avoid extra comments"]')
            ?.value,
        ).toBe("Drafted memory");
      });
    } finally {
      await projectScope.screen.unmount();
    }
  });

  it.each([null, PROJECT_ONE])(
    "preserves an MCP draft across category and search navigation in scope %s",
    async (project) => {
      const { screen, router } = await renderSettingsRoute(
        `/settings?category=tools${project ? `&project=${project}` : ""}`,
      );
      const name = page.getByRole("textbox", { name: "Name", exact: true });
      try {
        await page.getByRole("button", { name: "Add server", exact: true }).first().click();
        await name.fill("retained-tab-draft");
        // The Add dialog is modal, so category and search changes arrive through the router.
        await router.navigate({
          to: "/settings",
          search: (prev) => ({ ...prev, category: "agents" }),
        });
        await vi.waitFor(() => expect(router.state.location.search.category).toBe("agents"));
        expect(document.querySelector('[role="alertdialog"]')).toBeNull();
        await router.navigate({
          to: "/settings",
          search: (prev) => ({ ...prev, category: "tools" }),
        });
        await expect.element(name).toHaveValue("retained-tab-draft");
        await router.navigate({
          to: "/settings",
          search: (prev) => ({ ...prev, category: "tools", item: "tools.mcp" }),
        });
        await vi.waitFor(() => expect(router.state.location.search.item).toBe("tools.mcp"));
        expect(document.querySelector('[role="alertdialog"]')).toBeNull();
        await expect.element(name).toHaveValue("retained-tab-draft");
        // A real scope change asks once; keeping the draft stays on this scope.
        void router.navigate({
          to: "/settings",
          search: { category: "tools", item: "tools.mcp", project: PROJECT_TWO },
        });
        await expect
          .element(page.getByRole("alertdialog"))
          .toHaveTextContent("Discard unsaved MCP changes?");
        await page.getByRole("button", { name: "Keep editing", exact: true }).click();
        expect(router.state.location.search.project).toBe(project ?? undefined);
        await expect.element(name).toHaveValue("retained-tab-draft");
        // Confirming clears the draft and closes the dialog.
        void router.navigate({
          to: "/settings",
          search: { category: "tools", item: "tools.mcp", project: PROJECT_TWO },
        });
        await page.getByRole("button", { name: "Discard changes", exact: true }).click();
        await vi.waitFor(() => expect(router.state.location.search.project).toBe(PROJECT_TWO));
        await expect
          .element(page.getByRole("heading", { name: "Add MCP server" }))
          .not.toBeInTheDocument();
        await page.getByRole("button", { name: "Add server", exact: true }).first().click();
        await expect.element(name).toHaveValue("");
        await page.getByRole("button", { name: "Close", exact: true }).click();
        const unload = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(unload);
        expect(unload.defaultPrevented).toBe(false);
      } finally {
        await screen.unmount();
      }
    },
  );

  it("keeps global MCP on the common scope and project MCP bound to the scope picker", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=tools", {
      serverConfig: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          agentBridge: {
            ...DEFAULT_SERVER_SETTINGS.agentBridge,
            enabled: true,
            exposedProjectIds: [PROJECT_ONE],
          },
        },
      },
    });

    try {
      // Agent Bridge is an advanced row.
      await page.getByRole("switch", { name: /Show advanced settings/ }).click();
      await vi.waitFor(() => {
        expect(getCategoryPanelText("tools")).toContain("Common servers");
      });
      expect(document.querySelector('[aria-label="MCP servers project"]')).toBeNull();
      // Agent Bridge is a global Tools setting (restored for scheduled tasks).
      expect(getCategoryPanelText("tools")).toContain("Agent Bridge");
      expect(
        document.querySelector('[data-settings-search-target="tools.agent-bridge"]'),
      ).not.toBeNull();
    } finally {
      await screen.unmount();
    }

    const projectScope = await renderSettingsRoute(
      `/settings?category=tools&project=${PROJECT_ONE}`,
    );
    try {
      await vi.waitFor(() => {
        expect(getCategoryPanelText("tools")).toContain("Project One");
        expect(getCategoryPanelText("tools")).toContain("Project servers");
      });
      expect(getCategoryPanelText("tools")).not.toContain("Agent Bridge");
    } finally {
      await projectScope.screen.unmount();
    }
  });

  it("shows overlapping keybinding warnings in keyboard settings", async () => {
    const { screen } = await renderSettingsRoute("/settings?category=keyboard", {
      serverConfig: {
        keybindings: [
          {
            command: "chat.new",
            shortcut: MOD_N_SHORTCUT,
          },
          {
            command: "workflow.new",
            shortcut: MOD_N_SHORTCUT,
          },
        ],
      },
    });

    try {
      await vi.waitFor(() => {
        expect(getCategoryPanelText("keyboard")).toContain("Conflicting shortcuts");
        expect(getCategoryPanelText("keyboard")).toContain("New workflow");
        expect(getCategoryPanelText("keyboard")).toContain("New thread");
      });
    } finally {
      await screen.unmount();
    }
  });
});
