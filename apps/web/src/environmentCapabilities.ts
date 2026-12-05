import { LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { useStore } from "./store";
import { useComposerDraftStore } from "./composerDraftStore";
import { visibleEnvironmentPath } from "./environmentRoutePath";
import type { ThreadId } from "@t3tools/contracts";

/**
 * Surfaces that act on a project or thread. Remote projects support only the ones in
 * `remoteSurfaces`. A surface joins this list when a control is gated on it, and joins
 * `remoteSurfaces` when it learns to route by environment. Preview reaches remote servers
 * through SSH port forwards, and provider sign-in runs the host's CLI login.
 */
export type EnvironmentSurface =
  | "localPath"
  | "preview"
  | "workflows"
  | "computer"
  | "providers"
  | "providerSignIn"
  | "terminal"
  | "files"
  | "git"
  | "scheduledTasks";
const remoteSurfaces = new Set<EnvironmentSurface>([
  "providers",
  "terminal",
  "files",
  "git",
  "preview",
  "providerSignIn",
]);
export function environmentAllows(id: string | undefined, surface: EnvironmentSurface) {
  return id === undefined || id === LOCAL_ENVIRONMENT_ID || remoteSurfaces.has(surface);
}

/** Tooltip for toolbar and primary buttons that a remote project cannot use yet. */
export const REMOTE_SURFACE_UNAVAILABLE = "Not available for projects on remote hosts yet";

/** Why a surface is unavailable for this environment, or undefined when it is available. */
export function environmentUnavailableReason(
  id: string | undefined,
  surface: EnvironmentSurface,
): string | undefined {
  return environmentAllows(id, surface) ? undefined : REMOTE_SURFACE_UNAVAILABLE;
}

export function visibleEnvironmentId(): string {
  const pathname = visibleEnvironmentPath();
  const segments = pathname.split("/").filter(Boolean);
  const id = segments.at(-1);
  return environmentForThreadId(id);
}

export function environmentForThreadId(id: string | null | undefined) {
  const state = useStore.getState();
  const draft = id
    ? useComposerDraftStore.getState().draftThreadsByThreadId[id as ThreadId]
    : undefined;
  return (
    state.threads.find((thread) => thread.id === id)?.environmentId ??
    state.projects.find((project) => project.id === draft?.projectId)?.environmentId ??
    LOCAL_ENVIRONMENT_ID
  );
}

export function useThreadEnvironmentId(id: ThreadId | null | undefined) {
  const draftProjectId = useComposerDraftStore((store) =>
    id ? store.draftThreadsByThreadId[id]?.projectId : undefined,
  );
  return useStore(
    (state) =>
      state.threads.find((thread) => thread.id === id)?.environmentId ??
      state.projects.find((project) => project.id === draftProjectId)?.environmentId ??
      LOCAL_ENVIRONMENT_ID,
  );
}

export function environmentsForPath(value: string) {
  const normalize = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/u, "");
  const candidate = normalize(value);
  const matches = (root: string) => {
    const path = normalize(root);
    return Boolean(path && (candidate === path || candidate.startsWith(path + "/")));
  };
  const { projects, threads } = useStore.getState();
  return new Set([
    ...projects
      .filter((project) => matches(project.cwd))
      .map((row) => row.environmentId ?? LOCAL_ENVIRONMENT_ID),
    ...threads
      .filter((thread) => thread.worktreePath && matches(thread.worktreePath))
      .map((row) => row.environmentId ?? LOCAL_ENVIRONMENT_ID),
  ]);
}

export function environmentForPath(value: string) {
  const ids = environmentsForPath(value);
  return ids.size === 1 ? ids.values().next().value : undefined;
}

export function environmentAllowsLocalPath(path: string) {
  if (visibleEnvironmentId() !== LOCAL_ENVIRONMENT_ID) return false;
  const state = useStore.getState();
  if (
    !state.projects.some(
      (project) => project.environmentId && project.environmentId !== LOCAL_ENVIRONMENT_ID,
    )
  )
    return true;
  return environmentForPath(path) === LOCAL_ENVIRONMENT_ID;
}
