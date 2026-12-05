# CI failures

1. Read the failing job's log with the `ci_logs` tool (or `gh run view <run> --log-failed`). Find
   the first real error, not the last line.
2. Decide whether your change caused it. Compare with the same job on another recent PR or on main
   (`gh run list --branch main --workflow CI`). A failure in code your PR does not touch, which also
   failed elsewhere, is not yours.
3. Yours: fix it, run the failing test file locally, push.
4. A known flake: listed in [`docs/ci.md`, "Flaky tests"](../ci.md#flaky-tests) or tracked by an
   open `ci-flaky` issue. Rerun only the failed jobs once (`ci_rerun`, or
   `gh run rerun <run> --failed`); GitHub refuses until every job in the run has finished. A second
   failure is not a flake: investigate.
   - Touched-file gate: if `CI result` fails because a test in a file your PR adds or modifies
     passed only on retry, rerun that job until it passes without a retry, then rerun `CI result`
     itself. Rerunning only the failed test job leaves `CI result` red.
5. Neither: do not rerun. Say what failed and why you think it is unrelated (for example, the same
   job fails on `main`), and tell the user.

Never weaken, skip or delete a test to turn a check green.

## After merging main

Merging `main` can bring commits that rewrite tests your change affects. Before pushing, run the
browser test files the merge changed:

```sh
git diff --name-only <old-head> HEAD -- '*.browser.ts' '*.browser.tsx'
```

Run them one at a time if memory is tight.

## Endpoint-sensitive suites

Never run tests under `apps/server/src/remoteEnvironments`, `apps/server/src/distribution`,
`packages/shared/src/ssh` or `scripts/remote-gate` on a macOS workstation. Endpoint security has
terminated F5 for them. Typecheck and lint locally, rely on CI for those tests, and say so in the
PR. Gate any new test that archives or runs executables with `SKIP_ON_MANAGED_WORKSTATION`
(`apps/server/src/testing/workstationSecurity.ts`).
