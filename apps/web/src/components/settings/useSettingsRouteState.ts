import { withoutScratchProjects } from "@t3tools/shared/scratchProject";
import type { ProjectIcon, ProjectId } from "@t3tools/contracts";
import { useCallback, useMemo, useState } from "react";

import { newCommandId } from "../../lib/utils";
import { ensureNativeApi } from "../../nativeApi";
import { useStore } from "../../store";
import { useRefreshStartupSnapshot } from "./useRefreshStartupSnapshot";

export interface UseSettingsRouteStateOptions {
  /** The project selected in the settings scope picker, or null for global scope. */
  readonly projectId?: ProjectId | null;
  /** A provider instance a link asked to open at its hooks (`instance` search param). */
  readonly focusedProviderInstanceId?: string | null;
  /** The project that link's inventory should list first (`instanceProject` search param). */
  readonly focusedProviderInstanceProjectId?: string | null;
  /** An MCP server a link asked to open in its detail panel (`server` search param). */
  readonly focusedMcpServer?: string | null;
}

/**
 * Route-level state shared by the settings pages: the link targets, the projects and
 * the project in scope. Settings values are not part of it: each page reads the keys
 * it renders with `useSettings(selector)`, so a write re-renders only those pages.
 */
export function useSettingsRouteState(options: UseSettingsRouteStateOptions = {}) {
  const refreshSnapshot = useRefreshStartupSnapshot();
  const storeProjects = useStore((state) => state.projects);
  // The home for threads without a project has no project settings of its own.
  const projects = useMemo(() => withoutScratchProjects(storeProjects), [storeProjects]);
  const projectsHydrated = useStore((state) => state.threadsHydrated);
  const [projectMetadataPending, setProjectMetadataPending] = useState(false);
  const [projectMetadataError, setProjectMetadataError] = useState<string | null>(null);

  const selectedProjectId = options.projectId ?? null;
  const selectedProject = useMemo(
    () =>
      selectedProjectId
        ? (projects.find((project) => project.id === selectedProjectId) ?? null)
        : null,
    [projects, selectedProjectId],
  );
  const selectedProjectUnavailable =
    projectsHydrated && selectedProjectId !== null && selectedProject === null;
  const selectedProjectSummaryId = selectedProject?.id ?? null;
  const selectedProjectSummaryName = selectedProject?.name ?? null;
  const selectedProjectSummary = useMemo(
    () =>
      selectedProjectSummaryId && selectedProjectSummaryName
        ? {
            id: selectedProjectSummaryId,
            name: selectedProjectSummaryName,
          }
        : null,
    [selectedProjectSummaryId, selectedProjectSummaryName],
  );
  const hasProjects = projects.length > 0;

  const updateSelectedProjectMetadata = useCallback(
    async (patch: {
      readonly title?: string;
      readonly defaultEnvMode?: "local" | "worktree" | null;
      readonly icon?: ProjectIcon | null;
    }) => {
      if (!selectedProjectSummaryId) return;
      setProjectMetadataError(null);
      setProjectMetadataPending(true);
      try {
        await ensureNativeApi().orchestration.dispatchCommand({
          type: "project.meta.update",
          commandId: newCommandId(),
          projectId: selectedProjectSummaryId,
          ...patch,
        });
        await refreshSnapshot();
      } catch (error) {
        setProjectMetadataError(
          error instanceof Error ? error.message : "Failed to update project settings.",
        );
      } finally {
        setProjectMetadataPending(false);
      }
    },
    [refreshSnapshot, selectedProjectSummaryId],
  );

  const focusedProviderInstanceId = options.focusedProviderInstanceId ?? null;
  const focusedProviderInstanceProjectId = options.focusedProviderInstanceProjectId ?? null;
  const focusedMcpServer = options.focusedMcpServer ?? null;

  return useMemo(
    () =>
      ({
        focusedProviderInstanceId,
        focusedProviderInstanceProjectId,
        focusedMcpServer,
        projects,
        projectsHydrated,
        hasProjects,
        selectedProjectId,
        selectedProject,
        selectedProjectUnavailable,
        selectedProjectSummary,
        projectMetadataPending,
        projectMetadataError,
        updateSelectedProjectMetadata,
      }) as const,
    [
      focusedProviderInstanceId,
      focusedProviderInstanceProjectId,
      focusedMcpServer,
      projects,
      projectsHydrated,
      hasProjects,
      selectedProjectId,
      selectedProject,
      selectedProjectUnavailable,
      selectedProjectSummary,
      projectMetadataPending,
      projectMetadataError,
      updateSelectedProjectMetadata,
    ],
  );
}

export type SettingsRouteValue = ReturnType<typeof useSettingsRouteState>;
