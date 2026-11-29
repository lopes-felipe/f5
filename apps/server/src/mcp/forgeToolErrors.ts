import { Schema } from "effect";
import { SourceControlProviderError } from "../sourceControl/SourceControlProvider.ts";
import { ThreadToolError } from "./threadMcpTools.ts";

const isSourceControlProviderError = Schema.is(SourceControlProviderError);

/**
 * A fixed, agent-facing message for a forge failure, or null when there is nothing more useful
 * to say than the generic fallback. Built only from the error's kind, operation and retry time:
 * `detail`, `cause` and `code` can carry request data and never reach the agent.
 */
export function forgeThreadToolError(error: unknown): ThreadToolError | null {
  if (!isSourceControlProviderError(error)) return null;
  const message = (() => {
    if (error.operation === "schedule" || error.kind === "rate_limited") {
      const seconds = error.rateLimit?.retryAfterSeconds ?? error.retryAfterSeconds;
      const retry =
        seconds !== undefined && Number.isFinite(seconds) && seconds > 0
          ? `Retry in about ${Math.ceil(seconds)} seconds.`
          : "Retry shortly.";
      return `GitHub is rate limiting or recovering from errors, so F5 paused requests. ${retry}`;
    }
    switch (error.kind) {
      case "network":
      case "timeout":
        return "The forge could not be reached or returned a server error. Retry shortly.";
      case "unauthenticated":
        return "The forge account for this repository needs to be reconnected in F5 settings.";
      case "forbidden":
        return "No connected forge account can access this pull request or repository.";
      case "not_found":
        return "The pull request or repository was not found with the connected account.";
      case "provider_missing":
      case "unsupported":
        return "This forge is not supported for this action in F5.";
      default:
        return null;
    }
  })();
  return message === null ? null : new ThreadToolError({ message });
}
