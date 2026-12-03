# Windows provider Chrome feasibility

Both provider Chrome integrations are unavailable in F5 on Windows. The validation
target is Windows 11 x64, Google Chrome Stable, and an unelevated, interactive F5 desktop
session. No Windows configuration has been certified. The macOS records cover their
existing configurations.

This investigation used Windows 11 Pro x64 build 26300 and the SDK pin from F5 main
`31eca238`. The machine supplied read-only artifact evidence. The attended probe needs
a disposable Windows account or VM with Chrome Stable and the two official extensions,
provider test accounts, and a pre-opened fixture with a synthetic signed-in session.

## Claude in Chrome

Anthropic documents native Windows CLI support, per-user native messaging registration,
and account-scoped named-pipe conflicts. The official
`@anthropic-ai/claude-agent-sdk-win32-x64@0.3.326` tarball matched the SHA-512 integrity
in F5's lockfile. The executable identifies its CLI as `2.1.326` in its source chunks.
Windows reported a valid Authenticode signature for Anthropic, PBC. The executable
SHA-256 was `44e85ac6d3e36b924a0d631d3f69c13a6907491115d71e97c8eb6160c82b2aed`.
[Anthropic's Claude in Chrome documentation](https://code.claude.com/docs/en/chrome)

The CLI includes a setup path that writes a batch wrapper below the Claude config
directory at `chrome\chrome-native-host.bat`. The template uses LF and double-quotes
each argument after doubling percent signs. The native host manifest is
`%APPDATA%\Claude Code\ChromeNativeHost\com.anthropic.claude_code_browser_extension.json`.
If `APPDATA` is unset, the artifact falls back to `AppData\Local` below the user's
home. The installer calls `reg add` for the default `REG_SZ` value with no explicit
registry view, appending the host name to these roots in its configured browser order.

| Browser  | Registry root under `HKCU\Software`                |
| -------- | -------------------------------------------------- |
| Chrome   | `Google\Chrome\NativeMessagingHosts`               |
| Brave    | `BraveSoftware\Brave-Browser\NativeMessagingHosts` |
| Arc      | `ArcBrowser\Arc\NativeMessagingHosts`              |
| Edge     | `Microsoft\Edge\NativeMessagingHosts`              |
| Chromium | `Chromium\NativeMessagingHosts`                    |
| Vivaldi  | `Vivaldi\NativeMessagingHosts`                     |
| Opera    | `Opera Software\Opera Stable\NativeMessagingHosts` |

The artifact includes a path that can open the reconnect page during first-time setup.
It also contains a setup option to skip that opening. Its applicability to the exact
SDK startup and reconnect paths, the effective registry writes, and contention with a
terminal Claude process still require measurement. The Windows job prerequisites and
exact recovery of existing registrations also require validation.

To remeasure the descriptor after installing the pinned dependencies, run this on
Windows x64. It reads the executable and prints a descriptor and digest.

```powershell
bun apps/server/scripts/generate-claude-chrome-descriptor.ts --windows-probe
```

## Codex Chrome control

The installed x64 `OpenAI.Codex` MSIX `26.1120.6357.0` declared the
`codex-chrome-native-host.exe` execution alias for
`app\resources\plugins\openai-bundled\plugins\chrome\extension-host\windows\x64\extension-host.exe`.
Its Chrome and Browser plugins both identified themselves as `26.1120.50957`. The
Chrome plugin declares the `com.openai.codexextension` host. The packaged native host,
packaged `codex.exe`, and `node_repl.exe` reported valid Authenticode signatures
from OpenAI OpCo, LLC. Windows also listed
`OpenAI.CodexPrimaryRuntime.v26-1130-87-0` version `26.1130.87.0` separately.
The PATH CLI reported `0.173.0` and had a different digest from the packaged CLI.
[OpenAI's guidance for existing Chrome profiles](https://help.openai.com/en/articles/20001277-using-the-built-in-browser-in-the-chatgpt-desktop-app)

The alias declaration establishes which executable the package intends to expose. The
effective Chrome registration, runtime identity exercised by the plugin, extension-backed
call from F5's exact app-server with a private `CODEX_HOME`, supported startup fence,
and independent stop boundary still require measurement. The installed artifacts
provide a candidate for the attended probe. An upstream incompatibility has yet to be
demonstrated.

## Validation status

| Check                                                       | Claude                   | Codex                    |
| ----------------------------------------------------------- | ------------------------ | ------------------------ |
| Provider artifact inspection                                | Completed                | Completed                |
| Official extension baseline and exact F5 runtime connection | Pending isolated desktop | Pending isolated desktop |
| Startup, stop, recovery, and signed-in fixture action       | Pending                  | Pending                  |
| Packaged F5 validation                                      | Pending                  | Pending                  |

No Chrome profile or credentials were read for this investigation. No registration or
installed application was changed. The Windows x64 server unit suite exercises the
read-only Claude extraction against the bundled SDK. This check does not supply live
certification evidence.
