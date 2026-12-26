import { Effect, Stream } from "effect";
import type { PlanningWorkflow, OrchestrationReadModel } from "@t3tools/contracts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";
import type { GitCoreShape } from "../git/Services/GitCore.ts";

type CheckoutReader = Pick<GitCoreShape, "inspectCheckoutIdentity">;

export const implementationWorkspaceRoot = (
  workflow: PlanningWorkflow,
  snapshot: OrchestrationReadModel,
  engine: Pick<OrchestrationEngineShape, "readEvents">,
) =>
  Effect.gen(function* () {
    const project = snapshot.projects.find(
      (entry) => entry.id === workflow.projectId && entry.deletedAt === null,
    );
    if (!project)
      return yield* Effect.fail(new Error("The implementation project is unavailable."));
    const recorded = workflow.implementation?.localWorkspaceRoot;
    if (recorded !== undefined) {
      if (recorded !== project.workspaceRoot)
        return yield* Effect.fail(
          new Error(
            `The implementation folder changed. Restore ${recorded} before retrying this workflow step.`,
          ),
        );
      return recorded;
    }
    // Legacy records can use the current folder only if its history permits that inference.
    if (project.updatedAt >= workflow.createdAt) {
      const moved = yield* engine.readEvents(0, { eventTypes: ["project.meta-updated"] }).pipe(
        Stream.filter(
          (event) =>
            event.type === "project.meta-updated" &&
            event.payload.projectId === project.id &&
            event.payload.workspaceRoot !== undefined &&
            event.occurredAt >= workflow.createdAt,
        ),
        Stream.runHead,
        Effect.mapError(
          () => new Error("Could not verify the original implementation folder. Retry the step."),
        ),
      );
      if (moved._tag === "Some")
        return yield* Effect.fail(
          new Error(
            "The original implementation folder was not recorded and the project folder changed. Start a new workflow in the intended folder.",
          ),
        );
    }
    return project.workspaceRoot;
  });

/** null denotes a folder outside Git. Detached HEAD is a successful inspection. */
export const inspectLocalWorkflowCheckout = (git: CheckoutReader, cwd: string) =>
  git
    .inspectCheckoutIdentity(cwd)
    .pipe(
      Effect.catch((error) =>
        error.operation === "GitCore.inspectCheckoutIdentity" &&
        /^fatal: not a git repository \(or any (?:of the )?parent/i.test(error.detail.trimStart())
          ? Effect.succeed(null)
          : Effect.fail(
              new Error(
                `Could not read the local Git checkout. Retry after resolving the Git error. ${error.detail}`,
              ),
            ),
      ),
    );

export const verifyLocalWorkflowCheckout = (
  git: CheckoutReader,
  cwd: string,
  branch: string | null,
) =>
  Effect.gen(function* () {
    const checkout = yield* inspectLocalWorkflowCheckout(git, cwd);
    if (branch === null && checkout !== null)
      return yield* Effect.fail(
        new Error(
          "No attached implementation branch was recorded. Apply the saved feedback manually or start a new workflow on the intended branch.",
        ),
      );
    if (branch !== null && checkout?.branch !== branch)
      return yield* Effect.fail(
        new Error(
          `The implementation checkout changed. Restore branch ${branch} before retrying this workflow step.`,
        ),
      );
  });
