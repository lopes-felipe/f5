import { ProjectId } from "@t3tools/contracts";
import { it, expect } from "vitest";
import { useWorkflowCreateDialogStore } from "./workflowCreateDialogStore";
import type { WorkflowContinuation } from "./lib/workflowContinuation";
it("owns one draft and never restores removed context", () => {
  const state = useWorkflowCreateDialogStore.getState;
  const projectId = ProjectId.make("one"),
    other = ProjectId.make("two");
  state().openContinuation("document", { projectId } as WorkflowContinuation);
  const revision = state().revision;
  state().open(other);
  expect(state().projectId).toBe(projectId);
  state().setProject(other);
  state().setProject(projectId);
  expect(state().continuation).toBeNull();
  state().close();
  state().open(other);
  expect(state()).toMatchObject({ revision: revision + 1, continuation: null, destination: null });
  state().open(other);
  state().open(projectId);
  expect(state()).toMatchObject({ projectId: other, revision: revision + 1 });
  state().close();
});
