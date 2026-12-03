import type { Project } from "../../types";
import { type ProjectMemoryType } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";

import { newCommandId } from "../../lib/utils";
import { ensureNativeApi } from "../../nativeApi";
import { useRefreshStartupSnapshot } from "./useRefreshStartupSnapshot";

export const PROJECT_MEMORY_TYPES: ProjectMemoryType[] = [
  "feedback",
  "project",
  "reference",
  "user",
];

export type MemoryDraft = {
  type: ProjectMemoryType;
  name: string;
  description: string;
  body: string;
};

export const EMPTY_MEMORY_DRAFT: MemoryDraft = {
  type: "feedback",
  name: "",
  description: "",
  body: "",
};

function memoryScopeForType(type: ProjectMemoryType): "user" | "project" {
  return type === "user" || type === "feedback" ? "user" : "project";
}

/**
 * Draft and editing state for one project's memories. Kept in the Project page so
 * typing in a draft re-renders that page only.
 */
export function useProjectMemoryEditor(selectedProject: Pick<Project, "id"> | null) {
  const refreshSnapshot = useRefreshStartupSnapshot();
  const selectedProjectId = selectedProject?.id ?? null;
  const [memoryDraft, setMemoryDraft] = useState<MemoryDraft>(EMPTY_MEMORY_DRAFT);
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null);
  const [editingMemoryDraft, setEditingMemoryDraft] = useState<MemoryDraft>(EMPTY_MEMORY_DRAFT);
  const [createMemoryError, setCreateMemoryError] = useState<string | null>(null);
  const [existingMemoryError, setExistingMemoryError] = useState<string | null>(null);
  const [memoryActionPendingId, setMemoryActionPendingId] = useState<string | null>(null);

  // Memory drafts belong to one project; drop them when the scope changes.
  useEffect(() => {
    setEditingMemoryId(null);
    setEditingMemoryDraft(EMPTY_MEMORY_DRAFT);
    setCreateMemoryError(null);
    setExistingMemoryError(null);
  }, [selectedProjectId]);

  const submitMemoryCreate = useCallback(async () => {
    if (!selectedProjectId) {
      return;
    }
    const name = memoryDraft.name.trim();
    const description = memoryDraft.description.trim();
    const body = memoryDraft.body.trim();
    if (!name || !description || !body) {
      setCreateMemoryError("Name, description, and body are required.");
      return;
    }

    setCreateMemoryError(null);
    setMemoryActionPendingId("create");
    try {
      await ensureNativeApi().orchestration.dispatchCommand({
        type: "project.memory.save",
        commandId: newCommandId(),
        projectId: selectedProjectId,
        memoryId: crypto.randomUUID(),
        scope: memoryScopeForType(memoryDraft.type),
        memoryType: memoryDraft.type,
        name,
        description,
        body,
        createdAt: new Date().toISOString(),
      });
      await refreshSnapshot();
      setMemoryDraft(EMPTY_MEMORY_DRAFT);
    } catch (error) {
      setCreateMemoryError(error instanceof Error ? error.message : "Failed to save memory.");
    } finally {
      setMemoryActionPendingId(null);
    }
  }, [memoryDraft, refreshSnapshot, selectedProjectId]);

  const submitMemoryUpdate = useCallback(async () => {
    if (!selectedProjectId || !editingMemoryId) {
      return;
    }
    const name = editingMemoryDraft.name.trim();
    const description = editingMemoryDraft.description.trim();
    const body = editingMemoryDraft.body.trim();
    if (!name || !description || !body) {
      setExistingMemoryError("Name, description, and body are required.");
      return;
    }

    setExistingMemoryError(null);
    setMemoryActionPendingId(editingMemoryId);
    try {
      await ensureNativeApi().orchestration.dispatchCommand({
        type: "project.memory.update",
        commandId: newCommandId(),
        projectId: selectedProjectId,
        memoryId: editingMemoryId,
        scope: memoryScopeForType(editingMemoryDraft.type),
        memoryType: editingMemoryDraft.type,
        name,
        description,
        body,
        updatedAt: new Date().toISOString(),
      });
      await refreshSnapshot();
      setEditingMemoryId(null);
      setEditingMemoryDraft(EMPTY_MEMORY_DRAFT);
    } catch (error) {
      setExistingMemoryError(error instanceof Error ? error.message : "Failed to update memory.");
    } finally {
      setMemoryActionPendingId(null);
    }
  }, [editingMemoryDraft, editingMemoryId, refreshSnapshot, selectedProjectId]);

  const deleteMemory = useCallback(
    async (memoryId: string, memoryName: string) => {
      if (!selectedProjectId) {
        return;
      }
      if (
        typeof globalThis.confirm === "function" &&
        !globalThis.confirm(`Delete project memory "${memoryName}"?`)
      ) {
        return;
      }
      setExistingMemoryError(null);
      setMemoryActionPendingId(memoryId);
      try {
        await ensureNativeApi().orchestration.dispatchCommand({
          type: "project.memory.delete",
          commandId: newCommandId(),
          projectId: selectedProjectId,
          memoryId,
          deletedAt: new Date().toISOString(),
        });
        await refreshSnapshot();
        if (editingMemoryId === memoryId) {
          setEditingMemoryId(null);
          setEditingMemoryDraft(EMPTY_MEMORY_DRAFT);
        }
      } catch (error) {
        setExistingMemoryError(error instanceof Error ? error.message : "Failed to delete memory.");
      } finally {
        setMemoryActionPendingId(null);
      }
    },
    [editingMemoryId, refreshSnapshot, selectedProjectId],
  );

  return {
    memoryDraft,
    setMemoryDraft,
    editingMemoryId,
    setEditingMemoryId,
    editingMemoryDraft,
    setEditingMemoryDraft,
    createMemoryError,
    setCreateMemoryError,
    existingMemoryError,
    setExistingMemoryError,
    memoryActionPendingId,
    submitMemoryCreate,
    submitMemoryUpdate,
    deleteMemory,
  } as const;
}
