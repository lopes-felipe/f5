import {
  MessageId,
  type ThreadId,
  type InvestigationWorkflow,
  type InvestigationWorkflowSummary,
} from "@t3tools/contracts";
import { deriveInvestigationWorkflowStatus } from "@t3tools/shared/workflowStatus";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { useLayoutEffect, useRef } from "react";
import { environmentAllows } from "../environmentCapabilities";
import { ensureNativeApi } from "../nativeApi";
import { useProfileState } from "../profileState";
import { useStore } from "../store";
import { selectThreadById } from "../threadSelectors";
import type { Thread, Project } from "../types";
import { useWorkflowCreateDialogStore } from "../workflowCreateDialogStore";
import { toastManager } from "../components/ui/toast";
import {
  captureContinuation,
  type ContinuationDestination,
  type WorkflowContinuation,
} from "./workflowContinuation";

export function canContinue(
  thread: Thread | null | undefined,
  project: Project | null | undefined,
) {
  return (
    !!thread &&
    !!project &&
    !thread.archivedAt &&
    !thread.offlineAt &&
    thread.projectId === project.id &&
    !isScratchProject(project) &&
    environmentAllows(project.environmentId, "workflows") &&
    environmentAllows(thread.environmentId, "workflows")
  );
}

function readSource(id: ThreadId) {
  const state = useStore.getState();
  const thread = selectThreadById(state, id);
  const project = state.projects.find((p) => p.id === thread?.projectId);
  const profile = useProfileState.getState();
  if (!thread || !project || !canContinue(thread, project) || profile.mismatch)
    throw new Error("This source is no longer available in the current project.");
  return {
    thread,
    projectId: project.id,
    threadId: id,
    environmentId: project.environmentId ?? "local",
    workspaceRoot: project.cwd,
    profileId: profile.active?.id ?? null,
  };
}

type CaptureSource = ReturnType<typeof readSource>;
let generation = 0;
export function useContinueWithWorkflow(threadId: ThreadId | null) {
  const current = useRef(0);
  useLayoutEffect(
    () => () => {
      current.current = 0;
    },
    [threadId],
  );
  return async (
    destination: ContinuationDestination,
    read: (source: CaptureSource) => Promise<WorkflowContinuation>,
  ) => {
    const dialog = useWorkflowCreateDialogStore.getState();
    if (!threadId || dialog.projectId) return;
    const request = ++generation;
    current.current = request;
    const backend = useStore.getState().backendGeneration;
    const stale = () =>
      current.current !== generation ||
      request !== generation ||
      dialog.revision !== useWorkflowCreateDialogStore.getState().revision ||
      backend !== useStore.getState().backendGeneration;
    const pending = setTimeout(() => {
      if (!stale())
        toastManager.add({
          id: "workflow-context-" + request,
          type: "info",
          title: "Loading workflow context…",
        });
    }, 300);
    try {
      const snapshot = await read(readSource(threadId));
      if (stale()) return;
      const scope = readSource(threadId);
      if (
        scope.profileId !== snapshot.profileId ||
        scope.projectId !== snapshot.projectId ||
        scope.workspaceRoot !== snapshot.workspaceRoot ||
        scope.environmentId !== snapshot.environmentId
      )
        throw new Error("The source workspace changed. Choose the response again.");
      dialog.openContinuation(destination, snapshot);
    } catch (error) {
      if (!stale())
        toastManager.add({
          type: "error",
          title: "Could not continue with this result",
          description: error instanceof Error ? error.message : "Reopen the source and try again.",
        });
    } finally {
      clearTimeout(pending);
      toastManager.close("workflow-context-" + request);
    }
  };
}

export function completedInvestigation(workflow: InvestigationWorkflowSummary) {
  const s = workflow.synthesis;
  return (
    !workflow.archivedAt &&
    !workflow.deletedAt &&
    deriveInvestigationWorkflowStatus(workflow) === "completed" &&
    s.status === "completed" &&
    !!s.threadId &&
    !!s.pinnedAssistantMessageId &&
    !!s.pinnedTurnId
  );
}
const minimalHistory = {
  beforeMessageCursor: null,
  beforeCheckpointTurnCount: null,
  beforeCommandExecutionCursor: null,
  activityCursor: null,
  messageLimit: 1,
  checkpointLimit: 0,
  activityLimit: 0,
  commandExecutionLimit: 0,
};

export async function captureInvestigation(
  { thread, ...scope }: CaptureSource,
  workflow: InvestigationWorkflow,
) {
  const { threadId, pinnedAssistantMessageId, pinnedTurnId } = workflow.synthesis;
  const unavailable =
    "The pinned synthesis is unavailable or incomplete. Check the investigation result.";
  if (
    !completedInvestigation(workflow) ||
    threadId !== thread.id ||
    !pinnedAssistantMessageId ||
    workflow.projectId !== scope.projectId
  )
    throw new Error(unavailable);
  const loaded = thread.messages.find((m) => m.id === pinnedAssistantMessageId);
  const page = loaded
    ? null
    : await ensureNativeApi().orchestration.getThreadHistoryPage({
        ...minimalHistory,
        threadId,
        anchorMessageId: MessageId.make(pinnedAssistantMessageId),
      });
  const message =
    loaded ??
    (page?.threadId === threadId
      ? page.messages.find((m) => m.id === pinnedAssistantMessageId)
      : null);
  const state = useStore.getState();
  const current = state.investigationWorkflows.find((w) => w.id === workflow.id);
  const latest = selectThreadById(state, threadId)?.latestTurn;
  if (
    !current ||
    !completedInvestigation(current) ||
    current.projectId !== scope.projectId ||
    current.synthesis.threadId !== threadId ||
    current.synthesis.pinnedTurnId !== pinnedTurnId ||
    current.synthesis.pinnedAssistantMessageId !== pinnedAssistantMessageId ||
    !message?.turnId ||
    message.turnId !== pinnedTurnId ||
    message.role !== "assistant" ||
    message.streaming !== false ||
    !message.text.trim() ||
    (latest?.turnId === pinnedTurnId && latest.state !== "completed")
  )
    throw new Error(unavailable);
  return captureContinuation(
    {
      ...scope,
      kind: "investigation",
      workflowId: workflow.id,
      title: workflow.title,
      turnId: message.turnId,
      messageId: message.id,
      completedAt: workflow.synthesis.updatedAt,
      originalRequest: workflow.problemPrompt,
      result: message.text,
    },
    message.attachments?.length ? ["attachments"] : [],
  );
}
