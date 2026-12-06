- Agents can check whether a PR may merge with the new `pull_request_ready` tool, which lists every
  blocker (checks, conflicts, unresolved threads, the auto-review, drafts, exclusions, facts F5
  could not verify). `pull_request_merge` now never merges release branches or `no-automerge`
  PRs. Under Agent delivery "Open, review and merge PRs", it also waits until the PR is ready and
  merges one PR at a time.
