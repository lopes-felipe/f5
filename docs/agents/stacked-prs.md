# Stacked PRs

Feature work lands as a stack (`AGENTS.md`, "One Problem per PR"). Each PR targets the branch of
the PR below it. Force-pushes are not allowed, so stacks move forward with merges, never rebases.

## Auto-merge

Enable auto-merge only on PRs whose base is `main`. A PR based on another branch has no required
checks, so GitHub would merge it into that branch at once. Enable it on a stacked PR after it is
retargeted to `main`, and only when the `main` ruleset requires `Review gate` and `Changelog`
(`AGENTS.md`, "Git and GitHub Command Policy").

## Before pushing to a stacked branch

Check the base is still open: `gh pr view <base> --json state`. The user merges stack bases without
saying so. A push to a merged PR's branch reaches nothing; redo the work on the lowest open PR.

## After the base is squash-merged

The next branch now conflicts on every file the base touched. Those conflicts are history noise:
the squash carries the patch the branch already holds. Do not resolve them by hand.

1. Bring in everything the base branch got after you branched: `git merge origin/<base-branch>`
   (its final head). Skip this when `git merge-base --is-ancestor origin/<base-branch> HEAD`
   already succeeds.
2. Bring in `main` as it was just before the squash: `git merge <squash>^`, resolving the few real
   conflicts.
3. Trial the next step without touching your tree:
   `git merge-tree --write-tree -X ours HEAD <squash>` must report no conflicts, and
   `git diff HEAD <that tree>` must be empty. If it is not, the squash holds content your branch
   lacks: stop and merge `<squash>` normally instead.
4. `git merge -s ours <squash>` (records the squash without changing files).
5. `git merge origin/main`, resolving only real conflicts.
6. Before retargeting, read `git diff origin/main...HEAD --stat` and the diff itself: it must show
   only your PR's changes. Any reverted line from the base PR means a step above went wrong; fix it
   before going on.
7. Retarget the PR to `main`: `gh pr edit <n> --base main`.
8. Merge each higher branch forward the same way; those merges change no files.

If the base branch was deleted, skip the recipe: `git merge origin/main` and resolve the conflicts
normally.

A non-empty `git diff <base-branch-head> <squash>` usually means only that `main` moved before the
squash. That is not a reason to change the recipe; step 2 covers it.

## Conflicts with main

Merge `origin/main` into your branch and resolve. Never rebase. Changelog fragments (`changes/`)
never conflict, and migration numbers can: when an open PR or main already uses your migration
number, take the next free one.
