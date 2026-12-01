import { rememberDraftSettings } from "../lib/draftSettingsDefaults";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ThreadId,
  ProviderInstanceId,
  ProviderDriverKind,
} from "@t3tools/contracts";

import { useComposerDraftStore } from "../composerDraftStore";
import { useModelPreferencesStore } from "../modelPreferencesStore";
import { useStore } from "../store";
import { seedDraftThreadFromModelPreferences } from "./useHandleNewThread";
import {
  createProjectBackedDraftThread,
  keepDraftWorkspaceChoice,
  readPendingWorkspaceDefault,
} from "./useCreateProjectBackedDraftThread";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { QueryClient } from "@tanstack/react-query";
import { resolveProjectThreadEnvMode } from "../lib/projectConfigReactQuery";
import {
  noteWsConnectionClosed,
  noteWsConnectionOpened,
  resetWsConnectionStateForTests,
} from "../wsConnectionState";

const settingsApi = vi.hoisted(() => ({ getProjectSettings: vi.fn() }));
vi.mock("../nativeApi", () => ({ ensureNativeApi: () => ({ server: settingsApi }) }));
beforeEach(() => {
  resetWsConnectionStateForTests();
  noteWsConnectionOpened();
  settingsApi.getProjectSettings
    .mockReset()
    .mockResolvedValue(
      resolveProjectSettings({ projectId: PROJECT_ID, global: DEFAULT_SERVER_SETTINGS }),
    );
});

const NOW_ISO = "2026-04-22T12:00:00.000Z";
const PROJECT_ID = ProjectId.makeUnsafe("project-new-thread");
const navigate = async () => undefined;

describe("seedDraftThreadFromModelPreferences", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
    useModelPreferencesStore.setState({
      lastProvider: null,
      lastModelByProvider: {},
      lastModelOptions: null,
      lastWorkflowProviderBySlot: {},
    });
    useStore.setState({
      projects: [
        {
          id: PROJECT_ID,
          name: "Project",
          cwd: "/repo/project",
          model: "gpt-5.4",
          createdAt: NOW_ISO,
          expanded: true,
          scripts: [],
          memories: [],
          skills: [],
        },
      ],
      threads: [],
    });
  });

  it("clears remembered effort for capability-aware defaulting and permits a new selection", () => {
    useModelPreferencesStore.setState({
      lastProvider: "codex",
      lastModelByProvider: { codex: "gpt-6-luna" },
      lastModelOptions: { codex: { reasoningEffort: "medium", fastMode: true } },
    });
    const threadId = ThreadId.makeUnsafe("fresh-high");
    seedDraftThreadFromModelPreferences(threadId);
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.modelOptions).toEqual({
      codex: { fastMode: true },
    });
    useComposerDraftStore.getState().setModelOptions(threadId, {
      codex: { reasoningEffort: "low", fastMode: true },
    });
    expect(
      useComposerDraftStore.getState().draftsByThreadId[threadId]?.modelOptions?.codex
        ?.reasoningEffort,
    ).toBe("low");
  });

  it("uses an explicit project default before remembered models", () => {
    useStore.setState({
      projects: useStore
        .getState()
        .projects.map((project) => ({ ...project, defaultModel: "gpt-5.4-mini" })),
    });
    useModelPreferencesStore.setState({
      lastProvider: "claudeAgent",
      lastModelByProvider: { claudeAgent: "claude-opus-4-6" },
    });
    const threadId = ThreadId.makeUnsafe("project-default");
    seedDraftThreadFromModelPreferences(threadId, PROJECT_ID);
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
      provider: "codex",
      model: "gpt-5.4-mini",
    });
  });

  it("seeds Claude and preserves an explicit project account", () => {
    const threadId = ThreadId.makeUnsafe("claude-project");
    useStore.setState({
      projects: useStore
        .getState()
        .projects.map((project) => ({ ...project, defaultModel: "claude-opus-4-6" })),
    });
    seedDraftThreadFromModelPreferences(threadId, PROJECT_ID);
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.provider).toBe(
      "claudeAgent",
    );
    useStore.setState({
      projects: useStore.getState().projects.map((project) => ({
        ...project,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.makeUnsafe("claude-work"),
          model: "claude-opus-4-6",
          options: [{ id: "effort", value: "max" }],
        },
      })),
    });
    seedDraftThreadFromModelPreferences(threadId, PROJECT_ID, {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("claude-work")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
        },
      },
    });
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
      provider: "claudeAgent",
      providerInstanceId: "claude-work",
      model: "claude-opus-4-6",
    });
  });

  it("clears the provisional instance and options when project settings resolve to a legacy model", () => {
    const threadId = ThreadId.makeUnsafe("legacy-project");
    const instanceId = ProviderInstanceId.makeUnsafe("codex-work");
    const namedInstance = { driver: ProviderDriverKind.make("codex"), enabled: true };
    useStore.setState({
      projects: useStore.getState().projects.map((project) => ({
        ...project,
        defaultModel: "gpt-5.4-mini",
        defaultModelSelection: {
          instanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      })),
    });
    seedDraftThreadFromModelPreferences(threadId, PROJECT_ID, {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: namedInstance },
    });
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
      providerInstanceId: instanceId,
      modelOptions: { codex: { reasoningEffort: "high" } },
    });
    seedDraftThreadFromModelPreferences(threadId, PROJECT_ID, {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: { ...namedInstance, enabled: false } },
    });
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
      provider: "codex",
      providerInstanceId: null,
      model: "gpt-5.4-mini",
      modelOptions: null,
    });
  });
  it("hydrates a fresh draft thread from remembered provider, model, and options", () => {
    const threadId = ThreadId.makeUnsafe("thread-pref-seed");
    useModelPreferencesStore.setState({
      lastProvider: "claudeAgent",
      lastModelByProvider: {
        codex: "gpt-5.4-mini",
        claudeAgent: "claude-opus-4-6",
      },
      lastModelOptions: {
        claudeAgent: {
          effort: "max",
        },
      },
    });

    seedDraftThreadFromModelPreferences(threadId);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
      provider: "claudeAgent",
      model: "claude-opus-4-6",
      modelOptions: null,
    });
  });

  it("does not create a composer draft when no remembered preferences exist", () => {
    const threadId = ThreadId.makeUnsafe("thread-pref-empty");

    seedDraftThreadFromModelPreferences(threadId);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toBeUndefined();
  });

  it("preserves remembered Claude fast mode for Opus 4.6 drafts", () => {
    const threadId = ThreadId.makeUnsafe("thread-pref-fast-mode");
    useModelPreferencesStore.setState({
      lastProvider: "claudeAgent",
      lastModelByProvider: {
        claudeAgent: "claude-opus-4-6",
      },
      lastModelOptions: {
        claudeAgent: {
          effort: "max",
          fastMode: true,
        },
      },
    });

    seedDraftThreadFromModelPreferences(threadId);

    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
      provider: "claudeAgent",
      model: "claude-opus-4-6",
      modelOptions: {
        claudeAgent: {
          fastMode: true,
        },
      },
    });
  });
});

describe("createProjectBackedDraftThread", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      projectDraftThreadIdByProjectId: {},
    });
    useModelPreferencesStore.setState({
      lastProvider: null,
      lastModelByProvider: {},
      lastModelOptions: null,
      lastWorkflowProviderBySlot: {},
    });
  });

  it.each(["connecting", "reconnecting"] as const)(
    "opens an offline draft without waiting for settings while %s",
    async (phase) => {
      if (phase === "connecting") resetWsConnectionStateForTests();
      else noteWsConnectionClosed();
      settingsApi.getProjectSettings.mockImplementation(() => new Promise(() => {}));
      rememberDraftSettings({
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: {
          [PROJECT_ID]: {
            defaultThreadEnvMode: "worktree",
            defaultRuntimeMode: "approval-required",
          },
        },
      });
      const navigateSpy = vi.fn(async () => undefined);
      const envMode = await resolveProjectThreadEnvMode(new QueryClient(), PROJECT_ID);
      const result = await createProjectBackedDraftThread({
        navigate: navigateSpy,
        queryClient: new QueryClient(),
        onboardingLiteStatus: "completed",
        projectId: PROJECT_ID,
        routeThreadId: null,
        options: { envMode },
        updateSettings: vi.fn(),
      });
      expect(useComposerDraftStore.getState().getDraftThread(result!.threadId)).toMatchObject({
        envMode: "worktree",
        runtimeMode: "approval-required",
      });
      expect(settingsApi.getProjectSettings).not.toHaveBeenCalled();
      expect(navigateSpy).toHaveBeenCalledOnce();
      rememberDraftSettings(DEFAULT_SERVER_SETTINGS);
    },
  );

  it("reuses one draft for concurrent clicks after the settings request", async () => {
    let finish!: (value: unknown) => void;
    const response = new Promise((resolve) => {
      finish = resolve;
    });
    settingsApi.getProjectSettings.mockReturnValue(response);
    const input = {
      navigate,
      queryClient: new QueryClient(),
      onboardingLiteStatus: "completed" as const,
      projectId: PROJECT_ID,
      routeThreadId: null,
      updateSettings: vi.fn(),
    };
    const one = createProjectBackedDraftThread(input);
    const two = createProjectBackedDraftThread(input);
    const [a, b] = await Promise.all([one, two]);
    expect(a?.threadId).toBe(b?.threadId);
    expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadId)).toHaveLength(1);
    const settled = readPendingWorkspaceDefault(a!.threadId);
    finish(resolveProjectSettings({ projectId: PROJECT_ID, global: DEFAULT_SERVER_SETTINGS }));
    await settled;
    expect(settingsApi.getProjectSettings).toHaveBeenCalledOnce();
  });
  it.each(["default", "manual", "removed", "occupied", "reused", "remapped"] as const)(
    "opens before settings arrive and handles a %s workspace on settlement",
    async (workspace) => {
      const project = {
        id: PROJECT_ID,
        name: "Project",
        cwd: "/repo/project",
        model: "gpt-5.4",
        createdAt: NOW_ISO,
        expanded: true,
        scripts: [],
        memories: [],
        skills: [],
      };
      useStore.setState({ projects: [project], threads: [] });
      const existingId = ThreadId.makeUnsafe("existing-worktree-draft");
      if (workspace === "occupied" || workspace === "remapped") {
        useComposerDraftStore.getState().setProjectDraftThreadId(PROJECT_ID, existingId, {
          envMode: "worktree",
        });
        useComposerDraftStore.getState().setPrompt(existingId, "Keep this other draft");
      } else if (workspace === "reused") {
        useComposerDraftStore.getState().setProjectDraftThreadId(PROJECT_ID, existingId, {
          envMode: "local",
        });
        useComposerDraftStore.getState().setPrompt(existingId, "Keep my checkout");
      }
      let finish!: (value: unknown) => void;
      settingsApi.getProjectSettings.mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const navigateSpy = vi.fn(async () => undefined);
      const opened = await createProjectBackedDraftThread({
        navigate: navigateSpy,
        queryClient: new QueryClient(),
        onboardingLiteStatus: "completed",
        options: { branch: "main", worktreePath: null },
        projectId: PROJECT_ID,
        routeThreadId: null,
        updateSettings: vi.fn(),
      });

      const { threadId } = opened!;
      const drafts = useComposerDraftStore.getState();
      expect(navigateSpy).toHaveBeenCalledOnce();
      expect(drafts.getDraftThread(threadId)?.envMode).toBe("local");
      const settled = readPendingWorkspaceDefault(threadId);
      if (workspace === "reused") {
        expect(threadId).toBe(existingId);
        expect(settled).toBeUndefined();
        expect(settingsApi.getProjectSettings).not.toHaveBeenCalled();
        return;
      }
      expect(settled).toBeDefined();
      if (workspace === "manual") {
        // Picking the provisional mode itself is still a manual choice.
        keepDraftWorkspaceChoice(threadId);
        drafts.setDraftThreadContext(threadId, { branch: "my-branch", envMode: "local" });
        expect(readPendingWorkspaceDefault(threadId)).toBeUndefined();
      } else if (workspace === "removed") {
        useStore.setState({ projects: [] });
      } else if (workspace === "remapped") {
        drafts.setDraftThreadContext(existingId, { envMode: "local" });
      }
      finish(
        resolveProjectSettings({
          projectId: PROJECT_ID,
          global: {
            ...DEFAULT_SERVER_SETTINGS,
            defaultThreadEnvMode: workspace === "remapped" ? "local" : "worktree",
            defaultRuntimeMode: "full-access",
          },
        }),
      );
      expect(await settled).toBe(workspace !== "removed" && workspace !== "occupied");
      expect(drafts.getDraftThread(threadId)?.envMode).toBe(
        workspace === "default" ? "worktree" : "local",
      );
      expect(drafts.getDraftThread(threadId)?.branch).toBe(
        workspace === "manual" ? "my-branch" : "main",
      );
      expect(readPendingWorkspaceDefault(threadId)).toBeUndefined();
      if (workspace === "occupied") {
        expect(
          drafts.getDraftThreadByProjectId(PROJECT_ID, { envMode: "worktree" })?.threadId,
        ).toBe(existingId);
        expect(drafts.getDraftThreadByProjectId(PROJECT_ID, { envMode: "local" })?.threadId).toBe(
          threadId,
        );
      }
      if (workspace === "remapped") {
        expect(drafts.getDraftThread(threadId)?.runtimeMode).toBe("full-access");
        expect(drafts.getDraftThreadByProjectId(PROJECT_ID, { envMode: "local" })?.threadId).toBe(
          existingId,
        );
      }
      useStore.setState({ projects: [project] });
    },
  );
  it("creates a draft with the last safe project mode when settings fail", async () => {
    rememberDraftSettings(
      { ...DEFAULT_SERVER_SETTINGS, defaultRuntimeMode: "approval-required" },
      PROJECT_ID,
    );
    rememberDraftSettings(DEFAULT_SERVER_SETTINGS);
    settingsApi.getProjectSettings.mockRejectedValue(new Error("Disconnected"));
    const result = await createProjectBackedDraftThread({
      navigate,
      queryClient: new QueryClient(),
      onboardingLiteStatus: "completed",
      projectId: PROJECT_ID,
      routeThreadId: null,
      updateSettings: vi.fn(),
    });
    expect(useComposerDraftStore.getState().getDraftThread(result!.threadId)?.runtimeMode).toBe(
      "approval-required",
    );
    await readPendingWorkspaceDefault(result!.threadId);
  });
  it("marks onboarding complete when the shared new-thread flow creates the first draft thread", async () => {
    const updateSettings = vi.fn();

    await createProjectBackedDraftThread({
      navigate,
      queryClient: new QueryClient(),
      onboardingLiteStatus: "eligible",
      projectId: PROJECT_ID,
      routeThreadId: null,
      updateSettings,
    }).then((result) => readPendingWorkspaceDefault(result!.threadId));

    const draftThread = useComposerDraftStore.getState().getDraftThreadByProjectId(PROJECT_ID);
    expect(draftThread).not.toBeNull();
    expect(updateSettings).toHaveBeenCalledWith({ onboardingLiteStatus: "completed" });
  });

  it("creates worktree drafts when only worktreePath is provided", async () => {
    await createProjectBackedDraftThread({
      navigate,
      queryClient: new QueryClient(),
      onboardingLiteStatus: "completed",
      options: { worktreePath: "/tmp/project-new-thread-worktree" },
      projectId: PROJECT_ID,
      routeThreadId: null,
      updateSettings: vi.fn(),
    });

    const draftThread = useComposerDraftStore.getState().getDraftThreadByProjectId(PROJECT_ID, {
      envMode: "worktree",
      worktreePath: "/tmp/project-new-thread-worktree",
    });
    expect(draftThread).toMatchObject({
      projectId: PROJECT_ID,
      worktreePath: "/tmp/project-new-thread-worktree",
      envMode: "worktree",
    });
  });

  it("marks onboarding complete for the sidebar entry path too", async () => {
    const updateSettings = vi.fn();
    const routeThreadId = ThreadId.makeUnsafe("sidebar-active-draft");
    useComposerDraftStore.getState().setProjectDraftThreadId(PROJECT_ID, routeThreadId, {
      createdAt: NOW_ISO,
    });

    await createProjectBackedDraftThread({
      navigate,
      queryClient: new QueryClient(),
      onboardingLiteStatus: "dismissed",
      projectId: PROJECT_ID,
      routeThreadId,
      updateSettings,
    }).then((result) => readPendingWorkspaceDefault(result!.threadId));

    expect(useComposerDraftStore.getState().getDraftThreadByProjectId(PROJECT_ID)?.threadId).toBe(
      routeThreadId,
    );
    expect(updateSettings).toHaveBeenCalledWith({ onboardingLiteStatus: "completed" });
  });
});

it("seeds an enabled project fallback instead of disabled remembered or project defaults", () => {
  const threadId = ThreadId.makeUnsafe("disabled-project-default");
  useModelPreferencesStore.setState({
    lastProvider: "codex",
    lastModelByProvider: { codex: "gpt-5" },
    lastModelOptions: { codex: { fastMode: true } },
  });
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsOverrides: {
      [PROJECT_ID]: {
        providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } },
      },
    },
  };
  seedDraftThreadFromModelPreferences(threadId, PROJECT_ID, settings);
  expect(useComposerDraftStore.getState().draftsByThreadId[threadId]).toMatchObject({
    provider: "claudeAgent",
    providerInstanceId: "claudeAgent",
  });
  expect(
    useComposerDraftStore.getState().draftsByThreadId[threadId]?.modelOptions?.codex,
  ).toBeUndefined();
});
