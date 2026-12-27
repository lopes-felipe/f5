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
vi.mock("../../hooks/useWorkflowDetails", () => ({
  WorkflowDetailsStatus: () => null,
  useWorkflowDetails: () => ({ workflow: useStore.getState().investigationWorkflows[0] }),
}));

it.each(["planning", "document"] as const)(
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

      await page
        .getByRole("menuitem", { name: destination === "planning" ? "Feature" : "Document" })
        .click();
      await vi.waitFor(() =>
        expect(useWorkflowCreateDialogStore.getState()).toMatchObject({
          destination,
          continuation: { result: text, originalRequest: workflow.problemPrompt },
        }),
      );
    } finally {
      useWorkflowCreateDialogStore.getState().close();
      await screen.unmount();
    }
  },
);
