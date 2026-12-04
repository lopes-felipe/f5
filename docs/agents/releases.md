# Releases

The full process is in [Releasing F5](../release.md). These are the rules agents get wrong.

## "Release a new stable version"

- Run `bun run release:prepare --stable X.Y.Z` (dispatches preparation) and hand back the release
  PR link, its changelog summary and its check status.
- Never merge the release PR and never enable auto-merge on it (a `release/prepare-` branch, or any
  PR that changes `release-intent.json`). Releases are immutable; the user merges it.
- PRs merged after the release PR was prepared are not in it. Say so, and offer to prepare it again.

## "Betas seem stuck"

1. Open issue "Release publication blocked" (label `release-blocked`): its latest comment names
   the stalled commit or the failing publisher step.
2. Publisher green but no new beta: main CI on newer commits has not passed. Usually macOS runners
   are saturated: every merge queues 9 macOS jobs and about 5 run at once. Cancel older main CI
   runs (`gh run cancel`) and `gh run rerun <run> --failed` on the newest commit, or on a commit
   whose release candidate already built.
3. "Update information is unavailable" on beta only: a draft or a non-semver tag tops
   `releases.atom` (`gh release list`, look for Draft). Only an admin can delete `v*` tags or drafts:
   tell the user exactly which ones.

Never create a tag or release on the repository unless it is `v<semver>`, or
`0.0.0-<name>-<id>` for non-app artifacts.
