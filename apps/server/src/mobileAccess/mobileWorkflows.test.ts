import type { CodeReviewWorkflow, OrchestrationReadModel } from "@t3tools/contracts";
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { listMobileWorkflows, retryMobileWorkflow } from "./mobileWorkflows.ts";

const updatedAt = "2026-12-01T10:00:00Z";
function fixture(reviewerStatus: "completed" | "running" = "completed", deleted = false) {
  const review = {
    id: "workflow",
    projectId: "project",
    title: "Test review",
    archivedAt: null,
    deletedAt: null,
    updatedAt,
    reviewerA: { label: "Reviewer A", status: "completed", threadId: "a" },
    reviewerB: { label: "Reviewer B", status: reviewerStatus, threadId: "b" },
    consolidation: { status: "error", threadId: "merge" },
  } as CodeReviewWorkflow;
  const model = {
    projects: [{ id: "project", deletedAt: deleted ? updatedAt : null }],
    threads: [],
    planningWorkflows: [],
    codeReviewWorkflows: [review],
    investigationWorkflows: [],
  } as unknown as OrchestrationReadModel;
  return { review, model };
}

it("offers consolidation retries only after every reviewer completes and filters deleted projects", () => {
  expect(listMobileWorkflows(fixture().model).workflows[0]?.canRetry).toBe(true);
  expect(listMobileWorkflows(fixture("running").model).workflows[0]?.canRetry).toBe(false);
  expect(listMobileWorkflows(fixture("completed", true).model).workflows).toEqual([]);
});

it("rechecks authorization at service admission and leaves duplicate confirmation to the host", async () => {
  const { model, review } = fixture();
  const input = { kind: "review", workflowId: review.id, updatedAt } as const;
  let allowed = true;
  const retryWorkflow = vi.fn(
    (_input: unknown, guard?: (workflow: CodeReviewWorkflow) => Error | undefined) =>
      Effect.suspend(() => {
        const error = guard?.(review);
        return error
          ? Effect.fail(error)
          : Effect.succeed({ status: "confirmation_required" as const, threadIds: [] });
      }),
  );
  const services = {
    workflowService: { retryWorkflow: () => Effect.die("unexpected planning retry") },
    codeReviewWorkflowService: { retryWorkflow },
  };
  await expect(retryMobileWorkflow(input, model, () => allowed, services)).resolves.toEqual({
    status: "host-confirmation",
  });
  expect(retryWorkflow).toHaveBeenLastCalledWith(
    {
      workflowId: review.id,
      scope: "consolidation",
      allowPossibleDuplicate: false,
    },
    expect.any(Function),
  );
  retryWorkflow.mockImplementationOnce((_input, guard) =>
    Effect.suspend(() => {
      allowed = false;
      return Effect.fail(guard?.(review) ?? new Error("Missing guard"));
    }),
  );
  await expect(retryMobileWorkflow(input, model, () => allowed, services)).rejects.toMatchObject({
    code: "forbidden",
  });
});
