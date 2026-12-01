import { LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { useStore } from "./store";
import { useComposerDraftStore } from "./composerDraftStore";
import type { ThreadId } from "@t3tools/contracts";

type Surface =
  | "localPath"
  | "preview"
  | "workflows"
  | "computer"
  | "providers"
  | "terminal"
  | "files"
  | "git";
const remoteSurfaces = new Set<Surface>(["providers", "terminal", "files", "git"]);
export function environmentAllows(id: string | undefined, surface: Surface) {
  return id === undefined || id === LOCAL_ENVIRONMENT_ID || remoteSurfaces.has(surface);
}

let readVisiblePath: (() => string) | undefined;

export function setVisibleEnvironmentPathReader(reader: (() => string) | undefined) {
  readVisiblePath = reader;
}

export function visibleEnvironmentId(): string {
  const pathname =
    readVisiblePath?.() ?? (typeof window === "undefined" ? "" : (window.location?.pathname ?? ""));
  const segments = pathname.split("/").filter(Boolean);
  const id = segments.at(-1);
  return environmentForThreadId(id);
}

export function environmentForThreadId(id: string | null | undefined) {
  const state = useStore.getState();
  const draft = id ? useComposerDraftStore.getState().getDraftThread(id as ThreadId) : undefined;
  return (
    state.threads.find((thread) => thread.id === id)?.environmentId ??
    state.projects.find((project) => project.id === draft?.projectId)?.environmentId ??
    LOCAL_ENVIRONMENT_ID
  );
}

export function useThreadEnvironmentId(id: ThreadId | null | undefined) {
  const draftProjectId = useComposerDraftStore((store) =>
    id ? store.getDraftThread(id)?.projectId : undefined,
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
