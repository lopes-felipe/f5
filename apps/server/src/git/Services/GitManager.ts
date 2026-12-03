/**
 * GitManager - Effect service contract for stacked Git workflows.
 *
 * Orchestrates status inspection and commit/push/PR flows by composing
 * lower-level Git and external tool services.
 *
 * @module GitManager
 */
import {
  GitActionProgressEvent,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  GitStatusInput,
  GitStatusResult,
} from "@t3tools/contracts";
import { ServiceMap } from "effect";
import type { Effect, Stream } from "effect";
import type { GitManagerServiceError } from "../Errors.ts";

export interface GitActionProgressReporter {
  readonly publish: (event: GitActionProgressEvent) => Effect.Effect<void, never>;
}

export interface GitRunStackedActionOptions {
  readonly actionId?: string;
  readonly progressReporter?: GitActionProgressReporter;
}

/**
 * GitManagerShape - Service API for high-level Git workflow actions.
 */
export interface GitManagerShape {
  /** Fresh PR lookup for a saved branch, independent of the checked-out HEAD and status cache. */
  readonly branchPullRequest: (input: {
    readonly cwd: string;
    readonly branch: string;
  }) => Effect.Effect<
    import("../../sourceControl/SourceControlProvider.ts").SourceControlPullRequestSummary | null,
    GitManagerServiceError
  >;
  /**
   * URLs of pull requests that a status read saw change state (merged, closed or reopened),
   * so settlement can react before its next sweep. Best effort; drops under backpressure.
   */
  readonly pullRequestStateChanges?: Stream.Stream<string>;
  /**
   * The repository's forge identity, from its remotes and Git config only. Unlike `status` it
   * never fetches, refreshes the index or updates refs, so read-only callers can use it.
   */
  readonly sourceControlIdentity: (
    cwd: string,
  ) => Effect.Effect<GitStatusResult["sourceControl"], GitManagerServiceError>;

  /**
   * Read current repository Git status plus open PR metadata when available.
   */
  readonly status: (
    input: GitStatusInput,
    onInterim?: (status: GitStatusResult) => Effect.Effect<void>,
  ) => Effect.Effect<GitStatusResult, GitManagerServiceError>;
  readonly invalidateStatus: (cwd?: string | null) => Effect.Effect<void>;
  /**
   * Called with the same argument after every `invalidateStatus`, so caches of
   * derived Git state can drop it too. Returns an unsubscribe function.
   * Optional so narrow test fakes need not implement it.
   */
  readonly onStatusInvalidated?: (listener: (cwd: string | null) => void) => () => void;

  /**
   * Resolve a pull request by URL/number against the current repository.
   */
  readonly resolvePullRequest: (
    input: GitPullRequestRefInput,
  ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;

  /**
   * Prepare a new thread workspace from a pull request in local or worktree mode.
   */
  readonly preparePullRequestThread: (
    input: GitPreparePullRequestThreadInput,
  ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;

  /**
   * Run a stacked Git action (`commit`, `commit_push`, `commit_push_pr`).
   * When `featureBranch` is set, creates and checks out a feature branch first.
   */
  readonly runStackedAction: (
    input: GitRunStackedActionInput,
    options?: GitRunStackedActionOptions,
  ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
}

/**
 * GitManager - Service tag for stacked Git workflow orchestration.
 */
export class GitManager extends ServiceMap.Service<GitManager, GitManagerShape>()(
  "t3/git/Services/GitManager",
) {}
