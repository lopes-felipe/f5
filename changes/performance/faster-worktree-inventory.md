- The worktree picker loads faster in repositories with many worktrees. F5 reuses each worktree's
  change state for up to a minute while its Git index and HEAD are unchanged, runs more checks in
  parallel, and no longer rescans every worktree when the window regains focus. Edits that don't
  touch the index can take up to a minute to show; Refresh on the Worktrees page checks again
  right away.
