import { threadWorkspaceCwd } from "@t3tools/shared/threadWorkspace";
import { literalGitPathspec } from "@t3tools/shared/git";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  OrchestrationReadModel,
  ReviewPreviewDiffErrorCode,
  ReviewPreviewDiffFailure,
  ReviewPreviewDiffInput,
  ReviewPreviewDiffResult,
  ReviewPreviewDiffSuccess,
} from "@t3tools/contracts";
import { Data, Effect } from "effect";

import { runProcess, type ProcessRunResult } from "../processRunner.ts";
import { REVIEW_PATCH_LIMIT_BYTES, truncatePatchAtFileBoundary } from "./patchTruncation.ts";
import { branchNameFromHeadRef } from "./headBranch.ts";

const STDERR_LIMIT_BYTES = 32 * 1024;
const UNTRACKED_LIMIT_PATHS = 512;
const UNTRACKED_LIMIT_BYTES = 256 * 1024;
const COMMAND_TIMEOUT_MS = 30_000;

export interface ReviewDiffExecutionOptions {
  readonly commandTimeoutMs?: number;
  readonly processRunner?: typeof runProcess;
}

class ReviewDiffExecutionError extends Data.TaggedError("ReviewDiffExecutionError")<{
  readonly cause: unknown;
}> {}

const failure = (
  code: ReviewPreviewDiffErrorCode,
  message: string,
  retryable = false,
): ReviewPreviewDiffFailure => ({ kind: "error", code, message, retryable });

interface WorkingTreePatch {
  readonly kind: "patch";
  readonly patch: string;
  readonly truncated: boolean;
  readonly reason: string | null;
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  options?: { env?: NodeJS.ProcessEnv; stdoutLimit?: number },
  execution: ReviewDiffExecutionOptions = {},
): Effect.Effect<ProcessRunResult, Error> {
  return Effect.callback<ProcessRunResult, Error>((resume, signal) => {
    void (execution.processRunner ?? runProcess)("git", args, {
      cwd,
      timeoutMs: execution.commandTimeoutMs ?? COMMAND_TIMEOUT_MS,
      allowNonZeroExit: true,
      outputMode: "truncate",
      maxStdoutBytes: options?.stdoutLimit ?? REVIEW_PATCH_LIMIT_BYTES * 2,
      maxStderrBytes: STDERR_LIMIT_BYTES,
      signal,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        ...options?.env,
        GIT_OPTIONAL_LOCKS: "0",
      },
    }).then(
      (result) => resume(Effect.succeed(result)),
      (error: unknown) =>
        resume(Effect.fail(error instanceof Error ? error : new Error(String(error)))),
    );
  });
}

function commandFailure(result: ProcessRunResult): ReviewPreviewDiffFailure | null {
  if (result.aborted) return failure("cancelled", "Diff generation was cancelled.", true);
  if (result.timedOut) return failure("timeout", "Git diff generation timed out.", true);
  if (result.code !== 0) {
    return failure("git_failed", result.stderr.trim() || "Git diff generation failed.", true);
  }
  return null;
}

async function canonicalRegisteredPath(value: string): Promise<string> {
  const resolved = path.resolve(value);
  const registeredPathStat = await lstat(resolved);
  if (registeredPathStat.isSymbolicLink()) {
    throw new Error("Registered workspaces must not be symbolic links.");
  }
  return realpath(resolved);
}

function resolveThreadCwd(
  readModel: OrchestrationReadModel,
  input: ReviewPreviewDiffInput,
): Effect.Effect<string, ReviewPreviewDiffResult> {
  const thread = readModel.threads.find((candidate) => candidate.id === input.threadId);
  if (!thread) return Effect.fail(failure("thread_not_found", "Thread not found."));
  const project = readModel.projects.find((candidate) => candidate.id === thread.projectId);
  if (!project) return Effect.fail(failure("project_not_found", "Thread project not found."));

  const registeredPath = threadWorkspaceCwd(thread, project);
  if (!registeredPath)
    return Effect.fail(failure("workspace_invalid", "Thread workspace could not be resolved."));
  return Effect.tryPromise({
    try: () => canonicalRegisteredPath(registeredPath),
    catch: () => failure("workspace_invalid", "Thread workspace could not be resolved."),
  });
}

function resolveCommit(cwd: string, ref: string, execution: ReviewDiffExecutionOptions) {
  return runGit(
    cwd,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    undefined,
    execution,
  ).pipe(Effect.map((result) => (result.code === 0 ? result.stdout.trim() : null)));
}

// Qualify a base branch name to the exact ref it names, so a local branch or tag cannot shadow
// it. A remote-tracking ref such as `upstream/main` wins, then `remote`'s copy, then the local
// branch. Returns null when none exists.
function qualifyBaseRef(
  cwd: string,
  name: string,
  execution: ReviewDiffExecutionOptions,
  remote?: string,
) {
  return Effect.gen(function* () {
    if (name.startsWith("refs/")) return null;
    const candidates = [
      ...(name.includes("/") ? [`refs/remotes/${name}`] : []),
      ...(remote ? [`refs/remotes/${remote}/${name}`] : []),
      `refs/heads/${name}`,
    ];
    for (const candidate of candidates) {
      if ((yield* resolveCommit(cwd, candidate, execution)) !== null) return candidate;
    }
    return null;
  });
}

// The branch's configured base (`gh-merge-base`), compared by its exact ref.
function resolveConfiguredBaseRef(
  cwd: string,
  currentBranch: string,
  execution: ReviewDiffExecutionOptions,
) {
  return Effect.gen(function* () {
    const configured = yield* runGit(
      cwd,
      ["config", "--get", "--", `branch.${currentBranch}.gh-merge-base`],
      undefined,
      execution,
    );
    const baseRef = configured.code === 0 ? configured.stdout.trim() : "";
    if (!baseRef || baseRef === currentBranch) return null;
    return yield* qualifyBaseRef(cwd, baseRef, execution, "origin");
  });
}

// The default branch may track a different remote than origin, such as a fork's
// `upstream/main`. A lagging origin would otherwise add commits that are already upstream.
function resolveTrackedRemoteBaseRef(cwd: string, execution: ReviewDiffExecutionOptions) {
  return runGit(
    cwd,
    ["rev-parse", "--symbolic-full-name", "@{upstream}"],
    undefined,
    execution,
  ).pipe(
    Effect.map((result) => {
      const ref = result.stdout.trim();
      return result.code === 0 && ref.startsWith("refs/remotes/") ? ref : null;
    }),
  );
}

function resolveDefaultBaseRef(
  cwd: string,
  currentBranchName: string | null,
  execution: ReviewDiffExecutionOptions,
) {
  return Effect.gen(function* () {
    if (currentBranchName) {
      const configuredBase = yield* resolveConfiguredBaseRef(cwd, currentBranchName, execution);
      if (configuredBase !== null) return configuredBase;
    }

    let defaultBase: string | null = null;
    const remoteHead = yield* runGit(
      cwd,
      ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
      undefined,
      execution,
    );
    if (remoteHead.code === 0 && remoteHead.stdout.trim()) defaultBase = remoteHead.stdout.trim();
    for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
      if (defaultBase !== null) break;
      if ((yield* resolveCommit(cwd, candidate, execution)) !== null) defaultBase = candidate;
    }
    if (defaultBase !== null) {
      const onDefaultBranch =
        currentBranchName !== null &&
        [
          currentBranchName,
          `origin/${currentBranchName}`,
          `refs/remotes/origin/${currentBranchName}`,
        ].includes(defaultBase);
      return (
        (onDefaultBranch ? yield* resolveTrackedRemoteBaseRef(cwd, execution) : null) ?? defaultBase
      );
    }

    const upstream = yield* runGit(
      cwd,
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
      undefined,
      execution,
    );
    const upstreamName = upstream.code === 0 ? upstream.stdout.trim() : "";
    if (
      upstreamName &&
      currentBranchName &&
      upstreamName !== currentBranchName &&
      !upstreamName.endsWith(`/${currentBranchName}`)
    ) {
      return upstreamName;
    }
    return null;
  });
}

function existingWorkingTreePaths(cwd: string, paths: ReadonlyArray<string>) {
  return Effect.forEach(
    [...new Set(paths)],
    (candidate) =>
      Effect.promise(() =>
        lstat(path.join(cwd, candidate)).then(
          () => candidate,
          () => null,
        ),
      ),
    { concurrency: 32 },
  ).pipe(
    Effect.map((paths) => paths.filter((candidate): candidate is string => candidate !== null)),
  );
}

function makeWorkingTreePatch(
  workingDirectory: string,
  ignoreWhitespace: boolean,
  execution: ReviewDiffExecutionOptions,
): Effect.Effect<WorkingTreePatch | ReviewPreviewDiffFailure, Error> {
  return Effect.acquireUseRelease(
    Effect.tryPromise({
      try: async () => {
        await mkdir(tmpdir(), { recursive: true });
        return mkdtemp(path.join(tmpdir(), "f5-review-index-"));
      },
      catch: (cause) => new ReviewDiffExecutionError({ cause }),
    }),
    (directory) =>
      Effect.gen(function* () {
        // diff metadata is root-relative; use the same base for ls-files, lstat and index edits.
        const root = yield* runGit(
          workingDirectory,
          ["rev-parse", "--show-toplevel"],
          undefined,
          execution,
        );
        const rootFailure = commandFailure(root);
        if (rootFailure) return rootFailure;
        const cwd = root.stdout.replace(/\r?\n$/, "");
        const indexPath = path.join(directory, `index-${randomUUID()}`);
        const env = { GIT_INDEX_FILE: indexPath };
        const readTree = yield* runGit(cwd, ["read-tree", "HEAD"], { env }, execution);
        const readTreeFailure = commandFailure(readTree);
        if (readTreeFailure) return readTreeFailure;

        const untracked = yield* runGit(
          cwd,
          ["ls-files", "--others", "--exclude-standard", "-z"],
          {
            stdoutLimit: UNTRACKED_LIMIT_BYTES,
          },
          execution,
        ).pipe(
          Effect.orElseSucceed(
            (): ProcessRunResult => ({
              stdout: "",
              stderr: "Untracked discovery failed.",
              code: 1,
              signal: null,
              timedOut: false,
              aborted: false,
            }),
          ),
        );
        const untrackedFailure = commandFailure(untracked);
        if (untracked.aborted) return untrackedFailure!;
        const stagedAdditions = yield* runGit(
          cwd,
          [
            "diff",
            "--cached",
            "--no-renames",
            "--name-only",
            "--diff-filter=A",
            "-z",
            "HEAD",
            "--",
          ],
          { stdoutLimit: UNTRACKED_LIMIT_BYTES },
          execution,
        );
        const stagedAdditionsFailure = commandFailure(stagedAdditions);
        if (stagedAdditionsFailure) return stagedAdditionsFailure;
        // Disable rename detection: a staged addition can otherwise hide its deleted source.
        const stagedDeletions = yield* runGit(
          cwd,
          [
            "diff",
            "--cached",
            "--no-renames",
            "--name-only",
            "--diff-filter=D",
            "-z",
            "HEAD",
            "--",
          ],
          { stdoutLimit: UNTRACKED_LIMIT_BYTES },
          execution,
        );
        const stagedDeletionsFailure = commandFailure(stagedDeletions);
        if (stagedDeletionsFailure) return stagedDeletionsFailure;
        const stagedDeletionsOutput = stagedDeletions.stdoutTruncated
          ? stagedDeletions.stdout.slice(0, stagedDeletions.stdout.lastIndexOf("\0") + 1)
          : stagedDeletions.stdout;
        const stagedDeletionsTruncated = stagedDeletions.stdoutTruncated === true;
        const deletedPaths = stagedDeletionsOutput.split("\0").filter(Boolean);
        const deletedPathSet = new Set(deletedPaths);
        // Start from HEAD, but preserve index deletions even if their files remain on disk.
        // Missing files already appear deleted in the final diff without editing this index.
        const existingDeletedPaths = yield* existingWorkingTreePaths(cwd, deletedPaths);
        for (let offset = 0; offset < existingDeletedPaths.length; offset += 64) {
          const remove = yield* runGit(
            cwd,
            [
              "update-index",
              "--force-remove",
              "--",
              ...existingDeletedPaths.slice(offset, offset + 64),
            ],
            { env },
            execution,
          );
          const removeFailure = commandFailure(remove);
          if (removeFailure) return removeFailure;
        }
        const untrackedUnavailable = untrackedFailure !== null;
        const untrackedOutput = untrackedUnavailable
          ? ""
          : untracked.stdoutTruncated
            ? untracked.stdout.slice(0, untracked.stdout.lastIndexOf("\0") + 1)
            : untracked.stdout;
        const stagedAdditionsOutput = stagedAdditions.stdoutTruncated
          ? stagedAdditions.stdout.slice(0, stagedAdditions.stdout.lastIndexOf("\0") + 1)
          : stagedAdditions.stdout;
        const allPaths = untrackedOutput
          .split("\0")
          .filter((candidate) => candidate.length > 0 && !deletedPathSet.has(candidate));
        const untrackedTruncated =
          untrackedUnavailable ||
          untracked.stdoutTruncated === true ||
          allPaths.length > UNTRACKED_LIMIT_PATHS;
        const stagedAdditionPaths = stagedAdditionsOutput.split("\0").filter(Boolean);
        const stagedAdditionsTruncated = stagedAdditions.stdoutTruncated === true;
        const candidatePaths = [
          ...allPaths.slice(0, UNTRACKED_LIMIT_PATHS),
          ...stagedAdditionPaths,
        ];
        const paths = yield* existingWorkingTreePaths(cwd, candidatePaths);
        for (let offset = 0; offset < paths.length; offset += 64) {
          const add = yield* runGit(
            cwd,
            [
              "-c",
              "core.sparseCheckout=false",
              "add",
              "-N",
              "--",
              ...paths.slice(offset, offset + 64).map(literalGitPathspec),
            ],
            {
              env,
            },
            execution,
          );
          const addFailure = commandFailure(add);
          if (addFailure) return addFailure;
        }

        const diff = yield* runGit(
          cwd,
          [
            "-c",
            "diff.suppressBlankEmpty=false",
            "diff",
            "--binary",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--full-index",
            "--minimal",
            "--find-renames",
            ...(ignoreWhitespace ? ["--ignore-all-space"] : []),
            "HEAD",
            "--",
          ],
          { env },
          execution,
        );
        const diffFailure = commandFailure(diff);
        if (diffFailure) return diffFailure;
        const bounded = truncatePatchAtFileBoundary(diff.stdout, diff.stdoutTruncated === true);
        return {
          kind: "patch" as const,
          patch: bounded.patch,
          truncated:
            bounded.truncated ||
            untrackedTruncated ||
            stagedAdditionsTruncated ||
            stagedDeletionsTruncated,
          reason:
            (untrackedUnavailable
              ? "Untracked files were omitted because discovery failed or exceeded its output limit."
              : null) ??
            (untrackedTruncated
              ? `Only the first ${UNTRACKED_LIMIT_PATHS} untracked paths were included.`
              : null) ??
            (stagedAdditionsTruncated ? "The staged additions list was truncated." : null) ??
            (stagedDeletionsTruncated ? "The staged deletions list was truncated." : null) ??
            bounded.reason,
        };
      }),
    (directory) =>
      Effect.promise(() => rm(directory, { recursive: true, force: true })).pipe(Effect.ignore),
  );
}

export function getReviewPreviewDiff(
  input: {
    readonly request: ReviewPreviewDiffInput;
    readonly readModel: OrchestrationReadModel;
    readonly repositoryCwd?: string;
  },
  execution: ReviewDiffExecutionOptions = {},
): Effect.Effect<ReviewPreviewDiffResult> {
  return Effect.gen(function* () {
    const cwdResult = yield* Effect.result(resolveThreadCwd(input.readModel, input.request));
    if (cwdResult._tag === "Failure") return cwdResult.failure;
    const cwd = input.repositoryCwd ?? cwdResult.success;

    const repositoryProbe = yield* runGit(
      cwd,
      ["rev-parse", "--is-inside-work-tree"],
      undefined,
      execution,
    );
    if (repositoryProbe.code !== 0 || repositoryProbe.stdout.trim() !== "true") {
      return failure("not_a_repository", "Thread workspace is not a Git repository.");
    }
    const headCommit = yield* resolveCommit(cwd, "HEAD", execution);
    if (!headCommit) return failure("unborn_head", "The repository has no HEAD commit.");

    if (input.request.scope === "working-tree") {
      const working = yield* makeWorkingTreePatch(
        cwd,
        input.request.ignoreWhitespace === true,
        execution,
      ).pipe(Effect.catch(() => Effect.succeed(failure("git_failed", "Git diff failed.", true))));
      if (working.kind === "error") return working;
      const success: ReviewPreviewDiffSuccess = {
        kind: "success",
        source: { kind: "working-tree" },
        baseRef: null,
        baseCommit: headCommit,
        headCommit,
        patch: working.patch,
        diffHash: createHash("sha256").update(working.patch).digest("hex"),
        truncated: working.truncated,
        truncationReason: working.reason,
      };
      return success;
    }

    const branch = yield* runGit(cwd, ["symbolic-ref", "--quiet", "HEAD"], undefined, execution);
    if (!input.request.baseRef && branch.code !== 0) {
      return failure("detached_head", "Choose a base ref while HEAD is detached.");
    }
    const baseRef =
      input.request.baseRef ??
      (yield* resolveDefaultBaseRef(
        cwd,
        branch.code === 0 ? branchNameFromHeadRef(branch.stdout) : null,
        execution,
      ));
    if (!baseRef) return failure("missing_base", "No branch-range base ref could be resolved.");
    // An explicitly chosen branch is compared by its exact ref; other revisions resolve as given.
    const comparisonRef = input.request.baseRef
      ? ((yield* qualifyBaseRef(cwd, input.request.baseRef, execution)) ?? input.request.baseRef)
      : baseRef;
    const baseCommit = yield* resolveCommit(cwd, comparisonRef, execution);
    if (!baseCommit)
      return failure("invalid_ref", `Base ref does not resolve to a commit: ${baseRef}`);

    const diff = yield* runGit(
      cwd,
      [
        "-c",
        "diff.suppressBlankEmpty=false",
        "diff",
        "--binary",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--full-index",
        "--minimal",
        ...(input.request.ignoreWhitespace ? ["--ignore-all-space"] : []),
        `${baseCommit}...${headCommit}`,
        "--",
      ],
      undefined,
      execution,
    );
    const diffFailure = commandFailure(diff);
    if (diffFailure) return diffFailure;
    const bounded = truncatePatchAtFileBoundary(diff.stdout, diff.stdoutTruncated === true);
    const success: ReviewPreviewDiffSuccess = {
      kind: "success",
      source: { kind: "branch-range" },
      baseRef,
      baseCommit,
      headCommit,
      patch: bounded.patch,
      diffHash: createHash("sha256").update(bounded.patch).digest("hex"),
      truncated: bounded.truncated,
      truncationReason: bounded.reason,
    };
    return success;
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        failure("git_failed", error instanceof Error ? error.message : String(error), true),
      ),
    ),
  );
}
