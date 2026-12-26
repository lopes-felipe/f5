# Agent playbooks

Short, imperative runbooks for coding agents working in this repository. `AGENTS.md` links each
one where it applies. They hold what earlier sessions learned the hard way, written once for every
provider instead of in one agent's private memory.

| Playbook                          | Read it when                                                  |
| --------------------------------- | ------------------------------------------------------------- |
| [Push and sign](push-and-sign.md) | A commit or push fails, hangs or waits on a passphrase        |
| [CI failures](ci.md)              | A check fails on your PR                                      |
| [Stacked PRs](stacked-prs.md)     | A PR below yours merged, or your branch conflicts after one   |
| [Releases](releases.md)           | You are asked to release, or betas seem stuck                 |
| [Host commands](host-commands.md) | A command cannot run in your shell (sandbox, endpoint policy) |
| [Parallel work](parallel-work.md) | Before starting an item and before opening its PR             |
| [UI changes](ui-changes.md)       | Your PR changes anything a person sees                        |
