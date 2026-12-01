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

export function visibleEnvironmentId(): string {
  if (typeof window === "undefined" || !window.location?.pathname) return LOCAL_ENVIRONMENT_ID;
  const segments = window.location.pathname.split("/").filter(Boolean);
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

export function environmentForPath(value: string) {
  const normalize = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/u, "");
  const candidate = normalize(value);
  const matches = (root: string) => {
    const path = normalize(root);
    return Boolean(path && (candidate === path || candidate.startsWith(path + "/")));
  };
  const { projects, threads } = useStore.getState();
  const ids = new Set([
    ...projects
      .filter((project) => matches(project.cwd))
      .map((row) => row.environmentId ?? LOCAL_ENVIRONMENT_ID),
    ...threads
      .filter((thread) => thread.worktreePath && matches(thread.worktreePath))
      .map((row) => row.environmentId ?? LOCAL_ENVIRONMENT_ID),
  ]);
  return ids.size === 1 ? ids.values().next().value : undefined;
}

export function environmentAllowsLocalPath(path: string) {
  return (
    environmentAllows(visibleEnvironmentId(), "localPath") &&
    environmentAllows(environmentForPath(path), "localPath")
  );
}
