import { resolveNewThreadPreferences } from "../newThreadPreferences";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { cachedGlobalDraftSettings, defaultDraftRuntimeMode } from "../lib/draftSettingsDefaults";
import { type ProjectId, ThreadId } from "@t3tools/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useCallback } from "react";
import { flushSync } from "react-dom";

import { type AppSettings, updateAppSettings, useAppSettingsSelector } from "../appSettings";
import {
  type DraftThreadEnvMode,
  type DraftThreadState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { newThreadId } from "../lib/utils";
import { prepareProjectThreadSettings } from "../lib/projectConfigReactQuery";
import { getModelPreferences } from "../modelPreferencesStore";
import { useStore } from "../store";
import { keyForDraftThread } from "../stores/drafts/draftWorkspaceKey";

export interface CreateProjectBackedDraftThreadOptions {
  /** Checked immediately before navigation. */
  canNavigate?: () => boolean;
  branch?: string | null;
  worktreePath?: string | null;
  envMode?: DraftThreadEnvMode;
  forceNonDefaultEnvMode?: boolean;
}

interface CreateProjectBackedDraftThreadInput {
  projectId: ProjectId;
  routeThreadId: ThreadId | null;
  queryClient: QueryClient;
  navigate: ReturnType<typeof useNavigate>;
  onboardingLiteStatus: AppSettings["onboardingLiteStatus"];
  updateSettings: (patch: Partial<AppSettings>) => void;
  options?: CreateProjectBackedDraftThreadOptions;
}

const findProject = (projectId: ProjectId) =>
  useStore.getState().projects.find((project) => project.id === projectId);

const pendingDraftSettings = new Map<
  ThreadId,
  { readonly settled: Promise<boolean>; workspaceChosen: boolean }
>();

export function keepDraftWorkspaceChoice(threadId: ThreadId): void {
  const pending = pendingDraftSettings.get(threadId);
  if (pending) pending.workspaceChosen = true;
}

export function readPendingWorkspaceDefault(threadId: ThreadId): Promise<boolean> | undefined {
  const pending = pendingDraftSettings.get(threadId);
  return pending?.workspaceChosen === false ? pending.settled : undefined;
}

export async function waitForWorkspaceDefault(pending: Promise<boolean>): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending.catch(() => false),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

export interface CreateProjectBackedDraftThreadResult {
  projectId: ProjectId;
  threadId: ThreadId;
}

export function seedDraftThreadFromModelPreferences(
  threadId: ThreadId,
  projectId?: ProjectId,
  serverSettings = cachedGlobalDraftSettings(),
): void {
  const project = useStore.getState().projects.find((entry) => entry.id === projectId);
  const preference = resolveNewThreadPreferences(project, serverSettings, getModelPreferences());
  const draft = useComposerDraftStore.getState();
  if (preference.provider) draft.setProvider(threadId, preference.provider);
  if (preference.instanceId) draft.setProviderInstance(threadId, preference.instanceId);
  if (preference.model) draft.setModel(threadId, preference.model);
  if (preference.options !== undefined) draft.setModelOptions(threadId, preference.options);
}

function maybeMarkOnboardingLiteCompleted(
  projectId: ProjectId,
  threadId: ThreadId,
  onboardingLiteStatus: AppSettings["onboardingLiteStatus"],
  updateSettings: (patch: Partial<AppSettings>) => void,
): void {
  if (onboardingLiteStatus === "completed") {
    return;
  }

  const validProjectIds = new Set(useStore.getState().projects.map((project) => project.id));
  if (!validProjectIds.has(projectId)) {
    return;
  }

  const draftThread = useComposerDraftStore.getState().getDraftThread(threadId);
  if (!draftThread || draftThread.projectId !== projectId) {
    return;
  }

  updateSettings({ onboardingLiteStatus: "completed" });
}

export async function createProjectBackedDraftThread({
  navigate,
  onboardingLiteStatus,
  options: requestedOptions,
  projectId,
  queryClient,
  routeThreadId,
  updateSettings,
}: CreateProjectBackedDraftThreadInput): Promise<CreateProjectBackedDraftThreadResult | null> {
  const project = findProject(projectId);
  const scratch = isScratchProject(project);
  const options = scratch
    ? { ...requestedOptions, branch: null, worktreePath: null, envMode: "local" as const }
    : requestedOptions;
  const explicitEnvMode = options?.envMode ?? (options?.worktreePath ? "worktree" : undefined);
  const settings = prepareProjectThreadSettings(queryClient, projectId, {
    ...(explicitEnvMode ? { requested: explicitEnvMode } : {}),
    forceNonDefault: !scratch && options?.forceNonDefaultEnvMode === true,
  });
  const requestedEnvMode = settings.resolveMode();
  const runtimeMode =
    settings.cached?.settings.defaultRuntimeMode ?? defaultDraftRuntimeMode(projectId);
  const { getDraftThread, getDraftThreadByProjectId, setProjectDraftThreadId } =
    useComposerDraftStore.getState();
  const hasBranchOption = options?.branch !== undefined;
  const requestedWorktreePath = options?.worktreePath ?? null;
  const storedDraftThread = getDraftThreadByProjectId(projectId, {
    envMode: requestedEnvMode,
    worktreePath: requestedWorktreePath,
  });
  const latestActiveDraftThread: DraftThreadState | null = routeThreadId
    ? getDraftThread(routeThreadId)
    : null;
  const latestActiveDraftThreadMatchesRequest =
    latestActiveDraftThread !== null &&
    !latestActiveDraftThread.promoting &&
    latestActiveDraftThread.projectId === projectId &&
    latestActiveDraftThread.envMode === requestedEnvMode &&
    latestActiveDraftThread.worktreePath === requestedWorktreePath;

  const existingId =
    storedDraftThread?.threadId ?? (latestActiveDraftThreadMatchesRequest ? routeThreadId : null);
  const threadId = existingId ?? newThreadId();
  const explicitWorkspace = explicitEnvMode !== undefined;
  if (explicitWorkspace) keepDraftWorkspaceChoice(threadId);
  setProjectDraftThreadId(projectId, threadId, {
    ...(hasBranchOption ? { branch: options?.branch ?? null } : {}),
    worktreePath: requestedWorktreePath,
    envMode: requestedEnvMode,
    ...(existingId === null ? { runtimeMode } : {}),
  });
  if (existingId === null) {
    seedDraftThreadFromModelPreferences(threadId, projectId, settings.cached?.settings);
  }

  const store = useComposerDraftStore.getState();
  const initialDraft = store.getDraftThread(threadId);
  const initialComposer = store.draftsByThreadId[threadId];
  if (!pendingDraftSettings.has(threadId) && existingId === null) {
    const read = settings.readSettings();
    if (read) {
      const settled: Promise<boolean> = read
        .then((result) => {
          if (!result) return settings.cached !== undefined;
          if (result === settings.cached) return true;
          const latest = useComposerDraftStore.getState();
          const draft = latest.getDraftThread(threadId);
          if (
            !draft ||
            !initialDraft ||
            draft.promoting ||
            draft.projectId !== projectId ||
            draft.createdAt !== initialDraft.createdAt ||
            (project && findProject(projectId)?.cwd !== project.cwd)
          )
            return false;
          const envMode = settings.resolveMode(result);
          const wantsWorkspaceDefault =
            readPendingWorkspaceDefault(threadId) === settled &&
            draft.envMode === requestedEnvMode &&
            draft.worktreePath === requestedWorktreePath &&
            envMode !== draft.envMode;
          const targetDraftId =
            latest.projectDraftThreadIdByProjectId[keyForDraftThread({ ...draft, envMode })];
          const workspaceOccupied =
            wantsWorkspaceDefault && targetDraftId !== undefined && targetDraftId !== threadId;
          const applyWorkspace = wantsWorkspaceDefault && !workspaceOccupied;
          const composer = latest.draftsByThreadId[threadId];
          const applyRuntime =
            draft.runtimeMode === runtimeMode &&
            composer?.runtimeMode === initialComposer?.runtimeMode;
          const applyModel =
            composer?.model === initialComposer?.model &&
            composer?.provider === initialComposer?.provider &&
            composer?.providerInstanceId === initialComposer?.providerInstanceId &&
            composer?.modelOptions === initialComposer?.modelOptions;
          if (!applyWorkspace && !applyRuntime && !applyModel) return !workspaceOccupied;
          // Commit the new workspace before an early send resumes with the latest composer.
          flushSync(() => {
            latest.setDraftThreadContext(threadId, {
              preserveExistingWorkspaceDraft: true,
              ...(applyWorkspace ? { envMode } : {}),
              ...(applyRuntime ? { runtimeMode: result.settings.defaultRuntimeMode } : {}),
            });
            if (applyModel)
              seedDraftThreadFromModelPreferences(threadId, projectId, result.settings);
          });
          return !workspaceOccupied;
        })
        .finally(() => {
          if (pendingDraftSettings.get(threadId)?.settled === settled)
            pendingDraftSettings.delete(threadId);
        });
      pendingDraftSettings.set(threadId, { settled, workspaceChosen: explicitWorkspace });
    }
  }
  maybeMarkOnboardingLiteCompleted(projectId, threadId, onboardingLiteStatus, updateSettings);

  if (routeThreadId !== threadId && options?.canNavigate?.() !== false) {
    await navigate({
      to: "/$threadId",
      params: { threadId },
    });
  }

  return {
    projectId,
    threadId,
  };
}

export function useCreateProjectBackedDraftThread() {
  const navigate = useNavigate();
  const onboardingLiteStatus = useAppSettingsSelector((settings) => settings.onboardingLiteStatus);
  const queryClient = useQueryClient();
  const routeThreadId = useParams({
    strict: false,
    select: (params) => (params.threadId ? ThreadId.makeUnsafe(params.threadId) : null),
  });

  return useCallback(
    (projectId: ProjectId, options?: CreateProjectBackedDraftThreadOptions) =>
      createProjectBackedDraftThread({
        navigate,
        onboardingLiteStatus,
        projectId,
        queryClient,
        routeThreadId,
        updateSettings: updateAppSettings,
        ...(options ? { options } : {}),
      }),
    [navigate, onboardingLiteStatus, queryClient, routeThreadId],
  );
}
