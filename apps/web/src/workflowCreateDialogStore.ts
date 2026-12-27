import { type ProjectId } from "@t3tools/contracts";
import { create } from "zustand";
import type { WorkflowContinuation, ContinuationDestination } from "./lib/workflowContinuation";

interface WorkflowCreateDialogStore {
  revision: number;
  continuation: WorkflowContinuation | null;
  destination: ContinuationDestination | null;
  openContinuation: (
    destination: ContinuationDestination,
    continuation: WorkflowContinuation,
  ) => void;
  removeContinuation: () => void;
  projectId: ProjectId | null;
  /**
   * Id of the most recently created workflow, until the sidebar consumes it.
   * The dialog lives in the chat route; the sidebar expands the new
   * workflow's thread list once and then clears this, so a later remount does
   * not re-expand a workflow the user has since collapsed.
   */
  lastCreatedWorkflowId: string | null;
  open: (projectId: ProjectId) => void;
  /** Retargets the dialog while it is open; a closed dialog stays closed. */
  setProject: (projectId: ProjectId) => void;
  close: () => void;
  notifyCreated: (workflowId: string) => void;
  clearCreated: (workflowId: string) => void;
}

export const useWorkflowCreateDialogStore = create<WorkflowCreateDialogStore>((set) => ({
  projectId: null,
  lastCreatedWorkflowId: null,
  continuation: null,
  destination: null,
  revision: 0,
  open: (projectId) =>
    set((state) =>
      state.projectId !== null
        ? state
        : { projectId, revision: state.revision + 1, continuation: null },
    ),
  openContinuation: (destination, continuation) =>
    set((state) =>
      state.projectId
        ? state
        : {
            projectId: continuation.projectId,
            destination,
            continuation,
            revision: state.revision + 1,
          },
    ),
  removeContinuation: () => set({ continuation: null }),
  setProject: (projectId) =>
    set((state) =>
      state.projectId === null || state.projectId === projectId
        ? state
        : { projectId, continuation: null },
    ),
  close: () => set({ projectId: null, continuation: null, destination: null }),
  notifyCreated: (workflowId) => set({ lastCreatedWorkflowId: workflowId }),
  clearCreated: (workflowId) =>
    set((state) =>
      state.lastCreatedWorkflowId === workflowId ? { lastCreatedWorkflowId: null } : state,
    ),
}));
