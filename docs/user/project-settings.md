# Project settings

Override global settings for one project, such as its default permissions, workspace or PR merge
method. Each value shows where it comes from, so you can tell an override from a checked-in
default.

![Project settings showing checked-in values from f5.json](../images/settings-project.webp)

## How to

1. Open **Settings**.
   You can also choose **Project settings** from the command palette, then configure a project.
2. Click **Global settings** at the top and pick a project.
3. Change a setting. The field shows that it is now a project override.
4. Use **Reset** on a field, or **Reset all project overrides**, to go back to the inherited value.

Project scope only lists settings a project can override. Accounts, profiles and models stay in
global settings.

The project's settings page also lets you rename it and add, edit or remove its actions.
Repository action templates from `f5.json` or `t3.json` can be reviewed and imported
one at a time. Automatic execution and shortcuts are not imported from repository files.
Each project keeps its own checkout and settings scope in F5.

For its icon, choose **Automatic**, a custom monogram, an emoji, a colored symbol, or
**Image from project**. For an image, enter a path relative to the project, such as
`assets/logo.png`, and select **Save image**. Images outside the project and symlinks
are rejected. Automatic icons use the discovered project favicon and fall back to a
monogram.

Before switching to an older F5 build that predates image icons, reset saved image icons
to **Automatic**. Those older builds cannot decode the new image-icon variant.

Two optional controls live in global **Settings → Conversation**:

- **Proactive panels** opens linked pull requests and completed-turn diffs. A manual
  panel choice made during a turn takes priority, and a dismissed diff stays dismissed.
- **Keep running threads synced** keeps active desktop threads ready to open, including
  threads outside the recent-thread cache. It uses additional memory while they run.

Both controls start off.

## Where values come from

F5 uses the first value it finds:

1. Your project override.
2. The project's older workspace default (workspace mode only).
3. The repository's `f5.json` (or `t3.json` if there is no `f5.json`).
4. The global setting.
5. The built-in default.

A checked-in `f5.json` can change permissions, the text-generation account, and writing and thread
title instructions, so review it in repositories you don't trust. To keep your own choice, set a project
override, which wins over the file. See [Project configuration](../project-configuration.md).

## When changes apply

Permission and workspace defaults apply to new drafts; existing threads keep their modes. Commit,
branch and PR text use the project's account, model and writing settings. The PR Hub uses the
project's merge default when the checkout maps to one project, and a method you pick by hand still
wins.

## Worktree location

Set **Settings → Storage → Worktree location** to an absolute folder on this machine,
such as `D:\worktrees` or `~/worktrees`, to create new worktrees on another drive.
Click **Save** (or press Enter), or leave it empty to use this profile's F5 worktrees folder.
F5 creates a separate directory for each profile beneath the chosen folder, then repository
and branch names with identity hashes. Profiles can share a parent folder without sharing
checkouts. The folder must be separate from app data and project checkouts.

Existing worktrees stay where they are. Cleanup and workspace recovery cover the default
folder and custom locations where F5 has created checkouts. Unused, reachable locations are
forgotten when saving settings; unavailable drives remain remembered. Automatic cleanup
never prunes missing registrations on custom drives. Use the reviewed Storage cleanup to
remove those entries after confirming that a drive is connected.

## Good to know

- Automatic thread settlement, worktree cleanup, auto-pull, external preview hosts, Claude in Chrome, computer use
  and agent delivery are never read from `f5.json`. Only you can turn them on.
- Deleting a project removes its overrides.
- Skill scan problems appear above project settings with the affected path. **Refresh
  diagnostics** reloads them.
- If draft settings can't load, a new draft falls back to the project's last permission mode, or
  to approval-required.

<details>
<summary>Details and limits</summary>

| Setting                             | Built-in default                                           |
| ----------------------------------- | ---------------------------------------------------------- |
| Default permissions for new threads | Full access                                                |
| Default workspace for new threads   | Local                                                      |
| Worktree submodules                 | Recursive                                                  |
| Text generation model/account       | The global text generation selection                       |
| Thread title instructions           | None (up to 2,000 characters reach the title prompt)       |
| Source control writing              | The global writing defaults                                |
| Assistant streaming                 | The server streaming preference                            |
| PR merge method                     | Last used, then squash, subject to repository capabilities |
| Automatic worktree cleanup          | The global rules in Settings → Storage                     |
| Auto-pull the default branch        | Off                                                        |
| Agent delivery                      | Settings → Git → Pull requests (Off unless you change it)  |

**Agent delivery** tells agents how far to take approved work: an approved plan or a change you
asked for, in a repository with a remote. Set it for every project under Settings → Git → Pull
requests, and per project under the project's Git settings → Shipping, where each field follows
the global value until you change it. Changing it reaches running threads on their next turn.
**Off** (the default) keeps each provider's default, which may be to commit only when asked.
**Open PRs** has agents commit, push and open the PR without asking. Agents still follow the
repository's own rules for hooks and push flags. **Open and review PRs** adds the auto-review
preset: in the New Workflow dialog, set up a Code Review and choose **Use as auto-review preset**.
**Open, review and merge PRs** also lets agents merge through F5's merge gate. Release branches
and PRs labelled `no-automerge` are never reviewed or merged automatically. **Review rounds before
handing back** caps how many comment-only PR updates an agent answers before F5 asks you.

With any mode other than **Off**, F5 also catches turns that stop mid-work, such as a final
message of "Running the full checks:" or "Next: wire the UI." with nothing after it. F5's text
generation model confirms the turn really stopped, then sends `continue` as an automation
message. It never does this after a question, a proposed plan, a PR link or a workflow turn, and
never more than twice in a row; after that the thread waits for you.

**Submodules.** `none`, `shallow` (top-level modules only) or `recursive`. Modules are initialized
with local file transport disabled and credential prompts suppressed; SSH still works for private
modules. A failed initialization logs a warning and keeps the worktree.

**Reading `f5.json`.** The file is always read from the registered project root, even when a
worktree is missing or on another branch. Fork worktree branches don't supply settings. The file
must be a regular file of at most 64 KiB, and symlinks are not followed. Each invalid field falls
back independently. A partial source-control writing object inherits missing fields from the next
layer.

**Storage.** Overrides are stored by project ID in the profile's server settings. Saving one
project replaces its whole override object without touching other projects.

**Invalid overrides.** A broken stored override leaves global and other project settings intact.
That project uses approval-required with no submodule initialization. Writes stay blocked until
the file is repaired, and F5 never silently rewrites it.

**Failure fallbacks.** If the PR preference can't load, the merge dialog uses the global
preference and shows a notice. A disabled text-generation provider falls back the same way global
settings do, while keeping your stored choice.

**Streaming.** Streaming used to default to on in the browser, and unmigrated defaults keep that
behavior. The first time a client connects, a browser-stored preference is migrated to the server
once per profile, and the first client wins.

</details>

## Related

- [Project configuration (`f5.json`)](../project-configuration.md)
- [Worktrees and storage automation](worktrees-and-storage-automation.md)
- [Runtime modes](../runtime-modes.md)
- [PR Hub and forges](pr-hub-forges.md)

See [MCP servers](mcp-servers.md) for common and project inheritance, provider support, live status, Apply, Reconnect, connection tests, tool filters, and the limits of stored-secret protection.

Thread settlement overrides live in the project's Git settings. Resolved-PR and
inactivity settlement both start disabled. Removing a project override restores
the global rule; a checked-in configuration cannot enable these automatic actions.

## Providers for one project

Open Settings, choose a project, then open Project → Providers. Each switch
controls one configured provider instance for that project. A project can enable
an instance that is globally off, or disable an instance used elsewhere. Use
**Use global providers** to restore inheritance.

New-thread defaults, model pickers, Agent Bridge provider lists, and title/commit
message generation follow these choices. If a saved helper model is disabled,
background generation uses an enabled fallback; if every provider is off, it stops
with an error. Disabling a provider blocks new turns and automatic recovery while
allowing the current session to be stopped. Existing thread history stays available.

Provider overrides are user settings. Checked-in project configuration cannot
change them. Older clients editing unrelated project settings preserve the saved
provider choices.
