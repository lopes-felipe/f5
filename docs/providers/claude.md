# Claude

Set up Claude Code in F5. You can use one account, separate work and personal accounts, or route
Claude through OpenRouter or Claude Code Router.

![Settings → Providers with Codex and Claude signed in](../images/settings-providers.webp)

## How to

1. Run `claude auth login` once in a terminal.
2. Open **Settings → Providers**. The default Claude provider uses the executable bundled with
   F5, so you don't need a global `claude` command.
3. Leave **Claude HOME path** empty to use your normal home directory.
4. Pick a Claude model in the composer and start a thread.

## Work and personal accounts

Claude Code 2.1.347 and later skip instructions under `~/.claude` when `CLAUDE_CONFIG_DIR` selects another directory. Put account-specific instructions in that profile’s `CLAUDE.md`. Project instructions still apply. F5 does not link the directories.

Claude may begin compacting near 400,000 tokens even when the session has no explicit compaction marker.

Give each account its own Claude home:

```bash
mkdir -p ~/.claude_personal_home
HOME=~/.claude_personal_home claude auth login
```

Then add a second Claude provider in **Settings → Providers** with **Claude HOME path** set to
`~/.claude_personal_home`. Name both providers clearly (for example "Claude Work" and "Claude
Personal"). Each provider row shows the signed-in email; click the blurred email to reveal it.

An existing thread only offers Claude providers that use the same Claude home, because Claude Code
keeps account and session state together in that home.

## OpenRouter

Add a Claude provider with its own home (for example `~/.claude_openrouter_home`) and set these
**Environment variables** on it:

| Variable               | Value                                       |
| ---------------------- | ------------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`                 |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter key (mark it **Sensitive**) |
| `ANTHROPIC_API_KEY`    | Empty                                       |

Use `https://openrouter.ai/api`, not `/api/v1`. To pin models, also set
`ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`
and `CLAUDE_CODE_SUBAGENT_MODEL`. Run `/status` in a Claude session to confirm the base URL. See
[OpenRouter's Claude Code guide](https://openrouter.ai/docs/guides/guides/claude-code-integration)
for current details.

## Claude Code Router

F5 needs no special provider for [Claude Code Router](https://github.com/musistudio/claude-code-router).
Start the router, add a Claude provider with a dedicated home, and copy the variables that
`ccr activate` exports into that provider's **Environment variables**. Mark tokens as sensitive.

## Presets on the same account

Add another Claude provider when you want a named preset ("Claude Experimental") rather than a
new account. Use a different **Claude HOME path** for different Claude files, and **Environment
variables** for keys, base URLs or router settings. Don't put variable assignments in **Launch
arguments**.

## Good to know

- Sensitive variables are stored as server secrets and never sent back to the app.
- **Auto** access mode lets Claude's own reviewer approve actions. It can approve risky commands
  without asking; use it only where that is acceptable.
- Use `/goal <objective>` to set a native Claude goal, `/goal` to check it, and
  `/goal clear` to clear it. The chat header shows the goal and its status. Claude owns
  the evaluation and continuation; F5 mirrors its native output. A stopped or failed turn
  keeps the goal active. SDK mode does not distinguish a passed check from an evaluator
  timeout or an impossible verdict when Claude reports a successful completion.
- **Settings → Threads → Endpoint-safe commands** (off by default) refuses the shell commands
  that corporate endpoint-security software tends to terminate F5 for: listing every process
  (`ps -ax`, `pgrep`), scanning another vendor's executable (`strings`, `rg -a`), reading
  `~/.ssh`, `~/.aws`, `~/.claude` or `~/.codex`, and a recursive delete outside the thread's folder.
  The agent is told the command did not run and why. The same setting covers Cursor, Antigravity,
  Grok and custom ACP agents, and it is a guardrail against accidental commands, not a sandbox: a script can
  still do these things.
- Native compaction and file checkpointing are on by default. You can turn either off per
  provider; the change applies at the next session start.
- **Prompt before compacting resumed sessions** (off by default) shows Claude's resume dialog
  before compacting. **Auto-compact window** sets when automatic compaction starts.
- F5 keeps Claude transcripts for 3,650 days so old threads can resume. Deleting a thread removes
  its transcript from F5-owned homes.
- **Confine file edits to the workspace** (off by default, per provider) stops Claude's file tools
  from writing outside the project. It also removes worktree switching (`EnterWorktree`/
  `ExitWorktree`) and does not limit Bash. It applies at the next session start.
- **Claude sub-agent effort** (Settings → Threads, next to the sub-agent model) sets the effort
  sub-agents run at. Left on Default, a sub-agent on another model uses that model's default
  effort. A `CLAUDE_CODE_SUBAGENT_EFFORT` provider variable wins.
- **Analyze usage** on a Claude usage card scans this machine's Claude transcripts (up to 60
  seconds) and lists what drives usage, with recommendations. Other devices and claude.ai are not
  included, and results are kept in memory until the server restarts.
- **MCP Apps**: when an MCP server's tool declares a `ui://` app, a successful call renders the app
  in the chat, as with Codex. Calls the app makes to non-read-only tools ask for your approval.
  App tool calls need the bundled runtime (or another version that supports them); otherwise the
  app shows that they are unavailable.
- Provider instances and [profiles](../profiles.md) solve different problems. Instances are several
  Claude entries inside one profile, each with its own Claude home. A profile is a separate F5
  environment with its own projects, threads, accounts and in-app login.

<details>
<summary>Details and limits</summary>

Opus 5.6 and Sonnet 5.6 use native 1M context and start at `medium` effort. They require adaptive thinking. Fast mode for Opus 5.6 depends on the capability reported by the runtime and can incur a higher rate on Google Cloud.

Availability depends on the account and endpoint. Enterprise admins must enable the models. A Claude apps gateway must list them explicitly, and Bedrock Mantle did not offer them at the 2.1.354 release. Check your provider’s data retention and regional routing policies before selecting 5.6. Bedrock can route an explicit 5.6 model ID to a global profile where a regional profile is unavailable. If `CLAUDE_CODE_EXTRA_BODY` disables thinking or configures `between_tools`, remove that override before using Sonnet 5.6. [Claude Code release notes](https://code.claude.com/docs/en/changelog#2-1-354)

For gateways using `ANTHROPIC_AUTH_TOKEN`, the bundled runtime sends an `x-api-key` only when it is explicitly configured. If a proxy requires that header, set `ANTHROPIC_API_KEY`, `apiKeyHelper` or a custom header. Subscription proxies with custom TLS settings may also need to admit requests under the `/v1/messages/` prefix. [Claude Code release notes](https://code.claude.com/docs/en/changelog#2-1-353)

| Topic                | Detail                                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundled runtime      | Claude Code v2.1.354 (Agent SDK 0.3.354)                                                                                                                                  |
| Model requirements   | Opus 5.6 and Sonnet 5.6 need v2.1.354+. Fable 5.2 needs v2.1.290+ and Fable 5.1 needs v2.1.257+. Opus 5.5 needs v2.1.280+, while Sonnet 5.5 and Haiku 5.5 need v2.1.299+. |
| Default model        | Opus 5.5 with `medium` effort                                                                                                                                             |
| Custom executables   | Older versions hide models that require an upgrade. Opus 5.6 and Sonnet 5.6 require a reported version.                                                                   |
| Auto-compact window  | `0` for the CLI default, or 100,000–1,000,000 tokens                                                                                                                      |
| Transcript retention | `F5_CLAUDE_CLEANUP_PERIOD_DAYS` overrides the 3,650-day default; a value in the instance's `settings.json` wins                                                           |
| Task tools           | Native `TaskCreate`/`TaskUpdate`/`TaskList`/`TaskGet` by default; set `CLAUDE_CODE_ENABLE_TASKS=0` on the server for `TodoWrite`                                          |
| Thinking             | Provider option `thinking`: `{ "type": "adaptive" }`, `{ "type": "enabled", "budgetTokens": 8000 }` or `{ "type": "disabled" }`                                           |
| Account usage        | One card per Claude provider on the Usage page; values above 100% are shown as reported                                                                                   |
| Full access          | Claude Code's own safety checks, ask rules and policy can still ask; F5 shows those asks instead of approving them for you                                                |

</details>

## Related

- [Usage and limits](../user/usage-limits.md)
- [Provider prerequisites](../provider-prerequisites.md)
- [Codex](codex.md)
- [Claude implementation and release notes](../reviews/claude-provider-releases.md) (contributors)
