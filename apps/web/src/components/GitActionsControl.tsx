import { useOpenLink } from "../hooks/useOpenLink";
import { RepositoryPicker, useRepositoryPicker } from "./RepositoryPicker";
import { MiddleTruncate } from "./MiddleTruncate";
import { githubThreadLink } from "../linkedPullRequest";
import { newCommandId } from "../lib/utils";
import type {
  GitActionProgressEvent,
  GitStackedAction,
  GitStatusResult,
  ProjectRepository,
  ThreadId,
} from "@t3tools/contracts";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDownIcon,
  CloudUploadIcon,
  GitBranchPlusIcon,
  GitCommitIcon,
  InfoIcon,
  LinkIcon,
} from "lucide-react";
import { GitHubIcon } from "./Icons";
import {
  buildGitActionProgressStages,
  buildMenuItems,
  type GitActionIconName,
  type GitActionMenuItem,
  type GitQuickAction,
  type DefaultBranchConfirmableAction,
  requiresDefaultBranchConfirmation,
  resolveDefaultBranchActionDialogCopy,
  resolveFeatureBranchUnavailableReason,
  resolveQuickAction,
  summarizeGitResult,
  shouldSavePullRequestLink,
  withThreadPullRequests,
} from "./GitActionsControl.logic";
import {
  linkedPullRequestLookupCwd,
  linkedRepositoryCwd,
  useLinkedPullRequestStates,
} from "../hooks/useLinkedPullRequestStates";
import {
  resolveThreadPullRequests,
  threadBranchPullRequest,
  type ThreadPullRequestItem,
} from "../lib/threadPullRequests";
import { useStore } from "../store";
import { selectThreadById } from "../threadSelectors";
import { WorktreeDormantLabel } from "./chat/WorktreeDormantLabel";
import {
  ThreadPullRequestMenuItems,
  threadPullRequestsSpanRepositories,
} from "./pullRequests/ThreadPullRequestMenuItems";
import {
  LinkPullRequestDialog,
  ThreadPullRequestSubmenu,
  unlinkThreadPullRequest,
  useThreadPullRequestWatches,
} from "./pullRequests/threadPullRequestActions";
import { useAppSettings } from "~/appSettings";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Group, GroupSeparator } from "~/components/ui/group";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { openInPreferredEditor } from "~/editorPreferences";
import {
  applyTurnGitStatus,
  gitBranchesQueryOptions,
  gitInitMutationOptions,
  gitMutationKeys,
  gitPullMutationOptions,
  gitRunStackedActionMutationOptions,
  gitStatusQueryOptions,
  invalidateGitQueries,
} from "~/lib/gitReactQuery";
import { randomUUID } from "~/lib/utils";
import { resolvePathLinkTarget } from "~/terminal-links";
import { readNativeApi } from "~/nativeApi";
import { useThreadEnvironmentId } from "~/environmentCapabilities";
import { HEADER_ACTION_LABEL_CLASS_NAME } from "./headerActionLabel";

interface GitActionsControlProps {
  gitCwd: string | null;
  activeThreadId: ThreadId | null;
  isServerThread: boolean;
}

interface PendingDefaultBranchAction {
  action: DefaultBranchConfirmableAction;
  branchName: string;
  includesCommit: boolean;
  commitMessage?: string;
  forcePushOnlyProgress: boolean;
  /** Nothing was committable when the user chose this push; continuing must only push. */
  pushOnly: boolean;
  onConfirmed?: () => void;
  filePaths?: string[];
}

type GitActionToastId = ReturnType<typeof toastManager.add>;

interface ActiveGitActionProgress {
  toastId: GitActionToastId;
  actionId: string;
  title: string;
  phaseStartedAtMs: number | null;
  hookStartedAtMs: number | null;
  hookName: string | null;
  lastOutputLine: string | null;
  currentPhaseLabel: string | null;
}

function formatElapsedDescription(startedAtMs: number | null): string | undefined {
  if (startedAtMs === null) {
    return undefined;
  }
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
  if (elapsedSeconds < 60) {
    return `Running for ${elapsedSeconds}s`;
  }
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  return `Running for ${minutes}m ${seconds}s`;
}

function resolveProgressDescription(progress: ActiveGitActionProgress): string | undefined {
  if (progress.lastOutputLine) {
    return progress.lastOutputLine;
  }
  return formatElapsedDescription(progress.hookStartedAtMs ?? progress.phaseStartedAtMs);
}

function getMenuActionDisabledReason({
  item,
  gitStatus,
  isBusy,
  hasOriginRemote,
}: {
  item: GitActionMenuItem;
  gitStatus: GitStatusResult | null;
  isBusy: boolean;
  hasOriginRemote: boolean;
}): string | null {
  if (!item.disabled) return null;
  if (isBusy) return "Git action in progress.";
  if (!gitStatus) return "Git status is unavailable.";

  const hasBranch = gitStatus.branch !== null;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const hasOpenPr = gitStatus.pr?.state === "open";
  const isAhead = gitStatus.aheadCount > 0;
  const isBehind = gitStatus.behindCount > 0;

  if (item.id === "commit") {
    if (!hasChanges) {
      return "Worktree is clean. Make changes before committing.";
    }
    return "Commit is currently unavailable.";
  }

  if (item.id === "push") {
    if (!hasBranch) {
      return "Detached HEAD: checkout a branch before pushing.";
    }
    if (hasChanges) {
      return "Commit or stash local changes before pushing.";
    }
    if (isBehind) {
      return "Branch is behind upstream. Pull/rebase before pushing.";
    }
    if (!gitStatus.hasUpstream && !hasOriginRemote) {
      return "Add a remote before pushing.";
    }
    if (!isAhead) {
      return "No local commits to push.";
    }
    return "Push is currently unavailable.";
  }

  if (hasOpenPr) {
    return "View PR is currently unavailable.";
  }
  if (!hasBranch) {
    return "Detached HEAD: checkout a branch before creating a PR.";
  }
  if (hasChanges) {
    return "Commit local changes before creating a PR.";
  }
  if (!gitStatus.hasUpstream && !hasOriginRemote) {
    return "Add a remote before creating a PR.";
  }
  if (!isAhead) {
    return "No local commits to include in a PR.";
  }
  if (isBehind) {
    return "Branch is behind upstream. Pull/rebase before creating a PR.";
  }
  return "Create PR is currently unavailable.";
}

const COMMIT_DIALOG_TITLE = "Commit changes";
const COMMIT_DIALOG_DESCRIPTION =
  "Review and confirm your commit. Leave the message blank to auto-generate one.";

function GitActionItemIcon({ icon }: { icon: GitActionIconName }) {
  if (icon === "commit") return <GitCommitIcon />;
  if (icon === "push") return <CloudUploadIcon />;
  return <GitHubIcon />;
}

function GitQuickActionIcon({ quickAction }: { quickAction: GitQuickAction }) {
  const iconClassName = "size-3.5";
  if (quickAction.kind === "open_pr") return <GitHubIcon className={iconClassName} />;
  if (quickAction.kind === "run_pull") return <InfoIcon className={iconClassName} />;
  if (quickAction.kind === "run_action") {
    if (quickAction.action === "commit") return <GitCommitIcon className={iconClassName} />;
    if (quickAction.action === "commit_push") return <CloudUploadIcon className={iconClassName} />;
    return <GitHubIcon className={iconClassName} />;
  }
  if (quickAction.label === "Commit") return <GitCommitIcon className={iconClassName} />;
  return <InfoIcon className={iconClassName} />;
}

export default function GitActionsControl(props: GitActionsControlProps) {
  const projectId = useStore(
    (state) => selectThreadById(state, props.activeThreadId)?.projectId ?? null,
  );
  const picker = useRepositoryPicker(
    props.isServerThread ? projectId : null,
    props.activeThreadId,
    props.gitCwd,
  );
  const gitCwd = picker.repository?.path ?? props.gitCwd;
  return (
    <>
      <RepositoryPicker {...picker} />
      <RepositoryGitActionsControl
        key={gitCwd}
        {...props}
        gitCwd={gitCwd}
        repositoryPath={picker.repository?.relativePath}
        repositories={picker.repositories}
      />
    </>
  );
}

function RepositoryGitActionsControl({
  gitCwd,
  activeThreadId,
  isServerThread,
  repositoryPath,
  repositories,
}: GitActionsControlProps & {
  repositoryPath: string | undefined;
  repositories: ReadonlyArray<ProjectRepository>;
}) {
  const { settings } = useAppSettings();
  const openLink = useOpenLink(activeThreadId ?? undefined);
  const threadToastData = useMemo(
    () => (activeThreadId ? { threadId: activeThreadId } : undefined),
    [activeThreadId],
  );
  const queryClient = useQueryClient();
  const [isCommitDialogOpen, setIsCommitDialogOpen] = useState(false);
  const [dialogCommitMessage, setDialogCommitMessage] = useState("");
  const [excludedFiles, setExcludedFiles] = useState<ReadonlySet<string>>(new Set());
  const [isEditingFiles, setIsEditingFiles] = useState(false);
  const [pendingDefaultBranchAction, setPendingDefaultBranchAction] =
    useState<PendingDefaultBranchAction | null>(null);
  const activeGitActionProgressRef = useRef<ActiveGitActionProgress | null>(null);

  const updateActiveProgressToast = useCallback(() => {
    const progress = activeGitActionProgressRef.current;
    if (!progress) {
      return;
    }
    toastManager.update(progress.toastId, {
      type: "loading",
      title: progress.title,
      description: resolveProgressDescription(progress),
      timeout: 0,
      data: threadToastData,
    });
  }, [threadToastData]);
  const gitAutoRefreshIntervalMs = settings.gitStatusAutoRefreshIntervalSeconds * 1000;
  const gitAutoRefreshEnabled = settings.gitStatusAutoRefreshIntervalSeconds > 0;
  const environmentId = useThreadEnvironmentId(activeThreadId);

  const { data: gitStatus = null, error: gitStatusError } = useQuery(
    gitStatusQueryOptions({
      cwd: gitCwd,
      environmentId,
      autoRefresh: gitAutoRefreshEnabled,
      refetchIntervalMs: gitAutoRefreshIntervalMs,
    }),
  );

  const { data: branchList = null } = useQuery(
    gitBranchesQueryOptions({
      cwd: gitCwd,
      environmentId,
      autoRefresh: gitAutoRefreshEnabled,
    }),
  );
  // Default to true while loading so we don't flash init controls.
  const isRepo = branchList?.isRepo ?? true;
  const hasOriginRemote = branchList?.hasOriginRemote ?? false;
  const currentBranch = branchList?.branches.find((branch) => branch.current)?.name ?? null;
  const isGitStatusOutOfSync =
    !!gitStatus?.branch && !!currentBranch && gitStatus.branch !== currentBranch;

  useEffect(() => {
    if (!isGitStatusOutOfSync) return;
    void invalidateGitQueries(queryClient, { cwd: gitCwd, environmentId });
  }, [environmentId, gitCwd, isGitStatusOutOfSync, queryClient]);

  const nestedScopes = useMemo(() => {
    const prefix = !repositoryPath || repositoryPath === "." ? "" : repositoryPath + "/";
    return repositories.flatMap((repository) =>
      !repository.submodule &&
      repository.relativePath !== "." &&
      repository.relativePath !== repositoryPath &&
      repository.relativePath.startsWith(prefix)
        ? [repository.relativePath.slice(prefix.length)]
        : [],
    );
  }, [repositories, repositoryPath]);
  const gitStatusForActions = useMemo(() => {
    if (isGitStatusOutOfSync || !gitStatus || nestedScopes.length === 0)
      return isGitStatusOutOfSync ? null : gitStatus;
    const files = gitStatus.workingTree.files.filter((file) => {
      const path = file.path.replaceAll("\\", "/").replace(/\/+$/u, "");
      return !nestedScopes.some((scope) => path === scope || path.startsWith(scope + "/"));
    });
    return {
      ...gitStatus,
      hasWorkingTreeChanges: files.length > 0,
      workingTree: { ...gitStatus.workingTree, files },
    };
  }, [gitStatus, isGitStatusOutOfSync, nestedScopes]);

  const allFiles = gitStatusForActions?.workingTree.files ?? [];
  const workingTreeRoot = gitStatusForActions?.workingTree.rootPath ?? null;
  const selectedFiles = allFiles.filter((f) => !excludedFiles.has(f.path));
  const allSelected = excludedFiles.size === 0;
  const noneSelected = selectedFiles.length === 0;

  const initMutation = useMutation(
    gitInitMutationOptions({ cwd: gitCwd, environmentId, queryClient }),
  );

  const runImmediateGitActionMutation = useMutation(
    gitRunStackedActionMutationOptions({
      threadId: isServerThread ? activeThreadId : null,
      cwd: gitCwd,
      environmentId,
      queryClient,
      model: settings.textGenerationModel ?? null,
    }),
  );
  const pullMutation = useMutation(
    gitPullMutationOptions({ cwd: gitCwd, environmentId, queryClient }),
  );

  const isRunStackedActionRunning =
    useIsMutating({
      mutationKey: gitMutationKeys.runStackedAction(gitCwd, environmentId),
      exact: true,
    }) > 0;
  const isPullRunning =
    useIsMutating({ mutationKey: gitMutationKeys.pull(gitCwd, environmentId), exact: true }) > 0;
  const isGitActionRunning = isRunStackedActionRunning || isPullRunning;
  const isDefaultBranch = useMemo(() => {
    const branchName = gitStatusForActions?.branch;
    if (!branchName) return false;
    const current = branchList?.branches.find((branch) => branch.name === branchName);
    return current?.isDefault ?? (branchName === "main" || branchName === "master");
  }, [branchList?.branches, gitStatusForActions?.branch]);

  const gitActionMenuItems = useMemo(
    () => buildMenuItems(gitStatusForActions, isGitActionRunning, hasOriginRemote),
    [gitStatusForActions, hasOriginRemote, isGitActionRunning],
  );
  // The thread's PRs: the checkout's branch PR plus PRs linked to the thread.
  const threadPullRequestLinks = useStore((state) =>
    isServerThread ? selectThreadById(state, activeThreadId)?.pullRequests : undefined,
  );
  const threadBranch = useStore((state) =>
    isServerThread ? (selectThreadById(state, activeThreadId)?.branch ?? null) : null,
  );
  const pullRequestLookupCwd = useStore((state) => {
    const thread = isServerThread ? selectThreadById(state, activeThreadId) : undefined;
    return linkedPullRequestLookupCwd(
      thread ? state.projects.find((project) => project.id === thread.projectId) : undefined,
    );
  });
  const externalCwds = useMemo(
    () =>
      Object.fromEntries(
        repositories.flatMap((repository) =>
          repository.externalSource ? [[repository.relativePath, repository.externalSource]] : [],
        ),
      ),
    [repositories],
  );
  const linkedPullRequestTargets = useMemo(
    () =>
      (threadPullRequestLinks ?? []).map((link) => ({
        cwd: linkedRepositoryCwd(pullRequestLookupCwd, link.repositoryPath, externalCwds),
        url: link.url,
        enabled: true,
      })),
    [externalCwds, pullRequestLookupCwd, threadPullRequestLinks],
  );
  const linkedPullRequestState = useLinkedPullRequestStates(linkedPullRequestTargets);
  const threadPullRequests = useMemo(
    () =>
      resolveThreadPullRequests({
        branchPr: threadBranchPullRequest(threadBranch, gitStatusForActions),
        links: threadPullRequestLinks,
        linkState: (url, path) =>
          linkedPullRequestState(
            linkedRepositoryCwd(pullRequestLookupCwd, path, externalCwds),
            url,
          ),
      }),
    [
      gitStatusForActions?.pr,
      gitStatusForActions?.branch,
      threadBranch,
      linkedPullRequestState,
      pullRequestLookupCwd,
      externalCwds,
      threadPullRequestLinks,
    ],
  );
  const pullRequestWatches = useThreadPullRequestWatches(isServerThread ? activeThreadId : null);
  const [isLinkPullRequestOpen, setIsLinkPullRequestOpen] = useState(false);
  const quickAction = useMemo(
    () =>
      withThreadPullRequests(
        resolveQuickAction(
          gitStatusForActions,
          isGitActionRunning,
          isDefaultBranch,
          hasOriginRemote,
        ),
        threadPullRequests.length,
      ),
    [
      gitStatusForActions,
      hasOriginRemote,
      isDefaultBranch,
      isGitActionRunning,
      threadPullRequests.length,
    ],
  );
  const quickActionDisabledReason = quickAction.disabled
    ? (quickAction.hint ?? "This action is currently unavailable.")
    : null;
  const pendingDefaultBranchActionCopy = pendingDefaultBranchAction
    ? resolveDefaultBranchActionDialogCopy({
        action: pendingDefaultBranchAction.action,
        branchName: pendingDefaultBranchAction.branchName,
        includesCommit: pendingDefaultBranchAction.includesCommit,
      })
    : null;
  // Follows the live status so the button tracks the tree while the dialog is open. Until the
  // status loads, keep the option enabled: the server stays the authority and rejects a stale
  // request with its own error.
  const featureBranchUnavailableReason = pendingDefaultBranchAction
    ? resolveFeatureBranchUnavailableReason({
        branchName: pendingDefaultBranchAction.branchName,
        hasWorkingTreeChanges: gitStatus?.hasWorkingTreeChanges ?? true,
      })
    : null;

  useEffect(() => {
    const api = readNativeApi();
    if (!api) {
      return;
    }

    const applyProgressEvent = (event: GitActionProgressEvent) => {
      const progress = activeGitActionProgressRef.current;
      if (!progress) {
        return;
      }
      if (gitCwd && event.cwd !== gitCwd) {
        return;
      }
      if (progress.actionId !== event.actionId) {
        return;
      }

      const now = Date.now();
      switch (event.kind) {
        case "action_started":
          progress.phaseStartedAtMs = now;
          progress.hookStartedAtMs = null;
          progress.hookName = null;
          progress.lastOutputLine = null;
          break;
        case "phase_started":
          progress.title = event.label;
          progress.currentPhaseLabel = event.label;
          progress.phaseStartedAtMs = now;
          progress.hookStartedAtMs = null;
          progress.hookName = null;
          progress.lastOutputLine = null;
          break;
        case "hook_started":
          progress.title = `Running ${event.hookName}...`;
          progress.hookName = event.hookName;
          progress.hookStartedAtMs = now;
          progress.lastOutputLine = null;
          break;
        case "hook_output":
          progress.lastOutputLine = event.text;
          break;
        case "hook_finished":
          progress.title = progress.currentPhaseLabel ?? "Committing...";
          progress.hookName = null;
          progress.hookStartedAtMs = null;
          progress.lastOutputLine = null;
          break;
        case "action_finished":
        case "action_failed":
          progress.phaseStartedAtMs = null;
          progress.hookStartedAtMs = null;
          break;
      }

      updateActiveProgressToast();
    };

    return api.git.onActionProgress(applyProgressEvent, environmentId);
  }, [environmentId, gitCwd, updateActiveProgressToast]);

  useEffect(() => {
    if (environmentId === "local") return;
    return readNativeApi()?.git.onStatusInvalidated((event) => {
      if (event.cwd && event.status)
        applyTurnGitStatus(queryClient, event.cwd, event.status, environmentId);
      else void invalidateGitQueries(queryClient, { cwd: event.cwd, environmentId });
    }, environmentId);
  }, [environmentId, queryClient]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (!activeGitActionProgressRef.current) {
        return;
      }
      updateActiveProgressToast();
    }, 1000);

    return () => {
      window.clearInterval(interval);
    };
  }, [updateActiveProgressToast]);

  const openExistingPr = useCallback(async () => {
    const api = readNativeApi();
    if (!api) {
      toastManager.add({
        type: "error",
        title: "Link opening is unavailable.",
        data: threadToastData,
      });
      return;
    }
    const prUrl =
      threadPullRequests[0]?.url ??
      (gitStatusForActions?.pr?.state === "open" ? gitStatusForActions.pr.url : null);
    if (!prUrl) {
      toastManager.add({
        type: "error",
        title: "No open PR found.",
        data: threadToastData,
      });
      return;
    }
    void openLink(prUrl).catch((err) => {
      toastManager.add({
        type: "error",
        title: "Unable to open PR link",
        description: err instanceof Error ? err.message : "An error occurred.",
        data: threadToastData,
      });
    });
  }, [
    gitStatusForActions?.pr?.state,
    gitStatusForActions?.pr?.url,
    threadPullRequests,
    threadToastData,
  ]);

  const openThreadPullRequest = useCallback(
    (item: ThreadPullRequestItem) => {
      void openLink(item.url).catch((err) => {
        toastManager.add({
          type: "error",
          title: "Unable to open PR link",
          description: err instanceof Error ? err.message : "An error occurred.",
          data: threadToastData,
        });
      });
    },
    [openLink, threadToastData],
  );

  const runGitActionWithToast = useCallback(
    async ({
      action,
      commitMessage,
      forcePushOnlyProgress = false,
      onConfirmed,
      skipDefaultBranchPrompt = false,
      statusOverride,
      featureBranch = false,
      isDefaultBranchOverride,
      progressToastId,
      filePaths,
      pushOnly,
    }: {
      action: GitStackedAction;
      commitMessage?: string;
      forcePushOnlyProgress?: boolean;
      onConfirmed?: () => void;
      skipDefaultBranchPrompt?: boolean;
      statusOverride?: GitStatusResult | null;
      featureBranch?: boolean;
      isDefaultBranchOverride?: boolean;
      progressToastId?: GitActionToastId;
      filePaths?: string[];
      pushOnly?: boolean;
    }) => {
      const actionStatus = statusOverride ?? gitStatusForActions;
      const actionBranch = actionStatus?.branch ?? null;
      const actionIsDefaultBranch =
        isDefaultBranchOverride ?? (featureBranch ? false : isDefaultBranch);
      const includesCommit =
        !forcePushOnlyProgress && (action === "commit" || !!actionStatus?.hasWorkingTreeChanges);
      // A push chosen with nothing to commit stays a push: files that change before it runs
      // (for example while the default-branch dialog is open) must not be committed with it.
      // The flag is kept apart from the file selection so a feature-branch continuation can
      // still resolve the files when the user picks it.
      const isPushOnly =
        action !== "commit" && (pushOnly ?? (filePaths === undefined && !includesCommit));
      const resolvedFilePaths = filePaths ?? (isPushOnly ? [] : undefined);
      if (
        !skipDefaultBranchPrompt &&
        requiresDefaultBranchConfirmation(action, actionIsDefaultBranch) &&
        actionBranch
      ) {
        if (action !== "commit_push" && action !== "commit_push_pr") {
          return;
        }
        setPendingDefaultBranchAction({
          action,
          branchName: actionBranch,
          includesCommit,
          ...(commitMessage ? { commitMessage } : {}),
          forcePushOnlyProgress,
          pushOnly: isPushOnly,
          ...(onConfirmed ? { onConfirmed } : {}),
          ...(filePaths ? { filePaths } : {}),
        });
        return;
      }
      onConfirmed?.();

      const progressStages = buildGitActionProgressStages({
        action,
        hasCustomCommitMessage: !!commitMessage?.trim(),
        hasWorkingTreeChanges: !!actionStatus?.hasWorkingTreeChanges,
        forcePushOnly: forcePushOnlyProgress || isPushOnly,
        featureBranch,
      });
      const actionId = randomUUID();
      const resolvedProgressToastId =
        progressToastId ??
        toastManager.add({
          type: "loading",
          title: progressStages[0] ?? "Running git action...",
          description: "Waiting for Git...",
          timeout: 0,
          data: threadToastData,
        });

      activeGitActionProgressRef.current = {
        toastId: resolvedProgressToastId,
        actionId,
        title: progressStages[0] ?? "Running git action...",
        phaseStartedAtMs: null,
        hookStartedAtMs: null,
        hookName: null,
        lastOutputLine: null,
        currentPhaseLabel: progressStages[0] ?? "Running git action...",
      };

      if (progressToastId) {
        toastManager.update(progressToastId, {
          type: "loading",
          title: progressStages[0] ?? "Running git action...",
          description: "Waiting for Git...",
          timeout: 0,
          data: threadToastData,
        });
      }

      const promise = runImmediateGitActionMutation.mutateAsync({
        actionId,
        action,
        ...(commitMessage ? { commitMessage } : {}),
        ...(featureBranch ? { featureBranch } : {}),
        ...(resolvedFilePaths
          ? { filePaths: resolvedFilePaths }
          : nestedScopes.length > 0
            ? { filePaths: (gitStatusForActions?.workingTree.files ?? []).map((file) => file.path) }
            : {}),
      });

      try {
        const result = await promise;
        activeGitActionProgressRef.current = null;
        const resultToast = summarizeGitResult(result);
        if (result.commit.status === "context_changed") {
          const suggestion = result.commit.suggestedMessage ?? result.commit.subject ?? "";
          // Retain the full suggestion for inspection; do not dispatch a retry.
          setDialogCommitMessage(suggestion);
          toastManager.update(resolvedProgressToastId, {
            type: "warning",
            title: resultToast.title,
            description: resultToast.description,
            timeout: 0,
            data: threadToastData,
            actionProps: {
              children: "Review suggestion",
              onClick: () => {
                setDialogCommitMessage(suggestion);
                setIsCommitDialogOpen(true);
              },
            },
          });
          return;
        }

        const existingOpenPrUrl =
          actionStatus?.pr?.state === "open" ? actionStatus.pr.url : undefined;
        const prUrl = result.pr.url ?? existingOpenPrUrl;
        const pullRequest = prUrl
          ? githubThreadLink(prUrl, result.pr.title ?? actionStatus?.pr?.title ?? "")
          : null;
        const api = readNativeApi();
        if (
          pullRequest &&
          activeThreadId &&
          api &&
          shouldSavePullRequestLink(
            isServerThread,
            result.pr.status,
            pullRequest.url,
            existingOpenPrUrl,
          )
        ) {
          await api.orchestration
            .dispatchCommand({
              type: "thread.meta.update",
              commandId: newCommandId(),
              threadId: activeThreadId,
              pullRequest: {
                ...pullRequest,
                ...(repositoryPath && repositoryPath !== "." ? { repositoryPath } : {}),
              },
            })
            .catch((error) =>
              toastManager.add({
                type: "warning",
                title: "Git action finished; PR search link could not be saved",
                description: String(error),
                data: threadToastData,
              }),
            );
        }
        const shouldOfferPushCta = action === "commit" && result.commit.status === "created";
        const shouldOfferOpenPrCta =
          (action === "commit_push" || action === "commit_push_pr") &&
          !!prUrl &&
          (!actionIsDefaultBranch ||
            result.pr.status === "created" ||
            result.pr.status === "opened_existing");
        const shouldOfferCreatePrCta =
          action === "commit_push" &&
          !prUrl &&
          result.push.status === "pushed" &&
          !actionIsDefaultBranch;
        const closeResultToast = () => {
          toastManager.close(resolvedProgressToastId);
        };

        toastManager.update(resolvedProgressToastId, {
          type: "success",
          title: resultToast.title,
          description: resultToast.description,
          timeout: 0,
          data: {
            ...threadToastData,
            dismissAfterVisibleMs: 10_000,
          },
          ...(shouldOfferPushCta
            ? {
                actionProps: {
                  children: "Push",
                  onClick: () => {
                    void runGitActionWithToast({
                      action: "commit_push",
                      forcePushOnlyProgress: true,
                      onConfirmed: closeResultToast,
                      statusOverride: actionStatus,
                      isDefaultBranchOverride: actionIsDefaultBranch,
                    });
                  },
                },
              }
            : shouldOfferOpenPrCta
              ? {
                  actionProps: {
                    children: "View PR",
                    onClick: () => {
                      const api = readNativeApi();
                      if (!api) return;
                      closeResultToast();
                      void openLink(prUrl);
                    },
                  },
                }
              : shouldOfferCreatePrCta
                ? {
                    actionProps: {
                      children: "Create PR",
                      onClick: () => {
                        closeResultToast();
                        void runGitActionWithToast({
                          action: "commit_push_pr",
                          forcePushOnlyProgress: true,
                          statusOverride: actionStatus,
                          isDefaultBranchOverride: actionIsDefaultBranch,
                        });
                      },
                    },
                  }
                : {}),
        });
      } catch (err) {
        activeGitActionProgressRef.current = null;
        toastManager.update(resolvedProgressToastId, {
          type: "error",
          title: "Action failed",
          description: err instanceof Error ? err.message : "An error occurred.",
          data: threadToastData,
        });
      }
    },

    [
      activeThreadId,
      isServerThread,
      isDefaultBranch,
      runImmediateGitActionMutation,
      repositoryPath,
      setPendingDefaultBranchAction,
      threadToastData,
      gitStatusForActions,
      nestedScopes,
    ],
  );

  const continuePendingDefaultBranchAction = useCallback(() => {
    if (!pendingDefaultBranchAction) return;
    const { action, commitMessage, forcePushOnlyProgress, pushOnly, onConfirmed, filePaths } =
      pendingDefaultBranchAction;
    setPendingDefaultBranchAction(null);
    void runGitActionWithToast({
      action,
      ...(commitMessage ? { commitMessage } : {}),
      forcePushOnlyProgress,
      pushOnly,
      ...(onConfirmed ? { onConfirmed } : {}),
      ...(filePaths ? { filePaths } : {}),
      skipDefaultBranchPrompt: true,
    });
  }, [pendingDefaultBranchAction, runGitActionWithToast]);

  const checkoutNewBranchAndRunAction = useCallback(
    (actionParams: {
      action: GitStackedAction;
      commitMessage?: string;
      forcePushOnlyProgress?: boolean;
      onConfirmed?: () => void;
      filePaths?: string[];
      pushOnly?: boolean;
    }) => {
      void runGitActionWithToast({
        ...actionParams,
        featureBranch: true,
        skipDefaultBranchPrompt: true,
      });
    },
    [runGitActionWithToast],
  );

  const checkoutFeatureBranchAndContinuePendingAction = useCallback(() => {
    if (!pendingDefaultBranchAction) return;
    const { action, commitMessage, onConfirmed, filePaths } = pendingDefaultBranchAction;
    setPendingDefaultBranchAction(null);
    // A feature branch needs changes to commit: resolve them now instead of reusing the
    // push-only choice, which would leave the new branch nothing to commit.
    checkoutNewBranchAndRunAction({
      action,
      ...(commitMessage ? { commitMessage } : {}),
      forcePushOnlyProgress: false,
      pushOnly: false,
      ...(onConfirmed ? { onConfirmed } : {}),
      ...(filePaths ? { filePaths } : {}),
    });
  }, [pendingDefaultBranchAction, checkoutNewBranchAndRunAction]);

  const runDialogActionOnNewBranch = useCallback(() => {
    if (!isCommitDialogOpen) return;
    const commitMessage = dialogCommitMessage.trim();

    setIsCommitDialogOpen(false);
    setDialogCommitMessage("");
    setExcludedFiles(new Set());
    setIsEditingFiles(false);

    checkoutNewBranchAndRunAction({
      action: "commit",
      ...(commitMessage ? { commitMessage } : {}),
      ...(!allSelected ? { filePaths: selectedFiles.map((f) => f.path) } : {}),
    });
  }, [
    allSelected,
    isCommitDialogOpen,
    dialogCommitMessage,
    checkoutNewBranchAndRunAction,
    selectedFiles,
  ]);

  const runQuickAction = useCallback(() => {
    if (quickAction.kind === "open_pr") {
      void openExistingPr();
      return;
    }
    if (quickAction.kind === "run_pull") {
      const promise = pullMutation.mutateAsync();
      toastManager.promise(promise, {
        loading: { title: "Pulling...", data: threadToastData },
        success: (result) => ({
          title: result.status === "pulled" ? "Pulled" : "Already up to date",
          description:
            result.status === "pulled"
              ? `Updated ${result.branch} from ${result.upstreamBranch ?? "upstream"}`
              : `${result.branch} is already synchronized.`,
          data: threadToastData,
        }),
        error: (err) => ({
          title: "Pull failed",
          description: err instanceof Error ? err.message : "An error occurred.",
          data: threadToastData,
        }),
      });
      void promise.catch(() => undefined);
      return;
    }
    if (quickAction.kind === "show_hint") {
      toastManager.add({
        type: "info",
        title: quickAction.label,
        description: quickAction.hint,
        data: threadToastData,
      });
      return;
    }
    if (quickAction.action) {
      void runGitActionWithToast({ action: quickAction.action });
    }
  }, [openExistingPr, pullMutation, quickAction, runGitActionWithToast, threadToastData]);

  const openDialogForMenuItem = useCallback(
    (item: GitActionMenuItem) => {
      if (item.disabled) return;
      if (item.kind === "open_pr") {
        void openExistingPr();
        return;
      }
      if (item.dialogAction === "push") {
        void runGitActionWithToast({ action: "commit_push", forcePushOnlyProgress: true });
        return;
      }
      if (item.dialogAction === "create_pr") {
        void runGitActionWithToast({ action: "commit_push_pr" });
        return;
      }
      setExcludedFiles(new Set());
      setIsEditingFiles(false);
      setIsCommitDialogOpen(true);
    },
    [openExistingPr, runGitActionWithToast, setIsCommitDialogOpen],
  );

  const runDialogAction = useCallback(() => {
    if (!isCommitDialogOpen) return;
    const commitMessage = dialogCommitMessage.trim();
    setIsCommitDialogOpen(false);
    setDialogCommitMessage("");
    setExcludedFiles(new Set());
    setIsEditingFiles(false);
    void runGitActionWithToast({
      action: "commit",
      ...(commitMessage ? { commitMessage } : {}),
      ...(!allSelected ? { filePaths: selectedFiles.map((f) => f.path) } : {}),
    });
  }, [
    allSelected,
    dialogCommitMessage,
    isCommitDialogOpen,
    runGitActionWithToast,
    selectedFiles,
    setDialogCommitMessage,
    setIsCommitDialogOpen,
  ]);

  const openChangedFileInEditor = useCallback(
    (filePath: string) => {
      const api = readNativeApi();
      if (!api || !workingTreeRoot) {
        toastManager.add({
          type: "error",
          title: "Editor opening is unavailable.",
          data: threadToastData,
        });
        return;
      }
      const target = resolvePathLinkTarget(filePath, workingTreeRoot);
      void openInPreferredEditor(api, target).catch((error) => {
        toastManager.add({
          type: "error",
          title: "Unable to open file",
          description: error instanceof Error ? error.message : "An error occurred.",
          data: threadToastData,
        });
      });
    },
    [workingTreeRoot, threadToastData],
  );

  if (!gitCwd) return null;

  return (
    <>
      {branchList?.worktreeMissing ? (
        <WorktreeDormantLabel threadId={activeThreadId} isServerThread={isServerThread} />
      ) : !isRepo ? (
        <Button
          variant="outline"
          size="sm"
          disabled={initMutation.isPending}
          title="Initialize Git"
          onClick={() => initMutation.mutate()}
        >
          <GitBranchPlusIcon aria-hidden="true" className="size-4 @xl/header-actions:hidden" />
          <span className="sr-only @xl/header-actions:not-sr-only @xl/header-actions:whitespace-nowrap">
            {initMutation.isPending ? "Initializing..." : "Initialize Git"}
          </span>
        </Button>
      ) : (
        <Group aria-label="Git actions" variant="track">
          {quickActionDisabledReason ? (
            <Popover>
              <PopoverTrigger
                openOnHover
                render={
                  <Button
                    aria-disabled="true"
                    className="cursor-not-allowed opacity-64"
                    size="sm"
                    variant="ghost"
                  />
                }
              >
                <GitQuickActionIcon quickAction={quickAction} />
                <span className={HEADER_ACTION_LABEL_CLASS_NAME}>{quickAction.label}</span>
              </PopoverTrigger>
              <PopoverPopup tooltipStyle side="bottom" align="start">
                {quickActionDisabledReason}
              </PopoverPopup>
            </Popover>
          ) : quickAction.kind === "open_pr" && (quickAction.pullRequestCount ?? 0) > 1 ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`View PR (${quickAction.pullRequestCount})`}
                    disabled={isGitActionRunning}
                  />
                }
              >
                <GitQuickActionIcon quickAction={quickAction} />
                <span className={HEADER_ACTION_LABEL_CLASS_NAME}>{quickAction.label}</span>
                <span className="rounded-sm bg-muted px-1 text-2xs tabular-nums text-muted-foreground">
                  {quickAction.pullRequestCount}
                </span>
              </MenuTrigger>
              <MenuPopup align="start">
                <ThreadPullRequestMenuItems
                  items={threadPullRequests}
                  onOpen={(item) => openThreadPullRequest(item)}
                />
              </MenuPopup>
            </Menu>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled={isGitActionRunning || quickAction.disabled}
              onClick={runQuickAction}
            >
              <GitQuickActionIcon quickAction={quickAction} />
              <span className={HEADER_ACTION_LABEL_CLASS_NAME}>{quickAction.label}</span>
            </Button>
          )}
          <GroupSeparator className="hidden @xl/header-actions:block" />
          <Menu
            onOpenChange={(open) => {
              if (open) void invalidateGitQueries(queryClient, { cwd: gitCwd, environmentId });
            }}
          >
            <MenuTrigger
              render={
                <Button
                  aria-label="Git action options"
                  size="icon-xs"
                  variant="ghost"
                  className="text-muted-foreground hover:text-foreground"
                />
              }
              disabled={isGitActionRunning}
            >
              <ChevronDownIcon aria-hidden="true" className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end" className="w-full">
              {(threadPullRequests.length > 0
                ? // The Pull requests group below lists the branch PR with the rest.
                  gitActionMenuItems.filter((item) => item.kind !== "open_pr")
                : gitActionMenuItems
              ).map((item) => {
                const disabledReason = getMenuActionDisabledReason({
                  item,
                  gitStatus: gitStatusForActions,
                  isBusy: isGitActionRunning,
                  hasOriginRemote,
                });
                if (item.disabled && disabledReason) {
                  return (
                    <Popover key={`${item.id}-${item.label}`}>
                      <PopoverTrigger
                        openOnHover
                        nativeButton={false}
                        render={<span className="block w-max cursor-not-allowed" />}
                      >
                        <MenuItem className="w-full" disabled>
                          <GitActionItemIcon icon={item.icon} />
                          {item.label}
                        </MenuItem>
                      </PopoverTrigger>
                      <PopoverPopup tooltipStyle side="left" align="center">
                        {disabledReason}
                      </PopoverPopup>
                    </Popover>
                  );
                }

                return (
                  <MenuItem
                    key={`${item.id}-${item.label}`}
                    disabled={item.disabled}
                    onClick={() => {
                      openDialogForMenuItem(item);
                    }}
                  >
                    <GitActionItemIcon icon={item.icon} />
                    {item.label}
                  </MenuItem>
                );
              })}
              {gitStatusForActions?.branch === null && (
                <p className="px-2 py-1.5 text-xs text-warning">
                  Detached HEAD: create and checkout a branch to enable push and PR actions.
                </p>
              )}
              {gitStatusForActions &&
                gitStatusForActions.branch !== null &&
                !gitStatusForActions.hasWorkingTreeChanges &&
                gitStatusForActions.behindCount > 0 &&
                gitStatusForActions.aheadCount === 0 && (
                  <p className="px-2 py-1.5 text-xs text-warning">
                    Behind upstream. Pull/rebase first.
                  </p>
                )}
              {isGitStatusOutOfSync && (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">
                  Refreshing git status...
                </p>
              )}
              {gitStatusError && (
                <p className="px-2 py-1.5 text-xs text-destructive">{gitStatusError.message}</p>
              )}
              {isServerThread && activeThreadId ? (
                <>
                  <MenuSeparator />
                  <MenuGroup>
                    <MenuGroupLabel>Pull requests</MenuGroupLabel>
                    {threadPullRequests.map((item) => (
                      <ThreadPullRequestSubmenu
                        key={item.key}
                        threadId={activeThreadId}
                        item={item}
                        showRepository={threadPullRequestsSpanRepositories(threadPullRequests)}
                        watched={pullRequestWatches.isWatched(item.key)}
                        watchBusy={
                          pullRequestWatches.busy ||
                          pullRequestWatches.watches.isPending ||
                          pullRequestWatches.watches.isError
                        }
                        onWatch={(stop) => {
                          void pullRequestWatches.watchAction(item.url, stop).then((ok) =>
                            ok
                              ? undefined
                              : toastManager.add({
                                  type: "error",
                                  title: "Could not update the PR watch.",
                                  description: "Check the PR, thread and forge account.",
                                  data: threadToastData,
                                }),
                          );
                        }}
                        onUnlink={() => {
                          void unlinkThreadPullRequest(activeThreadId, item).catch((error) =>
                            toastManager.add({
                              type: "error",
                              title: "Could not unlink the PR.",
                              description: error instanceof Error ? error.message : String(error),
                              data: threadToastData,
                            }),
                          );
                        }}
                      />
                    ))}
                    <MenuItem onClick={() => setIsLinkPullRequestOpen(true)}>
                      <LinkIcon aria-hidden="true" />
                      Link PR…
                    </MenuItem>
                  </MenuGroup>
                </>
              ) : null}
            </MenuPopup>
          </Menu>
        </Group>
      )}
      {isServerThread && activeThreadId ? (
        <LinkPullRequestDialog
          threadId={activeThreadId}
          open={isLinkPullRequestOpen}
          onOpenChange={setIsLinkPullRequestOpen}
        />
      ) : null}

      <Dialog
        open={isCommitDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            setIsCommitDialogOpen(false);
            setDialogCommitMessage("");
            setExcludedFiles(new Set());
            setIsEditingFiles(false);
          }
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{COMMIT_DIALOG_TITLE}</DialogTitle>
            <DialogDescription>{COMMIT_DIALOG_DESCRIPTION}</DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <div className="space-y-3 rounded-lg border border-input bg-muted/40 p-3 text-xs">
              <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1">
                <span className="text-muted-foreground">Branch</span>
                <span className="flex items-center justify-between gap-2">
                  <span className="font-medium">
                    {gitStatusForActions?.branch ?? "(detached HEAD)"}
                  </span>
                  {isDefaultBranch && (
                    <span className="text-right text-warning text-xs">Warning: default branch</span>
                  )}
                </span>
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    {isEditingFiles && allFiles.length > 0 && (
                      <Checkbox
                        checked={allSelected}
                        indeterminate={!allSelected && !noneSelected}
                        onCheckedChange={() => {
                          setExcludedFiles(
                            allSelected ? new Set(allFiles.map((f) => f.path)) : new Set(),
                          );
                        }}
                      />
                    )}
                    <span className="text-muted-foreground">Files</span>
                    {!allSelected && !isEditingFiles && (
                      <span className="text-muted-foreground">
                        ({selectedFiles.length} of {allFiles.length})
                      </span>
                    )}
                  </div>
                  {allFiles.length > 0 && (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setIsEditingFiles((prev) => !prev)}
                    >
                      {isEditingFiles ? "Done" : "Edit"}
                    </Button>
                  )}
                </div>
                {!gitStatusForActions || allFiles.length === 0 ? (
                  <p className="font-medium">none</p>
                ) : (
                  <div className="space-y-2">
                    <ScrollArea className="h-44 rounded-md border border-input bg-background">
                      <div className="space-y-1 p-1">
                        {allFiles.map((file) => {
                          const isExcluded = excludedFiles.has(file.path);
                          return (
                            <div
                              key={file.path}
                              className="flex w-full items-center gap-2 rounded-md px-2 py-1 font-mono text-xs transition-colors hover:bg-accent/50"
                            >
                              {isEditingFiles && (
                                <Checkbox
                                  checked={!excludedFiles.has(file.path)}
                                  onCheckedChange={() => {
                                    setExcludedFiles((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(file.path)) {
                                        next.delete(file.path);
                                      } else {
                                        next.add(file.path);
                                      }
                                      return next;
                                    });
                                  }}
                                />
                              )}
                              <button
                                type="button"
                                className="flex flex-1 items-center justify-between gap-3 text-left truncate"
                                disabled={workingTreeRoot === null}
                                onClick={() => openChangedFileInEditor(file.path)}
                              >
                                <MiddleTruncate
                                  text={file.path}
                                  className={isExcluded ? "text-muted-foreground" : ""}
                                />
                                <span className="shrink-0">
                                  {isExcluded ? (
                                    <span className="text-muted-foreground">Excluded</span>
                                  ) : (
                                    <>
                                      <span className="text-success">+{file.insertions}</span>
                                      <span className="text-muted-foreground"> / </span>
                                      <span className="text-destructive">-{file.deletions}</span>
                                    </>
                                  )}
                                </span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </ScrollArea>
                    <div className="flex justify-end font-mono">
                      <span className="text-success">
                        +{selectedFiles.reduce((sum, f) => sum + f.insertions, 0)}
                      </span>
                      <span className="text-muted-foreground"> / </span>
                      <span className="text-destructive">
                        -{selectedFiles.reduce((sum, f) => sum + f.deletions, 0)}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div className="space-y-1">
              <p className="text-xs font-medium">Commit message (optional)</p>
              <Textarea
                value={dialogCommitMessage}
                onChange={(event) => setDialogCommitMessage(event.target.value)}
                placeholder="Leave empty to auto-generate"
                size="sm"
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setIsCommitDialogOpen(false);
                setDialogCommitMessage("");
                setExcludedFiles(new Set());
                setIsEditingFiles(false);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={noneSelected}
              onClick={runDialogActionOnNewBranch}
            >
              Commit on new branch
            </Button>
            <Button size="sm" disabled={noneSelected} onClick={runDialogAction}>
              Commit
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={pendingDefaultBranchAction !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDefaultBranchAction(null);
          }
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {pendingDefaultBranchActionCopy?.title ?? "Run action on default branch?"}
            </DialogTitle>
            <DialogDescription>{pendingDefaultBranchActionCopy?.description}</DialogDescription>
            {featureBranchUnavailableReason && (
              <p className="text-xs text-muted-foreground">{featureBranchUnavailableReason}</p>
            )}
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setPendingDefaultBranchAction(null)}>
              Abort
            </Button>
            <Button variant="outline" size="sm" onClick={continuePendingDefaultBranchAction}>
              {pendingDefaultBranchActionCopy?.continueLabel ?? "Continue"}
            </Button>
            <Button
              size="sm"
              onClick={checkoutFeatureBranchAndContinuePendingAction}
              disabled={featureBranchUnavailableReason !== null}
            >
              Checkout feature branch & continue
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
