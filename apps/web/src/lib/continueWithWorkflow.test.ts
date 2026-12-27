import { it, expect, vi, beforeEach } from "vitest";
import {
  MessageId,
  ThreadId,
  TurnId,
  ProjectId,
  InvestigationWorkflowId,
  type InvestigationWorkflow,
} from "@t3tools/contracts";
import { captureInvestigation } from "./continueWithWorkflow";
import { useStore } from "../store";
import type { Thread } from "../types";
const history = vi.hoisted(() => vi.fn());
vi.mock("../nativeApi", () => ({
  ensureNativeApi: () => ({ orchestration: { getThreadHistoryPage: history } }),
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
  useStore.setState({ investigationWorkflows: [workflow], threads: [source.thread] });
});
it("copies the loaded pin without reasoning or a history request", async () => {
  const captured = await captureInvestigation(source, workflow);
  expect(captured.result).toBe("evidence");
  expect(history).not.toHaveBeenCalled();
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
