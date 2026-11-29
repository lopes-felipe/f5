import { FolderGit2Icon } from "lucide-react";

import { formatWorktreePathForDisplay } from "../worktreeCleanup";
import type { Thread } from "../types";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export function ThreadWorktreeIndicator(props: {
  thread: Pick<Thread, "id" | "branch" | "worktreePath">;
}) {
  const worktreePath = props.thread.worktreePath;
  if (!worktreePath) {
    return null;
  }

  const displayPath = formatWorktreePathForDisplay(worktreePath);
  const label = props.thread.branch
    ? `Worktree: ${props.thread.branch} · ${displayPath}`
    : `Worktree: ${displayPath}`;

  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          data-testid={`thread-worktree-${props.thread.id}`}
          className="inline-flex items-center justify-center"
        />
      }
      side="top"
      label={label}
    >
      <FolderGit2Icon className="size-3.5 text-faint-foreground" />
    </SharedTooltipTrigger>
  );
}
