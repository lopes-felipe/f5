import "../../index.css";
import { it, expect, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import {
  MessageId,
  ThreadId,
  ProjectId,
  TurnId,
  InvestigationWorkflowId,
  type InvestigationWorkflow,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { useStore } from "../../store";
import type { Thread, Project } from "../../types";
import { useWorkflowCreateDialogStore } from "../../workflowCreateDialogStore";
import { InvestigationWorkflowView } from "./InvestigationWorkflowView";
import { useContinueWithWorkflow } from "../../lib/continueWithWorkflow";
import { captureContinuation, continuationDestinations } from "../../lib/workflowContinuation";
import { WORKFLOW_TYPE_DIALOG_LABEL } from "../../lib/workflowType";
import { promptLinkScheme } from "../promptLinks/copyPromptLink";
import { useComposerDraftStore } from "../../composerDraftStore";
import { toastManager } from "../ui/toast";

const draftId = ThreadId.make("new-draft");
vi.mock("../../hooks/useCreateProjectBackedDraftThread", () => ({
  useCreateProjectBackedDraftThread: () => async (projectId: ProjectId) => {
    useComposerDraftStore.getState().setProjectDraftThreadId(projectId, draftId);
    return { projectId, threadId: draftId };
  },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
}));
vi.mock("../../lib/orchestrationReactQuery", () => ({ useThreadDetail: vi.fn() }));
vi.mock("./WorkflowRunInspector", () => ({ WorkflowRunInspector: () => null }));
vi.mock("./WorkflowPageLayout", () => ({
  WorkflowPageLayout: ({ children }: { children: ReactNode }) => (
    <main className="space-y-4 p-6">{children}</main>
  ),
}));
vi.mock("../ChatMarkdown", () => ({ default: ({ text }: { text: string }) => <p>{text}</p> }));
vi.mock("../../hooks/useWorkflowDetails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useWorkflowDetails")>()),
  WorkflowDetailsStatus: () => null,
  useWorkflowDetails: () => ({ workflow: useStore.getState().investigationWorkflows[0] }),
}));

it.each(["navigate", "backend", "newer dialog"])(
  "discards a pending capture after %s",
  async (reason) => {
    const threadId = ThreadId.make("source");
    const projectId = ProjectId.make("project");
    const backendGeneration = useStore.getState().backendGeneration;
    useStore.setState({
      projects: [{ id: projectId, cwd: "/work" } as Project],
      threads: [{ id: threadId, projectId, messages: [] } as unknown as Thread],
    });
    let pending!: Promise<void>;
    let finish!: () => void;
    function Host({ active }: { active: boolean }) {
      const start = useContinueWithWorkflow(active ? threadId : null);
      return (
        <button
          onClick={() => {
            pending = start("planning", async ({ thread: _, ...scope }) => {
              await new Promise<void>((resolve) => {
                finish = resolve;
              });
              return captureContinuation({
                ...scope,
                kind: "conversation",
                selection: "latest",
                title: "Source",
                turnId: TurnId.make("t"),
                messageId: MessageId.make("m"),
                result: "Answer",
                originalRequest: null,
                completedAt: "2026-12-27T16:32:00Z",
              });
            });
          }}
        >
          Copy
        </button>
      );
    }
    const screen = await render(<Host active />);
    const store = useWorkflowCreateDialogStore.getState;
    try {
      await page.getByRole("button", { name: "Copy" }).click();
      if (reason === "navigate") await screen.rerender(<Host active={false} />);
      if (reason === "backend")
        useStore.setState({ backendGeneration: (backendGeneration ?? 0) + 1 });
      if (reason === "newer dialog") {
        store().open(projectId);
        store().close();
      }
      finish();
      await pending;
      expect(store().projectId).toBeNull();
    } finally {
      useStore.setState({ backendGeneration });
      store().close();
      await screen.unmount();
    }
  },
);

it.each([...continuationDestinations, "thread", "occupied draft"] as const)(
  "offers the pinned synthesis to %s",
  async (destination) => {
    const threadId = ThreadId.make("thread"),
      id = MessageId.make("answer"),
      projectId = ProjectId.make("p"),
      turnId = TurnId.make("t");
    const text =
      "The old subscription delivered an outdated project list after reconnect. The new session had already loaded the correct projects.";
    const workflow = {
      id: InvestigationWorkflowId.make("i"),
      projectId,
      title: "Project reload failures",
      problemPrompt: "Why does the workspace disappear after reconnecting?",
      investigatorA: {},
      investigatorB: {},
      synthesis: {
        threadId,
        status: "completed",
        pinnedAssistantMessageId: id,
        pinnedTurnId: turnId,
        updatedAt: "2026-12-27T13:00:00Z",
      },
    } as unknown as InvestigationWorkflow;
    useStore.setState({
      investigationWorkflows: [workflow],
      projects: [{ id: projectId, cwd: "/work" } as Project],
      threads: [
        {
          id: threadId,
          projectId,
          detailsLoaded: true,
          messages: [{ id, turnId, text, streaming: false, role: "assistant" }],
        } as Thread,
      ],
    });
    await page.viewport(820, 480);
    const screen = await render(<InvestigationWorkflowView workflowId={workflow.id} />);
    try {
      await page.getByRole("button", { name: "Continue with…" }).click();
      await expect.element(page.getByRole("menuitem", { name: "Feature" })).toBeVisible();

      const items = page
        .getByRole("menuitem")
        .elements()
        .map((element) => element.textContent?.trim());
      expect(items).toEqual(["New thread", "Feature", "Investigation", "Code Review", "Document"]);
      if (destination === "occupied draft") {
        const toast = vi.spyOn(toastManager, "add");
        try {
          useComposerDraftStore.getState().setPrompt(draftId, "Unsent instructions");
          await page.getByRole("menuitem", { name: "New thread" }).click();
          await vi.waitFor(() =>
            expect(toast).toHaveBeenCalledWith(
              expect.objectContaining({
                description: expect.stringContaining("already has a draft"),
              }),
            ),
          );
          expect(useComposerDraftStore.getState().draftsByThreadId[draftId]?.prompt).toBe(
            "Unsent instructions",
          );
        } finally {
          toast.mockRestore();
        }
        return;
      }
      if (destination === "thread") {
        await page.getByRole("menuitem", { name: "New thread" }).click();
        await vi.waitFor(() => {
          const draft = useComposerDraftStore.getState().draftsByThreadId[draftId];
          expect(draft?.prompt).toBe(`[Source thread](${promptLinkScheme}://thread/${threadId}) `);
        });
        expect(useWorkflowCreateDialogStore.getState().projectId).toBeNull();
        return;
      }
      await page.getByRole("menuitem", { name: WORKFLOW_TYPE_DIALOG_LABEL[destination] }).click();
      await vi.waitFor(() =>
        expect(useWorkflowCreateDialogStore.getState()).toMatchObject({
          destination,
          continuation: { result: text, originalRequest: workflow.problemPrompt },
        }),
      );
    } finally {
      useComposerDraftStore.getState().clearProjectDraftThreadById(projectId, draftId);
      useWorkflowCreateDialogStore.getState().close();
      await screen.unmount();
    }
  },
);
