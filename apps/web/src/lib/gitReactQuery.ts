import type { ProjectId, ThreadId } from "@t3tools/contracts";
import type { GitListBranchesResult, GitStackedAction, GitStatusResult } from "@t3tools/contracts";
import { mutationOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import { ensureNativeApi } from "../nativeApi";
import { rpcQueryContext, rpcQueryMeta, type RpcQueryPriority } from "./rpcQueryContext";
import { hasServerCapability } from "../protocolState";
import { randomUUID } from "./utils";
import { useSyncExternalStore } from "react";

type GitStatusQueryKey = ReturnType<typeof gitStatusQueryOptions>["queryKey"];
const mountedChatCwds = new Map<ThreadId, { cwd: string; queryKey: GitStatusQueryKey }>();
const chatCwdListeners = new Set<() => void>();
const subscribeChatCwds = (listener: () => void) => {
  chatCwdListeners.add(listener);
  return () => {
    chatCwdListeners.delete(listener);
  };
};

export function observeChatGitCwd(threadId: ThreadId, cwd: string, queryKey: GitStatusQueryKey) {
  const observer = { cwd, queryKey };
  mountedChatCwds.set(threadId, observer);
  for (const listener of chatCwdListeners) listener();
  return () => {
    if (mountedChatCwds.get(threadId) !== observer) return;
    mountedChatCwds.delete(threadId);
    for (const listener of chatCwdListeners) listener();
  };
}

export function useObservedChatGitStatus(threadId: ThreadId | null) {
  return useSyncExternalStore(
    subscribeChatCwds,
    () => (threadId ? (mountedChatCwds.get(threadId) ?? null) : null),
    () => null,
  );
}

const GIT_STATUS_STALE_TIME_MS = 5_000;
/** Completion reads local refs even when background polling is disabled. */
export function applyTurnGitStatus(
  queryClient: QueryClient,
  cwd: string,
  status: GitStatusResult,
  environmentId = "local",
): void {
  let branchChanged = false;
  queryClient.setQueriesData<GitStatusResult>(
    { queryKey: gitQueryKeys.status(cwd, environmentId) },
    (previous) => {
      if (!previous) return previous;
      if (previous.branch !== status.branch) {
        branchChanged = true;
        return status;
      }
      const { changeRequest: _changeRequest, ...localStatus } = status;
      return {
        ...localStatus,
        pr: previous.pr,
        ...(previous.changeRequest === undefined ? {} : { changeRequest: previous.changeRequest }),
      };
    },
  );
  if (branchChanged) {
    void queryClient.invalidateQueries({ queryKey: gitQueryKeys.branches(cwd, environmentId) });
  }
}
const GIT_STATUS_REFETCH_INTERVAL_MS = 60_000;
const GIT_BRANCHES_STALE_TIME_MS = 15_000;

export const gitQueryKeys = {
  all: ["git"] as const,
  worktrees: (projectId: ProjectId | null) => ["worktrees", "list", projectId] as const,
  status: (cwd: string | null, environmentId = "local") =>
    environmentId === "local"
      ? (["git", "status", cwd] as const)
      : (["git", "environment", environmentId, "status", cwd] as const),
  branches: (cwd: string | null, environmentId = "local") =>
    environmentId === "local"
      ? (["git", "branches", cwd] as const)
      : (["git", "environment", environmentId, "branches", cwd] as const),
};

export const gitMutationKeys = {
  init: (cwd: string | null, environmentId = "local") =>
    [
      "git",
      "mutation",
      "init",
      cwd,
      ...(environmentId === "local" ? [] : [environmentId]),
    ] as const,
  checkout: (cwd: string | null, environmentId = "local") =>
    [
      "git",
      "mutation",
      "checkout",
      cwd,
      ...(environmentId === "local" ? [] : [environmentId]),
    ] as const,
  runStackedAction: (cwd: string | null, environmentId = "local") =>
    [
      "git",
      "mutation",
      "run-stacked-action",
      cwd,
      ...(environmentId === "local" ? [] : [environmentId]),
    ] as const,
  pull: (cwd: string | null, environmentId = "local") =>
    [
      "git",
      "mutation",
      "pull",
      cwd,
      ...(environmentId === "local" ? [] : [environmentId]),
    ] as const,
  preparePullRequestThread: (cwd: string | null) =>
    ["git", "mutation", "prepare-pull-request-thread", cwd] as const,
};

interface GitAutoRefreshQueryOptionsInput {
  cwd: string | null;
  environmentId?: string | undefined;
  autoRefresh?: boolean;
  staleTimeMs?: number;
  refetchIntervalMs?: number;
}

export function selectChatRepositoryStatus(status: GitStatusResult) {
  return { pr: status.pr, sourceControl: status.sourceControl };
}

export function selectGitWorkingTree(status: GitStatusResult) {
  return status.workingTree;
}

const pendingGitInvalidations = new WeakMap<
  QueryClient,
  Map<string | null, { dirty: boolean; done: Promise<void> }>
>();

export function invalidateGitQueries(
  queryClient: QueryClient,
  input?: { cwd?: string | null; environmentId?: string | undefined },
): Promise<void> {
  const cwd = input?.cwd ?? null;
  const environmentId = input?.environmentId ?? "local";
  const pendingKey = environmentId === "local" ? cwd : environmentId + ":" + cwd;
  let pending = pendingGitInvalidations.get(queryClient);
  if (!pending) {
    pending = new Map();
    pendingGitInvalidations.set(queryClient, pending);
  }
  const existing = pending.get(pendingKey);
  if (existing) {
    existing.dirty = true;
    return existing.done;
  }
  const entry = { dirty: false, done: Promise.resolve() };
  pending.set(pendingKey, entry);
  entry.done = (async () => {
    do {
      entry.dirty = false;
      const queryKeys =
        cwd === null
          ? [environmentId === "local" ? gitQueryKeys.all : ["git", "environment", environmentId]]
          : [gitQueryKeys.status(cwd, environmentId), gitQueryKeys.branches(cwd, environmentId)];
      // Wait for existing reads before the one dirty rerun. A refresh may have
      // finished after those reads captured their upstream metadata.
      const reads = queryClient
        .getQueryCache()
        .findAll({ queryKey: gitQueryKeys.all })
        .filter(
          (query) =>
            query.state.fetchStatus === "fetching" &&
            queryKeys.some((key) => key.every((part, index) => query.queryKey[index] === part)),
        )
        .map((query) => query.promise?.catch(() => undefined));
      await Promise.all(reads);
      await Promise.all(
        queryKeys.map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false }),
        ),
      );
    } while (entry.dirty);
  })().finally(() => {
    if (pending.get(pendingKey) === entry) pending.delete(pendingKey);
  });
  return entry.done;
}

export function gitStatusQueryOptions({
  cwd,
  environmentId = "local",
  autoRefresh = true,
  staleTimeMs,
  refetchIntervalMs,
  includeRemote = autoRefresh,
  refetchOnFocus = "always",
  refetchOnReconnect = "always",
  priority = "refresh-background",
}: GitAutoRefreshQueryOptionsInput & {
  /**
   * false reads local status only, without fetching a stale upstream. Defaults to
   * `autoRefresh`: with automatic refresh off, opening a checkout never fetches either.
   */
  includeRemote?: boolean;
  /** `true` respects `staleTime`; `"always"` refetches on every focus. */
  refetchOnFocus?: boolean | "always";
  refetchOnReconnect?: boolean | "always";
  /** Polling and reconnect refreshes are background reads once a status is loaded. */
  priority?: RpcQueryPriority;
}) {
  return queryOptions({
    // Local-only results stay under their own key so they never stand in for a refreshed status.
    queryKey: includeRemote
      ? gitQueryKeys.status(cwd, environmentId)
      : [...gitQueryKeys.status(cwd, environmentId), "local"],
    queryFn: async (context) => {
      const api = ensureNativeApi();
      if (!cwd) throw new Error("Git status is unavailable.");
      if (includeRemote) {
        const applyInterim = (local: GitStatusResult) => {
          if (context.signal.aborted) return;
          context.client.setQueryData(context.queryKey, (previous: GitStatusResult | undefined) => {
            const cached =
              previous ??
              context.client.getQueryData<GitStatusResult>([
                ...gitQueryKeys.status(cwd, environmentId),
                "local",
              ]);
            return !local.worktreeMissing && cached?.branch === local.branch
              ? { ...local, pr: cached.pr, changeRequest: cached.changeRequest }
              : local;
          });
        };
        if (
          environmentId === "local" &&
          hasServerCapability("git-status-progress") &&
          api.git.onStatusProgress
        ) {
          const progressId = randomUUID();
          let active = true;
          const unsubscribe = api.git.onStatusProgress((event) => {
            if (active && event.progressId === progressId) applyInterim(event.status);
          });
          try {
            return await api.git.status(
              { cwd, environmentId, progressId },
              rpcQueryContext(context),
            );
          } finally {
            active = false;
            unsubscribe();
          }
        }
        const local = await api.git.status(
          { cwd, environmentId, includeRemote: false, includePullRequest: false },
          rpcQueryContext(context),
        );
        if (context.signal.aborted) throw context.signal.reason;
        // Publish the fast local scan while the forge lookup is still in flight.
        applyInterim(local);
      }
      return api.git.status(
        includeRemote ? { cwd, environmentId } : { cwd, environmentId, includeRemote: false },
        rpcQueryContext(context),
      );
    },
    meta: rpcQueryMeta(priority),
    enabled: cwd !== null,
    staleTime: autoRefresh ? (staleTimeMs ?? GIT_STATUS_STALE_TIME_MS) : Infinity,
    refetchOnWindowFocus: autoRefresh ? refetchOnFocus : false,
    refetchOnReconnect: autoRefresh ? refetchOnReconnect : false,
    refetchInterval: autoRefresh ? (refetchIntervalMs ?? GIT_STATUS_REFETCH_INTERVAL_MS) : false,
  });
}

/** Ref lists refresh on connection or invalidation; the status polling interval does not apply. */
export function gitBranchesQueryOptions({
  cwd,
  environmentId = "local",
  autoRefresh = true,
  staleTimeMs,
}: Omit<GitAutoRefreshQueryOptionsInput, "refetchIntervalMs">) {
  return queryOptions({
    queryKey: gitQueryKeys.branches(cwd, environmentId),
    queryFn: async () => {
      const api = ensureNativeApi();
      if (!cwd) throw new Error("Git branches are unavailable.");
      return api.git.listBranches({ cwd, environmentId, refresh: true });
    },
    enabled: cwd !== null,
    staleTime: autoRefresh ? (staleTimeMs ?? GIT_BRANCHES_STALE_TIME_MS) : Infinity,
    gcTime: 30_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: autoRefresh ? "always" : false,
    refetchInterval: false,
  });
}

/**
 * Re-reads local refs (no fetch, no PR lookup). When another branch is checked out than the
 * cached status shows, or HEAD is detached, the status moves to it with remote counts and the
 * PR cleared, so the previous branch and its PR are not shown. The next status refresh fills
 * remote state in. A failed refs read changes nothing: cached refs may be older than status.
 */
export async function refreshCheckedOutGitBranch(
  queryClient: QueryClient,
  cwd: string | null,
  environmentId = "local",
) {
  if (cwd === null) return;
  let refs: GitListBranchesResult;
  try {
    refs = await queryClient.fetchQuery({
      ...gitBranchesQueryOptions({ cwd, environmentId }),
      staleTime: 0,
    });
  } catch {
    return;
  }
  const localRefs = refs.branches.filter((ref) => !ref.isRemote);
  if (!refs.isRepo || refs.worktreeMissing === true || localRefs.length === 0) return;
  // HEAD is read per checkout, so no current local ref means a detached HEAD.
  const branch = localRefs.find((ref) => ref.current)?.name ?? null;
  const statusKey = gitQueryKeys.status(cwd, environmentId);
  for (const queryKey of [statusKey, [...statusKey, "local"]]) {
    const state = queryClient.getQueryState<GitStatusResult>(queryKey);
    const status = state?.data;
    if (!state || !status || status.worktreeMissing === true || status.branch === branch) continue;
    // A status read that started before the refs read must not restore the previous branch.
    await queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData<GitStatusResult>(
      queryKey,
      (current) =>
        !current || current.branch === branch
          ? current
          : {
              ...current,
              branch,
              hasUpstream: false,
              aheadCount: 0,
              behindCount: 0,
              pr: null,
              changeRequest: null,
            },
      // Keep its age, so the moved status refreshes on the usual schedule.
      { updatedAt: state.dataUpdatedAt },
    );
  }
}

const THREAD_PULL_REQUEST_REFRESH_MS = 5 * 60_000;

/**
 * The state of a PR linked to a thread. Shared by sidebar rows and View PR (same key, same
 * cache), outside the `git` key root so git actions do not refetch it. Open PRs refresh every
 * five minutes; merged and closed PRs stop polling.
 */
export function threadPullRequestQueryOptions(input: {
  readonly cwd: string | null;
  readonly url: string;
  readonly enabled?: boolean;
}) {
  return queryOptions({
    queryKey: ["thread-pull-request", input.cwd, input.url] as const,
    queryFn: async (context) => {
      if (!input.cwd) throw new Error("Pull request lookup is unavailable.");
      return ensureNativeApi().git.resolvePullRequest(
        { cwd: input.cwd, reference: input.url },
        rpcQueryContext(context),
      );
    },
    meta: rpcQueryMeta("background"),
    enabled: input.cwd !== null && input.enabled !== false,
    staleTime: THREAD_PULL_REQUEST_REFRESH_MS,
    refetchInterval: (query) =>
      query.state.data && query.state.data.pullRequest.state !== "open"
        ? false
        : THREAD_PULL_REQUEST_REFRESH_MS,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: 1,
  });
}

export function gitResolvePullRequestQueryOptions(input: {
  cwd: string | null;
  reference: string | null;
}) {
  return queryOptions({
    queryKey: ["git", "pull-request", input.cwd, input.reference] as const,
    queryFn: async () => {
      const api = ensureNativeApi();
      if (!input.cwd || !input.reference) {
        throw new Error("Pull request lookup is unavailable.");
      }
      return api.git.resolvePullRequest({ cwd: input.cwd, reference: input.reference });
    },
    enabled: input.cwd !== null && input.reference !== null,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

interface GitMutationInput {
  cwd: string | null;
  queryClient: QueryClient;
  environmentId?: string | undefined;
}

export function gitInitMutationOptions(input: GitMutationInput) {
  return mutationOptions({
    mutationKey: gitMutationKeys.init(input.cwd, input.environmentId),
    mutationFn: async () => {
      const api = ensureNativeApi();
      if (!input.cwd) throw new Error("Git init is unavailable.");
      return api.git.init({ cwd: input.cwd, environmentId: input.environmentId ?? "local" });
    },
    onSuccess: async () => {
      await invalidateGitQueries(input.queryClient, input);
    },
  });
}

export function gitCheckoutMutationOptions(input: GitMutationInput) {
  return mutationOptions({
    mutationKey: gitMutationKeys.checkout(input.cwd, input.environmentId),
    mutationFn: async (branch: string) => {
      const api = ensureNativeApi();
      if (!input.cwd) throw new Error("Git checkout is unavailable.");
      return api.git.checkout({
        cwd: input.cwd,
        branch,
        environmentId: input.environmentId ?? "local",
      });
    },
    onSuccess: async () => {
      await invalidateGitQueries(input.queryClient, input);
    },
  });
}

export function gitRunStackedActionMutationOptions(
  input: GitMutationInput & {
    threadId?: ThreadId | null;
    model?: string | null;
  },
) {
  return mutationOptions({
    mutationKey: gitMutationKeys.runStackedAction(input.cwd, input.environmentId),
    mutationFn: async ({
      actionId,
      action,
      commitMessage,
      featureBranch,
      filePaths,
    }: {
      actionId: string;
      action: GitStackedAction;
      commitMessage?: string;
      featureBranch?: boolean;
      filePaths?: string[];
    }) => {
      const api = ensureNativeApi();
      if (!input.cwd) throw new Error("Git action is unavailable.");
      return api.git.runStackedAction({
        actionId,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        cwd: input.cwd,
        environmentId: input.environmentId ?? "local",
        action,
        ...(commitMessage ? { commitMessage } : {}),
        ...(featureBranch ? { featureBranch } : {}),
        ...(filePaths ? { filePaths } : {}),
        ...(input.model ? { textGenerationModel: input.model } : {}),
      });
    },
    onSettled: async () => {
      await invalidateGitQueries(input.queryClient, input);
    },
  });
}

export function gitPullMutationOptions(input: GitMutationInput) {
  return mutationOptions({
    mutationKey: gitMutationKeys.pull(input.cwd, input.environmentId),
    mutationFn: async () => {
      const api = ensureNativeApi();
      if (!input.cwd) throw new Error("Git pull is unavailable.");
      return api.git.pull({ cwd: input.cwd, environmentId: input.environmentId ?? "local" });
    },
    onSettled: async () => {
      await invalidateGitQueries(input.queryClient, input);
    },
  });
}

export function gitRemoveWorktreeMutationOptions(input: { queryClient: QueryClient }) {
  return mutationOptions({
    mutationFn: async ({ cwd, path }: { cwd: string; path: string }) => {
      const api = ensureNativeApi();
      if (!cwd) throw new Error("Git worktree removal is unavailable.");
      return api.git.removeWorktree({ cwd, path });
    },
    mutationKey: ["git", "mutation", "remove-worktree"] as const,
    onSettled: async (_data, _error, variables) => {
      await invalidateGitQueries(input.queryClient, { cwd: variables.cwd });
    },
  });
}

export function gitPreparePullRequestThreadMutationOptions(input: {
  threadId?: ThreadId | null;
  cwd: string | null;
  queryClient: QueryClient;
}) {
  return mutationOptions({
    mutationFn: async ({ reference, mode }: { reference: string; mode: "local" | "worktree" }) => {
      const api = ensureNativeApi();
      if (!input.cwd) throw new Error("Pull request thread preparation is unavailable.");
      return api.git.preparePullRequestThread({
        ...(input.threadId ? { threadId: input.threadId } : {}),
        cwd: input.cwd,
        reference,
        mode,
      });
    },
    mutationKey: gitMutationKeys.preparePullRequestThread(input.cwd),
    onSettled: async () => {
      await invalidateGitQueries(input.queryClient, { cwd: input.cwd });
    },
  });
}

export function worktreesListQueryOptions(projectId: ProjectId | null = null) {
  return queryOptions({
    queryKey: gitQueryKeys.worktrees(projectId),
    queryFn: () => ensureNativeApi().worktrees.list(projectId ? { projectId } : {}),
    staleTime: 30_000,
    // An inventory runs `git status` in every worktree. Opening the picker
    // revalidates a stale inventory, mutations invalidate it and Refresh asks
    // the server to skip its dirty-state cache; regaining window focus does not.
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
    refetchInterval: false,
  });
}

/** An explicit Refresh: re-checks every worktree instead of reusing recent dirty states. */
export function refreshWorktreesList(queryClient: QueryClient, projectId: ProjectId | null = null) {
  return queryClient.fetchQuery({
    ...worktreesListQueryOptions(projectId),
    queryFn: () =>
      ensureNativeApi().worktrees.list(
        projectId ? { projectId, refresh: true } : { refresh: true },
      ),
    staleTime: 0,
  });
}
