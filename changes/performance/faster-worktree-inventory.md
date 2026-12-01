- The worktree picker loads faster in repositories with many worktrees. F5 reuses each worktree's
  recent change state until its Git index or branch changes, runs more checks in parallel, and no
  longer rescans every worktree when the window regains focus.
