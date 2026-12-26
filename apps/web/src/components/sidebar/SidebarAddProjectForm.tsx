import {
  WS_METHODS,
  type FilesystemBrowseResult,
  type ProjectId,
  type ProjectCloneJob,
} from "@t3tools/contracts";
import { resolvePastedPath } from "@t3tools/shared/path";
import { FolderIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { isElectron } from "../../env";
import { registerProjectFromPath, waitForRegisteredProject } from "../../lib/registerProject";
import { readNativeApi } from "../../nativeApi";
import type { Project } from "../../types";
import { toastManager } from "../ui/toast";
import { remoteEnvironmentRequest, useRemoteEnvironments } from "../../remoteEnvironments";
import { environmentStatusPill } from "../../remoteEnvironmentStatus";
import { openAddRemoteDialog } from "../RemoteEnvironmentDialogHost";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "../ui/select";

/** How long a remote saved from Add remote may stay selected before its row arrives. */
export const AWAIT_REMOTE_MS = 10_000;

/**
 * Add-project flow. Electron opens the folder picker immediately; the web
 * build shows an inline path field. An existing path focuses that project's
 * latest thread instead of registering a duplicate.
 */
export function useAddProject(input: {
  projects: ReadonlyArray<Project>;
  onProjectAdded: (projectId: ProjectId) => Promise<unknown>;
  onExistingProject: (projectId: ProjectId) => void;
}) {
  const { projects, onProjectAdded, onExistingProject } = input;
  const { enabled: remoteEnabled, rows: environments } = useRemoteEnvironments();
  const [environmentId, setEnvironmentId] = useState("local");
  const [entries, setEntries] = useState<FilesystemBrowseResult["entries"]>([]);
  const [cloneUrl, setCloneUrl] = useState("");
  const [addingProject, setAddingProject] = useState(false);
  const [newCwd, setNewCwd] = useState("");
  const [isPickingFolder, setIsPickingFolder] = useState(false);
  const [isAddingProject, setIsAddingProject] = useState(false);
  const [addProjectError, setAddProjectError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const browse = useRef<AbortController | null>(null);
  const clone = useRef<AbortController | null>(null);
  const cloneIds = useRef(new Map<string, string>());
  useEffect(
    () => () => {
      browse.current?.abort();
      clone.current?.abort();
    },
    [],
  );
  // A remote saved from Add remote is selected before its row arrives in the next push. The
  // wait expires, so a remote deleted (or a feature turned off) before that push falls back
  // to this computer instead of leaving a selection that no longer exists.
  const [awaitingRemote, setAwaitingRemote] = useState<string | null>(null);
  useEffect(() => {
    if (!awaitingRemote) return;
    const timer = setTimeout(
      () => setAwaitingRemote((id) => (id === awaitingRemote ? null : id)),
      AWAIT_REMOTE_MS,
    );
    return () => clearTimeout(timer);
  }, [awaitingRemote]);
  useEffect(() => {
    if (environmentId === "local" || environments.some((row) => row.id === environmentId)) {
      if (awaitingRemote === environmentId) setAwaitingRemote(null);
      return;
    }
    if (awaitingRemote === environmentId) return;
    browse.current?.abort();
    clone.current?.abort();
    setEnvironmentId("local");
    setEntries([]);
    setNewCwd("");
    setIsAddingProject(false);
    setIsPickingFolder(false);
  }, [environmentId, environments, awaitingRemote]);
  // Desktop users without a remote keep the native folder picker; the location form appears
  // once a remote exists (the first one is added from Settings or the command palette).
  const shouldBrowseForProjectImmediately =
    isElectron && (!remoteEnabled || environments.length === 0);
  const showPathEntry = addingProject && !shouldBrowseForProjectImmediately;

  const addProjectFromPath = useCallback(
    async (rawCwd: string) => {
      const cwd = rawCwd.trim();
      if (!cwd || isAddingProject) return;
      const api = readNativeApi();
      if (!api) return;

      setIsAddingProject(true);
      const finishAddingProject = () => {
        setIsAddingProject(false);
        setNewCwd("");
        setAddProjectError(null);
        setAddingProject(false);
      };

      const existing = projects.find(
        (project) => project.cwd === cwd && (project.environmentId ?? "local") === environmentId,
      );
      if (existing) {
        onExistingProject(existing.id);
        finishAddingProject();
        return;
      }

      try {
        const project = await registerProjectFromPath(cwd, undefined, environmentId);
        const projectId = project.id;
        await onProjectAdded(projectId).catch((error) => {
          console.warn("Failed to open the new thread after creating a project", error);
        });
      } catch (error) {
        const description =
          error instanceof Error ? error.message : "An error occurred while adding the project.";
        setIsAddingProject(false);
        if (shouldBrowseForProjectImmediately) {
          toastManager.add({
            type: "error",
            title: "Failed to add project",
            description,
          });
        } else {
          setAddProjectError(description);
        }
        return;
      }
      finishAddingProject();
    },
    [
      isAddingProject,
      environmentId,
      onExistingProject,
      onProjectAdded,
      projects,
      shouldBrowseForProjectImmediately,
    ],
  );

  const handleAddProject = () => {
    void addProjectFromPath(newCwd);
  };

  const canAddProject = newCwd.trim().length > 0 && !isAddingProject;

  const handlePickFolder = async () => {
    if (environmentId !== "local") {
      browse.current?.abort();
      const controller = new AbortController();
      browse.current = controller;
      setIsPickingFolder(true);
      try {
        const result = await remoteEnvironmentRequest<FilesystemBrowseResult>(
          WS_METHODS.filesystemBrowse,
          {
            environmentId,
            partialPath: newCwd.trim() || "/",
          },
        );
        if (!controller.signal.aborted) setEntries(result.entries);
      } catch (error) {
        if (controller.signal.aborted) return;
        setAddProjectError(
          error instanceof Error ? error.message : "The remote folder could not be opened.",
        );
      } finally {
        if (browse.current === controller) {
          browse.current = null;
          if (!controller.signal.aborted) setIsPickingFolder(false);
        }
      }
      return;
    }
    const api = readNativeApi();
    if (!api || isPickingFolder) return;
    setIsPickingFolder(true);
    let pickedPath: string | null = null;
    try {
      pickedPath = await api.dialogs.pickFolder();
    } catch {
      // Ignore picker failures and leave the current thread selection unchanged.
    }
    if (pickedPath) {
      await addProjectFromPath(pickedPath);
    } else if (!shouldBrowseForProjectImmediately) {
      inputRef.current?.focus();
    }
    setIsPickingFolder(false);
  };

  const handleStartAddProject = () => {
    setAddProjectError(null);
    if (shouldBrowseForProjectImmediately) {
      void handlePickFolder();
      return;
    }
    setAddingProject((prev) => !prev);
  };

  const handleClone = async () => {
    if (environmentId === "local" || isAddingProject) return;
    const url = cloneUrl.trim();
    const parentPath = newCwd.trim();
    const directoryName = url
      .replace(/\/$/u, "")
      .split(/[/:]/u)
      .at(-1)
      ?.replace(/\.git$/iu, "");
    if (!parentPath || !directoryName || directoryName === "." || directoryName === "..") return;
    const controller = new AbortController();
    clone.current = controller;
    const key = JSON.stringify([environmentId, url, parentPath]);
    const operationId = cloneIds.current.get(key) ?? crypto.randomUUID();
    cloneIds.current.set(key, operationId);
    setIsAddingProject(true);
    setAddProjectError(null);
    try {
      let job = await remoteEnvironmentRequest<ProjectCloneJob>(WS_METHODS.projectsClone, {
        environmentId,
        operationId,
        url,
        parentPath,
        directoryName,
      });
      const deadline = Date.now() + 300_000;
      while (job.status === "cloning" || job.status === "queued") {
        if (Date.now() >= deadline) throw new Error("Clone is still running on the remote host.");
        await new Promise((resolve) => setTimeout(resolve, 750));
        if (controller.signal.aborted) return;
        const jobs = await remoteEnvironmentRequest<readonly ProjectCloneJob[]>(
          WS_METHODS.projectsCloneList,
          { environmentId },
        );
        const current = jobs.find((entry) => entry.operationId === operationId);
        if (!current) throw new Error("Remote clone status is unavailable.");
        job = current;
      }
      if (controller.signal.aborted) return;
      cloneIds.current.delete(key);
      if (job.status !== "complete") throw new Error(job.error ?? "Remote clone did not complete.");
      await waitForRegisteredProject(job.projectId, true);
      if (controller.signal.aborted) return;
      setCloneUrl("");
      setNewCwd("");
      setAddingProject(false);
      await onProjectAdded(job.projectId);
    } catch (error) {
      if (!controller.signal.aborted)
        setAddProjectError(error instanceof Error ? error.message : "The remote clone failed.");
    } finally {
      if (clone.current === controller) {
        clone.current = null;
        if (!controller.signal.aborted) setIsAddingProject(false);
      }
    }
  };

  const cancel = () => {
    browse.current?.abort();
    clone.current?.abort();
    setIsPickingFolder(false);
    setIsAddingProject(false);
    setAddingProject(false);
    setAddProjectError(null);
  };

  return {
    environmentId,
    environments,
    remoteEnabled,
    entries,
    cloneUrl,
    setCloneUrl,
    handleClone,
    setEnvironmentId: (id: string) => {
      const select = (next: string) => {
        browse.current?.abort();
        clone.current?.abort();
        setIsPickingFolder(false);
        setIsAddingProject(false);
        setEnvironmentId(next);
        setNewCwd("");
        setEntries([]);
        setCloneUrl("");
      };
      if (id === "add") {
        // Add the remote in place and select it, without leaving the sidebar flow.
        openAddRemoteDialog((row) => {
          setAwaitingRemote(row.id);
          select(row.id);
        });
        return;
      }
      select(id);
    },
    showPathEntry,
    newCwd,
    setNewCwd: (value: string) => {
      browse.current?.abort();
      setIsPickingFolder(false);
      setNewCwd(value);
      setEntries([]);
      setAddProjectError(null);
    },
    isPickingFolder,
    isAddingProject,
    addProjectError,
    canAddProject,
    inputRef,
    handleAddProject,
    handlePickFolder,
    handleStartAddProject,
    cancel,
  };
}

export type AddProjectController = ReturnType<typeof useAddProject>;

function LocationSelect({ controller }: { controller: AddProjectController }) {
  const selected = controller.environments.find((row) => row.id === controller.environmentId);
  return (
    <div className="mb-1.5 space-y-1">
      <span className="block text-xs text-muted-foreground">Location</span>
      <Select
        value={controller.environmentId}
        onValueChange={(value) => {
          if (typeof value === "string") controller.setEnvironmentId(value);
        }}
      >
        <SelectTrigger size="sm" className="w-full" aria-label="Project location">
          <SelectValue>
            {controller.environmentId === "local"
              ? "This computer"
              : (selected?.name ?? "Remote host")}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="local">This computer</SelectItem>
          {controller.environments.map((row) => {
            const pill = environmentStatusPill(row);
            return (
              <SelectItem key={row.id} value={row.id}>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate">{row.name}</span>
                  <span className="text-2xs text-muted-foreground">{pill.label}</span>
                </span>
              </SelectItem>
            );
          })}
          <SelectSeparator />
          <SelectItem value="add">Add remote…</SelectItem>
        </SelectPopup>
      </Select>
      {selected && selected.status !== "connected" && selected.reason ? (
        <p className="text-2xs text-muted-foreground">{selected.reason}</p>
      ) : null}
    </div>
  );
}

export function SidebarAddProjectForm({ controller }: { controller: AddProjectController }) {
  return (
    <div className="mb-2 px-1">
      {controller.remoteEnabled && <LocationSelect controller={controller} />}
      {(isElectron || controller.environmentId !== "local") && (
        <button
          type="button"
          className="mb-1.5 flex w-full items-center justify-center gap-2 rounded-md border border-border bg-secondary py-1.5 text-xs text-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
          onClick={() => void controller.handlePickFolder()}
          disabled={controller.isPickingFolder || controller.isAddingProject}
        >
          <FolderIcon className="size-3.5" />
          {controller.isPickingFolder ? "Picking folder..." : "Browse for folder"}
        </button>
      )}
      {controller.entries.length > 0 && (
        <ul className="max-h-28 overflow-auto rounded border text-xs">
          {controller.entries.map((entry) => (
            <li key={entry.fullPath}>
              <button
                type="button"
                className="w-full truncate p-1 text-left hover:bg-accent"
                onClick={() => controller.setNewCwd(entry.fullPath)}
              >
                {entry.name}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-1.5">
        <input
          ref={controller.inputRef}
          className={`min-w-0 flex-1 rounded-md border bg-secondary px-2 py-1 font-mono text-base text-foreground placeholder:text-muted-foreground focus:outline-none sm:text-xs ${
            controller.addProjectError
              ? "border-destructive/70 focus:border-destructive"
              : "border-border focus:border-ring"
          }`}
          placeholder="/path/to/project"
          value={controller.newCwd}
          onChange={(event) => {
            controller.setNewCwd(resolvePastedPath(controller.newCwd, event.target.value));
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") controller.handleAddProject();
            if (event.key === "Escape") {
              controller.cancel();
            }
          }}
          autoFocus
        />
        <button
          type="button"
          className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors duration-150 hover:bg-primary/90 disabled:opacity-60"
          onClick={controller.handleAddProject}
          disabled={!controller.canAddProject}
        >
          {controller.isAddingProject ? "Adding..." : "Add"}
        </button>
      </div>
      {controller.addProjectError && (
        <p className="mt-1 px-0.5 text-2xs leading-tight text-destructive-foreground">
          {controller.addProjectError}
        </p>
      )}
      {controller.environmentId !== "local" && (
        <details className="mt-1 text-xs">
          <summary>Clone a repository into this folder</summary>
          <div className="mt-1 flex gap-1">
            <input
              aria-label="Repository URL"
              className="min-w-0 flex-1 rounded border bg-secondary px-2 py-1"
              value={controller.cloneUrl}
              onChange={(event) => controller.setCloneUrl(event.target.value)}
            />
            <button
              type="button"
              className="rounded border px-2 py-1"
              disabled={!controller.canAddProject || !controller.cloneUrl.trim()}
              onClick={() => void controller.handleClone()}
            >
              Clone
            </button>
          </div>
        </details>
      )}
      <div className="mt-1.5 px-0.5">
        <button
          type="button"
          className="text-2xs text-muted-foreground transition-colors hover:text-foreground"
          onClick={controller.cancel}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
