# Thread Orchestrator

The experimental orchestrator lets a thread use its conversation to choose work, send it to
other models and evaluate the results. You can leave the thread while it waits. Keep the F5
backend running. Automation is off by default and stays within one local project and profile.

## Start with research

1. In **Settings → Threads → Runtime**, enable **Thread Orchestrator (Experimental)**.
2. Open an idle Codex or Claude thread in the original project checkout. Finish queued turns,
   resolve approvals and stop any PR watch first. Only one coordinator can own the checkout.
3. Open **Thread actions → Start orchestrator…** or use the command palette. Review the
   model, checkout and limits. Try this objective in a disposable project.

> Have two models independently inspect the roadmap and navigation tests. Compare their
> evidence, explain any uncertainty and finish without changing files.

The parent runs read-only. It can finish immediately, ask you a question or request a batch
of work. Two research threads can run together. Once both have ended, the parent gets one
message in the original task order, including failures. A workflow occupies a batch by itself
and can run several internal stages in parallel. The parent chooses models explicitly.

Expand **Orchestrator** under the header for decisions, results and limits. Click a task to
read its source or use **Open beside**. In the Projects sidebar, delegated threads and workflows
appear indented under the parent, even after the run finishes. Workflow steps stay inside their
workflow. A child links back to its parent. **Needs you** in a
child means you should open that thread and handle its native permission or input request.
Home and the sidebar list the parent under **Needs you** for unresolved questions, approvals,
recovery confirmations and unexpected pauses. Answer product questions in the parent using
a choice or free text, or dismiss them.

## Permissions and evidence

- Research and automated parent turns require a provider that enforces read-only execution.
  Workflow slots currently require the provider's default instance. A missing model can
  pause the run. Other providers can participate only in supported workflow roles.
- Planning produces a merged plan. A revision starts a new planning workflow. Before
  approving implementation, open the plan and check its identity, model, Git commit, new
  worktree and setup command. The worktree starts from the committed base. Uncommitted
  changes in the original checkout stay there.
- Review uses the implementation's cumulative checkpoint patch. Corrections require fresh
  approval in the same worktree. F5 checks the branch, commit and local changes at review
  launch and completion. A patch that cannot fit with the plan needs a smaller change.
  After a failed writable correction, inspect the checkout before continuing.
- Desktop Chrome exploration requires a ready Claude integration, the project's Chrome
  setting and your approval. It may trigger further permission requests.
- F5 restricts coordination tools and suppresses automatic shipping. Approved provider
  sessions and project setup scripts can still run commands. Check the provider's permission
  requests and use a trusted disposable checkout. A worktree shares Git history with the
  original repository. It does not isolate processes or credentials.

## Limits and recovery

The defaults are 12 delegated actions, 12 parent turns and two active hours. **Extend and
resume** adds five actions, five turns and one hour, up to 30, 30 and eight hours. Pauses
and waits solely for a person do not use active time. Repeated work, three consecutive
failures and a third correction on one target trigger safeguards. The optional USD limit
applies separately to each workflow. Parallel stages and missing reports make the total
expense uncertain. **Unknown** means the provider has supplied no usable cost.

**Pause** holds the next provider dispatch, including the next stage of a workflow.
Admitted work may finish. Sending a message in the parent interrupts automation and
dismisses any pending question or approval. **Resume** rechecks the run. Turning the experiment off also pauses
unfinished runs. Turn it back on and resume explicitly. After a restart F5 checks saved
submissions and outcomes. If delivery is uncertain, inspect the source before confirming a
retry because it could repeat work. A workflow retry stays in its original workflow.
An implementation retry requires a new approval. A rejected correction can be proposed again.

**Cancel task** targets a single delegation. **Stop** ends coordination and leaves accepted
work to finish independently. **Stop orchestration and active work** also requests
cancellation of owned work. Check the source threads for work the provider could not stop.
Conversation history, edits and worktrees remain available.

## Local acceptance exercise

From the F5 source checkout, run a development instance with separate test configuration.
Use a fresh temporary directory for each run and configure test provider accounts there.

```sh
test_root=$(mktemp -d)
HOME="$test_root" F5_STATE_DIR="$test_root/state" CODEX_HOME="$test_root/codex" CLAUDE_CONFIG_DIR="$test_root/claude" F5_DEV_INSTANCE=coordinator bun run dev
```

If your Bun runtime fails during WebSocket negotiation, use the Node server build. Run
`bun run --cwd apps/web build` and `bun run --cwd apps/server build`, then run
`node apps/server/dist/index.mjs` with the same isolated environment variables.
Use `bun run dev:desktop` with the same isolation for the Chrome exercise. Add a separate
disposable Git repository with a named branch, a committed frontend roadmap, sample data
and a known navigation defect. Repeat the research objective above and this Review Merge
scenario in separate runs.

> Coordinate the next frontend improvement. Read the roadmap, compare independent
> technical evidence and explore visual alternatives where available. Ask me about product
> choices. Prepare a multi-model plan and wait for approval before implementation. Verify the
> changes independently, correct defects and stop before starting another phase.

Watch for overlapping research and switch away while it runs. Restart the backend after
one result. Check that only one wake arrives, that the pending question survives reload and
that approval matches the plan and base. Verify the original checkout stays unchanged,
reviewers find the defect and the next review uses a different patch after the correction.
Exercise pause, cancellation and low limits separately. Neither objective should require
copying prompts between threads.

SSH projects, nested coordination, document workflows, autonomous publication and dedicated
mobile controls are outside this experiment. Provider recovery, browser access and worktree
setup depend on the local environment. Treat this as a development preview.
