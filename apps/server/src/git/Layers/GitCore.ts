import { gitConfigArgs, topLiteralGitPathspec } from "@t3tools/shared/git";
import { stripRemoteUrlCredentials } from "@t3tools/shared/sourceControl";
import { ServerSettingsService } from "../../serverSettings.ts";
import { Option } from "effect";
import {
  canonicalManagedWorktreesDirectories,
  managedWorktreesDirectories,
  makeWorktreesSettingsReader,
  allocationWorktreesDirectory,
  isFilesystemRoot,
} from "../../worktreesDirectory.ts";
import { resolveLegacyPlaceholderBranch } from "../placeholderBranch.ts";
import { makeRefSnapshotCache } from "../refSnapshotCache.ts";
import { gitMutatesRefSnapshot } from "../refMutation.ts";
import { makeMoveSnapshotOperations } from "../moveSnapshot.ts";
import { checkoutFingerprint } from "../checkoutFingerprint.ts";
import {
  blockingIgnoredEntriesOnDisk,
  scopeIgnoredFilesRemovalPolicy,
  type IgnoredFilesRemovalPolicy,
} from "../worktreeIgnoredFiles.ts";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { parseCleanupSafetyStatus } from "../cleanupSafety.ts";
import { basename, dirname, relative } from "node:path";
import {
  SUBMODULES_INITIALIZING,
  SUBMODULES_UNFINISHED,
  WorktreePreparations,
  type WorktreePreparationReceipt,
  type WorktreeGroupPlan,
} from "../../persistence/Services/WorktreePreparations.ts";
import {
  lstat as inspectPath,
  readFile,
  readlink,
  writeFile,
  rm,
  rmdir,
  stat,
  utimes,
} from "node:fs/promises";
import { parseWorktreeListPorcelain, stripPathTerminator } from "../worktreeList.ts";
import { branchNameFromHeadRef } from "../headBranch.ts";
import {
  inspectNestedWorktreeDestination,
  cleanPlainWorktreeLayout,
  externalRepositoryPath,
  runApprovedWorktreeLayout,
  linkPlainWorktreeFiles,
  nestedWorktreeOwner,
  resolveNestedWorktreeBase,
} from "../../project/worktreeRepositoryPaths.ts";
import { isRefLockFailure, networkFailureDetail } from "../networkFailureDetail.ts";
import {
  gitDeletesWorktreeFiles,
  removeLeftoverLinks,
  removeWorktreeWithoutFollowingLinks,
} from "../worktreeRemoval.ts";
import {
  withWorktreeLifecycleLock,
  withoutLifecycleLocks,
  withRepositoryLifecycleLock,
  repositoryIdentityHash,
  pathContains,
  RepositoryBusyError,
} from "../../project/Layers/WorktreeLifecycleCoordinator.ts";
import {
  parseRemoteFetchUrls,
  NONINTERACTIVE_GIT_ENV as BACKGROUND_GIT_FETCH_ENV,
} from "../remoteInspection.ts";
import { isAbsolute as isAbsolutePath, join as joinPath, resolve as resolvePath } from "node:path";

import {
  Cache,
  Clock,
  Data,
  Deferred,
  Fiber,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Ref,
  Schedule,
  Schema,
  Semaphore,
} from "effect";

import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../../observability/Metrics.ts";
import { GitCommandError, isGitConfigLockedError, isMissingGitExecutable } from "../Errors.ts";
import { checkoutConflictFiles } from "../checkoutConflict.ts";
import { GitService } from "../Services/GitService.ts";
import {
  GitCore,
  type GitCoreShape,
  type GitWorktreeProgress,
  type GitPreparedCommitContext,
} from "../Services/GitCore.ts";
import { copiedIndexTimestampSeconds } from "../copiedIndex.ts";
import { makeProgressLineSplitter, parseCheckoutProgressLine } from "../progressLines.ts";
import {
  isPullRequestTrackingAlias,
  parseRemoteNamesInGitOrder,
  parseRemoteRefWithRemoteNames,
} from "../remoteRefs.ts";
import { ServerConfig } from "../../config.ts";
import {
  canonicalWorktreePath,
  dropLeftoverWorktreeRegistration,
  isLeftoverWorktreeFolder,
  worktreePathSlug,
  worktreePathExceedsWindowsLimit,
} from "../worktreePaths.ts";

const inspectionSemaphore = Semaphore.makeUnsafe(4);
const fullInspectionSemaphore = Semaphore.makeUnsafe(4);

const STATUS_UPSTREAM_REFRESH_INTERVAL = Duration.seconds(15);
const STATUS_UPSTREAM_REFRESH_TIMEOUT = Duration.seconds(5);
const STATUS_UPSTREAM_REFRESH_FAILURE_RETRY_INTERVAL = Duration.seconds(5);
const STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY = 2_048;
const STATUS_UPSTREAM_REFRESH_GENERATION_CAPACITY = STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY;
const STATUS_STATIC_METADATA_CACHE_TTL = Duration.seconds(15);
const STATUS_STATIC_METADATA_FAILURE_CACHE_TTL = Duration.seconds(5);
const ADVERTISED_DEFAULT_BRANCH_CACHE_TTL = Duration.minutes(10);
const ADVERTISED_DEFAULT_BRANCH_TIMEOUT_MS = 20_000;
/** A checkout that prints nothing (progress, hook output) for this long is treated as stalled. */
const CHECKOUT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_BASE_BRANCH_CANDIDATES = ["main", "master"] as const;
// Changed-path listings grow with the change set, so they get more than the 1 MB default.
const CHANGE_METADATA_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// Commit generation reads only the start of the staged patch.
const COMMIT_CONTEXT_PATCH_MAX_BYTES = 1024 * 1024;

class StatusUpstreamRefreshCacheKey extends Data.Class<{
  cwd: string;
  commonDir: string;
  upstreamRef: string;
  remoteName: string;
  upstreamBranch: string;
}> {}

class StatusStaticMetadataCacheKey extends Data.Class<{
  cwd: string;
  repositoryFingerprint: string;
}> {}

interface StatusStaticMetadata {
  readonly commonDir: string;
  readonly remoteNames: ReadonlyArray<string>;
  readonly primaryRemoteName: string | null;
  readonly defaultBranchName: string | null;
}

interface ExecuteGitOptions {
  timeoutMs?: number | null | undefined;
  allowNonZeroExit?: boolean | undefined;
  fallbackErrorMessage?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  onStderrChunk?: ((chunk: Uint8Array) => void) | undefined;
  onStdoutChunk?: ((chunk: Uint8Array) => void) | undefined;
  maxOutputBytes?: number | undefined;
}

// Streams output past the cap while keeping a bounded tail for failure details.
const discardOutputChunk = () => {};

function sameStringSet(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  const expected = new Set(right);
  return new Set(left).size === expected.size && left.every((value) => expected.has(value));
}

function parseBranchAb(value: string): { ahead: number; behind: number } {
  const match = value.match(/^\+(\d+)\s+-(\d+)$/);
  if (!match) return { ahead: 0, behind: 0 };
  return {
    ahead: Number(match[1] ?? "0"),
    behind: Number(match[2] ?? "0"),
  };
}

function parseNumstatEntries(
  stdout: string,
): Array<{ path: string; insertions: number; deletions: number }> {
  const entries: Array<{ path: string; insertions: number; deletions: number }> = [];
  const records = stdout.split("\0");
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.length === 0) continue;
    const firstTab = record.indexOf("\t");
    const secondTab = firstTab === -1 ? -1 : record.indexOf("\t", firstTab + 1);
    if (firstTab === -1 || secondTab === -1) continue;
    const addedRaw = record.slice(0, firstTab);
    const deletedRaw = record.slice(firstTab + 1, secondTab);
    let rawPath = record.slice(secondTab + 1);
    if (rawPath.length === 0) {
      const oldPath = records[index + 1];
      const newPath = records[index + 2];
      if (oldPath === undefined || newPath === undefined) continue;
      rawPath = newPath;
      index += 2;
    }
    if (rawPath.length === 0) continue;
    const added = Number.parseInt(addedRaw ?? "0", 10);
    const deleted = Number.parseInt(deletedRaw ?? "0", 10);
    entries.push({
      path: rawPath,
      insertions: Number.isFinite(added) ? added : 0,
      deletions: Number.isFinite(deleted) ? deleted : 0,
    });
  }
  return entries;
}

function fieldAfterSpaces(record: string, count: number): string | null {
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    offset = record.indexOf(" ", offset);
    if (offset === -1) return null;
    offset += 1;
  }
  const value = record.slice(offset);
  return value.length > 0 ? value : null;
}

function parsePorcelainPath(record: string): string | null {
  if (record.startsWith("? ") || record.startsWith("! ")) {
    const simple = record.slice(2);
    return simple.length > 0 ? simple : null;
  }
  if (record.startsWith("1 ")) return fieldAfterSpaces(record, 8);
  if (record.startsWith("2 ")) return fieldAfterSpaces(record, 9);
  if (record.startsWith("u ")) return fieldAfterSpaces(record, 10);
  return null;
}

function sanitizeRemoteName(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : "fork";
}

function normalizeRemoteUrl(value: string): string {
  return value
    .trim()
    .replace(/\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

function parseTrackingBranchByUpstreamRef(stdout: string, upstreamRef: string): string | null {
  for (const line of stdout.split("\n")) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      continue;
    }
    const [branchNameRaw, upstreamBranchRaw = ""] = trimmedLine.split("\t");
    const branchName = branchNameRaw?.trim() ?? "";
    const upstreamBranch = upstreamBranchRaw.trim();
    if (branchName.length === 0 || upstreamBranch.length === 0) {
      continue;
    }
    if (upstreamBranch === upstreamRef) {
      return branchName;
    }
  }

  return null;
}

function deriveLocalBranchNameFromRemoteRef(branchName: string): string | null {
  const separatorIndex = branchName.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === branchName.length - 1) {
    return null;
  }
  const localBranch = branchName.slice(separatorIndex + 1).trim();
  return localBranch.length > 0 ? localBranch : null;
}

function commandLabel(args: readonly string[]): string {
  return `git ${args.join(" ")}`;
}

function parseDefaultBranchFromRemoteHeadRef(value: string, remoteName: string): string | null {
  const trimmed = value.trim();
  const prefix = `refs/remotes/${remoteName}/`;
  if (!trimmed.startsWith(prefix)) {
    return null;
  }
  const branch = trimmed.slice(prefix.length).trim();
  return branch.length > 0 ? branch : null;
}

function createGitCommandError(
  operation: string,
  cwd: string,
  args: readonly string[],
  detail: string,
  cause?: unknown,
): GitCommandError {
  return new GitCommandError({
    operation,
    command: commandLabel(args),
    cwd,
    detail,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function isUnsafeRefArgument(name: string): boolean {
  return !name || name.startsWith("-") || name.includes("\0");
}

function missingCwdErrorDetail(cwd: string): string {
  return `Working directory does not exist: ${cwd}`;
}

const makeGitCore = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const upstreamRefreshJobs = new Map<string, Set<Fiber.Fiber<void>>>();
  const launchUpstreamRefresh = (cwd: string, work: Effect.Effect<void, GitCommandError>) =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      let job: Fiber.Fiber<void>;
      job = yield* Deferred.await(ready).pipe(
        Effect.andThen(work),
        Effect.ignoreCause({ log: true }),
        withoutLifecycleLocks,
        Effect.ensuring(
          Effect.sync(() => {
            const jobs = upstreamRefreshJobs.get(cwd);
            jobs?.delete(job);
            if (jobs?.size === 0) upstreamRefreshJobs.delete(cwd);
          }),
        ),
        Effect.forkIn(serviceScope),
      );
      const jobs = upstreamRefreshJobs.get(cwd) ?? new Set<Fiber.Fiber<void>>();
      jobs.add(job);
      upstreamRefreshJobs.set(cwd, jobs);
      yield* Deferred.succeed(ready, undefined);
    });

  const statusRefreshListeners = new Set<(cwd: string) => void>();
  yield* Effect.addFinalizer(() => Effect.sync(() => statusRefreshListeners.clear()));
  const git = yield* GitService;
  const preparations = yield* WorktreePreparations;
  const { worktreesDir, baseDir } = yield* ServerConfig;
  const readWorktreesSettings = yield* makeWorktreesSettingsReader;
  const settingsService = yield* Effect.serviceOption(ServerSettingsService);
  const managedWorktreesRoots = readWorktreesSettings.pipe(
    Effect.flatMap((settings) => canonicalManagedWorktreesDirectories(settings, worktreesDir)),
  );
  const fileSystem = yield* FileSystem.FileSystem;
  const branchRefsCache = makeRefSnapshotCache<
    {
      refs: { code: number; stdout: string; stderr: string };
      worktrees: Effect.Success<ReturnType<GitCoreShape["listWorktrees"]>>;
    },
    GitCommandError
  >(
    () =>
      createGitCommandError(
        "GitCore.listBranches",
        "",
        [],
        "Too many Git ref scans are already pending.",
      ),
    () => performance.now(),
    (value) => value.refs.code === 0,
  );
  const refRepositoryByCwd = new Map<string, string>();

  // Fail-fast guard: if the working directory no longer exists on disk, short-circuit
  // with a clear error instead of paying a child-process spawn + ENOENT per call.
  // This is important for polled endpoints (`git.status`, `git.listBranches`) that
  // target stale worktree paths left over from externally-deleted directories.
  const ensureCwdExists = (operation: string, cwd: string): Effect.Effect<void, GitCommandError> =>
    fileSystem.exists(cwd).pipe(
      Effect.catch(() => Effect.succeed(false)),
      Effect.flatMap((exists) =>
        exists
          ? Effect.void
          : Effect.fail(createGitCommandError(operation, cwd, [], missingCwdErrorDetail(cwd))),
      ),
    );

  const executeGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<{ code: number; stdout: string; stderr: string }, GitCommandError> =>
    git
      .execute({
        operation,
        cwd,
        args,
        ...(options.env ? { env: options.env } : {}),
        ...(options.onStderrChunk ? { onStderrChunk: options.onStderrChunk } : {}),
        ...(options.onStdoutChunk ? { onStdoutChunk: options.onStdoutChunk } : {}),
        allowNonZeroExit: true,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      })
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            // Mutations through F5 invalidate snapshots shared by every linked checkout.
            if (gitMutatesRefSnapshot(args))
              branchRefsCache.invalidate(refRepositoryByCwd.get(cwd));
          }),
        ),
        Effect.flatMap((result) => {
          if (options.allowNonZeroExit || result.code === 0) {
            return Effect.succeed(result);
          }
          if (args[0] === "remote") {
            // Keep the config-lock retry without reporting potentially credentialed Git output.
            const detail = isGitConfigLockedError({ detail: result.stderr })
              ? "could not lock config file (repository config): File exists"
              : "Git could not inspect or update the repository remotes.";
            return Effect.fail(
              createGitCommandError(operation, cwd, args.map(stripRemoteUrlCredentials), detail),
            );
          }
          if (["fetch", "push", "pull", "ls-remote"].includes(args[0] ?? "")) {
            return Effect.fail(
              createGitCommandError(
                operation,
                cwd,
                args.map((argument) =>
                  argument.includes("://") || argument.includes("@") ? "<remote>" : argument,
                ),
                `${options.fallbackErrorMessage ?? `Git ${args[0]} failed`}: ${networkFailureDetail(result.stderr)} (exit ${result.code})`,
              ),
            );
          }
          const stderr = result.stderr.trim();
          if (stderr.length > 0) {
            return Effect.fail(createGitCommandError(operation, cwd, args, stderr));
          }
          if (options.fallbackErrorMessage) {
            return Effect.fail(
              createGitCommandError(operation, cwd, args, options.fallbackErrorMessage),
            );
          }
          return Effect.fail(
            createGitCommandError(
              operation,
              cwd,
              args,
              `${commandLabel(args)} failed: code=${result.code ?? "null"}`,
            ),
          );
        }),
        withMetrics({
          counter: gitCommandsTotal,
          timer: gitCommandDuration,
          attributes: {
            operation,
          },
        }),
        Effect.withSpan(operation, {
          kind: "client",
          attributes: {
            "git.operation": operation,
            "git.cwd": cwd,
            "git.args_count": args.length,
          },
        }),
      );

  const runGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit = false,
  ): Effect.Effect<void, GitCommandError> =>
    executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(Effect.asVoid);

  const runGitStdout = (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit = false,
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(
      Effect.map((result) => result.stdout),
    );

  // Every worktree shares `.git/config`, and Git fails rather than waits for its lock, so F5's
  // own writes to it take turns per repository.
  const resolveCommonDir: GitCoreShape["resolveCommonDir"] = (cwd) =>
    runGitStdout("GitCore.resolveCommonDir", cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]).pipe(Effect.map((stdout) => stripPathTerminator(stdout)));

  // Writes that cannot be repeated, such as a rename, still take a turn but never retry.
  const sharedConfigLocks = new Map<string, Semaphore.Semaphore>();
  const sharedConfigTurn = (cwd: string) =>
    resolveCommonDir(cwd).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((commonDir) => {
        if (commonDir === "") return <A, E>(effect: Effect.Effect<A, E>) => effect;
        let lock = sharedConfigLocks.get(commonDir);
        if (lock === undefined) {
          lock = Semaphore.makeUnsafe(1);
          sharedConfigLocks.set(commonDir, lock);
        }
        return lock.withPermits(1);
      }),
    );
  const withSharedConfigLock = <A>(cwd: string, effect: Effect.Effect<A, GitCommandError>) =>
    sharedConfigTurn(cwd).pipe(Effect.flatMap((takeTurn) => takeTurn(effect)));

  // Git run outside F5, such as an agent's, can hold the lock too. Only writes that are safe to
  // repeat go through this. The lock is recognized by its message, so Git must not translate it.
  // The repository is resolved once: each retry only takes a turn and runs the write again, so a
  // held lock costs one Git process per attempt, not two.
  const writeSharedConfig = (operation: string, cwd: string, args: readonly string[]) =>
    sharedConfigTurn(cwd).pipe(
      Effect.flatMap((takeTurn) =>
        takeTurn(
          executeGit(operation, cwd, args, { env: { LC_ALL: "C" } }).pipe(Effect.asVoid),
        ).pipe(
          Effect.retry({
            while: isGitConfigLockedError,
            times: 10,
            schedule: Schedule.spaced("50 millis"),
          }),
        ),
      ),
    );

  const writeConfigValue = (operation: string, cwd: string, key: string, value: string) =>
    writeSharedConfig(operation, cwd, ["config", "--", key, value]);

  // The upstream `git branch <branch> <startPoint>` would record under branch.autoSetupMerge,
  // or null when it would record none.
  const resolveAutoSetupUpstream = (
    operation: string,
    input: { readonly cwd: string; readonly branch: string; readonly startPoint: string },
  ) =>
    Effect.gen(function* () {
      const mode = (yield* runGitStdout(
        operation,
        input.cwd,
        ["config", "--get", "--", "branch.autoSetupMerge"],
        true,
      ))
        .trim()
        .toLowerCase();
      if (["false", "no", "off", "0"].includes(mode)) return null;
      const symbolicRef = (revision: string) =>
        executeGit(
          operation,
          input.cwd,
          [
            "rev-parse",
            "--verify",
            "--quiet",
            "--symbolic-full-name",
            "--end-of-options",
            revision,
          ],
          { allowNonZeroExit: true },
        ).pipe(Effect.map((result) => (result.code === 0 ? result.stdout.trim() : "")));
      if (mode === "inherit") {
        const inherited = yield* symbolicRef(`${input.startPoint}@{upstream}`);
        return inherited.startsWith("refs/") ? inherited : null;
      }
      const startRef = yield* symbolicRef(input.startPoint);
      if (startRef.startsWith("refs/remotes/"))
        return mode === "simple" && !startRef.endsWith(`/${input.branch}`) ? null : startRef;
      return mode === "always" && startRef.startsWith("refs/heads/") ? startRef : null;
    });

  // With tracking, `git branch` fails outright, after the ref exists, when the config is
  // locked. The branch is created without it, and the upstream Git would have chosen is
  // recorded afterwards by a write that retries.
  const createBranchAt = (
    operation: string,
    input: { readonly cwd: string; readonly branch: string; readonly startPoint: string },
  ) =>
    Effect.gen(function* () {
      yield* runGit(operation, input.cwd, [
        "branch",
        "--no-track",
        "--",
        input.branch,
        input.startPoint,
      ]);
      yield* Effect.gen(function* () {
        const upstream = yield* resolveAutoSetupUpstream(`${operation}.resolveUpstream`, input);
        if (upstream === null) return;
        yield* writeSharedConfig(`${operation}.track`, input.cwd, [
          "branch",
          `--set-upstream-to=${upstream}`,
          "--",
          input.branch,
        ]);
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Created the branch without tracking its start point", {
            error: error.message,
          }),
        ),
      );
    });

  const branchExists = (cwd: string, branch: string): Effect.Effect<boolean, GitCommandError> =>
    executeGit(
      "GitCore.branchExists",
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      },
    ).pipe(
      Effect.flatMap((result) =>
        result.code === 0 || result.code === 1
          ? Effect.succeed(result.code === 0)
          : Effect.fail(createGitCommandError("GitCore.branchExists", cwd, [], result.stderr)),
      ),
    );

  const resolveAvailableBranchName = (
    cwd: string,
    desiredBranch: string,
  ): Effect.Effect<string, GitCommandError> =>
    Effect.gen(function* () {
      const identity = yield* canonicalPath(yield* resolveCommonDir(cwd));
      const reserved = (name: string) =>
        preparations
          .branchReserved(identity, name)
          .pipe(
            Effect.mapError((error) =>
              createGitCommandError("GitCore.resolveAvailableBranchName", cwd, [], error.message),
            ),
          );
      const isDesiredTaken =
        (yield* branchExists(cwd, desiredBranch)) || (yield* reserved(desiredBranch));
      if (!isDesiredTaken) {
        return desiredBranch;
      }

      for (let suffix = 1; suffix <= 100; suffix += 1) {
        const candidate = `${desiredBranch}-${suffix}`;
        const isCandidateTaken =
          (yield* branchExists(cwd, candidate)) || (yield* reserved(candidate));
        if (!isCandidateTaken) {
          return candidate;
        }
      }

      return yield* createGitCommandError(
        "GitCore.renameBranch",
        cwd,
        ["branch", "-m", "--", desiredBranch],
        `Could not find an available branch name for '${desiredBranch}'.`,
      );
    });

  const statusStaticMetadataCache = yield* Cache.makeWith({
    capacity: STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
    lookup: ({
      cwd,
    }: StatusStaticMetadataCacheKey): Effect.Effect<StatusStaticMetadata, GitCommandError> =>
      Effect.gen(function* () {
        const [commonDirStdout, remoteNamesStdout] = yield* Effect.all(
          [
            // Git resolves relative paths from the physical cwd, which a symlink can hide.
            runGitStdout("GitCore.statusStaticMetadata.commonDir", cwd, [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ]),
            runGitStdout("GitCore.statusStaticMetadata.remoteNames", cwd, ["remote"]),
          ],
          { concurrency: "unbounded" },
        );
        const commonDirValue = stripPathTerminator(commonDirStdout);
        const commonDir =
          commonDirValue.length === 0
            ? cwd
            : isAbsolutePath(commonDirValue)
              ? commonDirValue
              : resolvePath(cwd, commonDirValue);
        const remoteNames = parseRemoteNamesInGitOrder(remoteNamesStdout);
        const primaryRemoteName = remoteNames.includes("origin")
          ? "origin"
          : (remoteNames[0] ?? null);
        const defaultBranchName = primaryRemoteName
          ? yield* executeGit(
              "GitCore.statusStaticMetadata.defaultBranch",
              cwd,
              ["symbolic-ref", `refs/remotes/${primaryRemoteName}/HEAD`],
              { allowNonZeroExit: true },
            ).pipe(
              Effect.map((result) =>
                result.code === 0
                  ? parseDefaultBranchFromRemoteHeadRef(result.stdout, primaryRemoteName)
                  : null,
              ),
            )
          : null;
        return { commonDir, remoteNames, primaryRemoteName, defaultBranchName };
      }),
    timeToLive: (exit) =>
      Exit.isSuccess(exit)
        ? STATUS_STATIC_METADATA_CACHE_TTL
        : STATUS_STATIC_METADATA_FAILURE_CACHE_TTL,
  });

  const statFingerprint = (path: string): Effect.Effect<string> =>
    fileSystem.stat(path).pipe(
      Effect.map(
        (info) =>
          `${String(info.dev)}:${info.ino === undefined ? "" : String(info.ino)}:${String(info.size)}:${info.mtime?.getTime() ?? ""}`,
      ),
      Effect.catch(() => Effect.succeed("missing")),
    );

  const readOptionalFile = (path: string): Effect.Effect<string | null> =>
    fileSystem.readFileString(path).pipe(
      Effect.map((contents) => contents),
      Effect.catch(() => Effect.succeed(null)),
    );

  const repositoryMetadataFingerprint = (cwd: string): Effect.Effect<string> =>
    Effect.gen(function* () {
      const dotGitPath = resolvePath(cwd, ".git");
      const dotGitContents = yield* readOptionalFile(dotGitPath);
      const gitDirValue = dotGitContents?.startsWith("gitdir: ")
        ? stripPathTerminator(dotGitContents).slice(8)
        : undefined;
      const gitDir = gitDirValue
        ? isAbsolutePath(gitDirValue)
          ? gitDirValue
          : resolvePath(cwd, gitDirValue)
        : dotGitPath;
      const commonDirValue = (yield* readOptionalFile(resolvePath(gitDir, "commondir")))?.replace(
        /\n$/,
        "",
      );
      const commonDir = commonDirValue
        ? isAbsolutePath(commonDirValue)
          ? commonDirValue
          : resolvePath(gitDir, commonDirValue)
        : gitDir;
      const [dotGitFingerprint, gitDirFingerprint, configFingerprint] = yield* Effect.all(
        [
          statFingerprint(dotGitPath),
          statFingerprint(gitDir),
          statFingerprint(resolvePath(commonDir, "config")),
        ],
        { concurrency: "unbounded" },
      );
      return `${dotGitFingerprint}|${gitDirFingerprint}|${configFingerprint}`;
    });

  const readStatusStaticMetadata = (
    cwd: string,
  ): Effect.Effect<StatusStaticMetadata, GitCommandError> =>
    repositoryMetadataFingerprint(cwd).pipe(
      Effect.flatMap((repositoryFingerprint) =>
        Cache.get(
          statusStaticMetadataCache,
          new StatusStaticMetadataCacheKey({ cwd, repositoryFingerprint }),
        ),
      ),
    );

  const readFullUpstreamRef = (cwd: string) =>
    runGitStdout(
      "GitCore.resolveCurrentUpstream",
      cwd,
      ["rev-parse", "--symbolic-full-name", "@{upstream}"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));

  const resolveCurrentUpstream = (
    cwd: string,
  ): Effect.Effect<
    { upstreamRef: string; remoteName: string; upstreamBranch: string } | null,
    GitCommandError
  > =>
    Effect.gen(function* () {
      const fullRef = yield* readFullUpstreamRef(cwd);

      if (!fullRef.startsWith("refs/remotes/")) {
        return null;
      }

      const upstreamRef = fullRef.slice("refs/remotes/".length);
      const { remoteNames } = yield* readStatusStaticMetadata(cwd);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(upstreamRef, remoteNames);
      if (!parsedRemoteRef) {
        return null;
      }

      const { remoteName, branchName: upstreamBranch } = parsedRemoteRef;
      if (remoteName.length === 0 || upstreamBranch.length === 0) {
        return null;
      }

      return {
        upstreamRef,
        remoteName,
        upstreamBranch,
      };
    });

  const sweptStatusRepositories = new Set<string>();
  let legacyStatusFetch = false;
  const sweepStatusRefs = (cwd: string) =>
    Effect.gen(function* () {
      const commonDir = yield* canonicalPath(yield* resolveCommonDir(cwd));
      if (sweptStatusRepositories.has(commonDir)) return;
      sweptStatusRepositories.add(commonDir);
      if (sweptStatusRepositories.size > 256)
        sweptStatusRepositories.delete(sweptStatusRepositories.values().next().value!);
      const refs = yield* runGitStdout("GitCore.sweepStatusRefs", cwd, [
        "for-each-ref",
        "--count=256",
        "--format=%(refname)%09%(objectname)",
        "refs/f5/status/",
      ]);
      const cutoff = Date.now() - 30 * 60_000;
      for (const line of refs.trim().split("\n")) {
        const [ref, oid] = line.split("\t");
        if (!ref || !oid || !/^refs\/f5\/status\/(?:\d{13,}-)?[a-f0-9-]+$/.test(ref)) continue;
        const timestamp = /^refs\/f5\/status\/(\d{13,})-/.exec(ref)?.[1];
        // Earlier builds used bare UUIDs. Only filesystem age establishes their
        // age; a commit's timestamp says nothing about when its ref was created.
        const created = timestamp
          ? Number(timestamp)
          : yield* Effect.promise(async () => {
              try {
                return (await inspectPath(joinPath(commonDir, ref))).mtimeMs;
              } catch {
                try {
                  return (await inspectPath(joinPath(commonDir, "packed-refs"))).mtimeMs;
                } catch {
                  return Infinity;
                }
              }
            });
        if (created >= cutoff) continue;
        yield* withRepositoryLock(
          "GitCore.sweepStatusRefs",
          cwd,
          executeGit("GitCore.sweepStatusRefs", cwd, ["update-ref", "-d", ref, oid], {
            allowNonZeroExit: true,
          }),
          "background",
        );
      }
    });

  const fetchUpstreamRefInBackground = (
    cwd: string,
    upstream: { upstreamRef: string; remoteName: string; upstreamBranch: string },
    env: NodeJS.ProcessEnv,
  ): Effect.Effect<boolean, GitCommandError> =>
    Effect.gen(function* () {
      const operation = "GitCore.fetchUpstreamRefInBackground";
      yield* sweepStatusRefs(cwd).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("status refresh ref sweep failed", { cause: String(cause) }),
        ),
      );
      const destination = `refs/remotes/${upstream.upstreamRef}`;
      const before = yield* executeGit(operation, cwd, ["rev-parse", "--verify", destination], {
        allowNonZeroExit: true,
      });
      const previous = before.code === 0 ? before.stdout.trim() : "";
      const temporary = `refs/f5/status/${Date.now()}-${randomUUID()}`;
      // Download under an isolated ref: concurrent user pulls must own FETCH_HEAD
      // and their tracking refs. Only the short compare-and-set takes the shared lock.
      return yield* Effect.acquireUseRelease(
        Effect.succeed(temporary),
        (ref) =>
          Effect.gen(function* () {
            const fetch = (legacy: boolean) =>
              executeGit(
                operation,
                cwd,
                [
                  "fetch",
                  "--quiet",
                  "--no-tags",
                  ...(legacy ? [] : ["--no-write-fetch-head", "--no-auto-maintenance"]),
                  "--refmap=",
                  "--",
                  upstream.remoteName,
                  `+refs/heads/${upstream.upstreamBranch}:${ref}`,
                ],
                {
                  timeoutMs: Duration.toMillis(STATUS_UPSTREAM_REFRESH_TIMEOUT),
                  env,
                  allowNonZeroExit: true,
                },
              );
            // Older Git cannot isolate FETCH_HEAD. Serialize its compatibility
            // path with user fetch/pull operations, retaining the temporary ref/CAS.
            const compatibleFetch = () =>
              withRepositoryLock(operation, cwd, fetch(true), "background");
            let fetched = yield* legacyStatusFetch ? compatibleFetch() : fetch(false);
            if (
              fetched.code !== 0 &&
              /(?:unknown|unrecognized) option/i.test(fetched.stderr) &&
              !legacyStatusFetch
            ) {
              legacyStatusFetch = true;
              yield* Effect.logWarning(
                "Background Git refresh is using compatibility mode; fetch is serialized with repository writes.",
              );
              fetched = yield* compatibleFetch();
            }
            if (fetched.code !== 0) return false;
            const head = yield* runGitStdout(operation, cwd, ["rev-parse", "--verify", ref]);
            if (head.trim() === previous) return true;
            return yield* withRepositoryLock(
              operation,
              cwd,
              executeGit(operation, cwd, ["update-ref", destination, head.trim(), previous], {
                allowNonZeroExit: true,
              }),
              "background",
            ).pipe(Effect.map((result) => result.code === 0));
          }),
        (ref) =>
          executeGit(operation, cwd, ["update-ref", "-d", ref], { allowNonZeroExit: true }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to clean up status refresh ref", { cause: String(cause) }),
            ),
            Effect.asVoid,
          ),
      );
    });

  const statusUpstreamRefreshGenerationRef = yield* Ref.make(new Map<string, number>());
  const statusUpstreamRefreshGenerationKey = (key: StatusUpstreamRefreshCacheKey) =>
    `${key.cwd}\0${key.commonDir}`;
  const startStatusRefreshGeneration = (key: StatusUpstreamRefreshCacheKey) =>
    Ref.modify(statusUpstreamRefreshGenerationRef, (current) => {
      const generationKey = statusUpstreamRefreshGenerationKey(key);
      const nextGeneration = (current.get(generationKey) ?? 0) + 1;
      const next = new Map(current);
      next.delete(generationKey);
      next.set(generationKey, nextGeneration);
      while (next.size > STATUS_UPSTREAM_REFRESH_GENERATION_CAPACITY) {
        const oldestKey = next.keys().next().value;
        if (!oldestKey) break;
        next.delete(oldestKey);
      }
      return [nextGeneration, next] as const;
    });
  const isLatestStatusRefreshGeneration = (
    key: StatusUpstreamRefreshCacheKey,
    generation: number,
  ) =>
    Ref.get(statusUpstreamRefreshGenerationRef).pipe(
      Effect.map((current) => current.get(statusUpstreamRefreshGenerationKey(key)) === generation),
    );

  const statusUpstreamRefreshCache = yield* Cache.makeWith({
    capacity: STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
    lookup: (cacheKey: StatusUpstreamRefreshCacheKey) =>
      Effect.gen(function* () {
        const generation = yield* startStatusRefreshGeneration(cacheKey);
        const fetched = yield* fetchUpstreamRefInBackground(
          cacheKey.cwd,
          {
            upstreamRef: cacheKey.upstreamRef,
            remoteName: cacheKey.remoteName,
            upstreamBranch: cacheKey.upstreamBranch,
          },
          {
            ...process.env,
            ...BACKGROUND_GIT_FETCH_ENV,
          },
        );
        const latest = yield* isLatestStatusRefreshGeneration(cacheKey, generation);
        if (latest && fetched)
          yield* Effect.sync(() => {
            for (const listener of statusRefreshListeners) listener(cacheKey.cwd);
          });
        return latest && fetched;
      }),
    // Keep successful refreshes warm and briefly cool down refresh failures so repeated
    // status checks in the same action do not pay the full upstream timeout each time.
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value
        ? STATUS_UPSTREAM_REFRESH_INTERVAL
        : STATUS_UPSTREAM_REFRESH_FAILURE_RETRY_INTERVAL,
  });

  const refreshStatusUpstreamIfStale = (cwd: string): Effect.Effect<void, GitCommandError> =>
    Effect.gen(function* () {
      const upstream = yield* resolveCurrentUpstream(cwd);
      if (!upstream) return;
      const { commonDir } = yield* readStatusStaticMetadata(cwd);
      yield* Cache.get(
        statusUpstreamRefreshCache,
        new StatusUpstreamRefreshCacheKey({
          cwd,
          commonDir,
          upstreamRef: upstream.upstreamRef,
          remoteName: upstream.remoteName,
          upstreamBranch: upstream.upstreamBranch,
        }),
      );
    });

  const refreshCheckedOutBranchUpstream = (cwd: string): Effect.Effect<void, GitCommandError> =>
    Effect.gen(function* () {
      const upstream = yield* resolveCurrentUpstream(cwd);
      if (!upstream) return;
      yield* fetchUpstreamRefInBackground(cwd, upstream, {
        ...process.env,
        ...BACKGROUND_GIT_FETCH_ENV,
      });
    });

  const resolveDefaultBranchName = (
    cwd: string,
    remoteName: string,
  ): Effect.Effect<string | null, GitCommandError> =>
    readStatusStaticMetadata(cwd).pipe(
      Effect.flatMap((metadata) =>
        metadata.primaryRemoteName === remoteName
          ? Effect.succeed(metadata.defaultBranchName)
          : executeGit(
              "GitCore.resolveDefaultBranchName",
              cwd,
              ["symbolic-ref", `refs/remotes/${remoteName}/HEAD`],
              { allowNonZeroExit: true },
            ).pipe(
              Effect.map((result) =>
                result.code === 0
                  ? parseDefaultBranchFromRemoteHeadRef(result.stdout, remoteName)
                  : null,
              ),
            ),
      ),
    );

  // One remote round trip per repository per TTL, so a cleanup pass over many
  // worktrees asks once. An answer without a HEAD caches as null; a failed
  // query (offline, auth, timeout) is retried soon.
  const advertisedDefaultBranchCache = yield* Cache.makeWith({
    capacity: STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
    lookup: (cwd: string): Effect.Effect<string | null, GitCommandError> =>
      executeGit(
        "GitCore.readAdvertisedDefaultBranch",
        cwd,
        ["ls-remote", "--symref", "--", "origin", "HEAD"],
        { timeoutMs: ADVERTISED_DEFAULT_BRANCH_TIMEOUT_MS },
      ).pipe(
        Effect.map(
          (result) => /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null,
        ),
      ),
    timeToLive: (exit) =>
      Exit.isSuccess(exit)
        ? ADVERTISED_DEFAULT_BRANCH_CACHE_TTL
        : STATUS_STATIC_METADATA_FAILURE_CACHE_TTL,
  });

  const readAdvertisedDefaultBranch: GitCoreShape["readAdvertisedDefaultBranch"] = (cwd) =>
    resolveDefaultBranchName(cwd, "origin").pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((branch) =>
        branch !== null
          ? Effect.succeed(branch)
          : Cache.get(advertisedDefaultBranchCache, cwd).pipe(Effect.orElseSucceed(() => null)),
      ),
    );

  const remoteBranchExists = (
    cwd: string,
    remoteName: string,
    branch: string,
  ): Effect.Effect<boolean, GitCommandError> =>
    executeGit(
      "GitCore.remoteBranchExists",
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/remotes/${remoteName}/${branch}`],
      {
        allowNonZeroExit: true,
      },
    ).pipe(Effect.map((result) => result.code === 0));

  const listRemoteNames = (cwd: string): Effect.Effect<ReadonlyArray<string>, GitCommandError> =>
    readStatusStaticMetadata(cwd).pipe(Effect.map((metadata) => metadata.remoteNames));

  const hasRemote: GitCoreShape["hasRemote"] = (cwd) =>
    listRemoteNames(cwd).pipe(Effect.map((remotes) => remotes.length > 0));

  const resolvePrimaryRemoteName = (cwd: string): Effect.Effect<string, GitCommandError> =>
    Effect.gen(function* () {
      const { primaryRemoteName } = yield* readStatusStaticMetadata(cwd);
      if (primaryRemoteName) {
        return primaryRemoteName;
      }
      return yield* createGitCommandError(
        "GitCore.resolvePrimaryRemoteName",
        cwd,
        ["remote"],
        "No git remote is configured for this repository.",
      );
    });

  const resolvePushRemoteName = (
    cwd: string,
    branch: string,
    upstreamRemote?: string,
  ): Effect.Effect<string | null, GitCommandError> =>
    Effect.gen(function* () {
      const branchPushRemote = yield* runGitStdout(
        "GitCore.resolvePushRemoteName.branchPushRemote",
        cwd,
        ["config", "--get", "--", `branch.${branch}.pushRemote`],
        true,
      ).pipe(Effect.map((stdout) => stdout.trim()));
      if (branchPushRemote.length > 0) {
        return branchPushRemote;
      }

      const pushDefaultRemote = yield* runGitStdout(
        "GitCore.resolvePushRemoteName.remotePushDefault",
        cwd,
        ["config", "--get", "--", "remote.pushDefault"],
        true,
      ).pipe(Effect.map((stdout) => stdout.trim()));
      if (pushDefaultRemote.length > 0) {
        return pushDefaultRemote;
      }

      return (
        upstreamRemote ??
        (yield* resolvePrimaryRemoteName(cwd).pipe(Effect.catch(() => Effect.succeed(null))))
      );
    });

  const ensureRemote: GitCoreShape["ensureRemote"] = (input) =>
    Effect.gen(function* () {
      const preferredName = sanitizeRemoteName(input.preferredName);
      const url = stripRemoteUrlCredentials(input.url);
      const normalizedTargetUrl = normalizeRemoteUrl(url);
      const listRemoteFetchUrls = runGitStdout("GitCore.ensureRemote.listRemoteUrls", input.cwd, [
        "remote",
        "-v",
      ]).pipe(Effect.map((stdout) => parseRemoteFetchUrls(stdout, { includeCredentials: true })));
      const findMatchingRemote = (remoteFetchUrls: Map<string, string>) =>
        [...remoteFetchUrls].find(
          ([, remoteUrl]) =>
            stripRemoteUrlCredentials(remoteUrl) === remoteUrl &&
            normalizeRemoteUrl(remoteUrl) === normalizedTargetUrl,
        )?.[0];

      const remoteFetchUrls = yield* listRemoteFetchUrls;
      const existing = findMatchingRemote(remoteFetchUrls);
      if (existing !== undefined) return existing;

      let remoteName = preferredName;
      let suffix = 1;
      while (remoteFetchUrls.has(remoteName)) {
        remoteName = `${preferredName}-${suffix}`;
        suffix += 1;
      }

      return yield* writeSharedConfig("GitCore.ensureRemote.add", input.cwd, [
        "remote",
        "add",
        "--",
        remoteName,
        url,
      ]).pipe(
        Effect.as(remoteName),
        // A parallel launch for the same fork may have added it since the listing above.
        Effect.catch((error) =>
          listRemoteFetchUrls.pipe(
            Effect.flatMap((current) => {
              const added = findMatchingRemote(current);
              return added === undefined ? Effect.fail(error) : Effect.succeed(added);
            }),
          ),
        ),
      );
    });

  const resolveBaseBranchForNoUpstream = (
    cwd: string,
    branch: string,
  ): Effect.Effect<string | null, GitCommandError> =>
    Effect.gen(function* () {
      const configuredBaseBranch = yield* runGitStdout(
        "GitCore.resolveBaseBranchForNoUpstream.config",
        cwd,
        ["config", "--get", "--", `branch.${branch}.gh-merge-base`],
        true,
      ).pipe(Effect.map((stdout) => stdout.trim()));

      // Keep a configured remote base such as `upstream/main` and compare its exact ref,
      // even when a local branch or tag with that name shadows it.
      if (configuredBaseBranch.includes("/") && !configuredBaseBranch.startsWith("refs/")) {
        const remoteBase = yield* executeGit(
          "GitCore.resolveBaseBranchForNoUpstream.configuredRemote",
          cwd,
          ["show-ref", "--verify", "--quiet", `refs/remotes/${configuredBaseBranch}`],
          { allowNonZeroExit: true },
        );
        if (remoteBase.code === 0) return `refs/remotes/${configuredBaseBranch}`;
      }

      const primaryRemoteName = yield* resolvePrimaryRemoteName(cwd).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      const defaultBranch =
        primaryRemoteName === null ? null : yield* resolveDefaultBranchName(cwd, primaryRemoteName);
      const candidates = [
        configuredBaseBranch.length > 0 ? configuredBaseBranch : null,
        defaultBranch,
        ...DEFAULT_BASE_BRANCH_CANDIDATES,
      ];

      for (const candidate of candidates) {
        if (!candidate) {
          continue;
        }

        const remotePrefix =
          primaryRemoteName && primaryRemoteName !== "origin" ? `${primaryRemoteName}/` : null;
        const normalizedCandidate = candidate.startsWith("origin/")
          ? candidate.slice("origin/".length)
          : remotePrefix && candidate.startsWith(remotePrefix)
            ? candidate.slice(remotePrefix.length)
            : candidate;
        if (normalizedCandidate.length === 0 || normalizedCandidate === branch) {
          continue;
        }

        // Exact refs, so a tag that shares the base's name cannot stand in for it.
        if (yield* branchExists(cwd, normalizedCandidate)) {
          return `refs/heads/${normalizedCandidate}`;
        }

        if (
          primaryRemoteName &&
          (yield* remoteBranchExists(cwd, primaryRemoteName, normalizedCandidate))
        ) {
          return `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`;
        }
      }

      return null;
    });

  const computeAheadCountAgainstBase = (
    cwd: string,
    branch: string,
  ): Effect.Effect<number, GitCommandError> =>
    Effect.gen(function* () {
      const baseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch);
      if (!baseBranch) {
        return 0;
      }

      const result = yield* executeGit(
        "GitCore.computeAheadCountAgainstBase",
        cwd,
        // Ahead count intentionally uses two-dot semantics: count commits reachable from HEAD
        // that are not reachable from the base. Three-dot would include commits unique to both
        // sides and would no longer mean "ahead".
        ["rev-list", "--count", "--end-of-options", `${baseBranch}..HEAD`, "--"],
        { allowNonZeroExit: true },
      );
      if (result.code !== 0) {
        return 0;
      }

      const parsed = Number.parseInt(result.stdout.trim(), 10);
      return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
    });

  const statusDetails: GitCoreShape["statusDetails"] = (cwd, options) =>
    Effect.gen(function* () {
      // Short-circuit if the worktree directory has been deleted on disk. Without
      // this, `git.status` polling spams ENOENT errors every few seconds for stale
      // worktree paths still referenced by the projection DB.
      yield* ensureCwdExists("GitCore.statusDetails", cwd);

      const index = yield* executeGit(
        "GitCore.statusDetails.indexPath",
        cwd,
        ["rev-parse", "--path-format=absolute", "--git-path", "index"],
        { allowNonZeroExit: true },
      );
      if (index.code === 0 && index.stdout.trim()) {
        const locked = yield* fileSystem
          .exists(`${resolvePath(cwd, stripPathTerminator(index.stdout))}.lock`)
          .pipe(
            Effect.mapError((cause) =>
              createGitCommandError(
                "GitCore.statusDetails.indexPath",
                cwd,
                [],
                "Failed to check the Git index lock.",
                cause,
              ),
            ),
          );
        if (locked) {
          return yield* createGitCommandError(
            "GitCore.statusDetails.indexPath",
            cwd,
            [],
            "Git index is locked. Status will resume when the index lock is removed.",
          );
        }
      }

      if (options?.refreshUpstream !== false)
        yield* launchUpstreamRefresh(cwd, refreshStatusUpstreamIfStale(cwd));

      // Porcelain diff can refresh the real index even with optional locks
      // disabled. Plumbing preserves status totals without that side effect.
      const [
        statusStdout,
        unstagedNumstatStdout,
        stagedNumstatStdout,
        headNumstatResult,
        rootPath,
      ] = yield* Effect.all(
        [
          executeGit(
            "GitCore.statusDetails.status",
            cwd,
            ["status", "--porcelain=2", "--branch", "-z"],
            {
              env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
              maxOutputBytes: CHANGE_METADATA_MAX_OUTPUT_BYTES,
            },
          ).pipe(Effect.map((result) => result.stdout)),
          executeGit(
            "GitCore.statusDetails.unstagedNumstat",
            cwd,
            ["diff-files", "--no-ext-diff", "--no-textconv", "-M", "--numstat", "-z"],
            { maxOutputBytes: CHANGE_METADATA_MAX_OUTPUT_BYTES },
          ).pipe(Effect.map((result) => result.stdout)),
          executeGit(
            "GitCore.statusDetails.stagedNumstat",
            cwd,
            ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--numstat", "-z"],
            { maxOutputBytes: CHANGE_METADATA_MAX_OUTPUT_BYTES },
          ).pipe(Effect.map((result) => result.stdout)),
          executeGit(
            "GitCore.statusDetails.headNumstat",
            cwd,
            ["diff-index", "--no-ext-diff", "--no-textconv", "-M", "--numstat", "-z", "HEAD", "--"],
            { allowNonZeroExit: true, maxOutputBytes: CHANGE_METADATA_MAX_OUTPUT_BYTES },
          ),
          runGitStdout("GitCore.statusDetails.root", cwd, [
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
          ]).pipe(
            Effect.map(stripPathTerminator),
            Effect.catch(() => Effect.succeed("")),
          ),
        ],
        { concurrency: "unbounded" },
      );

      let branch: string | null = null;
      let upstreamRef: string | null = null;
      let aheadCount = 0;
      let behindCount = 0;
      let hasWorkingTreeChanges = false;
      let hasUnbornHead = false;
      const changedFilesWithoutNumstat = new Set<string>();

      const statusRecords = statusStdout.split("\0");
      for (let index = 0; index < statusRecords.length; index += 1) {
        const line = statusRecords[index]!;
        if (line.startsWith("# branch.head ")) {
          const value = line.slice("# branch.head ".length).trim();
          branch = value.startsWith("(") ? null : value;
          continue;
        }
        if (line === "# branch.oid (initial)") {
          hasUnbornHead = true;
          continue;
        }
        if (line.startsWith("# branch.upstream ")) {
          const value = line.slice("# branch.upstream ".length).trim();
          upstreamRef = value.length > 0 ? value : null;
          continue;
        }
        if (line.startsWith("# branch.ab ")) {
          const value = line.slice("# branch.ab ".length).trim();
          const parsed = parseBranchAb(value);
          aheadCount = parsed.ahead;
          behindCount = parsed.behind;
          continue;
        }
        if (line.trim().length > 0 && !line.startsWith("#")) {
          hasWorkingTreeChanges = true;
          const pathValue = parsePorcelainPath(line);
          if (pathValue) changedFilesWithoutNumstat.add(pathValue);
          if (line.startsWith("2 ")) {
            const originalPath = statusRecords[++index];
            if (originalPath) changedFilesWithoutNumstat.add(originalPath);
          }
        }
      }

      // Porcelain normally gives the short name. When Git adds a namespace to
      // disambiguate it, resolve the full ref before stripping the namespace.
      if (upstreamRef && /^(?:remotes|heads|refs)\//.test(upstreamRef)) {
        const fullRef = yield* readFullUpstreamRef(cwd).pipe(Effect.orElseSucceed(() => ""));
        upstreamRef = fullRef.replace(/^refs\/(?:remotes|heads)\//, "") || upstreamRef;
      }
      if (!upstreamRef && branch) {
        aheadCount = yield* computeAheadCountAgainstBase(cwd, branch).pipe(
          Effect.catch(() => Effect.succeed(0)),
        );
        behindCount = 0;
      }

      const stagedEntries = parseNumstatEntries(stagedNumstatStdout);
      const unstagedEntries = parseNumstatEntries(unstagedNumstatStdout);
      const fileStatMap = new Map<string, { insertions: number; deletions: number }>();
      for (const entry of [...stagedEntries, ...unstagedEntries]) {
        const existing = fileStatMap.get(entry.path) ?? { insertions: 0, deletions: 0 };
        existing.insertions += entry.insertions;
        existing.deletions += entry.deletions;
        fileStatMap.set(entry.path, existing);
      }

      const files = Array.from(fileStatMap.entries())
        .map(([filePath, stat]) => ({
          path: filePath,
          insertions: stat.insertions,
          deletions: stat.deletions,
        }))
        .toSorted((a, b) => a.path.localeCompare(b.path));

      for (const filePath of changedFilesWithoutNumstat) {
        if (fileStatMap.has(filePath)) continue;
        files.push({ path: filePath, insertions: 0, deletions: 0 });
      }
      files.sort((a, b) => a.path.localeCompare(b.path));

      const aggregateEntries =
        headNumstatResult.code === 0 ? parseNumstatEntries(headNumstatResult.stdout) : [];
      const aggregate = aggregateEntries.reduce(
        (total, entry) => ({
          insertions: total.insertions + entry.insertions,
          deletions: total.deletions + entry.deletions,
        }),
        { insertions: 0, deletions: 0 },
      );
      const splitAggregate = files.reduce(
        (total, file) => ({
          insertions: total.insertions + file.insertions,
          deletions: total.deletions + file.deletions,
        }),
        { insertions: 0, deletions: 0 },
      );
      const insertions = hasUnbornHead
        ? 0
        : headNumstatResult.code === 0
          ? aggregate.insertions
          : splitAggregate.insertions;
      const deletions = hasUnbornHead
        ? 0
        : headNumstatResult.code === 0
          ? aggregate.deletions
          : splitAggregate.deletions;

      const result = {
        branch,
        upstreamRef,
        hasWorkingTreeChanges,
        workingTree: {
          ...(rootPath ? { rootPath } : {}),
          files,
          insertions,
          deletions,
          ...(hasUnbornHead ? { countUnavailableReason: "unborn_head" as const } : {}),
        },
        hasUpstream: upstreamRef !== null,
        aheadCount,
        behindCount,
      };
      return result;
    });

  const checkoutExists = (path: string) =>
    Effect.tryPromise({
      try: async () => {
        try {
          await inspectPath(path);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      },
      catch: (cause) =>
        createGitCommandError(
          "GitCore.inspectPath",
          path,
          [],
          "Cannot inspect checkout directory.",
          cause,
        ),
    });

  const canonicalPath = (value: string) =>
    Effect.tryPromise({
      try: () => canonicalWorktreePath(value),
      catch: (cause) =>
        createGitCommandError(
          "GitCore.identity",
          value,
          [],
          "Cannot resolve checkout identity.",
          cause,
        ),
    });

  const isDirty: GitCoreShape["isDirty"] = (cwd) =>
    executeGit(
      "GitCore.isDirty",
      cwd,
      ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=normal"],
      { timeoutMs: 5_000 },
    ).pipe(
      Effect.map((result) => result.stdout.length > 0),
      Effect.catch(() => Effect.succeed(null)),
    );

  const readWorktreeEntries = (cwd: string) =>
    Effect.gen(function* () {
      const args = ["worktree", "list", "--porcelain"];
      const result = yield* executeGit("GitCore.listWorktrees", cwd, [...args, "-z"], {
        allowNonZeroExit: true,
        env: { LC_ALL: "C" },
      });
      let stdout = result.stdout;
      let format: "nul" | "line" = "nul";
      if (result.code !== 0) {
        // Git < 2.36 has no worktree-list NUL option. Retry only its usage
        // rejection; authentication, repository and I/O failures stay visible.
        if (
          result.code !== 129 ||
          !/unknown (?:switch|option)[^\n]*(?:-z|["'`]z["'`])/i.test(result.stderr)
        )
          return yield* createGitCommandError(
            "GitCore.listWorktrees",
            cwd,
            [...args, "-z"],
            result.stderr.trim() || "Git worktree listing failed.",
          );
        stdout = (yield* executeGit("GitCore.listWorktrees.legacy", cwd, args, {
          env: { LC_ALL: "C" },
        })).stdout;
        format = "line";
      }
      return parseWorktreeListPorcelain(stdout, format);
    });
  const listWorktrees: GitCoreShape["listWorktrees"] = (cwd) =>
    readWorktreeEntries(cwd).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries,
          (entry) =>
            inspectionSemaphore
              .withPermits(1)(canonicalPath(entry.path))
              .pipe(Effect.map((canonicalPath) => ({ ...entry, canonicalPath }))),
          { concurrency: 4 },
        ),
      ),
    );

  const releaseFailedWorktreeAllocation = (
    receipt: WorktreePreparationReceipt,
    cwd: string,
    path: string,
  ) =>
    Effect.gen(function* () {
      if (yield* checkoutExists(path)) return;
      if ((yield* listWorktrees(cwd)).some((entry) => entry.canonicalPath === receipt.path)) return;
      yield* preparations.update(receipt, {
        phase: "skipped",
        error: "Worktree add failed without creating a checkout.",
      });
    }).pipe(Effect.ignoreCause({ log: true }));

  const ensureSingleWorktree: GitCoreShape["ensureWorktree"] = (input) =>
    withWorktreeLifecycleLock(
      input.path,
      Effect.gen(function* () {
        if (isUnsafeRefArgument(input.branch))
          return yield* createGitCommandError(
            "GitCore.ensureWorktree",
            input.cwd,
            [],
            "Invalid worktree ref name.",
          );
        const target = yield* canonicalPath(input.path);
        const entries = yield* listWorktrees(input.cwd);
        const registration = entries.find((entry) => entry.canonicalPath === target);
        if (yield* checkoutExists(input.path)) {
          const inspected = yield* inspectCheckoutIdentity(input.path);
          const common = yield* canonicalPath(yield* resolveCommonDir(input.cwd));
          // The folder is the identity: an existing checkout is kept on whatever
          // HEAD it is on, so a branch the agent switched to is never an error.
          if (
            !registration ||
            registration.isMain ||
            inspected.canonicalRoot !== target ||
            inspected.commonDir !== common
          ) {
            return yield* createGitCommandError(
              "GitCore.ensureWorktree",
              input.cwd,
              [],
              "The target is not a registered worktree of the expected repository.",
            );
          }
          return { recreated: false };
        }
        return yield* withRepositoryLock(
          "GitCore.ensureWorktree",
          input.cwd,
          Effect.gen(function* () {
            // Another profile may have registered the branch while we waited.
            const entries = yield* listWorktrees(input.cwd);
            const registration = entries.find((entry) => entry.canonicalPath === target);
            if (yield* checkoutExists(input.path))
              return yield* createGitCommandError(
                "GitCore.ensureWorktree",
                input.cwd,
                [],
                "The target appeared during recreation. Retry verification.",
              );
            const managedRoots = yield* managedWorktreesRoots;
            if (
              !isAbsolutePath(input.path) ||
              !managedRoots.some((root) => target !== root && pathContains(root, target))
            ) {
              return yield* createGitCommandError(
                "GitCore.ensureWorktree",
                input.cwd,
                [],
                "Missing worktrees can only be recreated inside this profile's managed worktrees directory.",
              );
            }
            if (!(yield* branchExists(input.cwd, input.branch))) {
              return yield* createGitCommandError(
                "GitCore.ensureWorktree",
                input.cwd,
                [],
                `Worktree branch ${input.branch} is missing.`,
              );
            }
            // A stale registration may name a branch the checkout switched to
            // before its folder was removed; only main and locked ones are kept.
            if (registration && (registration.isMain || registration.locked !== null)) {
              return yield* createGitCommandError(
                "GitCore.ensureWorktree",
                input.cwd,
                [],
                "The missing worktree registration is locked or is the main checkout.",
              );
            }
            // Every other registration on the branch is looked at, not only the
            // first: a leftover one can sit in front of a live checkout.
            const holders = entries.filter(
              (entry) => entry.canonicalPath !== target && entry.branch === input.branch,
            );
            const cannotInspect = () =>
              createGitCommandError(
                "GitCore.ensureWorktree",
                input.cwd,
                [],
                "Cannot inspect the checkout that holds the branch.",
              );
            for (const holder of holders) {
              // A registration whose folder is no checkout any more holds nothing.
              const leftover =
                !holder.isMain &&
                holder.locked === null &&
                (yield* Effect.tryPromise({
                  try: () => isLeftoverWorktreeFolder(holder.path),
                  catch: cannotInspect,
                }));
              if (!leftover)
                return yield* createGitCommandError(
                  "GitCore.ensureWorktree",
                  input.cwd,
                  [],
                  `Branch ${input.branch} is checked out at ${holder.path}.`,
                );
            }
            // Only the registrations just verified are dropped. The checkout
            // below is added without `--force`, so Git itself refuses a holder
            // that is live, or that appeared since.
            if (holders.length > 0) {
              const commonDir = yield* resolveCommonDir(input.cwd).pipe(
                Effect.flatMap(canonicalPath),
              );
              for (const holder of holders)
                yield* Effect.tryPromise({
                  try: () => dropLeftoverWorktreeRegistration(commonDir, holder.path),
                  catch: cannotInspect,
                });
            }
            yield* clearMissingRegistrationUnlocked(input.cwd, input.path);
            const prior = yield* preparations
              .latest(target)
              .pipe(
                Effect.mapError((error) =>
                  createGitCommandError("GitCore.ensureWorktree", input.cwd, [], error.message),
                ),
              );
            const baseOid = yield* resolveCommit(input.cwd, input.branch);
            if (!baseOid)
              return yield* createGitCommandError(
                "GitCore.ensureWorktree",
                input.cwd,
                [],
                "The branch has no commit.",
              );
            // Recreation creates a new checkout, and consequently a new preparation receipt.
            if (prior && !["completed", "skipped"].includes(prior.phase))
              yield* preparations
                .update(prior, {
                  phase: "skipped",
                  error: "Checkout disappeared; recreation superseded this attempt.",
                })
                .pipe(
                  Effect.mapError((error) =>
                    createGitCommandError("GitCore.ensureWorktree", input.cwd, [], error.message),
                  ),
                );
            const receipt = yield* preparations
              .allocate({
                operationId: crypto.randomUUID(),
                repositoryIdentity: yield* canonicalPath(yield* resolveCommonDir(input.cwd)),
                projectIdentity: yield* canonicalPath(input.cwd),
                owner: input.owner ?? prior?.owner ?? `recreation:${input.branch}`,
                requestedBase: input.branch,
                baseOid,
                path: target,
                branch: input.branch,
                namingIntent: "existing",
                // A new checkout adopts the current opted-in script during preparation.
                setupIdentity: null,
                runSetupScript: prior?.runSetupScript ?? true,
              })
              .pipe(
                Effect.mapError((error) =>
                  createGitCommandError("GitCore.ensureWorktree", input.cwd, [], error.message),
                ),
              );
            yield* executeGit(
              "GitCore.ensureWorktree",
              input.cwd,
              ["worktree", "add", "--", input.path, input.branch],
              { timeoutMs: 300_000 },
            ).pipe(
              Effect.tapError(() =>
                releaseFailedWorktreeAllocation(receipt, input.cwd, input.path),
              ),
            );
            yield* preparations
              .update(receipt, { phase: "checkout_created", createdCheckout: true })
              .pipe(
                Effect.mapError((error) =>
                  createGitCommandError("GitCore.ensureWorktree", input.cwd, [], error.message),
                ),
              );
            return { recreated: true };
          }),
        );
      }),
    ).pipe(
      Effect.mapError((error) =>
        Schema.is(GitCommandError)(error)
          ? error
          : createGitCommandError(
              "GitCore.ensureWorktree",
              input.cwd,
              [],
              error instanceof Error ? error.message : String(error),
            ),
      ),
    );

  /**
   * `from` is the error being reported again. A repository that is only busy
   * stays recognisable as the cause, so the caller can wait and try again
   * instead of failing a worktree group on a lock held for a moment.
   */
  const groupError = (path: string, detail: string, from?: unknown) => {
    const inner = (from as { readonly cause?: unknown } | null | undefined)?.cause;
    const busy =
      from instanceof RepositoryBusyError
        ? from
        : inner instanceof RepositoryBusyError
          ? inner
          : undefined;
    return createGitCommandError("GitCore.worktreeGroup", path, [], detail, busy);
  };
  const listProjectRepositoryRoots: NonNullable<GitCoreShape["listProjectRepositoryRoots"]> = (
    id,
  ) =>
    preparations
      .listProjectRepositoryRoots(id)
      .pipe(Effect.mapError((error) => groupError(id, error.message)));
  const setProjectRepositoryRoot: NonNullable<GitCoreShape["setProjectRepositoryRoot"]> = (input) =>
    Effect.gen(function* () {
      if (!isAbsolutePath(input.path))
        return yield* groupError(input.path, "Choose an absolute repository folder.");
      if (!input.tracked)
        return yield* preparations.setProjectRepositoryRoot(input.projectId, input.path, false);
      const path = yield* canonicalPath(input.path);
      const project = yield* canonicalPath(input.projectRoot);
      if (pathContains(project, path) || pathContains(path, project))
        return yield* groupError(
          path,
          "Choose a repository outside the project and its parent folders.",
        );
      const checkout = yield* inspectCheckoutIdentity(path);
      if (checkout.canonicalRoot !== path)
        return yield* groupError(path, "Choose the repository root.");
      yield* preparations.setProjectRepositoryRoot(input.projectId, path, true);
    }).pipe(Effect.mapError((error) => groupError(input.path, error.message, error)));

  const inspectWorktreeGroup = (
    input: Parameters<NonNullable<GitCoreShape["inspectWorktreeGroup"]>>[0],
    observedGroup?: WorktreeGroupPlan,
  ) =>
    Effect.gen(function* () {
      const target = yield* canonicalPath(input.path);
      const group = observedGroup ?? (yield* preparations.getGroup(target));
      if (!group) return null;
      if (
        group.projectRoot !== (yield* canonicalPath(input.projectRoot)) ||
        group.branch !== input.branch ||
        (input.threadId !== undefined && group.threadId !== input.threadId)
      )
        return { ready: false, recoverable: false };
      let ready = true;
      let recoverable = true;
      const workspaceExists = yield* fileSystem.exists(target);
      if (!workspaceExists && (yield* preparations.getGroupLayoutPhase(target)) === "done")
        return { ready: false, recoverable: false };
      if (group.root) {
        if (
          (yield* resolveCommonDir(group.projectRoot).pipe(
            Effect.flatMap(canonicalPath),
            Effect.orElseSucceed(() => null),
          )) !== group.root.identity
        )
          return { ready: false, recoverable: false };
        // The folder is the thread's identity: a root the agent left on another
        // branch or a detached HEAD is still this group's checkout.
        const anyHead = input.anyHead === true;
        const root = (yield* listWorktrees(group.projectRoot)).find(
          (entry) =>
            !entry.isMain &&
            entry.canonicalPath === target &&
            (anyHead || entry.branch === group.branch),
        );
        if (workspaceExists) {
          const checkout = yield* inspectCheckoutIdentity(target);
          if (
            !root ||
            checkout.canonicalRoot !== target ||
            checkout.commonDir !== group.root.identity ||
            (!anyHead && checkout.branch !== group.branch)
          )
            return { ready: false, recoverable: false };
        } else {
          ready = false;
          recoverable = yield* branchExists(group.projectRoot, group.branch);
        }
      }
      for (const member of group.members) {
        const destination = yield* inspectNestedWorktreeDestination(
          target,
          relative(target, member.path),
        );
        const sourceIdentity = yield* resolveCommonDir(member.source).pipe(
          Effect.flatMap(canonicalPath),
          Effect.orElseSucceed(() => null),
        );
        if (sourceIdentity !== member.identity) return { ready: false, recoverable: false };
        if (destination.kind === "missing" || destination.kind === "empty") {
          ready = false;
          const receipt = yield* preparations.latest(member.path);
          // A member is recreated on the branch its own receipt records: it may
          // not have moved with the root.
          const branch = yield* branchExists(member.source, receipt?.branch ?? group.branch);
          recoverable &&= branch ? receipt?.owner === nestedWorktreeOwner(target) : !receipt;
          continue;
        }
        const receipt = yield* preparations.latest(member.path);
        if (!receipt && group.root) continue;
        if (
          receipt?.owner !== nestedWorktreeOwner(target) ||
          receipt.repositoryIdentity !== member.identity
        )
          return { ready: false, recoverable: false };
        const checkout = yield* inspectCheckoutIdentity(member.path).pipe(Effect.option);
        if (
          Option.isNone(checkout) ||
          checkout.value.commonDir !== member.identity ||
          checkout.value.canonicalRoot !== member.path ||
          // A group with a root follows its root; only a group made of members
          // alone has to be on the observed branch as a whole.
          (observedGroup !== undefined && !group.root && checkout.value.branch !== group.branch)
        )
          return { ready: false, recoverable: false };
        const registered = yield* listWorktrees(member.source);
        if (
          !registered.some(
            (entry) =>
              !entry.isMain &&
              entry.canonicalPath === member.path &&
              entry.branch === checkout.value.branch,
          )
        )
          return { ready: false, recoverable: false };
      }
      return { ready, recoverable };
    }).pipe(Effect.mapError((error) => groupError(input.path, error.message, error)));

  const prepareObservedWorktreeBranch: NonNullable<
    GitCoreShape["prepareObservedWorktreeBranch"]
  > = (input) =>
    Effect.gen(function* () {
      const path = yield* canonicalPath(input.path);
      const group = yield* preparations.getGroup(path);
      const checkoutPaths = !group || group.root ? [path] : [];
      const receipts: WorktreePreparationReceipt[] = [];
      if (group) {
        if (group.branch !== input.previousBranch)
          return yield* groupError(path, "The worktree group does not match the observed branch.");
        const memberBranches = new Map<string, string | null>();
        for (const member of group.members)
          memberBranches.set(
            member.path,
            yield* inspectCheckoutIdentity(member.path).pipe(
              Effect.map((checkout) => checkout.branch),
              Effect.orElseSucceed(() => null),
            ),
          );
        // A group made of members alone moves once every member is on the
        // branch. Until then there is nothing to record, and nothing has failed.
        if (!group.root && [...memberBranches.values()].some((branch) => branch !== input.branch))
          return null;
        if (!(yield* inspectWorktreeGroup(input, { ...group, branch: input.branch }))?.ready)
          return yield* groupError(path, "The worktree group does not match the observed branch.");
        for (const member of group.members) {
          const receipt = yield* preparations.latest(member.path);
          if (!receipt && group.root) continue;
          if (
            receipt?.owner !== nestedWorktreeOwner(path) ||
            receipt.repositoryIdentity !== member.identity ||
            !receipt.createdCheckout ||
            (receipt.phase !== "completed" &&
              receipt.phase !== "skipped" &&
              !(receipt.phase === "checkout_created" && !receipt.runSetupScript))
          )
            return yield* groupError(member.path, "The worktree preparation changed.");
          // A member that stayed behind keeps its receipt, which is the branch
          // it is recreated on.
          if (memberBranches.get(member.path) !== input.branch) continue;
          checkoutPaths.push(member.path);
          if (receipt.branch !== input.branch) receipts.push(receipt);
        }
      } else {
        const checkout = yield* inspectCheckoutIdentity(path);
        const commonDir = yield* resolveCommonDir(input.projectRoot).pipe(
          Effect.flatMap(canonicalPath),
        );
        if (
          checkout.canonicalRoot !== path ||
          checkout.commonDir !== commonDir ||
          checkout.branch !== input.branch ||
          !(yield* listWorktrees(input.projectRoot)).some(
            (entry) =>
              !entry.isMain && entry.canonicalPath === path && entry.branch === input.branch,
          )
        )
          return yield* groupError(
            path,
            "The checkout no longer matches the observed worktree branch.",
          );
      }
      const verifyBranch = Effect.gen(function* () {
        for (const checkoutPath of checkoutPaths) {
          const head = yield* runGitStdout("GitCore.observeWorktreeBranch", checkoutPath, [
            "symbolic-ref",
            "--quiet",
            "HEAD",
          ]);
          if (branchNameFromHeadRef(head.trim()) !== input.branch)
            return yield* groupError(checkoutPath, "The observed checkout branch changed.");
        }
      }).pipe(Effect.mapError((error) => groupError(path, error.message, error)));
      const commit = Effect.gen(function* () {
        for (const receipt of receipts) {
          yield* preparations.update(receipt, { branch: input.branch });
        }
        if (group) yield* preparations.updateGroupBranch(group, input.branch);
      }).pipe(Effect.mapError((error) => groupError(path, error.message, error)));
      return { verifyBranch, commit };
    }).pipe(Effect.mapError((error) => groupError(input.path, error.message, error)));

  const materializeWorktreeGroup = (
    group: WorktreeGroupPlan,
    /**
     * `anyHead` is for repairing a group that already existed: its root may be
     * on another branch or detached, and is verified as readiness verifies it.
     * Creating a group leaves it unset, so the root must be on the group's branch.
     */
    options: { custom?: boolean; adopt?: boolean; anyHead?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      if (!group.root && !options.custom)
        yield* Effect.tryPromise(() => linkPlainWorktreeFiles(group, group.repositories));
      const owner = nestedWorktreeOwner(group.path);
      for (const member of group.members) {
        const destination = yield* inspectNestedWorktreeDestination(
          group.path,
          relative(group.path, member.path),
        );
        if (
          (yield* resolveCommonDir(member.source).pipe(Effect.flatMap(canonicalPath))) !==
          member.identity
        )
          return yield* groupError(member.path, "The source repository identity changed.");
        if (destination.kind === "occupied") {
          let receipt = yield* preparations.latest(member.path);
          if (!receipt && group.root && !options.adopt) continue;
          const checkout = yield* inspectCheckoutIdentity(member.path).pipe(Effect.option);
          if (
            Option.isNone(checkout) ||
            checkout.value.commonDir !== member.identity ||
            checkout.value.canonicalRoot !== member.path ||
            (!receipt && checkout.value.branch !== group.branch)
          )
            if (!receipt && group.root) continue;
            else return yield* groupError(member.path, "The planned checkout path is occupied.");
          if (!receipt && options.adopt) {
            const registrated = (yield* listWorktrees(member.source)).find(
              (entry) =>
                !entry.isMain &&
                entry.canonicalPath === member.path &&
                entry.branch === group.branch &&
                entry.locked === null,
            );
            if (!registrated)
              return yield* groupError(
                member.path,
                "The layout must create a registered Git worktree.",
              );
            receipt = yield* preparations.allocate({
              operationId: randomUUID(),
              repositoryIdentity: member.identity,
              projectIdentity: member.source,
              owner,
              requestedBase: member.baseOid,
              baseOid: member.baseOid,
              path: member.path,
              branch: group.branch,
              namingIntent: "existing",
              setupIdentity: null,
              runSetupScript: false,
            });
            receipt = yield* preparations.update(receipt, {
              phase: "completed",
              createdCheckout: true,
            });
          }
          if (receipt?.owner !== owner || receipt.repositoryIdentity !== member.identity)
            return yield* groupError(member.path, "The planned checkout path is occupied.");
          continue;
        }
        const prior = yield* preparations.latest(member.path);
        const ours = prior?.owner === owner && prior.repositoryIdentity === member.identity;
        // A member this group created comes back on the branch its receipt
        // records, which is not the root's when the root moved on without it.
        const memberBranch = ours && prior ? prior.branch : group.branch;
        const existing = yield* branchExists(member.source, memberBranch);
        if (existing && !ours)
          return yield* groupError(member.path, "The planned branch belongs to another checkout.");
        if (destination.kind === "empty") yield* Effect.tryPromise(() => rmdir(member.path));
        yield* fileSystem.makeDirectory(dirname(member.path), { recursive: true });
        if (existing) {
          yield* ensureSingleWorktree({
            cwd: member.source,
            path: member.path,
            branch: memberBranch,
            owner,
          });
        } else {
          const created = yield* createWorktree({
            cwd: member.source,
            path: member.path,
            branch: member.baseOid,
            newBranch: memberBranch,
            baseRefName: member.baseOid,
            preparation: { owner, runSetupScript: false, setupIdentity: null },
          });
          if (created.worktree.branch !== memberBranch)
            return yield* groupError(member.path, "The planned branch changed during checkout.");
        }
      }
      const state = yield* inspectWorktreeGroup({
        path: group.path,
        projectRoot: group.projectRoot,
        branch: group.branch,
        threadId: group.threadId,
        ...(options.anyHead ? { anyHead: true } : {}),
      });
      if (!state?.ready)
        return yield* groupError(group.path, "The worktree group failed verification.");
    });

  const prepareWorktreeGroupLayout = (
    group: WorktreeGroupPlan,
    options: { layoutCreate?: string; retryLayout?: boolean; baseBranch: string },
  ) =>
    Effect.gen(function* () {
      const phase = yield* preparations.getGroupLayoutPhase(group.path);
      if (!options.layoutCreate || phase === "done") {
        if (phase === "running")
          return yield* groupError(group.path, "The approved worktree layout did not finish.");
        return yield* materializeWorktreeGroup(group, { custom: phase === "done" });
      }
      if (phase === "running" && !options.retryLayout)
        return yield* groupError(
          group.path,
          "Retry explicitly to rerun an interrupted layout command.",
        );
      // The layout is marked as running only once the repository is held: a
      // refusal because another window has it must not look like a command
      // that was cut off, which only an explicit retry may run again.
      const layoutCreate = options.layoutCreate;
      yield* withRepositoryLifecycleLock(
        baseDir,
        group.projectRoot,
        Effect.gen(function* () {
          yield* preparations.setGroupLayoutPhase(group.path, "running");
          yield* fileSystem.makeDirectory(group.path, { recursive: true });
          yield* runApprovedWorktreeLayout(group, layoutCreate, options.baseBranch);
        }),
      );
      yield* materializeWorktreeGroup(group, { custom: true, adopt: true });
      yield* preparations.setGroupLayoutPhase(group.path, "done");
    });

  const prepareWorktreeGroup: NonNullable<GitCoreShape["prepareWorktreeGroup"]> = (input) =>
    withWorktreeLifecycleLock(
      input.path,
      Effect.gen(function* () {
        const path = yield* canonicalPath(input.path);
        const projectRoot = yield* canonicalPath(input.projectRoot);
        const managed = yield* managedWorktreesRoots;
        if (
          !managed.some((root) => path !== root && pathContains(root, path)) ||
          pathContains(projectRoot, path) ||
          pathContains(path, projectRoot)
        )
          return yield* groupError(
            path,
            "The workspace must be in a managed worktree directory outside the project.",
          );
        const existing = yield* preparations.getGroup(path);
        if (existing) {
          if (
            existing.threadId !== input.threadId ||
            existing.projectId !== input.projectId ||
            existing.projectRoot !== projectRoot ||
            existing.branch !== input.branch
          )
            return yield* groupError(path, "The workspace is owned by another worktree group.");
          return yield* prepareWorktreeGroupLayout(existing, input);
        }
        const root = input.rooted ? yield* preparations.latest(path) : null;
        if (
          input.rooted &&
          (!root?.createdCheckout ||
            !root.baseOid ||
            root.owner !== "thread:" + input.threadId ||
            root.branch !== input.branch ||
            root.projectIdentity !== projectRoot)
        )
          return yield* groupError(path, "The primary checkout does not belong to this thread.");
        if (!input.rooted && (yield* fileSystem.exists(path)))
          return yield* groupError(path, "The managed workspace path is occupied.");
        const members: WorktreeGroupPlan["members"][number][] = [];
        const repositories = yield* Effect.forEach([...new Set(input.repositories)], canonicalPath);
        const external = yield* preparations.listProjectRepositoryRoots(input.projectId);
        for (const source of repositories) {
          if (
            source === projectRoot ||
            (!pathContains(projectRoot, source) && !external.includes(source))
          )
            return yield* groupError(source, "The repository is outside the project.");
        }
        for (const sourcePath of new Set(input.selected)) {
          const source = yield* canonicalPath(sourcePath);
          if (!repositories.includes(source))
            return yield* groupError(source, "The repository is no longer in the project.");
          const inspection = yield* inspectCheckoutIdentity(source);
          if (inspection.canonicalRoot !== source)
            return yield* groupError(source, "The selected path is not a repository root.");
          const chosen = yield* resolveNestedWorktreeBase(
            { resolveCommit },
            source,
            input.baseBranch,
          );
          const fallback = chosen ? null : yield* resolveDefaultBranchName(source, "origin");
          const baseOid = chosen ?? (yield* resolveCommit(source, fallback ?? "HEAD"));
          if (baseOid)
            members.push({
              source,
              identity: inspection.commonDir,
              path: joinPath(
                path,
                pathContains(projectRoot, source)
                  ? relative(projectRoot, source)
                  : externalRepositoryPath(source),
              ),
              baseOid,
            });
        }
        if (members.length === 0 && !root)
          return yield* groupError(
            path,
            "Select a repository with a commit before creating a worktree.",
          );
        const group = {
          ...(root?.baseOid
            ? { root: { identity: root.repositoryIdentity, baseOid: root.baseOid } }
            : {}),
          path,
          projectId: input.projectId,
          projectRoot,
          threadId: input.threadId,
          branch: input.branch,
          repositories,
          members,
        };
        yield* preparations.saveGroup(group);
        yield* prepareWorktreeGroupLayout(group, input);
      }),
    ).pipe(Effect.mapError((error) => groupError(input.path, error.message, error)));

  const ensureWorktree: GitCoreShape["ensureWorktree"] = (input) =>
    withWorktreeLifecycleLock(
      input.path,
      Effect.gen(function* () {
        const target = yield* canonicalPath(input.path);
        const group = yield* preparations.getGroup(target);
        if (group) {
          if (
            input.owner !== "thread:" + group.threadId ||
            group.branch !== input.branch ||
            group.projectRoot !== (yield* canonicalPath(input.cwd))
          )
            return yield* groupError(target, "The worktree group owner does not match.");
          // Whether the folders are there, not which branch they are on: an
          // intact group on another branch needs nothing recreated.
          const state = yield* inspectWorktreeGroup({
            path: target,
            projectRoot: input.cwd,
            branch: input.branch,
            threadId: group.threadId,
            anyHead: true,
          });
          if (state?.ready) return { recreated: false };
          if (!state?.recoverable)
            return yield* groupError(target, "The worktree group is not recoverable.");
          if (group.root) yield* ensureSingleWorktree(input);
          const phase = yield* preparations.getGroupLayoutPhase(target);
          if (phase === "running")
            return yield* groupError(
              target,
              "Retry the interrupted approved layout from the setup card.",
            );
          // The inspection above allowed the repair with the root on any HEAD;
          // the check after it must accept the same root.
          yield* materializeWorktreeGroup(group, { custom: phase === "done", anyHead: true });
          return { recreated: true };
        }
        const result = yield* ensureSingleWorktree(input);
        const children = yield* preparations.listByOwner(nestedWorktreeOwner(target));
        const seen = new Set<string>();
        for (const child of children) {
          if (seen.has(child.path)) continue;
          seen.add(child.path);
          if (!child.createdCheckout) continue;
          if (child.path === target || !pathContains(target, child.path)) {
            return yield* createGitCommandError(
              "GitCore.ensureWorktree",
              input.cwd,
              [],
              "A nested checkout no longer matches its worktree preparation.",
            );
          }
          // A recreated parent can run a checkout hook that supplies the child path.
          const destination = yield* inspectNestedWorktreeDestination(
            target,
            relative(target, child.path),
          );
          if (destination.kind !== "missing") continue;
          const repository = yield* resolveCommonDir(child.projectIdentity).pipe(
            Effect.flatMap(canonicalPath),
          );
          if (repository !== child.repositoryIdentity)
            return yield* createGitCommandError(
              "GitCore.ensureWorktree",
              input.cwd,
              [],
              "A nested repository no longer matches its worktree preparation.",
            );
          yield* fileSystem.makeDirectory(dirname(child.path), { recursive: true });
          yield* ensureSingleWorktree({
            cwd: child.projectIdentity,
            path: child.path,
            branch: child.branch,
            owner: child.owner,
            ...(input.submodules === undefined ? {} : { submodules: input.submodules }),
          });
        }
        return result;
      }),
    ).pipe(
      Effect.mapError((error) =>
        Schema.is(GitCommandError)(error)
          ? error
          : createGitCommandError("GitCore.ensureWorktree", input.cwd, [], error.message),
      ),
    );

  const status: GitCoreShape["status"] = (input) =>
    statusDetails(input.cwd).pipe(
      Effect.map((details) => ({
        branch: details.branch,
        hasWorkingTreeChanges: details.hasWorkingTreeChanges,
        workingTree: details.workingTree,
        hasUpstream: details.hasUpstream,
        aheadCount: details.aheadCount,
        behindCount: details.behindCount,
        pr: null,
        changeRequest: null,
      })),
    );

  interface PreparedIndexSnapshot {
    readonly cwd: string;
    readonly head: string | null;
    readonly indexFingerprint: string;
    readonly includedTree: string;
    readonly filePaths: readonly string[] | undefined;
  }
  const preparedContexts = new WeakMap<GitPreparedCommitContext, PreparedIndexSnapshot>();
  const readIndex = (cwd: string, indexPath: string) =>
    Effect.tryPromise({
      try: () =>
        readFile(indexPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        }),
      catch: (cause) =>
        createGitCommandError(
          "GitCore.readCommitIndex",
          cwd,
          [],
          "Cannot read the repository index.",
          cause,
        ),
    });
  // Hashes what the index stages, not its bytes: `git status` from an IDE or another CLI
  // rewrites the index to refresh stat data while staging stays the same. Streamed, since an
  // ordinary repository's listing can exceed the buffered output cap.
  const indexFingerprint = (cwd: string) =>
    Effect.gen(function* () {
      const hash = createHash("sha256");
      yield* git.execute({
        operation: "GitCore.commitIndex.fingerprint",
        cwd,
        args: ["ls-files", "--stage", "-z"],
        env: { GIT_OPTIONAL_LOCKS: "0" },
        onStdoutChunk: (chunk) => {
          hash.update(chunk);
        },
      });
      return hash.digest("hex");
    });

  const stageSelectedFiles = (
    execute: (
      args: readonly string[],
      options?: Pick<ExecuteGitOptions, "onStdoutChunk">,
    ) => Effect.Effect<{ readonly stdout: string }, GitCommandError>,
    filePaths: readonly string[] | undefined,
  ) =>
    Effect.gen(function* () {
      // A staged rename's source is absent from the index and worktree. Keep
      // it selectable for commit, while excluding it from add's pathspecs.
      let stagePaths: readonly string[] | undefined;
      if (filePaths?.length) {
        const selections = new Set(filePaths.map((file) => file.replace(/\/$/, "")));
        const matched = new Set<string>();
        const matchPath = (file: string) => {
          if (selections.has(".")) matched.add(".");
          if (selections.has(file)) matched.add(file);
          for (let end = file.indexOf("/"); end >= 0; end = file.indexOf("/", end + 1)) {
            const directory = file.slice(0, end);
            if (selections.has(directory)) matched.add(directory);
          }
        };
        const decoder = new TextDecoder();
        let pending = "";
        let streamed = false;
        const result = yield* execute(
          [
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "--full-name",
            "-z",
            "--",
            ...filePaths.map(topLiteralGitPathspec),
          ],
          {
            onStdoutChunk: (chunk) => {
              streamed = true;
              pending += decoder.decode(chunk, { stream: true });
              let end: number;
              while ((end = pending.indexOf("\0")) >= 0) {
                matchPath(pending.slice(0, end));
                pending = pending.slice(end + 1);
              }
            },
          },
        );
        // Scripted Git services can return buffered output instead of invoking the consumer.
        if (!streamed) for (const file of result.stdout.split("\0")) matchPath(file);
        stagePaths = filePaths.filter((file) => matched.has(file.replace(/\/$/, "")));
      }
      if (stagePaths === undefined || stagePaths.length > 0) {
        yield* execute([
          "add",
          "-A",
          ...(stagePaths ? ["--", ...stagePaths.map(topLiteralGitPathspec)] : []),
        ]);
      }
    });

  // Temporary indexes live beside the real index so split-index dependencies can
  // be resolved and materialized before staging. No repository lock spans generation.
  const withPreparedIndex = <A>(
    cwd: string,
    filePaths: readonly string[] | undefined,
    use: (env: NodeJS.ProcessEnv) => Effect.Effect<A, GitCommandError>,
  ) =>
    Effect.gen(function* () {
      const rawPath = yield* runGitStdout("GitCore.commitIndex.path", cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      ]);
      const indexPath = resolvePath(cwd, stripPathTerminator(rawPath));
      const head = yield* resolveCommit(cwd, "HEAD");
      const fingerprint = yield* indexFingerprint(cwd);
      const originalIndex = yield* readIndex(cwd, indexPath);
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => `${indexPath}.f5-${crypto.randomUUID()}`),
        (temporaryIndex) =>
          Effect.gen(function* () {
            const env = { GIT_INDEX_FILE: temporaryIndex, GIT_OPTIONAL_LOCKS: "0" };
            const temporaryGit = (
              args: readonly string[],
              options?: Pick<ExecuteGitOptions, "onStdoutChunk">,
            ) =>
              executeGit(
                "GitCore.commitIndex",
                cwd,
                [
                  ...gitConfigArgs([
                    ["core.splitIndex", "false"],
                    ["splitIndex.sharedIndexExpire", "never"],
                  ]),
                  ...args,
                ],
                { ...options, env },
              );
            if (originalIndex !== null) {
              yield* Effect.tryPromise({
                try: async () => {
                  const originalStat = await stat(indexPath);
                  await writeFile(temporaryIndex, originalIndex, { flag: "wx", mode: 0o600 });
                  // Copying an index with a fresh timestamp hides same-size edits
                  // made in the original index's timestamp window. Preserve its
                  // second before Git reads or rewrites the copy.
                  const indexTime = copiedIndexTimestampSeconds(originalStat.mtime);
                  await utimes(temporaryIndex, indexTime, indexTime);
                },
                catch: (cause) =>
                  createGitCommandError(
                    "GitCore.commitIndex",
                    cwd,
                    [],
                    "Cannot create a temporary index.",
                    cause,
                  ),
              });
              yield* temporaryGit(["update-index", "--no-split-index"]);
            } else {
              yield* temporaryGit(head ? ["read-tree", head] : ["read-tree", "--empty"]);
            }
            yield* stageSelectedFiles(temporaryGit, filePaths);
            const includedTree = (yield* temporaryGit(["write-tree"])).stdout.trim();
            const result = yield* use(env);
            const stable =
              head === (yield* resolveCommit(cwd, "HEAD")) &&
              fingerprint === (yield* indexFingerprint(cwd));
            return {
              result,
              stable,
              snapshot: {
                cwd,
                head,
                indexFingerprint: fingerprint,
                includedTree,
                filePaths: filePaths ? [...filePaths] : undefined,
              } satisfies PreparedIndexSnapshot,
            };
          }),
        (temporaryIndex) =>
          Effect.promise(async () => {
            await Promise.all([
              rm(temporaryIndex, { force: true }),
              rm(`${temporaryIndex}.lock`, { force: true }),
            ]);
          }).pipe(Effect.ignoreCause({ log: true })),
      );
    });

  const prepareCommitContext: GitCoreShape["prepareCommitContext"] = (cwd, filePaths) =>
    Effect.gen(function* () {
      if (filePaths?.length === 0) return null;
      const prepared = yield* withPreparedIndex(cwd, filePaths, (env) =>
        Effect.gen(function* () {
          const paths = filePaths?.length ? ["--", ...filePaths.map(topLiteralGitPathspec)] : [];
          const stagedSummary = (yield* executeGit(
            "GitCore.prepareCommitContext.stagedSummary",
            cwd,
            ["-c", "diff.relative=false", "diff", "--cached", "--name-status", ...paths],
            { env, maxOutputBytes: CHANGE_METADATA_MAX_OUTPUT_BYTES },
          )).stdout.trim();
          if (!stagedSummary) return null;
          // Keep only the start of the patch, and stop Git once it is read: large change sets
          // must neither fail here nor run the full diff until the command times out.
          const patchChunks: Uint8Array[] = [];
          let patchBytes = 0;
          const patchCapped = Deferred.makeUnsafe<void>();
          yield* executeGit(
            "GitCore.prepareCommitContext.stagedPatch",
            cwd,
            [
              "-c",
              "diff.relative=false",
              "diff",
              "--cached",
              "--patch",
              "--find-renames",
              "--src-prefix=a/",
              "--dst-prefix=b/",
              "--minimal",
              ...paths,
            ],
            {
              env,
              onStdoutChunk: (chunk) => {
                if (patchBytes >= COMMIT_CONTEXT_PATCH_MAX_BYTES) return;
                const kept = chunk.subarray(0, COMMIT_CONTEXT_PATCH_MAX_BYTES - patchBytes);
                patchChunks.push(kept);
                patchBytes += kept.byteLength;
                if (patchBytes >= COMMIT_CONTEXT_PATCH_MAX_BYTES)
                  Deferred.doneUnsafe(patchCapped, Exit.void);
              },
            },
          ).pipe(
            // Interrupting the command releases its scope, which terminates Git.
            Effect.asVoid,
            Effect.raceFirst(Deferred.await(patchCapped)),
          );
          const stagedPatch = Buffer.concat(patchChunks).toString("utf8");
          return { stagedSummary, stagedPatch };
        }),
      );
      if (!prepared.stable)
        return yield* createGitCommandError(
          "GitCore.prepareCommitContext",
          cwd,
          [],
          "The repository changed while reading commit context. Try again.",
        );
      if (prepared.result) preparedContexts.set(prepared.result, prepared.snapshot);
      return prepared.result;
    });

  const commitPrepared: GitCoreShape["commitPrepared"] = (cwd, subject, body, context, options) =>
    withRepositoryLock(
      "GitCore.commitPrepared",
      cwd,
      Effect.gen(function* () {
        const expected = preparedContexts.get(context);
        if (!expected || expected.cwd !== cwd)
          return yield* createGitCommandError(
            "GitCore.commitPrepared",
            cwd,
            [],
            "This commit context is unavailable. Generate a new suggestion.",
          );
        // Reading a new temporary index also catches edits to included worktree
        // content. Never copy an earlier index back over another client's staging.
        if (
          expected.head !== (yield* resolveCommit(cwd, "HEAD")) ||
          expected.indexFingerprint !== (yield* indexFingerprint(cwd))
        )
          return { status: "context_changed" as const };
        const current = yield* withPreparedIndex(cwd, expected.filePaths, () => Effect.void).pipe(
          // A removed selected path or a newly conflicted index cannot be safely
          // rebuilt. Keep the suggestion and leave staging untouched for review.
          Effect.catch(() => Effect.succeed(null)),
        );
        if (
          !current ||
          !current.stable ||
          current.snapshot.head !== expected.head ||
          current.snapshot.indexFingerprint !== expected.indexFingerprint ||
          current.snapshot.includedTree !== expected.includedTree
        )
          return { status: "context_changed" as const };
        yield* rejectSelectedMerge(cwd, expected.filePaths);
        if (options?.newBranch) {
          yield* createBranch({ cwd, branch: options.newBranch });
          yield* Effect.scoped(checkoutBranch({ cwd, branch: options.newBranch }));
        }
        yield* stageSelectedFiles(
          (args, options) => executeGit("GitCore.commitPrepared.stage", cwd, args, options),
          expected.filePaths,
        );
        const result = yield* commitChecked(cwd, subject, body, expected.filePaths);
        preparedContexts.delete(context);
        return { status: "created" as const, commitSha: result.commitSha };
      }),
    );

  const rejectSelectedMerge = (cwd: string, filePaths?: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (!filePaths?.length) return;
      const mergeHeadPath = yield* runGitStdout("GitCore.commit.mergeHeadPath", cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "MERGE_HEAD",
      ]).pipe(Effect.map((stdout) => stdout.trim()));
      const merging = yield* fileSystem
        .exists(resolvePath(cwd, mergeHeadPath))
        .pipe(
          Effect.mapError((cause) =>
            createGitCommandError(
              "GitCore.commit",
              cwd,
              ["commit"],
              "Could not check whether a merge is in progress: " + cause.message,
            ),
          ),
        );
      if (merging)
        return yield* createGitCommandError(
          "GitCore.commit",
          cwd,
          ["commit"],
          "Cannot commit selected files during a merge. Commit all files to finish the merge.",
        );
    });

  const commit: GitCoreShape["commit"] = (cwd, subject, body, filePaths) =>
    Effect.gen(function* () {
      yield* rejectSelectedMerge(cwd, filePaths);
      return yield* commitChecked(cwd, subject, body, filePaths);
    });

  // commitPrepared already checked before staging; direct callers check above.
  const commitChecked: GitCoreShape["commit"] = (cwd, subject, body, filePaths) =>
    Effect.gen(function* () {
      const args = ["commit", "-m", subject];
      const trimmedBody = body.trim();
      if (trimmedBody.length > 0) {
        args.push("-m", trimmedBody);
      }
      if (filePaths && filePaths.length > 0) {
        args.push("--only", "--", ...filePaths.map(topLiteralGitPathspec));
      }
      // The summary lists every created or deleted path.
      yield* executeGit("GitCore.commit.commit", cwd, args, {
        maxOutputBytes: CHANGE_METADATA_MAX_OUTPUT_BYTES,
      });
      const commitSha = yield* runGitStdout("GitCore.commit.revParseHead", cwd, [
        "rev-parse",
        "HEAD",
      ]).pipe(Effect.map((stdout) => stdout.trim()));

      return { commitSha };
    });

  // `push -u` exits 0 without recording the upstream when another writer holds the config lock.
  const recordPushedUpstream = (cwd: string, branch: string, remoteName: string) =>
    Effect.gen(function* () {
      const operation = "GitCore.pushCurrentBranch.recordUpstream";
      const mergeKey = `branch.${branch}.merge`;
      const mergeRef = `refs/heads/${branch}`;
      const previousMerge = (yield* runGitStdout(
        operation,
        cwd,
        ["config", "--get", "--", mergeKey],
        true,
      )).trim();
      yield* writeConfigValue(operation, cwd, mergeKey, mergeRef);
      // Git ignores a merge ref without a remote, but a prior upstream's remote paired with the
      // new merge ref names a branch that may not exist, so a lost second write is undone.
      yield* writeConfigValue(operation, cwd, `branch.${branch}.remote`, remoteName).pipe(
        Effect.tapError(() =>
          previousMerge === mergeRef
            ? Effect.void
            : (previousMerge
                ? writeConfigValue(operation, cwd, mergeKey, previousMerge)
                : writeSharedConfig(operation, cwd, ["config", "--unset", "--", mergeKey])
              ).pipe(Effect.ignoreCause({ log: true })),
        ),
      );
      // Matches what `push -u` records for a remote upstream.
      const autoSetupRebase = (yield* runGitStdout(
        operation,
        cwd,
        ["config", "--get", "--", "branch.autoSetupRebase"],
        true,
      )).trim();
      if (autoSetupRebase === "always" || autoSetupRebase === "remote")
        yield* writeConfigValue(operation, cwd, `branch.${branch}.rebase`, "true");
      return true;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Pushed, but could not record the branch upstream", {
          error: error.message,
        }).pipe(Effect.as(false)),
      ),
    );

  // Git may retain part of a slash-containing remote name in a tracking alias.
  const isAliasOfUpstreamHead = (
    branch: string,
    upstream: { upstreamRef: string; upstreamBranch: string },
  ) =>
    branch === upstream.upstreamBranch ||
    isPullRequestTrackingAlias(branch, upstream.upstreamBranch) ||
    (branch.endsWith(`/${upstream.upstreamBranch}`) && upstream.upstreamRef.endsWith(`/${branch}`));

  // Mirrors the destination choices of pushCurrentBranch below.
  const resolvePushTarget: GitCoreShape["resolvePushTarget"] = (cwd, current) =>
    Effect.gen(function* () {
      if (!current.hasUpstream) {
        const remoteName = yield* resolvePushRemoteName(cwd, current.branch);
        return remoteName ? { remoteName, branchName: current.branch } : null;
      }
      const currentUpstream = yield* resolveCurrentUpstream(cwd).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (!currentUpstream) return null;
      if (isAliasOfUpstreamHead(current.branch, currentUpstream))
        return {
          remoteName: currentUpstream.remoteName,
          branchName: currentUpstream.upstreamBranch,
        };
      const remoteName = yield* resolvePushRemoteName(
        cwd,
        current.branch,
        currentUpstream.remoteName,
      );
      return remoteName ? { remoteName, branchName: current.branch } : null;
    });

  const pushCurrentBranch: GitCoreShape["pushCurrentBranch"] = (cwd, fallbackBranch) =>
    Effect.gen(function* () {
      const details = yield* statusDetails(cwd);
      const branch = details.branch ?? fallbackBranch;
      if (!branch) {
        return yield* createGitCommandError(
          "GitCore.pushCurrentBranch",
          cwd,
          ["push"],
          "Cannot push from detached HEAD.",
        );
      }

      const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
      if (hasNoLocalDelta) {
        if (details.hasUpstream) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
          };
        }

        const comparableBaseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (comparableBaseBranch) {
          const publishRemoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          if (!publishRemoteName) {
            return {
              status: "skipped_up_to_date" as const,
              branch,
            };
          }

          // The configured base can contain HEAD while the published branch is still behind.
          const publishContainsHead = yield* executeGit(
            "GitCore.pushCurrentBranch.publishContainsHead",
            cwd,
            ["merge-base", "--is-ancestor", "HEAD", `refs/remotes/${publishRemoteName}/${branch}`],
            { allowNonZeroExit: true },
          ).pipe(
            Effect.map((result) => result.code === 0),
            Effect.catch(() => Effect.succeed(false)),
          );
          if (publishContainsHead) {
            return {
              status: "skipped_up_to_date" as const,
              branch,
            };
          }
        }
      }

      if (!details.hasUpstream) {
        const publishRemoteName = yield* resolvePushRemoteName(cwd, branch);
        if (!publishRemoteName) {
          return yield* createGitCommandError(
            "GitCore.pushCurrentBranch",
            cwd,
            ["push"],
            "Cannot push because no git remote is configured for this repository.",
          );
        }
        yield* executeGit(
          "GitCore.pushCurrentBranch.pushWithUpstream",
          cwd,
          ["push", "--", publishRemoteName, `HEAD:refs/heads/${branch}`],
          { timeoutMs: 15 * 60_000 },
        );
        return {
          status: "pushed" as const,
          branch,
          upstreamBranch: `${publishRemoteName}/${branch}`,
          setUpstream: yield* recordPushedUpstream(cwd, branch, publishRemoteName),
        };
      }

      const currentUpstream = yield* resolveCurrentUpstream(cwd).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (currentUpstream) {
        if (!isAliasOfUpstreamHead(branch, currentUpstream)) {
          const remoteName = yield* resolvePushRemoteName(cwd, branch, currentUpstream.remoteName);
          const mergeBaseKey = `branch.${branch}.gh-merge-base`;
          const configuredBase = yield* runGitStdout(
            "GitCore.pushCurrentBranch.readMergeBase",
            cwd,
            ["config", "--get", "--", mergeBaseKey],
            true,
          );
          if (!configuredBase.trim())
            yield* writeConfigValue(
              "GitCore.pushCurrentBranch.recordMergeBase",
              cwd,
              mergeBaseKey,
              currentUpstream.upstreamBranch,
            );
          yield* executeGit(
            "GitCore.pushCurrentBranch.pushOwnBranch",
            cwd,
            ["push", "--", remoteName!, `HEAD:refs/heads/${branch}`],
            { timeoutMs: 15 * 60_000 },
          );
          return {
            status: "pushed" as const,
            branch,
            upstreamBranch: `${remoteName}/${branch}`,
            setUpstream: yield* recordPushedUpstream(cwd, branch, remoteName!),
          };
        }
        yield* executeGit(
          "GitCore.pushCurrentBranch.pushUpstream",
          cwd,
          [
            "push",
            "--",
            currentUpstream.remoteName,
            `HEAD:refs/heads/${currentUpstream.upstreamBranch}`,
          ],
          { timeoutMs: 15 * 60_000 },
        );
        return {
          status: "pushed" as const,
          branch,
          upstreamBranch: currentUpstream.upstreamRef,
          setUpstream: false,
        };
      }

      yield* executeGit("GitCore.pushCurrentBranch.push", cwd, ["push"], {
        timeoutMs: 15 * 60_000,
      });
      return {
        status: "pushed" as const,
        branch,
        ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
        setUpstream: false,
      };
    });

  const pullCurrentBranch: GitCoreShape["pullCurrentBranch"] = (cwd) =>
    Effect.gen(function* () {
      const details = yield* statusDetails(cwd);
      const branch = details.branch;
      if (!branch) {
        return yield* createGitCommandError(
          "GitCore.pullCurrentBranch",
          cwd,
          ["pull", "--ff-only"],
          "Cannot pull from detached HEAD.",
        );
      }
      if (!details.hasUpstream) {
        return yield* createGitCommandError(
          "GitCore.pullCurrentBranch",
          cwd,
          ["pull", "--ff-only"],
          "Current branch has no upstream configured. Push with upstream first.",
        );
      }
      const beforeSha = yield* runGitStdout(
        "GitCore.pullCurrentBranch.beforeSha",
        cwd,
        ["rev-parse", "HEAD"],
        true,
      ).pipe(Effect.map((stdout) => stdout.trim()));
      // Serialized with automatic default-branch pulls in other F5 profiles.
      yield* withRepositoryLock(
        "GitCore.pullCurrentBranch",
        cwd,
        // HEAD before and after decides the result, so the output is not needed. A large
        // fast-forward's diffstat can exceed the output cap, which must not fail a pull Git applied.
        executeGit("GitCore.pullCurrentBranch.pull", cwd, ["pull", "--ff-only"], {
          timeoutMs: 30_000,
          fallbackErrorMessage: "git pull failed",
          onStdoutChunk: discardOutputChunk,
          onStderrChunk: discardOutputChunk,
        }),
      );
      const afterSha = yield* runGitStdout(
        "GitCore.pullCurrentBranch.afterSha",
        cwd,
        ["rev-parse", "HEAD"],
        true,
      ).pipe(Effect.map((stdout) => stdout.trim()));

      const refreshed = yield* statusDetails(cwd);
      return {
        status: beforeSha.length > 0 && beforeSha === afterSha ? "skipped_up_to_date" : "pulled",
        branch,
        upstreamBranch: refreshed.upstreamRef,
      };
    });

  const readRangeContext: GitCoreShape["readRangeContext"] = (cwd, baseBranch) =>
    Effect.gen(function* () {
      const primaryRemoteName = yield* resolvePrimaryRemoteName(cwd).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      const remoteRangeBase =
        primaryRemoteName &&
        !baseBranch.startsWith(`${primaryRemoteName}/`) &&
        (yield* remoteBranchExists(cwd, primaryRemoteName, baseBranch).pipe(
          Effect.catch(() => Effect.succeed(false)),
        ))
          ? `refs/remotes/${primaryRemoteName}/${baseBranch}`
          : baseBranch;
      const commitRange = `${remoteRangeBase}..HEAD`;
      // PR content is the change introduced since the merge base. A two-dot tree diff also
      // includes changes made only on a base branch that moved after the feature branched.
      const diffRange = `${remoteRangeBase}...HEAD`;
      const [commitSummary, diffSummary, diffPatch] = yield* Effect.all(
        [
          runGitStdout("GitCore.readRangeContext.log", cwd, [
            "log",
            "--oneline",
            "--end-of-options",
            commitRange,
            "--",
          ]),
          runGitStdout("GitCore.readRangeContext.diffStat", cwd, [
            "-c",
            "diff.relative=false",
            "diff",
            "--stat",
            "--end-of-options",
            diffRange,
            "--",
          ]),
          runGitStdout("GitCore.readRangeContext.diffPatch", cwd, [
            "-c",
            "diff.relative=false",
            "diff",
            "--patch",
            "--find-renames",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--minimal",
            "--end-of-options",
            diffRange,
            "--",
          ]),
        ],
        { concurrency: "unbounded" },
      );

      return {
        commitSummary,
        diffSummary,
        diffPatch,
      };
    });

  const readConfigValue: GitCoreShape["readConfigValue"] = (cwd, key) =>
    runGitStdout("GitCore.readConfigValue", cwd, ["config", "--get", "--", key], true).pipe(
      Effect.map((stdout) => stdout.trim()),
      Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
    );

  const listBranches: GitCoreShape["listBranches"] = (input) =>
    Effect.gen(function* () {
      if (!(yield* fileSystem.exists(input.cwd).pipe(Effect.orElseSucceed(() => false))))
        return { branches: [], isRepo: false, hasOriginRemote: false, worktreeMissing: true };

      const metadata = yield* readStatusStaticMetadata(input.cwd).pipe(
        Effect.orElseSucceed(
          (): StatusStaticMetadata => ({
            commonDir: input.cwd,
            remoteNames: [],
            primaryRemoteName: null,
            defaultBranchName: null,
          }),
        ),
      );
      const commonDir = yield* canonicalPath(metadata.commonDir);
      refRepositoryByCwd.delete(input.cwd);
      refRepositoryByCwd.set(input.cwd, commonDir);
      if (refRepositoryByCwd.size > 256)
        refRepositoryByCwd.delete(refRepositoryByCwd.keys().next().value!);
      const scanRefs = Effect.gen(function* () {
        const refs = yield* executeGit(
          "GitCore.listBranches.refs",
          input.cwd,
          [
            "for-each-ref",
            "--format=%(refname)%09%(symref)%09%(committerdate:unix)",
            "refs/heads/",
            "refs/remotes/",
          ],
          { timeoutMs: 15_000, allowNonZeroExit: true },
        );
        if (refs.code !== 0) {
          if (refs.stderr.toLowerCase().includes("not a git repository"))
            return { refs, worktrees: [] };
          return yield* createGitCommandError(
            "GitCore.listBranches",
            input.cwd,
            [],
            refs.stderr || "Git ref scan failed",
          );
        }
        const worktrees = yield* listWorktrees(input.cwd);
        return { refs, worktrees };
      });
      let { refs, worktrees } = yield* branchRefsCache.get(commonDir, scanRefs, input.refresh);
      if (refs.code !== 0) return { branches: [], isRepo: false, hasOriginRemote: false };
      // HEAD is checkout-local, unlike the ref snapshot shared by a repository.
      const current = yield* executeGit(
        "GitCore.listBranches.currentBranch",
        input.cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      const currentRef = current.code === 0 ? current.stdout.trim() : null;
      const currentBranch = currentRef ? branchNameFromHeadRef(currentRef) : null;
      // Shells and agents can create branches without going through executeGit.
      // A fresh HEAD missing from the shared snapshot must trigger a fresh scan.
      if (
        currentRef &&
        !refs.stdout.split("\n").some((line) => line.split("\t")[0] === currentRef)
      ) {
        branchRefsCache.invalidate(commonDir);
        ({ refs, worktrees } = yield* branchRefsCache.get(commonDir, scanRefs));
      }
      const worktreeMap = new Map<string, string>();
      const present = yield* Effect.forEach(
        worktrees,
        (entry) =>
          inspectionSemaphore
            .withPermits(1)(checkoutExists(entry.path))
            .pipe(Effect.map((exists) => (exists && !entry.prunable ? entry : null))),
        { concurrency: 4 },
      );
      for (const entry of present) if (entry?.branch) worktreeMap.set(entry.branch, entry.path);
      const defaultBranch =
        metadata.primaryRemoteName === "origin" ? metadata.defaultBranchName : null;
      const recency = new Map<string, number>();
      const branches = refs.stdout
        .split("\n")
        .flatMap((line) => {
          const [ref, symbolic, timestamp] = line.split("\t");
          if (!ref || symbolic) return [];
          const isRemote = ref.startsWith("refs/remotes/");
          const prefix = isRemote ? "refs/remotes/" : "refs/heads/";
          if (!ref.startsWith(prefix)) return [];
          const name = ref.slice(prefix.length);
          if (!name) return [];
          recency.set(name, Number(timestamp) || 0);
          const remote = isRemote
            ? parseRemoteRefWithRemoteNames(name, metadata.remoteNames)
            : null;
          return [
            {
              name,
              current: !isRemote && name === currentBranch,
              isRemote,
              isDefault: !isRemote && name === defaultBranch,
              worktreePath: isRemote ? null : (worktreeMap.get(name) ?? null),
              ...(remote ? { remoteName: remote.remoteName } : {}),
            },
          ];
        })
        .toSorted((a, b) => {
          const priority = (branch: typeof a) =>
            branch.isRemote ? 3 : branch.current ? 0 : branch.isDefault ? 1 : 2;
          return (
            priority(a) - priority(b) ||
            (recency.get(b.name) ?? 0) - (recency.get(a.name) ?? 0) ||
            a.name.localeCompare(b.name)
          );
        });
      return { branches, isRepo: true, hasOriginRemote: metadata.remoteNames.length > 0 };
    }).pipe(
      // Without Git installed no folder can be a repository; other spawn failures still surface.
      Effect.catchIf(isMissingGitExecutable, () =>
        Effect.succeed({ branches: [], isRepo: false, hasOriginRemote: false }),
      ),
    );

  const initializeSubmodules = (
    worktreePath: string,
    submodules?: import("@t3tools/contracts").WorktreeSubmodules,
    progress?: GitWorktreeProgress,
  ) =>
    Effect.gen(function* () {
      if (submodules === "none") {
        progress?.onSubmodulesFinished?.({ status: "skipped", detail: "disabled in settings" });
        return;
      }
      const gitmodules = yield* fileSystem
        .exists(`${worktreePath}/.gitmodules`)
        .pipe(Effect.catch(() => Effect.succeed(false)));
      if (!gitmodules) {
        progress?.onSubmodulesFinished?.({ status: "skipped", detail: "none" });
        return;
      }
      progress?.onSubmodulesStarted?.();
      const lines = makeProgressLineSplitter((line) => progress?.onSubmoduleLine?.(line));
      const clock = yield* Clock.Clock;
      const idleTimeoutMs = 5 * 60_000;
      let lastActivity = clock.currentTimeMillisUnsafe();
      const onOutput = (chunk: Uint8Array) => {
        if (chunk.byteLength > 0) lastActivity = clock.currentTimeMillisUnsafe();
      };
      const awaitStall: Effect.Effect<never, GitCommandError> = Effect.suspend(() => {
        const remaining = idleTimeoutMs - (clock.currentTimeMillisUnsafe() - lastActivity);
        return remaining > 0
          ? Effect.sleep(remaining).pipe(Effect.andThen(awaitStall))
          : Effect.fail(
              createGitCommandError(
                "GitCore.createWorktree.submodules",
                worktreePath,
                ["submodule", "update"],
                "Submodule initialization stalled: no output for 5 minutes.",
              ),
            );
      });
      // Registering submodule URLs writes the shared config; the clones that follow do not.
      yield* writeSharedConfig("GitCore.createWorktree.initSubmodules", worktreePath, [
        "submodule",
        "init",
      ]).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            // Waiting for the shared-config lock is not clone inactivity.
            lastActivity = clock.currentTimeMillisUnsafe();
            return executeGit(
              "GitCore.createWorktree.submodules",
              worktreePath,
              [
                ...gitConfigArgs([["protocol.file.allow", "never"]]),
                "submodule",
                "update",
                "--init",
                // Also when no UI listens: activity keeps a healthy clone alive.
                "--progress",
                ...((submodules ?? "recursive") === "recursive" ? ["--recursive"] : []),
              ],
              {
                // Bound inactivity rather than the total size-dependent clone time.
                timeoutMs: null,
                fallbackErrorMessage: "Unable to initialize worktree submodules",
                onStdoutChunk: onOutput,
                onStderrChunk: (chunk) => {
                  onOutput(chunk);
                  lines(chunk);
                },
              },
            ).pipe(Effect.raceFirst(awaitStall));
          }),
        ),
        Effect.tap(() =>
          Effect.sync(() => progress?.onSubmodulesFinished?.({ status: "done", detail: null })),
        ),
        Effect.catch((error) =>
          Effect.sync(() =>
            progress?.onSubmodulesFinished?.({ status: "warning", detail: error.message }),
          ).pipe(
            Effect.andThen(
              Effect.logWarning("Worktree created, but submodule initialization failed", {
                error: error.message,
              }),
            ),
          ),
        ),
      );
    });

  /** Runs a shared-repository mutation under the cross-profile lock for `cwd`'s repository. */
  const withRepositoryLock = <A>(
    operation: string,
    cwd: string,
    effect: Effect.Effect<A, GitCommandError>,
    mode: "user" | "background" = "user",
  ): Effect.Effect<A, GitCommandError> =>
    resolveCommonDir(cwd).pipe(
      Effect.flatMap((commonDir) =>
        withRepositoryLifecycleLock(baseDir, commonDir, effect, { mode }),
      ),
      Effect.mapError((error) =>
        Schema.is(GitCommandError)(error)
          ? error
          : createGitCommandError(operation, cwd, [], error.message, error),
      ),
    );

  const allocateWorktreePath: GitCoreShape["allocateWorktreePath"] = ({ cwd, branch }) =>
    Effect.gen(function* () {
      const settings = yield* readWorktreesSettings;
      const directory = allocationWorktreesDirectory(settings.worktreesDirectory, worktreesDir);
      if (directory === null)
        return yield* createGitCommandError(
          "GitCore.allocateWorktreePath",
          cwd,
          [],
          "The worktree location must be an absolute folder on this machine, not a drive root. Change it in Settings → Storage.",
        );
      const root = yield* canonicalPath(directory);
      if (isFilesystemRoot(root))
        return yield* createGitCommandError(
          "GitCore.allocateWorktreePath",
          cwd,
          [],
          "The worktree location must not resolve to a drive root. Change it in Settings → Storage.",
        );
      const common = yield* canonicalPath(yield* resolveCommonDir(cwd));
      const repository = basename(common) === ".git" ? basename(dirname(common)) : basename(common);
      const target = joinPath(
        directory,
        `${worktreePathSlug(repository)}-${repositoryIdentityHash(common).slice(0, 12)}`,
        `${worktreePathSlug(branch)}-${createHash("sha256").update(branch).digest("hex").slice(0, 8)}`,
      );
      if (worktreePathExceedsWindowsLimit(target))
        return yield* createGitCommandError(
          "GitCore.allocateWorktreePath",
          cwd,
          [],
          "The new worktree path exceeds the Windows limit of 180 UTF-16 code units.",
        );
      const canonical = yield* canonicalPath(target);
      if (canonical === root || !pathContains(root, canonical))
        return yield* createGitCommandError(
          "GitCore.allocateWorktreePath",
          cwd,
          [],
          "The allocated worktree path escapes this profile's managed root.",
        );
      return target;
    });

  const isValidBranchName: GitCoreShape["isValidBranchName"] = (name) =>
    isUnsafeRefArgument(name)
      ? Effect.succeed(false)
      : executeGit("GitCore.isValidBranchName", baseDir, ["check-ref-format", "--branch", name], {
          allowNonZeroExit: true,
        }).pipe(Effect.map((result) => result.code === 0));

  const createWorktree: GitCoreShape["createWorktree"] = (input) =>
    Effect.gen(function* () {
      if (input.newBranch) {
        input = {
          ...input,
          newBranch: yield* resolveLegacyPlaceholderBranch(
            { branchExists },
            input.cwd,
            input.newBranch,
          ),
        };
      }
      let targetBranch = input.newBranch ?? input.branch;
      const baseRefName = input.baseRefName ?? input.branch;
      // worktree add can invoke git branch internally; a terminator before
      // the path does not protect the new branch argument passed to that command.
      if (isUnsafeRefArgument(targetBranch) || isUnsafeRefArgument(baseRefName)) {
        return yield* createGitCommandError(
          "GitCore.createWorktree",
          input.cwd,
          [],
          "Invalid worktree ref name.",
        );
      }
      const worktreePath =
        input.path ?? (yield* allocateWorktreePath({ cwd: input.cwd, branch: targetBranch }));
      const operationId = input.preparation?.operationId ?? crypto.randomUUID();
      const create = Effect.gen(function* () {
        if (input.resolveAvailableNewBranch && input.newBranch) {
          const available = yield* resolveAvailableBranchName(input.cwd, input.newBranch);
          input = { ...input, newBranch: available };
          targetBranch = available;
        }
        const resolvedBase = yield* runGitStdout(
          "GitCore.createWorktree.verifyBaseRef",
          input.cwd,
          ["rev-parse", "--verify", "--end-of-options", `${baseRefName}^{commit}`],
          true,
        ).pipe(
          Effect.filterOrFail(
            (stdout) => /^[0-9a-f]{40,64}$/iu.test(stdout.trim()),
            () =>
              createGitCommandError(
                "GitCore.createWorktree.verifyBaseRef",
                input.cwd,
                ["rev-parse", "--verify", "--end-of-options", `${baseRefName}^{commit}`],
                `Cannot resolve worktree base ref '${baseRefName}'.`,
              ),
          ),
        );
        const progress = input.progress;
        // `worktree add` has no --progress flag: GIT_PROGRESS_DELAY=0 makes git
        // print checkout progress even though stderr is a pipe. A new branch is created
        // beforehand, so a held config lock cannot fail the checkout after creating it.
        const args = ["worktree", "add", "--", worktreePath, input.newBranch ?? baseRefName];
        // Reject occupied targets under the lifecycle lock before allocating ownership.
        const existedBefore = yield* fileSystem
          .exists(worktreePath)
          .pipe(Effect.orElseSucceed(() => true));
        const target = yield* canonicalPath(worktreePath);
        const settings = yield* readWorktreesSettings;
        const managedDirectories = managedWorktreesDirectories(settings, worktreesDir);
        const managedRoots = yield* managedWorktreesRoots;
        // Explicit paths remain supported, but a symlink may never redirect a managed allocation.
        if (
          managedDirectories.some((root) =>
            pathContains(resolvePath(root), resolvePath(worktreePath)),
          ) &&
          !managedRoots.some((root) => target !== root && pathContains(root, target))
        )
          return yield* createGitCommandError(
            "GitCore.createWorktree",
            input.cwd,
            [],
            "The worktree target escapes the managed root.",
          );
        if (!input.preparation?.replaceMissing && worktreePathExceedsWindowsLimit(worktreePath))
          return yield* createGitCommandError(
            "GitCore.createWorktree",
            input.cwd,
            [],
            "The new worktree path exceeds the Windows limit of 180 UTF-16 code units.",
          );
        if (existedBefore)
          return yield* createGitCommandError(
            "GitCore.createWorktree",
            input.cwd,
            [],
            "The worktree target is occupied. Existing files were kept; inspect the checkout before retrying.",
          );
        if (input.preparation?.replaceMissing) {
          const previous = yield* preparations
            .latest(target)
            .pipe(
              Effect.mapError((error) =>
                createGitCommandError("GitCore.createWorktree", input.cwd, [], error.message),
              ),
            );
          if (
            previous &&
            previous.owner === input.preparation.owner &&
            !["completed", "skipped"].includes(previous.phase)
          )
            yield* preparations
              .update(previous, {
                phase: "skipped",
                error: "Explicit recovery replaced a verified missing checkout.",
              })
              .pipe(
                Effect.mapError((error) =>
                  createGitCommandError("GitCore.createWorktree", input.cwd, [], error.message),
                ),
              );
        }
        const receipt = yield* preparations
          .allocate({
            operationId,
            repositoryIdentity: yield* canonicalPath(yield* resolveCommonDir(input.cwd)),
            projectIdentity: yield* canonicalPath(input.preparation?.projectCwd ?? input.cwd),
            owner: input.preparation?.owner ?? `raw:${targetBranch}`,
            requestedBase: input.preparation?.requestedBase ?? input.branch,
            baseOid: resolvedBase.trim(),
            path: target,
            branch: targetBranch,
            namingIntent:
              input.preparation?.namingIntent ?? (input.newBranch ? "temporary" : "existing"),
            setupIdentity: input.preparation?.setupIdentity ?? null,
            runSetupScript: input.preparation?.runSetupScript ?? false,
          })
          .pipe(
            Effect.mapError((error) =>
              createGitCommandError("GitCore.createWorktree", input.cwd, [], error.message, error),
            ),
          );
        let claimed = false;
        const claim = () => {
          if (claimed) return;
          claimed = true;
          progress?.onWorktreeClaimed?.(worktreePath);
        };
        const newBranch = input.newBranch;
        const branchExistedBefore = newBranch ? yield* branchExists(input.cwd, newBranch) : false;
        // Undoes a failed or interrupted checkout, and the branch made for it when this call
        // created it and nothing has moved it since, so a retry does not find the name taken.
        const releaseFailedCheckout = Effect.gen(function* () {
          if (yield* checkoutExists(worktreePath)) return claim();
          yield* releaseFailedWorktreeAllocation(receipt, input.cwd, worktreePath);
          if (!newBranch || branchExistedBefore) return;
          if ((yield* resolveCommit(input.cwd, `refs/heads/${newBranch}`)) !== resolvedBase.trim())
            return;
          // Under a held config lock `branch -D` deletes the ref, keeps its config section and
          // still succeeds, so the section goes first through a write that retries.
          yield* writeSharedConfig("GitCore.createWorktree.removeBranchConfig", input.cwd, [
            "config",
            "--remove-section",
            "--",
            `branch.${newBranch}`,
          ]).pipe(Effect.ignore);
          yield* withSharedConfigLock(
            input.cwd,
            runGit("GitCore.createWorktree.deleteBranch", input.cwd, [
              "branch",
              "-D",
              "--",
              newBranch,
            ]),
          );
        }).pipe(Effect.ignoreCause({ log: true }));
        const checkout = executeGit("GitCore.createWorktree", input.cwd, args, {
          timeoutMs: 300_000,
          fallbackErrorMessage: "git worktree add failed",
          ...(progress
            ? {
                env: { ...process.env, GIT_PROGRESS_DELAY: "0", LC_ALL: "C" },
                onStderrChunk: makeProgressLineSplitter((line) => {
                  // "Preparing worktree" is printed once git has registered the path.
                  if (line.startsWith("Preparing worktree")) claim();
                  const checkout = parseCheckoutProgressLine(line);
                  if (checkout) {
                    claim();
                    progress.onCheckoutProgress?.(checkout);
                  }
                }),
              }
            : {}),
        });
        yield* (
          newBranch
            ? createBranchAt("GitCore.createWorktree.createBranch", {
                cwd: input.cwd,
                branch: newBranch,
                startPoint: baseRefName,
              }).pipe(Effect.andThen(checkout))
            : checkout
        ).pipe(
          // Also on interruption: the branch can exist before the checkout does.
          Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : releaseFailedCheckout)),
        );
        yield* preparations
          .update(receipt, { phase: "checkout_created", createdCheckout: true })
          .pipe(
            // Submodule initialization runs outside locks but still owns the checkout.
            // The mark says what is running, so a restart during it is not
            // taken for a setup script that was cut off.
            Effect.flatMap((created) =>
              preparations.update(created, {
                phase: "setup_running",
                result: SUBMODULES_INITIALIZING,
              }),
            ),
            Effect.mapError((error) =>
              createGitCommandError("GitCore.createWorktree", input.cwd, [], error.message, error),
            ),
          );
        // A successful add proves that this operation created the checkout.
        claim();
        const location = settings.worktreesDirectory;
        const locationRoot = allocationWorktreesDirectory(location, worktreesDir);
        if (
          location &&
          locationRoot &&
          pathContains(locationRoot, worktreePath) &&
          Option.isSome(settingsService)
        )
          yield* (
            settingsService.value
              .recordWorktreeLocation?.(location)
              .pipe(Effect.ignoreCause({ log: true })) ?? Effect.void
          );
      });
      yield* withWorktreeLifecycleLock(
        worktreePath,
        withRepositoryLock("GitCore.createWorktree", input.cwd, create),
      ).pipe(
        Effect.mapError((error) =>
          Schema.is(GitCommandError)(error)
            ? error
            : createGitCommandError("GitCore.createWorktree", input.cwd, [], error.message),
        ),
      );

      const finishInitialization = (error: string | null) =>
        withWorktreeLifecycleLock(
          worktreePath,
          Effect.gen(function* () {
            const receipt = yield* preparations.latest(yield* canonicalPath(worktreePath));
            if (
              !receipt ||
              receipt.operationId !== operationId ||
              receipt.phase !== "setup_running"
            )
              return yield* createGitCommandError(
                "GitCore.createWorktree",
                input.cwd,
                [],
                "Preparation changed during submodule initialization.",
              );
            yield* preparations.update(receipt, {
              phase: error
                ? "setup_failed"
                : input.preparation?.runSetupScript
                  ? "checkout_created"
                  : "skipped",
              error,
              result: error ? null : JSON.stringify({ path: worktreePath, branch: targetBranch }),
            });
          }),
        ).pipe(
          Effect.mapError((error) =>
            Schema.is(GitCommandError)(error)
              ? error
              : createGitCommandError("GitCore.createWorktree", input.cwd, [], error.message),
          ),
        );
      yield* initializeSubmodules(worktreePath, input.submodules, input.progress).pipe(
        Effect.onExit((exit) =>
          exit._tag === "Failure"
            ? finishInitialization(SUBMODULES_UNFINISHED).pipe(Effect.ignoreCause({ log: true }))
            : Effect.void,
        ),
      );
      yield* finishInitialization(null);
      return {
        worktree: {
          path: worktreePath,
          branch: targetBranch,
        },
      };
    });

  const resolveCommit: GitCoreShape["resolveCommit"] = (cwd, revision) =>
    executeGit(
      "GitCore.resolveCommit",
      cwd,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => {
        const sha = result.stdout.trim();
        return result.code === 0 && /^[0-9a-f]{40,64}$/iu.test(sha) ? sha : null;
      }),
    );

  const OPERATION_MARKERS = [
    ["MERGE_HEAD", "merge"],
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["BISECT_LOG", "bisect"],
  ] as const;

  const readOperationInProgress: GitCoreShape["readOperationInProgress"] = (cwd) =>
    Effect.forEach(
      OPERATION_MARKERS,
      ([marker, operation]) =>
        runGitStdout("GitCore.readOperationInProgress", cwd, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          marker,
        ]).pipe(
          Effect.flatMap((stdout) => fileSystem.exists(stripPathTerminator(stdout))),
          Effect.map((present) => (present ? operation : null)),
          Effect.mapError((error) =>
            Schema.is(GitCommandError)(error)
              ? error
              : createGitCommandError(
                  "GitCore.readOperationInProgress",
                  cwd,
                  [],
                  "Cannot inspect operation markers.",
                  error,
                ),
          ),
        ),
      { concurrency: 4 },
    ).pipe(Effect.map((found) => found.find((operation) => operation !== null) ?? null));

  const inspectCheckoutIdentity: GitCoreShape["inspectCheckoutIdentity"] = (cwd) =>
    inspectionSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const { stdout: root } = yield* executeGit(
          "GitCore.inspectCheckoutIdentity",
          cwd,
          ["rev-parse", "--path-format=absolute", "--show-toplevel"],
          { env: { LC_ALL: "C" } },
        );
        const symbolic = yield* executeGit(
          "GitCore.inspectCheckoutIdentity",
          cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          { allowNonZeroExit: true },
        );
        if (symbolic.code !== 0 && symbolic.code !== 1)
          return yield* createGitCommandError(
            "GitCore.inspectCheckoutIdentity",
            cwd,
            [],
            "Cannot inspect symbolic HEAD.",
          );
        return {
          canonicalRoot: yield* canonicalPath(stripPathTerminator(root)),
          commonDir: yield* canonicalPath(yield* resolveCommonDir(cwd)),
          branch: symbolic.code === 0 ? branchNameFromHeadRef(symbolic.stdout) : null,
        };
      }),
    );

  const wasWorktreeBranchRenamed: NonNullable<GitCoreShape["wasWorktreeBranchRenamed"]> = ({
    cwd,
    previousBranch,
    branch,
  }) =>
    Effect.gen(function* () {
      const identity = yield* inspectCheckoutIdentity(cwd);
      if (identity.branch !== branch || identity.canonicalRoot !== (yield* canonicalPath(cwd))) {
        return false;
      }
      if (yield* branchExists(cwd, previousBranch)) return false;
      const branchRef = `refs/heads/${branch}`;
      const rename = `Branch: renamed refs/heads/${previousBranch} to ${branchRef}`;
      const placeholder = previousBranch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const checkoutName = `(refs/heads/)?${placeholder}`;
      // A newer checkout of the placeholder invalidates proof from its earlier use.
      const placeholderTransition = [
        `^Branch: renamed refs/heads/${placeholder} to `,
        `^checkout: moving from ${checkoutName} to `,
        `^checkout: moving from .* to ${checkoutName}$`,
      ].join("|");
      // The destination can inherit old log entries through git branch --copy.
      // Its newest identity change must be the rename the checkout recorded.
      const reflogs = yield* Effect.forEach(
        [
          ["HEAD", placeholderTransition],
          [branchRef, "^(Branch: (renamed|copied) |branch: (Created from|Reset to) )"],
        ] as const,
        ([ref, pattern]) =>
          executeGit(
            "GitCore.wasWorktreeBranchRenamed",
            cwd,
            [
              "log",
              "--walk-reflogs",
              "--format=%gs",
              "--extended-regexp",
              `--grep-reflog=${pattern}`,
              "--max-count=1",
              ref,
              "--",
            ],
            { env: { LC_ALL: "C" }, timeoutMs: 5_000 },
          ),
        { concurrency: 2 },
      );
      if (!reflogs.every(({ stdout }) => stdout.trimEnd() === rename)) return false;
      const current = yield* inspectCheckoutIdentity(cwd);
      return (
        current.branch === branch &&
        current.canonicalRoot === identity.canonicalRoot &&
        current.commonDir === identity.commonDir
      );
    });

  const cleanupSafetyProbe = (
    cwd: string,
    statusTimeoutMs?: number,
  ): ReturnType<GitCoreShape["cleanupSafetyProbe"]> =>
    Effect.gen(function* () {
      const { stdout } = yield* executeGit(
        "GitCore.cleanupSafetyProbe",
        cwd,
        [
          "--no-optional-locks",
          ...gitConfigArgs([["status.showUntrackedFiles", "all"]]),
          "status",
          "--porcelain=2",
          "-z",
          "--untracked-files=all",
          "--ignored=no",
        ],
        { timeoutMs: statusTimeoutMs ?? 30_000 },
      );
      const status = yield* Effect.try({
        try: () => parseCleanupSafetyStatus(stdout),
        catch: () =>
          createGitCommandError(
            "GitCore.cleanupSafetyProbe",
            cwd,
            [],
            "Cannot verify cleanup status.",
          ),
      });
      // Collapsing ignored folders avoids expanding dependency trees into
      // megabytes of status output. A separate pathspec reaches protected
      // files even when their parent directory itself is ignored.
      const ignored = yield* readIgnoredEntries(cwd, ["--directory"], statusTimeoutMs);
      const protectedIgnored = yield* readIgnoredEntries(
        cwd,
        ["--", ":(glob)**/.env", ":(glob)**/.env.*", ":(glob)**/.env/**", ":(glob)**/.env.*/**"],
        statusTimeoutMs,
      );
      return {
        ...status,
        ignoredEntries: [...new Set([...ignored.entries, ...protectedIgnored.entries])],
        ignoredTruncated: ignored.truncated || protectedIgnored.truncated,
      };
    });

  const inspectCheckout: GitCoreShape["inspectCheckout"] = (cwd, options) =>
    fullInspectionSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const root = yield* runGitStdout("GitCore.inspectCheckout", cwd, [
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
        ]);
        const canonicalRoot = yield* canonicalPath(stripPathTerminator(root));
        const commonDir = yield* canonicalPath(yield* resolveCommonDir(cwd));
        // Avoid recursively acquiring the inspection semaphore while listing registrations.
        const listed = yield* readWorktreeEntries(cwd);
        const entries = yield* Effect.forEach(listed, (entry) =>
          canonicalPath(entry.path).pipe(
            Effect.map((canonicalPath) => ({ ...entry, canonicalPath })),
          ),
        );
        const symbolic = yield* executeGit(
          "GitCore.inspectCheckout",
          cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          { allowNonZeroExit: true },
        );
        if (symbolic.code !== 0 && symbolic.code !== 1)
          return yield* createGitCommandError(
            "GitCore.inspectCheckout",
            cwd,
            [],
            "Cannot inspect symbolic HEAD.",
          );
        // Stream the index: ordinary repositories can exceed the buffered output cap.
        // Retain gitlinks, flagged entries for removal checks, and the current partial record.
        const gitlinks: string[] = [];
        const hiddenEntries: Array<{
          mode: string;
          id: string;
          file: string;
        }> = [];
        const verifyHidden = options?.verifyHiddenTrackedChanges === true;
        let hiddenOverflow = false;
        const hiddenOperation = "GitCore.inspectCheckout.hiddenTrackedChanges";
        const sparse =
          verifyHidden &&
          (yield* runGitStdout(hiddenOperation, cwd, [
            "config",
            "--type=bool",
            "--default=false",
            "core.sparseCheckout",
          ])).trim() === "true";
        const indexFingerprint =
          options?.recoveryFingerprint || options?.changesFingerprint ? createHash("sha256") : null;
        const decoder = new TextDecoder();
        let pending = "";
        let absentSparseDirectory: string | undefined;
        yield* git.execute({
          operation: "GitCore.inspectCheckout.submodules",
          cwd,
          args: ["ls-files", "--stage", ...(verifyHidden ? ["-v"] : []), "-z"],
          onStdoutChunk: (chunk) => {
            indexFingerprint?.update(chunk);
            const records = (pending + decoder.decode(chunk, { stream: true })).split("\0");
            pending = records.pop()!;
            for (const taggedEntry of records) {
              if (!taggedEntry) continue;
              const entry = verifyHidden ? taggedEntry.slice(2) : taggedEntry;
              if (entry.startsWith("160000 ")) gitlinks.push(entry.slice(entry.indexOf("\t") + 1));
              else if (verifyHidden && /^[Sa-z] /.test(taggedEntry)) {
                const match = /^(\d+) ([0-9a-f]+) 0\t(.+)$/s.exec(entry);
                if (!match) {
                  hiddenOverflow = true;
                  continue;
                }
                const file = match[3]!;
                // Exclude absent sparse paths before they use the bounded inspection budget.
                // Present S entries still need hashing on Git versions that keep their flags.
                if (sparse && taggedEntry[0]?.toLowerCase() === "s" && !file.includes("\uFFFD")) {
                  if (absentSparseDirectory && file.startsWith(absentSparseDirectory)) continue;
                  try {
                    if (!lstatSync(joinPath(cwd, file), { throwIfNoEntry: false })) {
                      // Index paths are sorted, so a missing directory usually accounts for
                      // a whole run of consecutive files.
                      const parent = file.slice(0, file.lastIndexOf("/") + 1);
                      if (
                        parent &&
                        !lstatSync(joinPath(cwd, parent.slice(0, -1)), { throwIfNoEntry: false })
                      )
                        absentSparseDirectory = parent;
                      continue;
                    }
                  } catch {
                    // Keep paths with inspection errors so the verification fails closed.
                  }
                }
                if (hiddenEntries.length >= 10_000) hiddenOverflow = true;
                else
                  hiddenEntries.push({
                    mode: match[1]!,
                    id: match[2]!,
                    file,
                  });
              }
            }
          },
        });
        if (pending.length || decoder.decode().length)
          return yield* createGitCommandError(
            "GitCore.inspectCheckout",
            cwd,
            [],
            "Incomplete index inspection.",
          );
        const populated = yield* Effect.forEach(
          gitlinks,
          (path) =>
            fileSystem
              .exists(joinPath(cwd, path, ".git"))
              .pipe(
                Effect.mapError((error) =>
                  createGitCommandError("GitCore.inspectCheckout", cwd, [], error.message),
                ),
              ),
          { concurrency: 4 },
        );
        const hasInitializedSubmodules = populated.some(Boolean);
        const safety = yield* cleanupSafetyProbe(cwd, options?.statusTimeoutMs);
        if (hiddenOverflow)
          return yield* createGitCommandError(
            hiddenOperation,
            cwd,
            [],
            "tracked files hidden from Git status exceed the inspection limit",
          );
        if (hiddenEntries.length > 0) {
          const operation = hiddenOperation;
          const fileMode =
            (yield* runGitStdout(operation, cwd, [
              "config",
              "--type=bool",
              "--default=true",
              "core.fileMode",
            ])).trim() === "true";
          const symlinks =
            !hiddenEntries.some(({ mode }) => mode === "120000") ||
            (yield* runGitStdout(operation, cwd, [
              "config",
              "--type=bool",
              "--default=true",
              "core.symlinks",
            ])).trim() === "true";
          const changed = (cause?: unknown) =>
            createGitCommandError(
              operation,
              cwd,
              [],
              "has changes hidden from Git status or an unverifiable hidden tracked path",
              cause,
            );
          const regularFiles = yield* Effect.forEach(
            hiddenEntries,
            (entry) =>
              Effect.gen(function* () {
                // Git uses UTF-8 paths in this interface. An undecodable path cannot be inspected safely.
                if (entry.file.includes("\uFFFD")) return yield* changed();
                const path = joinPath(cwd, entry.file);
                const info = yield* Effect.tryPromise({
                  try: () => inspectPath(path),
                  catch: changed,
                });
                if (info.isSymbolicLink() && entry.mode === "120000") {
                  const target = yield* Effect.tryPromise({
                    try: () => readlink(path, { encoding: "buffer" }),
                    catch: changed,
                  });
                  const id = createHash(entry.id.length === 64 ? "sha256" : "sha1")
                    .update("blob " + target.length + "\0")
                    .update(target)
                    .digest("hex");
                  if (id !== entry.id) return yield* changed();
                  return null;
                } else if (info.isFile()) {
                  if (entry.mode === "120000" && symlinks) return yield* changed();
                  if (
                    entry.mode !== "120000" &&
                    fileMode &&
                    ((info.mode & 0o100) !== 0) !== (entry.mode === "100755")
                  )
                    return yield* changed();
                  if (/[\r\n]/.test(entry.file)) return yield* changed();
                  return entry;
                } else return yield* changed();
              }),
            { concurrency: 8 },
          );
          for (const noFilters of [false, true]) {
            const batch = regularFiles
              .filter((entry) => entry !== null)
              .filter((entry) => (entry.mode === "120000") === noFilters);
            if (batch.length === 0) continue;
            const result = yield* git.execute({
              operation,
              cwd,
              args: ["hash-object", ...(noFilters ? ["--no-filters"] : []), "--stdin-paths"],
              // A leading quote makes Git interpret the input as a C-quoted filename.
              stdin:
                batch.map(({ file }) => (file.startsWith('"') ? "./" + file : file)).join("\n") +
                "\n",
              maxOutputBytes: 1024 * 1024,
            });
            const ids = result.stdout.trimEnd().split("\n");
            if (ids.length !== batch.length || batch.some(({ id }, index) => id !== ids[index]))
              return yield* changed();
          }
        }
        const { hasTrackedChanges, hasUntrackedChanges } = safety;
        const status = indexFingerprint
          ? (yield* executeGit(
              "GitCore.inspectCheckout",
              cwd,
              [
                "--no-optional-locks",
                ...gitConfigArgs([["status.showUntrackedFiles", "all"]]),
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
              ],
              { timeoutMs: options?.statusTimeoutMs ?? 30_000 },
            )).stdout
          : "";
        const changedPaths: string[] = [];
        const untrackedPaths: string[] = [];
        const records = status.split("\0");
        for (let i = 0; i < records.length; i++) {
          const record = records[i]!;
          if (!record) continue;
          changedPaths.push(record.slice(3));
          if (record.startsWith("??")) untrackedPaths.push(record.slice(3));
          if (!record.startsWith("??")) {
            if (/^[RC]|^.[RC]/.test(record)) {
              if (records[i + 1]) changedPaths.push(records[i + 1]!);
              i++;
            }
          }
        }
        const indexDigest = indexFingerprint?.digest() ?? new Uint8Array();
        // Only the changed paths: ignored build output can hold far more files than fit the
        // budget. The index is included so content staged after review is detected too.
        const changesFingerprint = options?.changesFingerprint
          ? yield* Effect.tryPromise({
              try: () => checkoutFingerprint(cwd, changedPaths, indexDigest, status),
              catch: (cause) =>
                createGitCommandError("GitCore.inspectCheckout", cwd, [], String(cause)),
            })
          : null;
        if (options?.recoveryFingerprint && safety.ignoredTruncated)
          return yield* createGitCommandError(
            "GitCore.inspectCheckout",
            cwd,
            [],
            "The ignored-file listing is incomplete; recovery inspection cannot verify all local files.",
          );
        const localFingerprint = options?.recoveryFingerprint
          ? yield* Effect.tryPromise({
              try: () =>
                checkoutFingerprint(
                  cwd,
                  [...changedPaths, ...safety.ignoredEntries],
                  indexDigest,
                  status,
                ),
              catch: (cause) =>
                createGitCommandError("GitCore.inspectCheckout", cwd, [], String(cause)),
            })
          : null;

        const upstream = yield* executeGit(
          "GitCore.inspectCheckout",
          cwd,
          ["rev-parse", "--symbolic-full-name", "@{upstream}"],
          { allowNonZeroExit: true },
        );
        const upstreamRef = upstream.code === 0 ? stripPathTerminator(upstream.stdout) : null;
        const upstreamSha = upstreamRef ? yield* resolveCommit(cwd, upstreamRef) : null;
        const aheadSha = options?.aheadOf
          ? yield* resolveCommit(cwd, options.aheadOf)
          : upstreamSha;
        const aheadCount = aheadSha
          ? Number(
              stripPathTerminator(
                yield* runGitStdout("GitCore.inspectCheckout", cwd, [
                  "rev-list",
                  "--count",
                  "--end-of-options",
                  `${aheadSha}..HEAD`,
                  "--",
                ]),
              ),
            )
          : null;
        return {
          ...(localFingerprint ? { localFingerprint } : {}),
          canonicalRoot,
          commonDir,
          registration: entries.find((entry) => entry.canonicalPath === canonicalRoot) ?? null,
          headSha: yield* resolveCommit(cwd, "HEAD"),
          branch: symbolic.code === 0 ? branchNameFromHeadRef(symbolic.stdout) : null,
          operation: yield* readOperationInProgress(cwd),
          hasInitializedSubmodules,
          hasTrackedChanges,
          hasUntrackedChanges,
          changedPaths,
          untrackedPaths,
          ...(changesFingerprint ? { changesFingerprint } : {}),
          ignoredEntries: safety.ignoredEntries,
          ignoredTruncated: safety.ignoredTruncated,
          upstreamRef,
          upstreamSha,
          aheadCount,
          behindCount: aheadSha
            ? Number(
                stripPathTerminator(
                  yield* runGitStdout("GitCore.inspectCheckout", cwd, [
                    "rev-list",
                    "--count",
                    "--end-of-options",
                    `HEAD..${aheadSha}`,
                    "--",
                  ]),
                ),
              )
            : null,
        };
      }),
    );

  const isAncestor: GitCoreShape["isAncestor"] = (cwd, ancestor, descendant) =>
    executeGit(
      "GitCore.isAncestor",
      cwd,
      ["merge-base", "--is-ancestor", "--", ancestor, descendant],
      {
        allowNonZeroExit: true,
      },
    ).pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? Effect.succeed(true)
          : result.code === 1
            ? Effect.succeed(false)
            : Effect.fail(
                createGitCommandError(
                  "GitCore.isAncestor",
                  cwd,
                  ["merge-base", "--is-ancestor"],
                  result.stderr.trim() || `merge-base exited with ${result.code}`,
                ),
              ),
      ),
    );

  const deleteBranchIfAt: GitCoreShape["deleteBranchIfAt"] = (input) =>
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(input.expectedSha) || /^0+$/.test(input.expectedSha)
      ? Effect.succeed(false)
      : withRepositoryLock(
          "GitCore.deleteBranchIfAt",
          input.cwd,
          Effect.gen(function* () {
            if (
              input.onlyIfUnused &&
              (yield* readWorktreeEntries(input.cwd)).some((entry) => entry.branch === input.branch)
            )
              return false;
            return yield* executeGit(
              "GitCore.deleteBranchIfAt",
              input.cwd,
              [
                "update-ref",
                "--no-deref",
                "-d",
                "--",
                `refs/heads/${input.branch}`,
                input.expectedSha,
              ],
              { allowNonZeroExit: true },
            ).pipe(Effect.map((result) => result.code === 0));
          }),
        );

  const readFileAtRevision: GitCoreShape["readFileAtRevision"] = (input) =>
    executeGit(
      "GitCore.readFileAtRevision",
      input.cwd,
      ["cat-file", "-s", "--", `${input.revision}:${input.path}`],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.flatMap((size) => {
        const bytes = Number(size.stdout.trim());
        if (size.code !== 0 || !Number.isFinite(bytes) || bytes > input.maxBytes) {
          return Effect.succeed(null);
        }
        return executeGit(
          "GitCore.readFileAtRevision",
          input.cwd,
          ["cat-file", "blob", "--", `${input.revision}:${input.path}`],
          { allowNonZeroExit: true },
        ).pipe(Effect.map((blob) => (blob.code === 0 ? blob.stdout : null)));
      }),
    );

  const IGNORED_LISTING_MAX_BYTES = 64 * 1024;
  const readIgnoredEntries = (cwd: string, suffix: ReadonlyArray<string>, timeoutMs = 30_000) =>
    git
      .execute({
        operation: "GitCore.listIgnoredEntries",
        cwd,
        args: ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", ...suffix],
        maxOutputBytes: IGNORED_LISTING_MAX_BYTES,
        timeoutMs,
      })
      .pipe(
        Effect.map((result) => ({
          entries: result.stdout.split("\0").filter((entry) => entry.length > 0),
          truncated: false,
        })),
        Effect.catch((error) =>
          error.detail.includes("output exceeded")
            ? Effect.succeed({ entries: [], truncated: true })
            : Effect.fail(error),
        ),
      );

  const listIgnoredEntries: GitCoreShape["listIgnoredEntries"] = (cwd) =>
    readIgnoredEntries(cwd, ["--directory"]);

  const pruneWorktrees: GitCoreShape["pruneWorktrees"] = (cwd) =>
    withRepositoryLock(
      "GitCore.pruneWorktrees",
      cwd,
      runGit("GitCore.pruneWorktrees", cwd, ["worktree", "prune"]),
    );

  const fetchRemoteBranchCommit: GitCoreShape["fetchRemoteBranchCommit"] = (input) =>
    Effect.gen(function* () {
      const remoteName = input.remoteName?.trim() || (yield* resolvePrimaryRemoteName(input.cwd));
      if (remoteName.startsWith("-") || remoteName.includes("\0")) {
        return yield* createGitCommandError(
          "GitCore.fetchRemoteBranchCommit.validateRemote",
          input.cwd,
          ["fetch", remoteName],
          `Invalid remote name '${remoteName}'.`,
        );
      }
      const branch = input.branch.startsWith(`${remoteName}/`)
        ? input.branch.slice(remoteName.length + 1)
        : input.branch;
      yield* executeGit(
        "GitCore.fetchRemoteBranchCommit.validateBranch",
        input.cwd,
        ["check-ref-format", `refs/heads/${branch}`],
        { fallbackErrorMessage: `Invalid remote branch '${input.branch}'` },
      );

      if (input.allowMissingBranch) {
        const probe = yield* executeGit(
          "GitCore.fetchRemoteBranchCommit.probe",
          input.cwd,
          ["ls-remote", "--exit-code", "--heads", "--", remoteName, `refs/heads/${branch}`],
          { allowNonZeroExit: true },
        );
        if (probe.code === 2) return null;
        if (probe.code !== 0) {
          return yield* createGitCommandError(
            "GitCore.fetchRemoteBranchCommit.probe",
            input.cwd,
            ["ls-remote"],
            networkFailureDetail(probe.stderr),
          );
        }
      }

      const fullRefName = `refs/remotes/${remoteName}/${branch}`;
      const fetchArgs = [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        remoteName,
        `+refs/heads/${branch}:${fullRefName}`,
      ];
      const fetchOptions = {
        timeoutMs: 30_000,
        env: {
          ...process.env,
          ...BACKGROUND_GIT_FETCH_ENV,
        },
        fallbackErrorMessage: `Failed to fetch ${remoteName}/${branch}`,
      };
      // Another fetch in this repository, such as the background status poll, can win
      // the race for the remote-tracking ref. The ref is free again by the time a rerun
      // needs it, so retry once before failing.
      const fetchOnce = () =>
        executeGit("GitCore.fetchRemoteBranchCommit.fetch", input.cwd, fetchArgs, {
          ...fetchOptions,
          allowNonZeroExit: true,
        });
      let fetched = yield* fetchOnce();
      if (fetched.code !== 0 && isRefLockFailure(fetched.stderr)) fetched = yield* fetchOnce();
      if (fetched.code !== 0) {
        return yield* createGitCommandError(
          "GitCore.fetchRemoteBranchCommit.fetch",
          input.cwd,
          fetchArgs.map((argument) =>
            argument.includes("://") || argument.includes("@") ? "<remote>" : argument,
          ),
          `${fetchOptions.fallbackErrorMessage}: ${networkFailureDetail(fetched.stderr)} (exit ${fetched.code})`,
        );
      }

      const commit = yield* runGitStdout("GitCore.fetchRemoteBranchCommit.resolve", input.cwd, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${fullRefName}^{commit}`,
      ]).pipe(Effect.map((stdout) => stdout.trim()));
      if (!/^[0-9a-f]{40,64}$/iu.test(commit)) {
        return yield* createGitCommandError(
          "GitCore.fetchRemoteBranchCommit.resolve",
          input.cwd,
          ["rev-parse", "--verify", "--end-of-options", `${fullRefName}^{commit}`],
          `Fetched remote branch '${remoteName}/${branch}' did not resolve to a commit.`,
        );
      }

      return {
        remoteName,
        branch,
        refName: `${remoteName}/${branch}`,
        commit,
      };
    });

  const fetchPullRequestBranch: GitCoreShape["fetchPullRequestBranch"] = (input) =>
    Effect.gen(function* () {
      const remoteName = yield* resolvePrimaryRemoteName(input.cwd);
      if (input.preserveExisting)
        return yield* fetchRemoteBranch({
          cwd: input.cwd,
          remoteName,
          remoteBranch: input.branch,
          remoteRef: `refs/pull/${input.prNumber}/head`,
          localBranch: input.branch,
          preserveExisting: true,
        });
      yield* executeGit(
        "GitCore.fetchPullRequestBranch",
        input.cwd,
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--",
          remoteName,
          `+refs/pull/${input.prNumber}/head:refs/heads/${input.branch}`,
        ],
        {
          fallbackErrorMessage: "git fetch pull request branch failed",
        },
      );
    }).pipe(Effect.asVoid);

  const fetchRemoteBranch: GitCoreShape["fetchRemoteBranch"] = (input) =>
    Effect.gen(function* () {
      yield* runGit("GitCore.fetchRemoteBranch.fetch", input.cwd, [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        input.remoteName,
        `${input.preserveExisting ? "" : "+"}${input.remoteRef ?? `refs/heads/${input.remoteBranch}`}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
      ]);

      const localBranchAlreadyExists = yield* branchExists(input.cwd, input.localBranch);
      if (localBranchAlreadyExists && input.preserveExisting) return;
      const targetRef = `${input.remoteName}/${input.remoteBranch}`;
      if (!localBranchAlreadyExists)
        return yield* createBranchAt("GitCore.fetchRemoteBranch.materialize", {
          cwd: input.cwd,
          branch: input.localBranch,
          startPoint: targetRef,
        });
      yield* withSharedConfigLock(
        input.cwd,
        runGit("GitCore.fetchRemoteBranch.materialize", input.cwd, [
          "branch",
          "--force",
          "--",
          input.localBranch,
          targetRef,
        ]),
      );
    }).pipe(Effect.asVoid);

  const setBranchUpstream: GitCoreShape["setBranchUpstream"] = (input) =>
    writeSharedConfig("GitCore.setBranchUpstream", input.cwd, [
      "branch",
      "--set-upstream-to",
      `${input.remoteName}/${input.remoteBranch}`,
      "--",
      input.branch,
    ]);

  const clearMissingRegistrationUnlocked = (cwd: string, path: string) =>
    Effect.gen(function* () {
      if (yield* checkoutExists(path))
        return yield* createGitCommandError(
          "GitCore.clearMissingRegistration",
          cwd,
          [],
          "The checkout still exists.",
        );
      const target = yield* canonicalPath(path);
      const entry = (yield* listWorktrees(cwd)).find((entry) => entry.canonicalPath === target);
      if (!entry) return;
      if (entry.isMain || entry.locked !== null)
        return yield* createGitCommandError(
          "GitCore.clearMissingRegistration",
          cwd,
          [],
          "The registration is primary or locked.",
        );
      if (yield* checkoutExists(entry.path))
        return yield* createGitCommandError(
          "GitCore.clearMissingRegistration",
          cwd,
          [],
          "The checkout appeared during inspection.",
        );
      yield* executeGit("GitCore.clearMissingRegistration", cwd, [
        "worktree",
        "remove",
        "--force",
        "--",
        entry.path,
      ]);
    });
  const clearMissingRegistration: GitCoreShape["clearMissingRegistration"] = (cwd, path) =>
    withWorktreeLifecycleLock(
      path,
      withRepositoryLock(
        "GitCore.clearMissingRegistration",
        cwd,
        clearMissingRegistrationUnlocked(cwd, path),
      ),
    ).pipe(
      Effect.mapError((error) =>
        Schema.is(GitCommandError)(error)
          ? error
          : createGitCommandError("GitCore.clearMissingRegistration", cwd, [], error.message),
      ),
    );

  const verifyGroupMemberRemoval = (
    path: string,
    identity: string,
    policy?: IgnoredFilesRemovalPolicy,
  ) =>
    Effect.gen(function* () {
      if (
        !(yield* fileSystem
          .exists(path)
          .pipe(Effect.mapError((error) => groupError(path, error.message, error))))
      )
        return;
      const checkout = yield* inspectCheckout(path, { verifyHiddenTrackedChanges: true });
      if (
        checkout.canonicalRoot !== path ||
        checkout.commonDir !== identity ||
        !checkout.branch ||
        !checkout.registration ||
        checkout.registration.isMain ||
        checkout.registration.locked !== null ||
        checkout.operation ||
        checkout.hasInitializedSubmodules ||
        checkout.hasTrackedChanges ||
        checkout.hasUntrackedChanges ||
        checkout.ignoredTruncated ||
        (yield* Effect.promise(() =>
          blockingIgnoredEntriesOnDisk(path, checkout.ignoredEntries, policy),
        )).length > 0
      )
        return yield* groupError(path, "Local changes or checkout state prevent safe removal.");
    });

  const removeWorktreeUnlocked: GitCoreShape["removeWorktree"] = (input) =>
    Effect.gen(function* () {
      const target = yield* canonicalPath(resolvePath(input.cwd, input.path));
      const group = yield* preparations
        .getGroup(target)
        .pipe(Effect.mapError((error) => groupError(target, error.message, error)));
      const memberIgnoredFiles = (path: string) =>
        scopeIgnoredFilesRemovalPolicy(relative(target, path), input.ignoredFiles);
      const runLayoutRemoval =
        group && input.layoutRemove
          ? withRepositoryLifecycleLock(
              baseDir,
              group.projectRoot,
              runApprovedWorktreeLayout(group, input.layoutRemove, ""),
            ).pipe(Effect.mapError((error) => groupError(target, error.message, error)))
          : null;
      if (group && !group.root) {
        const managed = yield* managedWorktreesRoots;
        if (
          group.projectRoot !== (yield* canonicalPath(input.cwd)) ||
          !managed.some((root) => target !== root && pathContains(root, target))
        )
          return yield* groupError(target, "The workspace group owner could not be verified.");
        for (const member of group.members) {
          const owner = yield* preparations
            .latest(member.path)
            .pipe(Effect.mapError((error) => groupError(target, error.message, error)));
          if (
            !owner ||
            owner.owner !== nestedWorktreeOwner(target) ||
            owner.repositoryIdentity !== member.identity ||
            (yield* resolveCommonDir(member.source).pipe(Effect.flatMap(canonicalPath))) !==
              member.identity
          )
            return yield* groupError(
              member.path,
              "Repository worktree ownership could not be verified.",
            );
          yield* verifyGroupMemberRemoval(
            member.path,
            member.identity,
            memberIgnoredFiles(member.path),
          );
        }
        if (
          runLayoutRemoval &&
          (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false)))
        )
          yield* runLayoutRemoval;
        yield* Effect.tryPromise(() => cleanPlainWorktreeLayout(group, false)).pipe(
          Effect.mapError((error) => groupError(target, error.message, error)),
        );
        for (const member of group.members)
          yield* removeWorktree({
            cwd: member.source,
            path: member.path,
            ...(input.ignoredFiles ? { ignoredFiles: memberIgnoredFiles(member.path)! } : {}),
          });
        yield* Effect.tryPromise(() => cleanPlainWorktreeLayout(group, true)).pipe(
          Effect.mapError((error) => groupError(target, error.message, error)),
        );
        yield* preparations
          .deleteGroup(group)
          .pipe(Effect.mapError((error) => groupError(target, error.message, error)));
        return;
      }
      const entry = (yield* listWorktrees(input.cwd)).find(
        (entry) => entry.canonicalPath === target,
      );
      const finishRemoval = Effect.gen(function* () {
        const receipt = yield* preparations.latest(target);
        if (receipt && receipt.phase !== "skipped")
          yield* preparations.update(receipt, {
            phase: "skipped",
            error: "Checkout was safely removed.",
          });
        if (group) yield* preparations.deleteGroup(group);
      }).pipe(
        Effect.mapError((error) =>
          createGitCommandError("GitCore.removeWorktree", input.cwd, [], error.message),
        ),
      );
      const ownedChildren = yield* preparations
        .listByOwner(nestedWorktreeOwner(target))
        .pipe(
          Effect.mapError((error) =>
            createGitCommandError("GitCore.removeWorktree", input.cwd, [], error.message),
          ),
        );
      const children: WorktreePreparationReceipt[] = [];
      const seen = new Set<string>();
      for (const child of ownedChildren) {
        if (seen.has(child.path)) continue;
        seen.add(child.path);
        if (!child.createdCheckout || child.error === "Checkout was safely removed.") continue;
        const current = yield* preparations
          .latest(child.path)
          .pipe(
            Effect.mapError((error) =>
              createGitCommandError("GitCore.removeWorktree", input.cwd, [], error.message),
            ),
          );
        const actual = yield* canonicalPath(child.path);
        const repository = yield* resolveCommonDir(child.projectIdentity).pipe(
          Effect.flatMap(canonicalPath),
        );
        if (
          actual !== child.path ||
          actual === target ||
          !pathContains(target, actual) ||
          current?.operationId !== child.operationId ||
          repository !== child.repositoryIdentity
        ) {
          return yield* createGitCommandError(
            "GitCore.removeWorktree",
            input.cwd,
            [],
            "A nested checkout no longer matches its worktree preparation.",
          );
        }
        children.push(child);
      }
      const verifyChildren = Effect.gen(function* () {
        for (const child of children)
          yield* verifyGroupMemberRemoval(
            child.path,
            child.repositoryIdentity,
            memberIgnoredFiles(child.path),
          );
      });
      const removeChildren = Effect.gen(function* () {
        for (const child of children)
          yield* removeWorktree({
            cwd: child.projectIdentity,
            path: child.path,
            ...(input.ignoredFiles ? { ignoredFiles: memberIgnoredFiles(child.path)! } : {}),
          });
      });
      if (!(yield* checkoutExists(target))) {
        yield* verifyChildren;
        yield* removeChildren;
        yield* clearMissingRegistrationUnlocked(input.cwd, target);
        return yield* finishRemoval;
      }
      if (!entry || entry.isMain || entry.locked !== null)
        return yield* createGitCommandError(
          "GitCore.removeWorktree",
          input.cwd,
          ["worktree", "remove", "--", input.path],
          `The target ${input.path} is not an unlocked linked worktree.`,
        );
      const inspection = yield* inspectCheckout(target, {
        ...(input.discardChanges || children.length > 0 ? { changesFingerprint: true } : {}),
        verifyHiddenTrackedChanges: true,
      });
      if (inspection.hasInitializedSubmodules)
        return yield* createGitCommandError(
          "GitCore.removeWorktree",
          input.cwd,
          [],
          "Initialized submodules prevent safe removal. Deinitialize them after preserving their local work, then retry.",
        );
      const expectedCommon = yield* resolveCommonDir(input.cwd).pipe(Effect.flatMap(canonicalPath));
      const isChild = (entryPath: string) =>
        children.some((child) => pathContains(child.path, resolvePath(target, entryPath)));
      const untrackedPaths = (inspection.untrackedPaths ?? []).filter((entry) => !isChild(entry));
      const hasChanges =
        inspection.hasTrackedChanges ||
        (children.length === 0 ? inspection.hasUntrackedChanges : untrackedPaths.length > 0);
      // Discarding is allowed only for the exact reviewed change set, unchanged since review.
      const discardsReviewedChanges =
        hasChanges &&
        input.discardChanges !== undefined &&
        inspection.changesFingerprint === input.discardChanges.fingerprint &&
        sameStringSet(inspection.changedPaths ?? [], input.discardChanges.paths);
      if (
        inspection.commonDir !== expectedCommon ||
        inspection.canonicalRoot !== target ||
        inspection.registration?.canonicalPath !== target ||
        (inspection.branch === null && input.allowDetachedHead !== true) ||
        inspection.operation !== null ||
        (hasChanges && (!discardsReviewedChanges || children.length > 0)) ||
        inspection.ignoredTruncated ||
        (yield* Effect.promise(() =>
          blockingIgnoredEntriesOnDisk(
            target,
            inspection.ignoredEntries.filter((entry) => !isChild(entry)),
            input.ignoredFiles,
          ),
        )).length > 0
      ) {
        return yield* createGitCommandError(
          "GitCore.removeWorktree",
          input.cwd,
          ["worktree", "remove", "--", input.path],
          "Checkout identity, local changes, or protected ignored files prevent removal.",
        );
      }
      yield* verifyChildren;
      if (runLayoutRemoval && !discardsReviewedChanges) {
        yield* runLayoutRemoval;
        yield* verifyChildren;
        if (!(yield* checkoutExists(target))) {
          yield* removeChildren;
          yield* clearMissingRegistrationUnlocked(input.cwd, target);
          return yield* finishRemoval;
        }
      }
      yield* removeChildren;
      if (discardsReviewedChanges) {
        // Discard exactly the reviewed paths instead of forcing removal: a file
        // an editor or watcher writes after the review stays a local change, and
        // the plain `worktree remove` below then refuses.
        const untracked = new Set(inspection.untrackedPaths ?? []);
        const tracked = (inspection.changedPaths ?? []).filter((path) => !untracked.has(path));
        if (tracked.length > 0)
          yield* executeGit(
            "GitCore.removeWorktree.restore",
            target,
            [
              "--literal-pathspecs",
              "restore",
              "--source=HEAD",
              "--staged",
              "--worktree",
              "--",
              ...tracked,
            ],
            { timeoutMs: 60_000 },
          );
        if (untracked.size > 0)
          yield* executeGit(
            "GitCore.removeWorktree.clean",
            target,
            ["--literal-pathspecs", "clean", "-f", "-q", "--", ...untracked],
            { timeoutMs: 60_000 },
          );
      }
      // Layout hooks and reviewed discards can run between inspection and removal.
      if (runLayoutRemoval || discardsReviewedChanges || children.length > 0)
        yield* inspectCheckout(target, { verifyHiddenTrackedChanges: true });
      const changedDetail = discardsReviewedChanges
        ? "The reviewed changes were discarded, but new local changes appeared, so the worktree was kept."
        : undefined;
      if (gitDeletesWorktreeFiles()) {
        yield* executeGit(
          "GitCore.removeWorktree",
          input.cwd,
          [
            ...gitConfigArgs([["status.showUntrackedFiles", "all"]]),
            "worktree",
            "remove",
            "--",
            entry.path,
          ],
          {
            timeoutMs: 300_000,
            ...(changedDetail ? { fallbackErrorMessage: changedDetail } : {}),
          },
        );
      } else {
        yield* removeWorktreeWithoutFollowingLinks({
          cwd: input.cwd,
          worktreePath: entry.path,
          git: (cwd, args, env) =>
            executeGit("GitCore.removeWorktree", cwd, args, {
              timeoutMs: 300_000,
              // `ls-files --stage` lists every index entry.
              maxOutputBytes: 64 * 1024 * 1024,
              ...(env ? { env } : {}),
            }),
          refuse: (detail, cause) =>
            createGitCommandError(
              "GitCore.removeWorktree",
              input.cwd,
              ["worktree", "remove", "--", input.path],
              detail,
              cause,
            ),
          changedDetail: changedDetail ?? `${input.path} contains modified or untracked files.`,
        });
      }
      // Git has unregistered the worktree, so a leftover link cannot block a
      // retry; log instead of failing.
      if (yield* checkoutExists(target).pipe(Effect.orElseSucceed(() => false))) {
        const removed = yield* Effect.tryPromise(() => removeLeftoverLinks(target)).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("GitCore.removeWorktree: failed to delete leftover links", {
              path: target,
              cause: String(cause),
            }).pipe(Effect.as(true)),
          ),
        );
        if (!removed)
          yield* Effect.logWarning(
            "GitCore.removeWorktree: kept files written after Git removed the worktree",
            { path: target },
          );
      }
      yield* finishRemoval;
    });

  const removeWorktree: GitCoreShape["removeWorktree"] = (input) =>
    withWorktreeLifecycleLock(
      resolvePath(input.cwd, input.path),
      Effect.gen(function* () {
        const target = yield* canonicalPath(resolvePath(input.cwd, input.path));
        const group = yield* preparations.getGroup(target);
        if (group && !group.root) return yield* removeWorktreeUnlocked(input);
        return yield* withRepositoryLock(
          "GitCore.removeWorktree",
          input.cwd,
          removeWorktreeUnlocked(input),
        );
      }),
    ).pipe(
      Effect.mapError((error) =>
        Schema.is(GitCommandError)(error)
          ? error
          : createGitCommandError("GitCore.removeWorktree", input.cwd, [], error.message),
      ),
    );

  const renameBranch: GitCoreShape["renameBranch"] = (input) =>
    Effect.gen(function* () {
      if (input.oldBranch === input.newBranch) {
        return { branch: input.newBranch };
      }
      const targetBranch = yield* resolveAvailableBranchName(input.cwd, input.newBranch);

      // Renaming moves the branch's config section; losing the lock moves the ref without it.
      // A rename cannot be repeated, so it takes its turn but does not retry.
      yield* withSharedConfigLock(
        input.cwd,
        executeGit(
          "GitCore.renameBranch",
          input.cwd,
          ["branch", "-m", "--", input.oldBranch, targetBranch],
          {
            timeoutMs: 10_000,
            fallbackErrorMessage: "git branch rename failed",
          },
        ),
      );

      return { branch: targetBranch };
    });

  // `branch.autoSetupMerge=always` records HEAD's branch as the upstream.
  const createBranch: GitCoreShape["createBranch"] = (input) =>
    withSharedConfigLock(
      input.cwd,
      executeGit("GitCore.createBranch", input.cwd, ["branch", "--", input.branch], {
        timeoutMs: 10_000,
        fallbackErrorMessage: "git branch create failed",
      }),
    ).pipe(Effect.asVoid);

  const resolveCheckoutTarget: GitCoreShape["resolveCheckoutTarget"] = (input) =>
    Effect.gen(function* () {
      // Checkout separates paths with --, so putting it before a branch would
      // change this into a file checkout. Reject option-shaped branch names.
      if (isUnsafeRefArgument(input.branch))
        return yield* createGitCommandError(
          "GitCore.checkoutBranch",
          input.cwd,
          [],
          "Invalid branch name.",
        );
      const [localInputExists, remoteExists] = yield* Effect.all(
        [
          executeGit(
            "GitCore.checkoutBranch.localInputExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/heads/${input.branch}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.code === 0)),
          executeGit(
            "GitCore.checkoutBranch.remoteExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/remotes/${input.branch}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.code === 0)),
        ],
        { concurrency: "unbounded" },
      );

      const localTrackingBranch = remoteExists
        ? yield* executeGit(
            "GitCore.checkoutBranch.localTrackingBranch",
            input.cwd,
            ["for-each-ref", "--format=%(refname:short)\t%(upstream:short)", "refs/heads"],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(
            Effect.map((result) =>
              result.code === 0
                ? parseTrackingBranchByUpstreamRef(result.stdout, input.branch)
                : null,
            ),
          )
        : null;

      const localTrackedBranchCandidate = deriveLocalBranchNameFromRemoteRef(input.branch);
      const localTrackedBranchTargetExists =
        remoteExists && localTrackedBranchCandidate
          ? yield* executeGit(
              "GitCore.checkoutBranch.localTrackedBranchTargetExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${localTrackedBranchCandidate}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(Effect.map((result) => result.code === 0))
          : false;

      const checkoutArgs = localInputExists
        ? ["checkout", input.branch]
        : remoteExists && !localTrackingBranch && localTrackedBranchTargetExists
          ? ["checkout", input.branch]
          : remoteExists && !localTrackingBranch
            ? ["checkout", "--track", input.branch]
            : remoteExists && localTrackingBranch
              ? ["checkout", localTrackingBranch]
              : ["checkout", input.branch];

      const branch = localInputExists
        ? input.branch
        : remoteExists && localTrackingBranch
          ? localTrackingBranch
          : remoteExists && !localTrackedBranchTargetExists
            ? localTrackedBranchCandidate
            : null;
      const ref = localInputExists
        ? `refs/heads/${input.branch}`
        : remoteExists && localTrackingBranch
          ? `refs/heads/${localTrackingBranch}`
          : `refs/remotes/${input.branch}`;
      return { branch, headSha: yield* resolveCommit(input.cwd, ref), checkoutArgs };
    });
  const checkoutBranch: GitCoreShape["checkoutBranch"] = (input, options) =>
    Effect.gen(function* () {
      const target = yield* resolveCheckoutTarget(input);
      if (
        options?.expectedTarget &&
        (target.branch !== options.expectedTarget.branch ||
          target.headSha !== options.expectedTarget.headSha)
      )
        return yield* createGitCommandError(
          "GitCore.checkoutBranch",
          input.cwd,
          [],
          "The target branch changed after workspace verification.",
        );
      // A remote branch with no local counterpart gets its tracking branch created first, so
      // the shared-config lock is held only for that short write, not while files are checked
      // out. A failed checkout removes it again unless Git already switched to it.
      const newTrackingBranch =
        target.checkoutArgs[1] === "--track" && target.branch !== null ? target.branch : null;
      if (newTrackingBranch !== null) {
        yield* withSharedConfigLock(
          input.cwd,
          executeGit(
            "GitCore.checkoutBranch.createTrackingBranch",
            input.cwd,
            ["branch", "--track", "--", newTrackingBranch, input.branch],
            { timeoutMs: 10_000, fallbackErrorMessage: "git branch create failed" },
          ),
        );
      }
      const checkoutArgs =
        newTrackingBranch !== null ? ["checkout", newTrackingBranch] : target.checkoutArgs;
      // Killing a checkout midway (large or LFS repositories) leaves a half-updated tree, so the
      // total time is unbounded. Only inactivity is bounded: a stalled smudge filter or hook
      // would otherwise hold index.lock and block every later Git operation on the repository.
      const clock = yield* Clock.Clock;
      const idleTimeoutMs = CHECKOUT_IDLE_TIMEOUT_MS;
      let lastActivity = clock.currentTimeMillisUnsafe();
      const onOutput = (chunk: Uint8Array) => {
        if (chunk.byteLength > 0) lastActivity = clock.currentTimeMillisUnsafe();
      };
      const awaitStall: Effect.Effect<never, GitCommandError> = Effect.suspend(() => {
        const remaining = idleTimeoutMs - (clock.currentTimeMillisUnsafe() - lastActivity);
        return remaining > 0
          ? Effect.sleep(remaining).pipe(Effect.andThen(awaitStall))
          : Effect.fail(
              createGitCommandError(
                "GitCore.checkoutBranch.checkout",
                input.cwd,
                checkoutArgs,
                `Checkout stalled: no output for ${Math.round(idleTimeoutMs / 60_000)} minutes.`,
              ),
            );
      });
      const checkout = Effect.suspend(() => {
        // Waiting for the shared-config lock is not checkout inactivity.
        lastActivity = clock.currentTimeMillisUnsafe();
        return executeGit(
          "GitCore.checkoutBranch.checkout",
          input.cwd,
          [
            checkoutArgs[0]!,
            "--no-overwrite-ignore",
            // Also when no UI listens: progress keeps a healthy checkout alive.
            "--progress",
            ...checkoutArgs.slice(1),
            "--",
          ],
          {
            timeoutMs: null,
            fallbackErrorMessage: "git checkout failed",
            // Keep diagnostics stable for classification, regardless of the host's locale.
            env: { LC_ALL: "C" },
            onStdoutChunk: onOutput,
            onStderrChunk: onOutput,
          },
        ).pipe(Effect.raceFirst(awaitStall));
      });
      // Removes the tracking branch created above when the checkout never switched to it, so a
      // later switch to the same remote branch does not resolve to a stale local copy.
      const rollbackTrackingBranch = (branch: string) =>
        Effect.gen(function* () {
          const head = yield* executeGit(
            "GitCore.checkoutBranch.rollbackHead",
            input.cwd,
            ["symbolic-ref", "-q", "HEAD"],
            { timeoutMs: 5_000, allowNonZeroExit: true },
          );
          if (head.stdout.trim() === `refs/heads/${branch}`) return;
          const tip = yield* resolveCommit(input.cwd, `refs/heads/${branch}`);
          if (tip === null || tip !== target.headSha) return;
          yield* withSharedConfigLock(
            input.cwd,
            executeGit(
              "GitCore.checkoutBranch.rollbackTrackingBranch",
              input.cwd,
              ["branch", "-D", "--", branch],
              { timeoutMs: 10_000, fallbackErrorMessage: "git branch delete failed" },
            ),
          );
        }).pipe(Effect.ignore);
      // `checkout --track` creates a local branch and records its upstream in the shared config.
      yield* (
        checkoutArgs.includes("--track") ? withSharedConfigLock(input.cwd, checkout) : checkout
      ).pipe(
        Effect.tapError(() =>
          newTrackingBranch !== null ? rollbackTrackingBranch(newTrackingBranch) : Effect.void,
        ),
        Effect.mapError((error) => {
          const files = checkoutConflictFiles(error.detail);
          return files === null
            ? error
            : new GitCommandError({
                ...error,
                checkoutConflict: { cwd: input.cwd, branch: input.branch, files },
              });
        }),
      );

      // Refresh upstream refs in the background so checkout remains responsive.
      if (options?.refreshUpstream !== false)
        yield* launchUpstreamRefresh(input.cwd, refreshCheckedOutBranchUpstream(input.cwd));
    });

  const initRepo: GitCoreShape["initRepo"] = (input) =>
    executeGit("GitCore.initRepo", input.cwd, ["init"], {
      timeoutMs: 10_000,
      fallbackErrorMessage: "git init failed",
    }).pipe(Effect.asVoid);

  const listLocalBranchNames: GitCoreShape["listLocalBranchNames"] = (cwd) =>
    runGitStdout("GitCore.listLocalBranchNames", cwd, [
      "branch",
      "--list",
      "--format=%(refname:short)",
    ]).pipe(
      Effect.map((stdout) =>
        stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      ),
    );

  const listRemotes: GitCoreShape["listRemotes"] = (cwd) =>
    runGitStdout("GitCore.listRemotes", cwd, ["remote", "-v"]).pipe(
      Effect.map((stdout) =>
        [...parseRemoteFetchUrls(stdout)].map(([name, url]) => ({ name, url })),
      ),
    );

  return {
    ...makeMoveSnapshotOperations((cwd, args) => runGitStdout("GitCore.move", cwd, args)),
    status,
    ensureWorktree,
    readWorktreePreparation: (path) =>
      canonicalPath(path).pipe(
        Effect.flatMap(preparations.latest),
        Effect.mapError((error) =>
          createGitCommandError("GitCore.readWorktreePreparation", path, [], error.message),
        ),
      ),
    allocateWorktreePath,
    prepareWorktreeGroup,
    inspectWorktreeGroup,
    prepareObservedWorktreeBranch,
    listProjectRepositoryRoots,
    setProjectRepositoryRoot,
    readWorktreeGroup: (path) =>
      canonicalPath(path).pipe(
        Effect.flatMap(preparations.getGroup),
        Effect.mapError((error) => groupError(path, error.message, error)),
      ),
    isValidBranchName,
    resolveAvailableBranchName,
    fastForwardTo: (cwd, sha, expectedBranch) =>
      withRepositoryLock(
        "GitCore.fastForwardTo",
        cwd,
        Effect.gen(function* () {
          if (expectedBranch !== undefined) {
            const branch = branchNameFromHeadRef(
              yield* runGitStdout("GitCore.fastForwardTo.branch", cwd, ["symbolic-ref", "HEAD"]),
            );
            if (branch !== expectedBranch)
              return yield* createGitCommandError(
                "GitCore.fastForwardTo",
                cwd,
                [],
                "The checked-out branch changed before fast-forwarding.",
              );
          }
          yield* runGit("GitCore.fastForwardTo", cwd, ["merge", "--ff-only", "--", sha]);
        }),
      ),
    initializeWorktreeSubmodules: (path, policy) => initializeSubmodules(path, policy),
    listWorktrees,
    isDirty,
    inspectCheckout,
    inspectCheckoutIdentity,
    wasWorktreeBranchRenamed,
    clearMissingRegistration,
    branchExists,
    statusDetails,
    cleanupSafetyProbe,
    prepareCommitContext,
    commitPrepared,
    commit,
    pushCurrentBranch,
    resolvePushTarget,
    pullCurrentBranch,
    readRangeContext,
    readConfigValue,
    listRemotes,
    listBranches,
    createWorktree,
    hasRemote,
    fetchRemoteBranchCommit,
    fetchPullRequestBranch,
    ensureRemote,
    fetchRemoteBranch,
    setBranchUpstream,
    removeWorktree,
    resolveCommonDir,
    pruneWorktrees,
    resolveCommit,
    readOperationInProgress,
    isAncestor,
    deleteBranchIfAt,
    readFileAtRevision,
    listIgnoredEntries,
    renameBranch,
    createBranch,
    checkoutBranch,
    resolveCheckoutTarget,
    cloneRepository: (input) =>
      git
        .execute({
          operation: "GitCore.cloneRepository",
          cwd: input.cwd,
          args: ["clone", "--progress", "--", input.url, "."],
          timeoutMs: 15 * 60_000,
          maxOutputBytes: 1024 * 1024,
          env: { GIT_PROGRESS_DELAY: "0", LC_ALL: "C" },
          onStderrChunk: input.onProgress,
        })
        .pipe(Effect.asVoid),
    initRepo,
    listLocalBranchNames,
    readDefaultBranch: (cwd) => resolveDefaultBranchName(cwd, "origin"),
    readAdvertisedDefaultBranch,
    drainUpstreamRefreshes: (cwd) =>
      Effect.suspend(() =>
        Effect.forEach([...(upstreamRefreshJobs.get(cwd) ?? [])], Fiber.await, {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    subscribeStatusRefresh: (listener) =>
      Effect.sync(() => {
        statusRefreshListeners.add(listener);
        return () => {
          statusRefreshListeners.delete(listener);
        };
      }),
  } satisfies GitCoreShape;
});

export const GitCoreLive = Layer.effect(GitCore, makeGitCore);
