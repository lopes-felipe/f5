- Push on the default branch no longer commits files that changed while its confirmation was
  open; a Push chosen with nothing to commit only pushes. Choosing a feature branch from that
  confirmation still commits the new changes there.
- Checkpoints keep new files when the repository's .gitignore has a blank line with Windows
  (CRLF) line endings.
- Switching to a remote branch no longer stops a slow checkout after 10 seconds, which could leave
  a half-updated working tree in large or LFS repositories. A checkout that prints nothing for
  5 minutes is stopped instead, and a failed switch no longer leaves a stale local branch behind.
- Commit, push & PR on a branch that turns out to be the pull request's base now stops before
  committing or pushing, instead of pushing to the base branch and then failing. When the code
  host cannot report the default branch, F5 asks the remote before guessing `main`.
- Worktree cleanup keeps a build or cache folder that contains a nested Git repository, including
  a Git clone installed as a package in `node_modules`.
