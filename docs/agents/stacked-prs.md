# Stacked PRs

Feature work lands as a stack (`AGENTS.md`, "One Problem per PR"). Each PR targets the branch of
the PR below it. Force-pushes are not allowed, so stacks move forward with merges, never rebases.

## Auto-merge

Enable auto-merge only on PRs whose base is `main`. A PR based on another branch has no required
checks, so GitHub would merge it into that branch at once. Enable it on a stacked PR after it is
retargeted to `main`.

## Before pushing to a stacked branch

Check the base is still open: `gh pr view <base> --json state`. The user merges stack bases without
saying so. A push to a merged PR's branch reaches nothing; redo the work on the lowest open PR.

## After the base is squash-merged

The next branch now conflicts on every file the base touched. Those conflicts are history noise:
the squash carries the patch the branch already holds. Do not resolve them by hand.

1. Confirm the squash is exactly the base branch: `git diff <base-branch-head> <squash>` is empty,
   and `git merge-base --is-ancestor <base-branch-head> <your-branch>` succeeds.
2. `git merge -s ours <squash>` (records the squash without changing files).
3. `git merge origin/main`, resolving only real conflicts.
4. Retarget the PR to `main`: `gh pr edit <n> --base main`.
5. Merge each higher branch forward the same way; those merges change no files.

If step 1 fails (the base got extra commits after you branched), merge the squash's parent first
(`git merge <squash>^`), resolve the few real conflicts, then continue from step 2.

## Conflicts with main

Merge `origin/main` into your branch and resolve. Never rebase. Changelog fragments (`changes/`)
never conflict, and migration numbers can: when an open PR or main already uses your migration
number, take the next free one.
