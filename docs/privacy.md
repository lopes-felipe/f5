# Privacy

F5 has no product analytics, usage telemetry, crash reporting, or installation-wide analytics
identifier. This page lists every request F5 makes on its own, what `DO_NOT_TRACK` turns off,
and what F5 keeps on disk.

Requests you start yourself are not listed: sending a prompt to a provider, opening a pull
request, cloning, signing in, installing a provider CLI and so on.

## `DO_NOT_TRACK`

Set `DO_NOT_TRACK=1` (or `true`, `yes`, `on`) in the environment F5 starts with. On macOS the
desktop app also reads it from your login shell when it is launched from Finder or the Dock.
On Windows, F5 uses the first non-blank value from the launcher environment, the User registry
scope, or the Machine registry scope, in that order. While it is set:

- provider CLI update lookups run only when you press **Check for updates**
- the remote model manifest is never fetched, even when it is enabled in Settings
- file and folder icons are drawn locally instead of loaded from jsDelivr

It does not turn off desktop app updates (see below), an OTLP collector you configured in
Settings, or anything you start yourself. Agents inherit it too, so Claude Code stops sending
usage metrics and also turns off its feature-flag-gated features, such as Code Mode and Remote
Control (see [Provider CLIs](#provider-clis)).

## Quiet server mode

Start the server with `--quiet-network` or `F5_QUIET_NETWORK=1` to skip automatic
provider update lookups, remote model manifest fetches, background quota sampling,
PR Hub polling, pull request watches, and OTLP export. An explicit provider update
check still works. Provider sessions and user-requested operations can still use the
network, and quiet mode leaves the agents' `DO_NOT_TRACK` setting alone.

## Requests F5 makes on its own

| Request                     | Destination                                                      | When                                                                                     | Turn off                                                                               |
| --------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Desktop app updates         | GitHub Releases for `lopes-felipe/f5`                            | At startup and every 4 hours                                                             | `T3CODE_DISABLE_AUTO_UPDATE=1`                                                         |
| Provider CLI update lookups | npm registry, Homebrew API, GitHub Releases                      | Periodically, for installed providers                                                    | **Settings → Providers → Automatically check for provider updates**, or `DO_NOT_TRACK` |
| Remote model manifest       | `raw.githubusercontent.com/lopes-felipe/f5`                      | Only when **Refresh model classification online** is on (off by default)                 | Leave the setting off, or `DO_NOT_TRACK`                                               |
| File icons                  | `cdn.jsdelivr.net` (vscode-icons)                                | When file lists, diffs or mentions show a file                                           | `DO_NOT_TRACK`                                                                         |
| List-price table            | `raw.githubusercontent.com/BerriAI/litellm`                      | Only when **Usage → Use model list prices** is on (off by default), at most daily        | Leave the setting off                                                                  |
| Account limits and history  | Each provider's own endpoint (see below)                         | To show account limits, and Cursor history when **Include Cursor account history** is on | Don't open limits for that account; leave the setting off                              |
| Forge APIs                  | GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo hosts you added | PR Hub, branch and pull request status                                                   | Remove the forge account                                                               |

None of these requests carries an F5 identifier. Update lookups send the package name and, for
GitHub, the repository.

### iPhone push notifications

When Phone access and APNs are configured, your host sends Apple a device push token and
the identifiers needed to open the corresponding conversation. Project and conversation names
are optional. A separate setting, **Show request details and actions on the lock screen**, is off
by default. Enabling it sends the text of supported questions and short approval requests to
Apple Push Notification service and may show it on the phone’s lock screen. Turn off that
setting in the iPhone app to stop sharing request text.

### Account limits and the credentials F5 reads

To show remaining quota, F5 reads the sign-in each provider CLI already stores and sends it only
to that provider:

- **Claude**: the Claude Code entry in the macOS Keychain, sent to `api.anthropic.com`
- **Cursor**: Cursor's Keychain token, sent to `api2.cursor.sh` and `cursor.com`
- **Codex and Grok**: credentials from their `auth.json` files, used for provider usage requests
  (`cli-chat-proxy.grok.com` for Grok)
- **OpenCode Zen**: the configured key, sent to `opencode.ai`

F5 does not copy these credentials into its own files, logs or backups. **Include local provider
history** reads OpenCode and Antigravity history from their local stores and sends nothing.

F5 never sends an Antigravity credential anywhere. It only reads the instance's local sign-in file
to check that a sign-in exists and which account it belongs to (as it does before any Antigravity
session). With **Read limits with the Antigravity CLI** on (the default for Google-account
instances), F5 runs the Antigravity CLI's own `/usage` and `/credits` commands, and the CLI uses
that sign-in for its requests to Google. F5 never logs those reports.

## Provider CLIs

Agent processes, and the commands they run, start with `DISABLE_ERROR_REPORTING=1`, which opts
Claude Code and other CLIs that honor it out of crash reports. Codex also gets
`analytics.enabled=false`, and inherited `OTEL_*` variables never reach any agent. A value already
in your environment wins, and a provider instance's **Environment** setting can override it.

F5 does not set `DO_NOT_TRACK` or `DISABLE_TELEMETRY` for agents. Claude Code reads either one as
"don't download feature flags", which turns off Code Mode, Remote Control and other flag-gated
features. To opt Claude Code out of usage metrics anyway, set `DO_NOT_TRACK=1` in the environment
F5 starts with (it then also applies to F5 itself, see above) or in a provider instance's
**Environment** setting.

Terminals and git commands keep your environment unchanged.

**Known vendor telemetry.** The Cursor SDK includes Statsig-based telemetry with no switch F5
can set.

## Resource measurements

Performance samples process IDs, parent IDs, start identities, executable
basenames, CPU time, and resident memory. It does not collect process
arguments, environments, or working directories. The process view is available
to the authenticated F5 client. Thread titles are populated from the client's
existing thread state.

Resource history is local and contains minute-level totals, operation counts,
and thread IDs. The downloadable Performance report uses ordinal thread labels
and excludes process IDs, executable names, owner labels, titles and paths.
It includes desktop process types (Main, Window, GPU and Electron utility
service names) and the kind of failure when process measurement is unavailable
(for example `exit` or `permission`). The full reason, which can quote the
first 200 characters of the process lister's error output, appears only in
Settings → Performance and the local server log.
CPU profiles are separate, user-initiated diagnostics. Profiles can contain
source filenames and function names. The resource-history toggle controls
future history writes.

## Observability export

F5 records traces and metrics locally for **Settings → Diagnostics**. It exports them only to an
OTLP collector you enter there. `OTEL_EXPORTER_OTLP_*` endpoints and headers in the environment
are ignored, with a warning in the server log, so a workstation-wide collector never receives F5
data. Exports name the host (`host.name`); set `OTEL_RESOURCE_ATTRIBUTES=host.name=<label>` to
send another label. `OTEL_SDK_DISABLED=true` still turns export off.

## What F5 keeps on disk

Everything lives under the state directory (`~/.f5` by default; see
[Environment variables](environment.md)).

- **Provider logs** (`logs/provider/`): each thread's raw provider events, rotated at 10 MB with
  up to 10 files per thread, and removed by storage cleanup once the thread is deleted. API keys,
  tokens, JWTs, `Bearer` and `Basic` credentials, passwords in URLs and private keys are replaced
  with `[REDACTED]` before writing. A secret split across two streamed chunks is not caught, and
  Claude's thinking text is kept verbatim because the API rejects a resumed transcript whose
  thinking was changed. Screenshots and other inline images are replaced with a placeholder.
- **Attachments** (`attachments/`): images and files you or an agent attach, including
  screenshots, kept with their thread.
- **Secrets** (`secrets/`): provider API keys, forge tokens and similar values, stored as files
  readable only by your user (mode 0600). Moving them to the OS keychain is planned.
- **Backups**: password-protected backups encrypt the entire archive, including conversations,
  settings, attachments and file names. Credentials are included only if you select them.
  Automatic daily backups are unencrypted and exclude credentials. Older backups may contain
  unencrypted conversations and attachments even when their credentials are password-protected.
- **Browser cookies**: the preview browser keeps its own cookies, including any you import from
  another browser, in the desktop app's profile.

There is no installation-wide identifier sent anywhere. `installation-id` under the profiles
directory stays local; backups and the profile registry use it.
