import { it, expect, vi, beforeEach } from "vitest";
import {
  MessageId,
  ThreadId,
  TurnId,
  ProjectId,
  InvestigationWorkflowId,
  type InvestigationWorkflow,
} from "@t3tools/contracts";
import {
  captureConversation,
  captureInvestigation,
  canContinue,
  hasWorkflowReply,
} from "./continueWithWorkflow";
import { continuationSections } from "./workflowContinuation";
import { useStore } from "../store";
import type { Thread } from "../types";
const history = vi.hoisted(() => vi.fn());
const inspectRun = vi.hoisted(() => vi.fn());
vi.mock("../nativeApi", () => ({
  ensureNativeApi: () => ({
    orchestration: { getThreadHistoryPage: history },
    workflowPlatform: { inspectRun },
  }),
  readNativeApi: () => undefined,
}));
const threadId = ThreadId.make("thread"),
  projectId = ProjectId.make("p"),
  turnId = TurnId.make("turn"),
  id = MessageId.make("pin");
const message = {
  id,
  turnId,
  role: "assistant" as const,
  text: "evidence",
  reasoningText: "private",
  streaming: false,
  createdAt: "now",
};
const source = {
  projectId,
  threadId,
  environmentId: "local",
  workspaceRoot: "/work",
  profileId: null,
  thread: { id: threadId, messages: [message] } as Thread,
};
const workflow = {
  id: InvestigationWorkflowId.make("i"),
  projectId,
  title: "Bug",
  problemPrompt: "Why?",
  investigatorA: {},
  investigatorB: {},
  synthesis: {
    threadId,
    pinnedTurnId: turnId,
    pinnedAssistantMessageId: id,
    status: "completed",
    updatedAt: "now",
  },
} as unknown as InvestigationWorkflow;
beforeEach(() => {
  history.mockReset();
  inspectRun.mockReset();
  useStore.setState({ investigationWorkflows: [workflow], threads: [source.thread] });
});
it("copies the loaded pin without reasoning or a history request", async () => {
  const captured = await captureInvestigation(source, workflow);
  expect(captured.result).toBe("evidence");
  expect(history).not.toHaveBeenCalled();
});
it("rejects a loaded synthesis rewound while workflow details were pending", async () => {
  const pending = Promise.resolve(workflow).then((details) =>
    captureInvestigation(source, details),
  );
  useStore.setState({ threads: [{ ...source.thread, messages: [] }] });
  await expect(pending).rejects.toThrow(/unavailable/);
  expect(history).not.toHaveBeenCalled();
});
const reply = {
  threadId,
  completedReply: {
    status: "found",
    messageId: id,
    threadId,
    turnId,
    text: message.text,
    completedAt: "now",
    originalRequest: "Question",
  },
};
it("only offers workflow replies with settled text or more history to check", () => {
  const thread = source.thread;
  expect(hasWorkflowReply(thread)).toBe(true);
  for (const override of [
    { streaming: true },
    { unsuccessfulTurn: true },
    { turnId: null },
    { text: " " },
  ]) {
    expect(hasWorkflowReply({ ...thread, messages: [{ ...message, ...override }] })).toBe(false);
  }
  expect(hasWorkflowReply({ ...thread, messages: [] })).toBe(false);
  expect(
    hasWorkflowReply({
      ...thread,
      messages: [],
      history: { hasOlderMessages: true } as Thread["history"],
    }),
  ).toBe(true);
  expect(
    hasWorkflowReply({
      ...thread,
      latestTurn: { turnId, state: "running" } as Thread["latestTurn"],
    }),
  ).toBe(false);
  expect(history).not.toHaveBeenCalled();
});
it("uses the investigation problem and ignores the stage prompt and its omissions", async () => {
  history.mockResolvedValue({
    ...reply,
    completedReply: { ...reply.completedReply, requestHasAttachments: true, requestOmitted: true },
  });
  inspectRun.mockResolvedValue({ workflowDetails: { runKind: "investigation", workflow } });
  const captured = await captureConversation(source, message, { type: "investigation", workflow });
  expect(captured.originalRequest).toBe(workflow.problemPrompt);
  expect(captured.requestOmitted).toEqual([]);
  expect(captured.omitted).toEqual([]);
  const { withRequest, resultOnly } = continuationSections(captured);
  expect(withRequest).toContain(workflow.problemPrompt);
  expect(resultOnly).not.toContain(workflow.problemPrompt);
  expect(withRequest).toContain("## Workflow response");
  expect(withRequest).toContain(message.text);
  expect(withRequest).not.toContain("Question");
});
it("uses the review brief only while the review owns the thread in the same project", async () => {
  const review = {
    id: "review",
    projectId,
    reviewerA: { threadId },
    reviewerB: { threadId: null },
    consolidation: { threadId: null },
    reviewPrompt: "Check concurrency",
  };
  const owner = { type: "codeReview", workflow: review } as const;
  useStore.setState({
    codeReviewWorkflows: [review as unknown as import("@t3tools/contracts").CodeReviewWorkflow],
  });
  history.mockResolvedValue(reply);
  const details = (run: unknown) => ({ workflowDetails: { runKind: owner.type, workflow: run } });
  inspectRun.mockResolvedValueOnce(details(review));
  expect((await captureConversation(source, undefined, owner)).originalRequest).toBe(
    review.reviewPrompt,
  );
  for (const change of [
    { projectId: "another-project" },
    { archivedAt: "now" },
    { deletedAt: "now" },
    { reviewerA: { threadId: "replacement" } },
  ]) {
    inspectRun.mockResolvedValueOnce(details({ ...review, ...change }));
    await expect(captureConversation(source, undefined, owner)).rejects.toThrow(/source workflow/);
  }
});
it.each([true, false])(
  "rechecks the owner after details load while history is pending (removed: %s)",
  async (removed) => {
    let finishHistory!: (value: typeof reply) => void;
    history.mockReturnValueOnce(
      new Promise<typeof reply>((resolve) => {
        finishHistory = resolve;
      }),
    );
    const inspection = Promise.resolve({ workflowDetails: { runKind: "investigation", workflow } });
    inspectRun.mockReturnValueOnce(inspection);
    const captured = captureConversation(source, message, { type: "investigation", workflow });
    await inspection;
    useStore.setState({
      investigationWorkflows: removed ? [] : [{ ...workflow, title: "Changed" }],
    });
    finishHistory(reply);
    await expect(captured).rejects.toThrow(/source workflow/);
  },
);
it("rejects changed selections, changed latest turns and old servers", async () => {
  history.mockResolvedValueOnce({});
  await expect(captureConversation(source)).rejects.toThrow(/server/);
  history.mockResolvedValue(reply);
  await expect(captureConversation(source, { ...message, text: "old" })).rejects.toThrow(/changed/);
  const pending = captureConversation(source);
  useStore.setState({
    threads: [{ ...source.thread, latestTurn: { turnId: TurnId.make("new") } } as Thread],
  });
  await expect(pending).rejects.toThrow(/changed/);
});
it("rejects a selected reply marked unsuccessful while a newer turn starts", async () => {
  history.mockResolvedValue(reply);
  const pending = captureConversation(source, message);
  useStore.setState({
    threads: [
      {
        ...source.thread,
        messages: [{ ...message, unsuccessfulTurn: true }],
        latestTurn: { turnId: TurnId.make("new"), state: "running" },
      } as Thread,
    ],
  });
  await expect(pending).rejects.toThrow(/changed/);
});
it("does not transfer across remote, scratch or archived sources", () => {
  const project = { id: projectId } as import("../types").Project;
  const thread = { ...source.thread, projectId };
  expect(canContinue(thread, project)).toBe(true);
  expect(canContinue(thread, { ...project, environmentId: "ssh" })).toBe(false);
  expect(canContinue(thread, { ...project, kind: "scratch" })).toBe(false);
  expect(canContinue({ ...thread, archivedAt: "now" }, project)).toBe(false);
});
it("captures once without expanding or refreshing the source", async () => {
  history.mockResolvedValue(reply);
  const captured = await captureConversation(source, message);
  useStore.setState({ threads: [] });
  expect(captured).toMatchObject({
    result: "evidence",
    selection: "message",
    originalRequest: "Question",
  });
  expect(history).toHaveBeenCalledTimes(1);
});
const unloaded = { ...source, thread: { ...source.thread, messages: [] } };
it("reads only around the exact anchor and rejects a changed pin", async () => {
  history.mockResolvedValue({
    threadId,
    messages: [message, { ...message, id: "later", text: "later" }],
  });
  expect((await captureInvestigation(unloaded, workflow)).result).toBe("evidence");
  expect(history).toHaveBeenCalledWith(
    expect.objectContaining({ threadId, anchorMessageId: id, messageLimit: 1 }),
  );
  const pending = captureInvestigation(unloaded, workflow);
  useStore.setState({ investigationWorkflows: [] });
  await expect(pending).rejects.toThrow();
});
it.each([
  { streaming: true },
  { id: "other" },
  { turnId: "different" },
  { role: "user" },
  { text: "  " },
])("rejects invalid pins %o", async (overrides) => {
  history.mockResolvedValue({ threadId, messages: [{ ...message, ...overrides }] });
  await expect(captureInvestigation(unloaded, workflow)).rejects.toThrow();
});
