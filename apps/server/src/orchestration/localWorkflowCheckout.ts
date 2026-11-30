import { Effect } from "effect";
import type { GitCoreShape } from "../git/Services/GitCore.ts";

type CheckoutReader = Pick<GitCoreShape, "inspectCheckoutIdentity">;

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
