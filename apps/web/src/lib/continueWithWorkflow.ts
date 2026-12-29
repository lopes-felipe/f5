import {
  MessageId,
  type ThreadId,
  type TurnId,
  type InvestigationWorkflow,
  type InvestigationWorkflowSummary,
  type WorkflowRunKind,
} from "@t3tools/contracts";
import {
  threadIdsForPlanningWorkflow,
  threadIdsForCodeReviewWorkflow,
  threadIdsForInvestigationWorkflow,
} from "@t3tools/shared/workflowThreads";
import { deriveInvestigationWorkflowStatus } from "@t3tools/shared/workflowStatus";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { useLayoutEffect, useRef } from "react";
import { useNavigate } from "@tanstack/react-router";
import { hasSendableComposerDraftContent, useComposerDraftStore } from "../composerDraftStore";
import { continuationScope } from "../continuationLinks";
import { useCreateProjectBackedDraftThread } from "../hooks/useCreateProjectBackedDraftThread";
import { currentWorkflowSummary, readWorkflowDetails } from "../hooks/useWorkflowDetails";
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
  sourceThreadReference,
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
  const createDraft = useCreateProjectBackedDraftThread();
  const navigate = useNavigate();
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
          title: "Loading context…",
        });
    }, 300);
    try {
      const source = readSource(threadId);
      const validateSource = () => {
        const scope = readSource(threadId);
        if (
          scope.profileId !== source.profileId ||
          scope.projectId !== source.projectId ||
          scope.workspaceRoot !== source.workspaceRoot ||
          scope.environmentId !== source.environmentId
        )
          throw new Error("The source workspace changed. Choose the response again.");
      };
      if (destination !== "thread") {
        const snapshot = await read(source);
        if (stale()) return;
        validateSource();
        dialog.openContinuation(destination, snapshot);
        return;
      }
      const reference = sourceThreadReference(threadId);
      if (!reference) throw new Error("This source thread cannot be referenced.");
      // New thread reuses the workspace draft. Fill it before navigation, never over user input.
      const draft = await createDraft(source.projectId, { canNavigate: () => false });
      if (stale()) return;
      validateSource();
      const store = useComposerDraftStore.getState();
      if (!draft || store.getDraftThread(draft.threadId)?.projectId !== source.projectId)
        throw new Error("Could not open a new thread in this project.");
      const existing = store.draftsByThreadId[draft.threadId];
      if (
        (existing && hasSendableComposerDraftContent(existing)) ||
        store.imageImportsByThreadId[draft.threadId]?.pendingCount
      )
        throw new Error("This workspace already has a draft. Stash or send it before continuing.");
      store.setPrompt(draft.threadId, reference + " ");
      store.setDraftThreadContext(draft.threadId, {
        continuedFrom: {
          scope: continuationScope(source.profileId, source.environmentId, source.projectId),
          threadId,
        },
      });
      await navigate({ to: "/$threadId", params: { threadId: draft.threadId } });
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

export interface SelectedResponse {
  readonly id: MessageId;
  readonly turnId: TurnId;
  readonly text: string;
}

// The history selector verifies the final turn. Avoid a background read just
// to show the menu when a previous reply might be outside the loaded window.
export function hasWorkflowReply(thread: Thread): boolean {
  return Boolean(
    thread.history?.hasOlderMessages ||
    thread.history?.hasNewerMessages ||
    thread.messages.some(
      (message) =>
        message.role === "assistant" &&
        message.turnId &&
        !message.streaming &&
        !message.unsuccessfulTurn &&
        (thread.latestTurn?.turnId !== message.turnId || thread.latestTurn.state === "completed") &&
        message.text.trim().length > 0,
    ),
  );
}

type StageOwner = { type: WorkflowRunKind; workflow: { id: string } };
const unavailable = "The source workflow changed or is no longer available. Reopen the stage.";

// The first user message of a stage can be generated by F5 and contain other agents' work.
// Only the owning run's creation input is the original request.
async function readStageRequest(owner: StageOwner, source: CaptureSource) {
  const run = await readWorkflowDetails(owner.type, owner.workflow.id);
  if (run.projectId !== source.projectId || run.archivedAt || run.deletedAt)
    throw new Error(unavailable);
  if ("requirementPrompt" in run && threadIdsForPlanningWorkflow(run).includes(source.threadId))
    return run.requirementPrompt;
  if ("reviewPrompt" in run && threadIdsForCodeReviewWorkflow(run).includes(source.threadId))
    return run.reviewPrompt;
  if ("problemPrompt" in run && threadIdsForInvestigationWorkflow(run).includes(source.threadId))
    return run.problemPrompt;
  throw new Error(unavailable);
}

export async function captureConversation(
  source: CaptureSource,
  selected?: SelectedResponse,
  owner?: StageOwner | null,
) {
  const { thread, ...scope } = source;
  const latest = thread.latestTurn;
  const [page, stageRequest] = await Promise.all([
    ensureNativeApi().orchestration.getThreadHistoryPage({
      threadId: thread.id,
      completedReplyForProjectId: scope.projectId,
      anchorMessageId: selected?.id ?? null,
      beforeMessageCursor: null,
      beforeCheckpointTurnCount: null,
      beforeCommandExecutionCursor: null,
      activityCursor: null,
    }),
    owner ? readStageRequest(owner, source) : null,
  ]);
  // Details can resolve before history, leaving time for the owner to change.
  if (owner && currentWorkflowSummary(owner.type, owner.workflow.id) !== owner.workflow)
    throw new Error(unavailable);
  const reply = page.completedReply;
  if (!reply)
    throw new Error(
      "This server does not support copying completed replies. Update the server and try again.",
    );
  if (reply.status !== "found")
    throw new Error(
      {
        unavailable: "The conversation is no longer available in this project.",
        incomplete: "Choose the final response from a successfully completed turn.",
        empty: "There is no completed text response in this conversation.",
        tooLarge: "The full response exceeds the history limit. Choose a shorter response.",
      }[reply.status],
    );
  const current = selectThreadById(useStore.getState(), thread.id);
  const loaded = current?.messages.find((m) => m.id === reply.messageId);
  if (
    page.threadId !== scope.threadId ||
    reply.threadId !== scope.threadId ||
    !current ||
    (selected
      ? !loaded ||
        selected.id !== reply.messageId ||
        selected.turnId !== reply.turnId ||
        selected.text !== reply.text
      : current.latestTurn?.turnId !== latest?.turnId ||
        current.latestTurn?.state !== latest?.state ||
        current.latestTurn?.assistantMessageId !== latest?.assistantMessageId) ||
    (loaded &&
      (loaded.streaming ||
        loaded.unsuccessfulTurn ||
        loaded.role !== "assistant" ||
        loaded.text !== reply.text ||
        loaded.turnId !== reply.turnId)) ||
    (current.latestTurn?.turnId === reply.turnId && current.latestTurn.state !== "completed")
  )
    throw new Error("The response changed while loading. Choose it again.");
  return captureContinuation(
    {
      ...scope,
      kind: owner ? "workflow" : "conversation",
      title: thread.title,
      selection: selected ? "message" : "latest",
      messageId: reply.messageId,
      turnId: reply.turnId,
      completedAt: reply.completedAt,
      result: reply.text,
      originalRequest: owner ? stageRequest : reply.originalRequest,
    },
    [
      ...(reply.hasAttachments ? ["attachments"] : []),
      ...(!owner && reply.requestOmitted ? ["original request (too large to load)"] : []),
    ],
    !owner && reply.requestHasAttachments,
  );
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
  const currentThread = selectThreadById(state, threadId);
  const latest = currentThread?.latestTurn;
  const currentPin = currentThread?.messages.find((m) => m.id === pinnedAssistantMessageId);
  if (
    !currentThread ||
    (loaded && !currentPin) ||
    (currentPin &&
      (currentPin.turnId !== pinnedTurnId ||
        currentPin.text !== message?.text ||
        currentPin.role !== "assistant" ||
        currentPin.streaming ||
        currentPin.unsuccessfulTurn)) ||
    !current ||
    !completedInvestigation(current) ||
    current.projectId !== scope.projectId ||
    current.synthesis.threadId !== threadId ||
    current.synthesis.pinnedTurnId !== pinnedTurnId ||
    current.synthesis.pinnedAssistantMessageId !== pinnedAssistantMessageId ||
    !message?.turnId ||
    message.turnId !== pinnedTurnId ||
    message.role !== "assistant" ||
    message.unsuccessfulTurn ||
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
