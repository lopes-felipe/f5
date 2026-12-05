# Parallel work

Several F5 threads work in this repository at once, often from the same plan. Duplicate PRs and
colliding migration numbers have happened.

- Before starting an item, list open PRs (`pull_request_list` with `state: "open"`, or
  `gh pr list --state open`) and read the titles, and the body of anything close.
- Do it again before opening your PR.
- Overlap found: build on the existing PR (stack on it, or push to it if it is yours) instead of a
  second version, and say which PR you built on. Stop and ask only when the two directly contradict.
- New migrations: check that open PRs and `main` don't already use the number.
- Do not push to other sessions' `t3code/<hash>` or `f5/wip/<hash>` branches. Your own thread's
  `f5/wip/` placeholder is yours: rename it to `f5/<type>/<slug>` before pushing.
