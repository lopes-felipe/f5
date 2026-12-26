# Runtime modes

A runtime mode is a thread's permission posture: what the agent may do without asking you. You
choose it per thread from the access chip in the composer.

Recent Claude versions forward more shell syntax and file moves for approval. In a read-only workflow F5 applies the same shell classifier to commands with variables, brackets, comments, assignments, newlines or non-ASCII text. From F5 protocol 59 an interactive Auto session can ask you when Claude cannot check an action. Unattended workflow stages cannot grant that approval. From Claude Code 2.1.351, read-only workflows use Plan without Auto. F5's mandatory hook and permission callback decide which commands may run, even when the Auto classifier is unavailable.

![Access menu with Supervised, Accept edits, Auto and Full access](images/getting-started-runtime-mode.webp)

## How to

1. Click the access chip in the composer (it shows the current mode, such as **Supervised**), or
   press `mod+shift+a` on desktop.
2. Pick a mode. New sessions in that thread use it.
3. To change the default for new threads, use **Settings → Threads → Default permissions**, or
   override it per project in [project settings](user/project-settings.md).

## Modes

| Mode             | What the agent may do                                               |
| ---------------- | ------------------------------------------------------------------- |
| **Supervised**   | Asks before edits and commands                                      |
| **Accept edits** | Edits files freely and asks before other actions                    |
| **Auto**         | The provider's own AI reviewer approves actions, not F5 and not you |
| **Full access**  | Runs commands and edits without prompts. This is the default        |

## Provider support

| Provider    | Supervised | Accept edits | Auto | Full access |
| ----------- | :--------: | :----------: | :--: | :---------: |
| Codex       |    Yes     |     Yes      | Yes  |     Yes     |
| Claude Code |    Yes     |     Yes      | Yes  |     Yes     |
| OpenCode    |    Yes     |     Yes      |  No  |     Yes     |
| Cursor      |    Yes     |      No      |  No  |     Yes     |
| Grok        |    Yes     |      No      |  No  |     Yes     |
| Antigravity |    Yes     |     Yes      |  \*  |     Yes     |
| Muse Code   |     No     |     Yes      |  No  |     Yes     |

\* Antigravity offers **Auto** only when the installed version advertises its own reviewer. F5
enforces the other modes itself, and asks before every action while **Plan** is on. See
[Antigravity](providers/antigravity.md).

Muse Code approves in-workspace edits in every mode, so F5 never offers Supervised for it. See
[Muse Code](providers/muse.md).

## Good to know

> [!WARNING]
> **Auto** can approve risky commands without asking. Use it only where that is acceptable.

- The mode is saved with the thread, so reconnects and resumes keep it.
- A repository's `f5.json` can set the default mode at or below your global level of autonomy.
  Your project override takes precedence.
- If F5 can't load the settings for a new draft, it falls back to **Supervised**.

<details>
<summary>Details and limits</summary>

| Mode         | Codex (`approvalPolicy` + `sandbox`)                     | Claude Code (`permissionMode`) |
| ------------ | -------------------------------------------------------- | ------------------------------ |
| Supervised   | `untrusted` + `read-only`                                | `default`                      |
| Accept edits | `on-request` + `workspace-write`                         | `acceptEdits`                  |
| Auto         | `on-request` + `workspace-write`, reviewer `auto_review` | `auto`                         |
| Full access  | `never` + `danger-full-access`                           | `bypassPermissions`            |

Claude uses `auto` only when the model and CLI support it; otherwise the session falls back to
`default` and F5 asks before actions.

In settings and `f5.json`, the values are `approval-required`, `auto-accept-edits`, `auto` and
`full-access`. See [Provider architecture](provider-architecture.md) for how adapters apply the
mode.

</details>

## Related

- [Threads and workspaces](user/threads-and-workspaces.md)
- [Project settings](user/project-settings.md)
- [Agent browser and computer use](user/agent-browser-and-computer-use.md)
