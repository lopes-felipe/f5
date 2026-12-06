/** Command ID prefix for the link `pull_request_create` records on the thread that opened a PR. */
export const PULL_REQUEST_CREATED_COMMAND_PREFIX = "pr-created:";

/**
 * Whether a thread link records a PR the thread itself opened: through `pull_request_create`, or
 * a `gh pr create` it ran (linked by provider ingestion with a `thread-pr-link` command). Links
 * the user adds by hand are not.
 */
export function isThreadCreatedPullRequestLink(commandId: string | null): boolean {
  return (
    commandId !== null &&
    (commandId.startsWith(PULL_REQUEST_CREATED_COMMAND_PREFIX) ||
      /^provider:.+:thread-pr-link$/u.test(commandId))
  );
}
