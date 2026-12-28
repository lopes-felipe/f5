# Agent browser and computer use

> Contributors: the technical reference for agent browser and computer-use automation. For setup, see [Agent browser and computer use](user/agent-browser-and-computer-use.md).

**Contents:** [Native computer preview](#native-computer-preview) · [Rule: tools installed, execution gated](#rule-tools-installed-execution-gated) · [F5 preview](#f5-preview) · [External sites allowlist](#external-sites-allowlist) · [Computer use v2 architecture](#computer-use-v2-architecture) · [Provider-native integrations](#provider-native-integrations) · [Certification and validation](#certification-and-validation)

How agents (Claude and Codex) see and drive web pages and, optionally, this computer, and
the safety rules each path follows. Settings live in **Settings → Browser & Computer** and
per project in the Browser & Computer category of project settings. Every flag below is ANDed with
`enableAgentBrowserAccess`. A checked-in `f5.json` can never set `previewExternalHosts`,
`enableClaudeInChrome`, `enableCodexChrome`, or `enableAgentComputerUse`
(`USER_ONLY_PROJECT_SETTING_KEYS`).

## Native computer preview

Native computer control is available on macOS 14+ and Windows x64 build 19041+ in
development and packaged builds as an **uncertified preview**. Browser access and
computer use default to enabled, with background computer execution; saved choices
are preserved. On macOS, grant Screen Recording and Accessibility in System
Settings. On Windows, run F5 unelevated in an unlocked interactive session.
Start a new Claude or Codex turn and approve each app in F5's native dialog.
Interacting with a background target pauses that app; your input pauses foreground
control. ⌃⌘Esc on macOS or Ctrl+Alt+Shift+F12 on Windows stops every scope.
Pause blocks screenshots, zoom and inspection as well as input. Status/app metadata
remain available to explain the pause.

This availability change does **not** certify the existing or new binaries. All
`COMPUTER_CONTROL_CERTIFIED` constants remain false. Signed installed-build/TCC,
full protection/display coverage and additional Windows acceptance remain pending;
the [Windows rollout record](computer-certification/windows-preview.md#rollout-record)
separates passed native checks from pending scenarios.
Provider built-in computer control stays unavailable. Provider-native Chrome
integrations open only through a certification record (see
[Provider-native integrations](#provider-native-integrations)); no record certifies yet.
Prior machine receipts remain evidence for their recorded binaries only.

Project grants contain opaque receipts issued and checked by Electron main. Editing
`computer-access.json` cannot mint an approval. In this preview, receipts live only
in main memory: remembered approvals survive backend restarts while F5 is running,
but restarting F5 requires genuine consent again. A session revoke also prevents
replaying its old receipt. Native dialogs identify the bundle ID/executable and
quote the agent's unverified reason after F5's own instructions.

Every macOS desktop backend and its descendants run under a kernel sandbox that
blocks Apple Events, synthesized HID control, WindowServer/capture/accessibility service connections,
LaunchServices GUI launch, launchd job creation and privileged task ports. It applies
even when computer use is off, because another profile or SnapShot may already have
obtained F5's permissions. Filesystem/network coding tools retain their existing
access; shell GUI automation must use F5's consent-mediated computer catalog.
There is no unsandboxed fallback if the sandbox launcher fails.

In the macOS desktop app, agents and F5 terminals can request browser logins through the profile's
generated `$BROWSER` launcher or `open https://…` shim. A private Unix socket
forwards only HTTP(S) URLs to Electron main over desktop IPC. Main rejects userinfo
and URLs longer than 4096 characters, then shows a card in the bottom-right of the
requesting profile's window with the ASCII (punycode) host, the URL (expandable to
its full length), the profile and a countdown. Choose Open, allow that hostname
until F5 quits (from the Open menu), Copy link, or Cancel. The card never takes
focus, and F5 never activates for it: a hidden window is shown inactive, a
minimized one stays minimized, and a closed one is reopened without focus. Unless
the window was already focused, the Dock bounces and a system notification
appears until the request settles. Closing the window cancels the request.

Main remains the authority. It accepts an answer only from the profile's F5 app
main frame on the app origin, and only for the request currently shown. Except for
Cancel, the isolated preload must also have seen a trusted click or keypress
anywhere in that window within the last second. That shows recent user activity,
not that the user clicked the card. A wrong answer throws and leaves the request
pending. This is not a widening: the app renderer can already open any HTTP(S) URL
without a prompt through `desktop:open-external`. If no card acknowledges the
request within three seconds (fifteen while the window is still loading), or the
renderer crashes, main falls back to a native dialog with the same choices. Host
approvals are separate per profile, survive backend restarts,
and disappear when F5 quits; they are never written to disk or Keychain.
Host approvals include HTTP and HTTPS on every port, including loopback hosts.
Browser launches share a per-profile limit of ten per rolling minute; excess
requests return `busy` without launching another tab.

Only one consent card is active per profile, with up to three waiting requests; the
card shows how many are waiting.
Every request expires after five minutes, including queue time. The launcher
prints the URL for manual copying before connecting, and exits 0 for opened/copied,
1 for denied/busy/invalid, or 2 when the desktop bridge is unavailable. Programs
that hard-code `/usr/bin/open` cannot use this bridge; other `open` arguments
(including `open -a`) still reach the system command and remain sandboxed.
Standalone macOS servers, Linux and Windows keep their existing browser environment.

Every included window is audited for secure fields, including background apps and
second windows. Missing, partial or timed-out accessibility scans mask the nearest
containing web/scroll area, or the window when no such region is known.
The default fast mode uses best-effort browser accessibility search: visible password
fields omitted by Chrome can remain in the image. Conservative mode walks the tree.

## Rule: tools installed, execution gated

Preview tools are installed in every interactive desktop session. Each call resolves the
live policy (`resolveAgentBrowserPolicy`), so toggling a setting applies on the next tool
call without restarting the session. Policy lookups fail closed.

| Capability                | Claude                                                                                | Codex                                                                                             | ACP (Cursor, Grok, Antigravity)                                         |
| ------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| F5 preview (`preview_*`)  | In-process SDK MCP `f5_preview`                                                       | Loopback HTTP MCP `__f5_preview`                                                                  | Awaiting per-harness preview startup verification                       |
| External sites in preview | Allowlist (`previewExternalHosts`)                                                    | Same allowlist                                                                                    | Same live allowlist                                                     |
| Chrome integration        | Claude in Chrome (`--chrome`) once `claude-chrome` certifies; `--no-chrome` otherwise | ChatGPT for Chrome through F5's `node_repl` proxy once `codex-chrome` certifies; Full access only | Unsupported                                                             |
| Computer use              | F5 native; Claude's built-in starts only in interactive terminals                     | F5 native; Sky (`codex-builtin`) gate closed pending the spike                                    | Awaiting per-harness live verification; no executable catalog installed |

### ACP harnesses

The read-only `bun apps/server/scripts/acp-capability-probe.ts` sends only `initialize`;
it never authenticates or creates a session. Use `--state-dir <profile-state-dir>` to
probe an existing managed Antigravity installation. The [2026-10-18 probe report](computer-certification/2026-10-18-acp-capability-probe.json)
records Cursor `2026.07.09-a3815c0` advertising HTTP and SSE. Grok was not installed;
Antigravity had no selected managed installation. HTTP is selected for Cursor. There
is no evidence requiring the conditional stdio shim; non-HTTP harnesses receive no
F5 catalog until that transport is implemented and checked.

ACP preview installation is closed by the frozen `ACP_PREVIEW_CATALOG_VERIFIED` flags (all false). Once a harness passes a preview-only startup/inventory run, ordinary desktop sessions can install tools lazily after negotiation, with
an unguessable server name and one credential per runtime. New, load, resume and
fallback payloads use the same memoized list. Read-only workflows, synthetic turns
and external runtimes do not install these catalogs. Browser access is checked on
every call, so enabling it requires no restart. Computer policy and execution-mode
changes also never trigger an ACP conversation restart.

The [control run](computer-certification/2026-10-18-acp-preview-review-control.json) and
[preview-only run](computer-certification/2026-10-18-acp-preview-review-preview.json)
both timed out during `authenticate`, before `session/new` sent any MCP configuration.
This identifies a startup blocker independent of MCP installation, but proves no live
preview compatibility. The opt-in `F5_ACP_PREVIEW_LIVE=cursor` suite in
`integration/acpPreviewMcp.live.test.ts` compares both paths and lists the model's preview
inventory only after startup succeeds. Tests inject verification overrides; production
verification records are frozen and cannot be changed by the live suite.

Every ACP log boundary structurally redacts nested MCP header/env values, including
serialized frames. Unparseable frames become a fixed marker. Session-owned exact
credential scrubbers also remove echoed credentials from diagnostics and remain
alive for late producer callbacks after token revocation. Credentials are revoked
immediately on disposal; retaining a scrubber confers no execution authority. Ordinary
sessions keep readable setup, authentication and transport diagnostics with scrubbed
causes. Fixed setup codes apply only when a computer-capable lineage or installed F5
catalog could expose private configuration. Computer-capable logs additionally mask
error/cause details; structural credential redaction applies to every ACP session.

Computer catalogs remain closed by `ACP_COMPUTER_CATALOG_VERIFIED` (all false).
Installing one additionally requires a desktop that negotiated
`computer-agent-identity-v1`. F5 never impersonates Claude or Codex for an old desktop.
`computer-activity-correlation-v1` is independent of identity and background execution;
old desktops retain summaries but their uncorrelated native thumbnails are suppressed.

When the computer integration is exercised in tests, exact identity can only be
established by captured, verified harness metadata. No such parser has been certified.
Otherwise classification fails closed: tool inputs must be provably native to remain
visible. Unknown IDs, update-only events, permissions and replayed tool calls are
redacted. A persistent boolean records computer-capable session lineage; no inventory
of screen content or typed strings is persisted. Raw/decoded logs and adapter mapping
use the same classifier. Computer-session prompts are hidden from native logs too.

Unknown permissions always ask with hidden inputs, including in full-access mode.
They never inherit an F5 exemption from their title, kind or a look-alike server name.
A future exact-identity parser may allow only the harness's allow-once option; F5's
broker still owns live policy, session consent, per-app grants and plan-mode vetoes.
Harness plan-mode limitations must be reported, never worked around by relaxing mode.

Adapters retain provenance synchronously at admission, prepare/sanitize events before
enqueueing them, then release it. Only the existing recognized image-result shapes can
be persisted; other image/content shapes are dropped. Authenticated `computer.activity`
events supply detailed activity and thumbnails independently of provider tool output.
Cleanup finalizers run after runtime shutdown, including failed authentication,
startup interruption, failed session creation and failed configuration.

`F5_ACP_COMPUTER_LIVE=cursor|grok|antigravity bun run --cwd apps/server test:file integration/acpComputerMcp.live.test.ts`
is an explicit opt-in transport/privacy probe using simulated input and delayed fixture
consent. The [Cursor startup attempt](computer-certification/2026-10-18-acp-cursor-live.json) timed out and is not eligible to open a gate. `F5_ACP_COMPUTER_REPORT` saves its bounded result. It does **not** constitute
complete harness certification: held takeovers, harness-native plan-mode behavior and
unrelated-session attribution also need live evidence. A separate PR per harness must
attach complete passing conformance/privacy evidence before flipping its flag.

## F5 preview

- **Provenance.** Claude tools are classified by exact `mcp__<server>__<tool>` name, and
  only after `mcpServerStatus()` reports the server as `source: "sdk"`. A project server
  with a look-alike name never inherits F5's exemptions.
- **Approvals.** Observation (`status`, `snapshot`, `screenshot`, `wait_for`) never prompts.
  Read-only workflow stages may observe but not write artifacts, so they get `snapshot`
  without `save: true` and no `screenshot`. Mutating tools follow the runtime mode; one
  "allow for session" grants the whole mutating family.
- **Screenshots.** `preview_screenshot` captures through a saving snapshot: the agent gets
  the image plus the saved artifact's id, without the page text and element lists.
- **Owner.** When no preview is open the server asks the most recently active window to
  host one (`ownerRequested`). The window pins a headless preview (at most 2 pinned of 4
  instances) and adds a Preview tab without stealing focus. Pins are released on user
  close, on `ownerReleased`, or after 10 minutes without agent activity.
- **Serialization and take-over.** Mutating actions run FIFO per thread (32 queued at most)
  and per tab in the desktop process. **Take over** pauses the thread: the running action
  stops at its next checkpoint (poll loops, before input, between 64-character typing
  chunks), queued actions fail with `PreviewAutomationControlInterruptedError`, and the
  agent is told to ask the user before continuing.
- **Bounds.** Snapshot images are at most 2560 px and 8 MiB (PNG, then JPEG, then smaller).
  Structured snapshot data is trimmed to 256 KiB, and the whole response must fit in 16 MiB.
  Anything larger fails with `PreviewAutomationResultTooLargeError`.
- **Diagnostics.** Snapshots include the last 50 console messages, navigation and failed
  loads, and the action timeline for the tab.
- **Screenshots in chat.** Before a tool lifecycle event is compacted into an activity,
  its inline images (PNG, JPEG, WebP, 8 MiB each) are moved into the attachment registry
  (owner kind `activity`, migration 109) and the result is scrubbed, so neither the
  activity nor its `mcpResult` text holds base64. Payloads keep only `mcpImages`
  references: one per tool item and 200 per thread, with `mcpImagesOmitted` counting the
  rest. Attachment ids derive from the thread, tool item, and content, so replayed or
  repeated events reuse one file. Bytes are staged, registered, then promoted, the same
  lifecycle chat uploads use, so startup recovery finishes or discards an interrupted
  write. Provider event logs replace inline base64 with a placeholder. Reverting a turn
  drops the ownership of its activities' screenshots, and storage cleanup reclaims the
  files.

## External sites allowlist

Grammar, one entry per line:

- `example.com`: that host over HTTPS.
- `*.example.com`: its HTTPS subdomains.
- `http://intranet.local`: one host over plain HTTP.
- `*`: any DNS host over HTTPS, after an explicit confirmation.

IP literals never match wildcards. Ports, paths, credentials, and other schemes are
rejected. Loopback is always allowed.

The desktop process enforces the list on `will-navigate`, `will-redirect`, and main-frame
`did-start-navigation`, and re-checks the current URL before and after every agent action.
A blocked navigation during an agent action fails it with
`PreviewAutomationNavigationBlockedError` (status reason `external-blocked`) instead of
opening the system browser. `preview_evaluate` is refused on any non-loopback page.
Sign-in popups stay with the user; the agent sees `popupOpen` in status and snapshots.

## Computer use v2 architecture

Computer control defaults to enabled with background execution and is currently
**awaiting certification** on both macOS and Windows. Linux reports
`unsupported-platform`. The native implementation targets macOS
14+ and Windows 10 2004+. Setting `F5_COMPUTER_CONTROL_DEV=1` enables local engineering
validation only in unpackaged builds; it cannot enable a certified release. Both
platforms have preview availability flags separate from certification.

For local use from this checkout, build with `bun run build:desktop`, quit any
existing F5 instance, then launch with
`F5_COMPUTER_CONTROL_DEV=1 bun run --cwd apps/desktop start`. Check **Computer use**
in Settings → Browser & Computer, grant the missing macOS permissions if needed, and start a new
provider session. The root desktop launch also passes this development flag
through Turbo. A running app must be restarted to receive the flag; setting it
in a different shell cannot change the existing process. This remains an
uncertified development path, and the flag is ignored by packaged builds. Native
preview availability is enabled by `COMPUTER_CONTROL_PREVIEW`, independently of certification.

Electron main is the device authority. Every profile backend inherits a private Node IPC
channel with an incarnation UUID and a versioned hello. There is no network computer host
registration and no renderer execute method. Claude's native tools use the in-process
`f5_computer` SDK MCP server; Codex uses catalog-scoped bearer credentials on
`/mcp/computer` (`__f5_computer`). Preview and computer credentials cannot be exchanged.

Main supervises an OS-specific helper, an execution lease across profiles, bounded
mutation and observation queues, replay protection and capture-excluded overlays. A
session chooses one backend. **Automatic** prefers a built-in only when its provider,
platform and version have certified consent, per-call veto, stop, observation, F5
isolation and profile isolation. **F5 only** forces the native implementation. This
preference is user-level and cannot come from a checked-in project file. Claude/Codex backend selection changes can restart the provider session at the next turn;
ACP policy changes apply live and never restart its conversation. Session bindings record
the selection, installed-tool state and configuration fingerprint; replaced Codex
processes cannot deliver lifecycle or tool events into their replacement session.

The built-in certification registry is empty. The read-only availability probe identifies
installed ChatGPT plugin version/manifest hashes without enabling or importing a global
provider home. The currently installed app ships a disabled `cua_repl` placeholder that
needs ChatGPT's dynamic launch configuration. The bundled Chrome plugin has no
standalone MCP launch definition; its skill expects a host-provided `node_repl` runtime.
The readiness probe distinguishes these installed, host-managed plugins from missing or
unreadable installations and records both versions and manifest hashes in the preflight.
Codex's [hook documentation](https://learn.chatgpt.com/docs/hooks) supports explicit
PreToolUse denial but specifies fail-open behavior for callback failures and specialized
paths that can omit the gate. A hook alone cannot supply F5's fail-closed veto. Supported
runtime launch, complete veto coverage and profile isolation remain integration gates.

Claude's [computer-use documentation](https://code.claude.com/docs/en/computer-use)
requires the interactive CLI and excludes non-interactive `-p` mode used by the Agent
SDK. General SDK elicitation support does not establish supported computer-use launch
or app-access consent. These are upstream integration constraints, not permission to
start an external computer-use server or weaken F5's gates.
F5 does not guess plugin configuration, copy ChatGPT resources, start
`claude --computer-use-mcp` as an external server, or install two computer catalogs into
one session. With those gates closed the selected available backend is native, with the
built-in reason shown on both providers' capability chips. If native lacks a host, platform support or certification, no
computer catalog is installed. Recoverable helper/permission/monitor failures keep the
native catalog installed and fail calls with their current reason, without restarting
the provider session. Adding a certification record alone does not install a
provider built-in: its supported launch, consent and veto bridges must be wired before
the availability probe can return true. That runtime wiring is still pending.

| Guarantee                                     | F5 native release gate     | Built-in provider gate             |
| --------------------------------------------- | -------------------------- | ---------------------------------- |
| F5-owned machine lease and global pause       | Required                   | Required                           |
| Per-call pre-execution veto                   | Required                   | Required                           |
| Consent that the agent cannot answer          | F5 app dialog              | F5 dialog or certified provider UI |
| F5 cannot be targeted                         | Per-event ownership checks | Must be demonstrated               |
| Ungranted content excluded from capture       | Required                   | No F5 guarantee                    |
| Stop under 100 ms                             | Required                   | Current provider action may finish |
| Per-event hit testing and secure focus checks | Required                   | No F5 guarantee                    |
| Persistence sanitization                      | Required                   | Required                           |

### Observation, controls and history

`computer_wait` replaces repeated screenshot polling. Without an app it sleeps
for 2 seconds by default; with `app` and an exact `role` and/or `name`, it waits up to
5 seconds for presence. `timeoutMs` is 100–10,000 ms. Presence attempts inspect at
most 100 nodes and back off 250 ms, then 500 ms. Partial trees can prove
presence, never absence. One monotonic deadline covers resolution, IPC and sleep;
pause, turn end, session replacement, policy and grant changes interrupt the wait.
Only one wait runs per session. `screenshot: true` captures afterwards; a failed
capture still returns the wait metadata. Status carries the full guidance; actions
carry a short safety clause. The 19 descriptions total 6,993 characters when
serialized as a JSON array, below 7,000 and over 50% below the old repeated guidance.
MCP initialization and Claude SDK registration additionally carry server instructions.
With app and no condition, wait polls every 250 ms and returns after a complete,
nonempty tree remains unchanged for 500 ms. Truncated trees wait the full timeout.
`inspect: true` returns the last tree; waits replace earlier snapshots.

On macOS, app-targeted foreground actions without captures on a single display defer
the 300 ms settling gap until the next helper request. Captures, open/activate,
untargeted actions and multiple displays retain inline settling before sampling metadata.
Focus actions poll keyboard focus for up to 500 ms and return `verification.verified`.
No new native timing certification is claimed.

The inspection performance harness runs with:

    bun scripts/performance.ts computer --helper <debug-helper> --output <new-report.json>

It measures separate small and large deterministic fixtures at a 400-node limit,
with five warmups and thirty repetitions per fixture. The large case must retain at
least 350 nodes and be complete. Reference and timed inspections both use background
delivery. Fixture reset runs outside the timed region; five helper/fixture cold starts
are diagnostics only. CPU samples cover the driving process only.
This command measures inspection coverage. The separate computer-tasks scope
measures the task, overlay, wait and batch scenarios through the real tool layer,
broker, desktop controller, overlay and native helper:

    F5_COMPUTER_PERFORMANCE=1 bun scripts/performance.ts computer-tasks --helper <debug-helper> --output <new-task-report.json>

Run this only on an attended, idle, unlocked desktop. It grants only newly created
synthetic fixture apps, rejects other app targets and takeovers, and stops after
the first failure or physical interruption without replaying input. Windows also
requires --fixture-bin-dir with the prepared synthetic fixture executable.

The task scope runs five warmups and thirty measured repetitions with fixture reset
and preparation outside timing. It also records five cold helper/fixture starts.
Effects are checked using counters and booleans, including exact synthetic text and
Enter ordering; the batch task must use two MCP calls and the unbatched task four.
Preparatory inspections and screenshots are excluded from element-lookup and
coordinate timings. Failed or truncated inspections cannot establish an improvement.

Its backend-to-main transport is in-process; external MCP transport, provider/model
turns and helper/renderer CPU are not measured. Optional stage probes record only
durations or bounded counters, never typed text, screenshots, names or arguments.
Computer reports distinguish inspection and task coverage and reject mismatched
fixtures, harnesses, configuration or normalized inspection digests. The comparison
command applies the median improvement targets and the existing p95 regression rule:

    bun scripts/performance.ts compare <baseline-task-report.json> <candidate-task-report.json>

Matched native measurements and attended Windows 11 validation are still merge gates.
Matched old/new-helper reports and live native/Electron validation remain required.
The helper's other-instance status means an existing F5 helper owns the device;
the harness never stops that process to obtain benchmark access.

The --sequencing flag on rehearseHelperMacos.ts enables the delayed-focus fixture
and checks verified focus, Unicode input, Enter after input and spacing between
successive app-targeted writes. This rehearsal uses real input in the synthetic
fixture and must run on an idle, unlocked Mac.

`computer_batch` runs 1–20 known element, type, key or wait steps in one app under
one queue slot and delivery mode. It stops at the first failure or unconfirmed effect;
completed steps must never be repeated. Focus must verify before subsequent type/key.
Background type/setValue must verify. Optional settle, inspect and screenshot run at
the end within the shared 60-second execution budget.

Captures are invalidated at mutation admission and on pause, grant/policy changes,
session replacement and reconnect. The broker admits images only for the current
request, generation and observation epoch. Late completions never restore an old
thumbnail. Success without a capture and failed captures clear it as well.

Pause all snapshots its targets and sets every one to paused. Stop independently
attempts suspension and turn interruption for each target, retaining failures from
both stages. Failed or unconfirmed targets remain **Stop unconfirmed** with an
explicit Retry Stop; there is no automatic retry. Retained pause/recovery summaries
carry `leaseHeld: false` only after authoritative host release. Check the app after
`OutcomeUnknown`, then observe before another action. Resume requires the trusted
local confirmation; remote clients explain where to resume. The stop shortcut is
**⌃⌘Esc** for the Mac host, including when operated remotely.

Pending computer consent participates in existing badge, sound, toast and system
notification attention. The dialog identifies the project/thread, shows its actual
deadline and counts other waiting requests. Sidebar and home status pills are unchanged.
Only the WebSocket push carries `expiresAtMs`; the native consent request is unchanged.

The live card's Actions popover keeps the last 30 tool outcomes per thread. The
server tool layer alone publishes history via `source: "tool"`, so desktop and tool
failure notifications cannot duplicate a row. Successful tool summaries do not touch
the current capture. Access-request storage keeps at most 20 settled entries per
thread and 200 globally; pending requests survive pruning. Both histories reset on
connection replacement. Idle cards have no timer; completed activity and lease-release
feedback schedule only the next expiry. Computer timeline headings require authenticated
provenance, carried as `computerTool`; server names alone never create that heading.

### App consent and protection tiers

Observe `computer_status` first, then `computer_list_apps` and `computer_request_access`.
Requests show a desktop dialog and a timeline card. **Review access** opens native dialogs
owned by Electron main. The renderer only identifies the pending request; its allowance,
typing, remembering and session-action fields are ignored. Native dialog choices alone
produce the answer on the owning profile's private host channel. Requesting app consent
releases existing native execution before the dialog is shown. Cancel defaults to deny;
main revalidates request expiry and backend incarnation after every dialog. Resume of actual
computer control also requires a native confirmation, independently of renderer gestures. Web clients show “Answer on the computer running F5”. Requests
expire after 300 seconds; turn/session end closes them. Full-access runtime mode never
bypasses app consent, pause or protected targets. Other runtime modes also require a
session-actions approval; plan mode permits observation only.

| Tier    | Examples                                                                                                            | Rights                                                 |
| ------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| blocked | F5 (including dev Electron), security/permission/login UI, Settings, task management and system administration apps | Never grantable                                        |
| view    | Password managers, Keychain Access                                                                                  | Capture and inspect only                               |
| click   | Terminals, IDEs, automation apps, other agent apps; Windows Explorer app windows                                    | Interaction; typing requires separate **Allow typing** |
| full    | Other apps, including browsers                                                                                      | Interaction and typing                                 |

The authoritative catalog is `packages/shared/src/computerApps.ts`, generated into both
native builds and checked for drift in CI. Dock, menu-bar status items, Control Center,
Notification Center, Spotlight, Start, tray and desktop shell surfaces are never
application grants. Browsers carry “This app can act on sites you are signed in to”.
Typing into a click-tier app can run commands. Its native dialog defaults to Deny and
separates **Allow clicks** from **Allow clicks and typing**; remembering defaults off.
`computer_request_access` accepts `typing: true` to request a typing upgrade after click-only
access. Ordinary duplicate requests do not prompt again, and a declined typing upgrade is
not prompted again within the same turn. Full-tier native approval explicitly says
**Allow control and typing**. Unknown apps retain the plan's full-tier ceiling; identity
classification is not a sandbox and consent is required for every app.

Grants last for the provider session, across turns. “Remember for this project while F5
is running” writes main-issued receipts to server-owned `computer-access.json` under
`ServerConfig.stateDir`, through serialized atomic writes. Invalid or incompatible files are quarantined with their original bytes
preserved and startup continues without remembered grants. If quarantine fails, remembering
is disabled until storage is repaired. Session deny overrides a remembered grant. Revoke narrows live access;
Forget removes a remembered grant from project settings. A backend restart retains
remembered grants only while desktop main remains open; restarting F5 expires them.
Settings patches and model tool calls cannot add grants. Filesystem edits cannot
mint a main-owned approval receipt, widen its rights or reuse a receipt after it has
been revoked in that session. Unrestricted filesystem access still permits modifying
other user files; these grants are not a general filesystem sandbox.
These controls govern F5's computer tools, not every command an unrestricted shell
can run. For desktop macOS profiles, separate AppleScript/`osascript`, capture and native Accessibility programs are blocked by the backend sandbox rather than inheriting F5 permissions. For separately launched headless servers, such programs are subject
to macOS permissions and its own execution policy; the F5 computer lease and pause
cannot supervise an independent process that bypasses this tool interface.

### Capture, coordinates and accessibility

Native screenshots include granted apps only. macOS uses ScreenCaptureKit include-only
application filters; Windows composes granted top-level windows with `PrintWindow` onto a
neutral canvas and never reads desktop pixels. F5 and overlays are excluded; detected secure
fields in included windows are masked before encoding. `hiddenContent` indicates that
on-screen windows were omitted or privacy masking hid content. Capture enables Chromium
accessibility before reading password fields. On macOS, the profile-global
`computerUsePasswordMasking` setting defaults to `fast`; `conservative` bypasses web-area
search. Both modes retain a 20,000-node / 256-depth / 2-second capture audit budget
and mask unaudited regions. AX calls have a process-wide 250 ms timeout.
The broker injects the mode into the hashed internal envelope, including action captures,
wait captures and zoom; agents cannot override it. The experimental environment switch
no longer controls masking. Missing request mode retains the conservative legacy walk.
Screenshots report the actual mode in `passwordMasking`; older helpers and Windows omit
it and are labeled Legacy / unknown. The helper status advertises `passwordMaskingSupported`.
An audit's `complete` flag means its calls finished, not that Chrome exposed every field.
The 50,050-node Chrome fixture has demonstrated both delayed-frame and nested-frame
password misses with successful search audits; settled captures that pass do not negate
these known coverage limitations.
An unreadable accessibility tree produces an empty,
inaccessible inspect result; it does not expose secure values through inspect/setValue.

Each display has a geometry generation covering bounds, physical pixel size, scale and
rotation. Negative origins and mixed DPI are supported by the coordinate contracts.
macOS pixel dimensions use the display mode backing resolution. Windows full-window
captures are cropped to the visible DWM frame before composition, preserving coordinates.
Coordinate input uses the actual Windows hit recipient, rejects cloaked, transparent and
ambiguous layered targets, and verifies window regions.
Model dimensions use `s = min(1, 1456 / longEdgePx, sqrt(1150000 / areaPx))` and floor the
scaled dimensions. Coordinates are integer pixels in that display's screenshot, with
exclusive upper bounds. They map through pixel centers into native space. Zoom is viewing
only; clicks always use display screenshot space. Coordinate tools require a fresh
screenshot's generation. Geometry changes fail instead of remapping silently.

Zoom crops an approved region from a sharper capture before image-size scaling; its
rectangle uses the original display screenshot coordinates. Zoom images are for viewing
only and do not replace the display geometry used for clicks.

Prefer `computer_inspect` and `computer_element_action` for accessible elements. Native
AX/UIA actions re-resolve opaque snapshot references against the live app/window and
refuse stale or secure elements. Unsupported actions return an explicit error and do not
fall back to coordinate input. Coordinate actions drive the foreground pointer and
keyboard, hit-test each emitted event, and recheck focus and grants between typing
chunks. Open/activate operations resolve apps through native installed-app catalogs;
there is no shell, arbitrary executable path or raw native message tool.

Capture images are at most 8 MiB encoded; inspect is bounded to 400 nodes, depth 30 and
256 KiB; other results are 64 KiB and complete tool responses 16 MiB. Screenshot results
reach the model intact. Persisted images use the existing attachment pipeline, with a
200-image and 64 MiB per-thread budget; excess images count as `mcpImagesOmitted`. Computer
screenshots in plan mode are not persisted. The native NDJSON line limit is separately
12 MiB; both helpers return a correlated `ResultTooLarge` for oversized responses.
This differs from the complete MCP tool-response limit of 16 MiB.

### Stop, pause and failure handling

The helper starts suspended and takes a per-user OS device lock. Another F5 build holding
that lock reports `other-instance`. Main grants one execution lease across profiles and
renews a monotonic one-second execution permit every 250 ms. Main stalls or channel loss
therefore suspend input locally. Helpers release held buttons/keys on cancel or suspend.
Their input monitor and heartbeat must remain healthy; an unhealthy monitor blocks input.
Windows verifies mouse and keyboard hook acknowledgments independently. Hook callbacks
set atomic stop flags; a separate worker releases held input.

The fixed kill chords are **⌃⌘Esc** on macOS and **Ctrl+Alt+Shift+F12** on Windows. Physical
keyboard/button input or sufficient mouse movement also self-suspends the helper before
notifying main. Main drains queued actions, latches pause, invalidates the lease, clears
visuals, and notifies the backend. A native suspend without acknowledgment within 50 ms
kills the helper; any replacement starts suspended and receives the current grants
again. Idle unavailable status never performs a timed suspend round trip. Heartbeat
health is separate from generation-specific permit-expiry notifications, so an old
suspended heartbeat cannot pause a new lease. Banner/live-card Stop suspends locally
before interrupting the provider turn. Resume is explicit and invalidates screenshot
geometry. Already-delivered OS actions cannot be undone.

Lease release is exact-holder and generation-aware. Turns release execution while keeping
grants; session disposal clears grants. Idle leases release after 60 seconds without a
mutation. Other profiles receive only an anonymous lease banner. Activity, app names, action
thumbnails and lease-holder metadata stay in the controlling profile.
Renderer loss affects UI only; main and helper retain the control/stop path. Backend IPC
disconnection cancels work and releases that backend's lease. Losing host/helper during a
mutation reports `OutcomeUnknown`: take a screenshot before retrying. Mutations are never
retried automatically after ambiguity. Duplicate request IDs join the admitted result;
different payload hashes are rejected and evicted IDs remain tombstones for their
execution generation. Transport dispatchers keep at most 65,536 invocation tombstones per
MCP initialization and refuse new IDs at saturation. Completed observation IDs are retained
as well: expiring an ID could change a late retry from rejected into a fresh call. MCP
re-initialization creates a new invocation identity scope, rejects retired session headers,
and does not deduplicate calls made with a new scope. After `OutcomeUnknown`, a client must
observe before deliberately issuing any new action; it must never automatically re-submit
a mutation after reconnect. This boundary is covered by the mutation re-initialization test.
Preview-only pause/resume remains available with missing or unhealthy computer helpers;
remote resume is refused for a held native/Chrome lease or a main-authoritative computer pause.

Overlay rendering is bounded to 100 ms (typically a 90 ms pointer cue) and cancellation releases its queue slot without
allowing late dispatch. If an observation worker blocks in another app (including Windows
`PrintWindow`), the 10 s supervisor timeout suspends and retires the helper; replacements
start suspended and no action is retried. Three such failures in 60 s require explicit Retry.

Screen Recording/Accessibility permission failures and periodic macOS Screen Recording
re-prompts report `missing-permissions`. F5 opens the appropriate Settings pane only on
explicit user action; capture errors never silently invoke a permission prompt. Main and
helper permission identities must agree before release certification.

### Background delivery and per-app leases

Settings → Browser & Computer → Computer use → Execution mode chooses `background` (default) or `foreground`
(`computerUseExecutionMode`, machine-wide, no project override). Background lets each agent
act inside one named, granted app through Accessibility without moving the pointer or
changing focus, so the user keeps working. The preview is available on macOS and Windows
(`COMPUTER_BACKGROUND_PREVIEW` in `apps/desktop/src/computer/certification.ts`; with the gate
closed, unpackaged builds can still opt in with `F5_COMPUTER_BACKGROUND_DEV=1`). Foreground
is available as an explicit setting. When the preference is background but delivery is unavailable, tools
fail with the reason (`unsupported-platform`, `peer-capability`, `preview-off`,
`permissions`, `monitor-unhealthy`) instead of silently using the foreground.

Peers negotiate `background-ax-v1` without changing protocol version 1: the backend hello
lists capabilities, Electron answers with `hostCapabilities`, and the helper hello lists its
own (current helpers always list `background-ax-v1`). A legacy peer on any hop keeps the thread
foreground-only and receives only the legacy single-holder `leaseChanged` message. Electron
answers with the capability only while the background preview gate is open, so with the gate
closed every user stays on that legacy protocol and no background path (receipts, policy
revisions, `observationInvalidate`, execution states) runs. A thread's policy revision keeps
increasing across provider-session replacement, matching Electron's per-thread minimum.

Leases have a scope: `foreground`, `app` (background, one app) or `takeover` (foreground for
one app, bound to a native approval receipt). One lease per thread; several threads may hold
`app` leases for different apps at once. `app` leases on the same app conflict, and a
foreground or takeover lease conflicts with everything. Chrome/browser-integration leases
are foreground. The helper keeps a permit per execution generation, so suspending, draining
or retiring one thread never affects another; physical input tagged to a target app stops
only the thread acting in it, while untagged input pauses foreground holders only.

#### Who holds Chrome: attribution, idle release and preemption

A `Busy` refusal names its holder when it is in the same profile: main fills `resource`
(`chrome` or `computer`) and `holderThreadId` (plus `threadTitle` for native leases), and
the server broker adds the Chrome holder's title and `holderIdle` before the refusal reaches
a tool or session setup. Other profiles' holders stay anonymous (`holder: "other-profile"`
only). The model sees, for example, `Busy: Chrome is held by thread "Fix login" (working).`;
a failed tool call's activity carries `heldByThreadId`, which the live card shows as
**Held by <thread>** linking to it. Claude session setup that loses the lease records the
same message as its Chrome detail.

A Chrome holder is **idle** between turns with no Chrome call running, neither paused nor
in recovery, and idle by its session's own account (`registerChromeReleaser`'s `idle`). A
Claude session is never idle while work that would die with its CLI runs: a native
operation such as `/compact`, background agents, tasks not yet terminal (shells, monitors,
subagents), or a wake-up or cron job it scheduled (`ScheduleWakeup`, `CronCreate`). Its stop
is re-checked under the thread lock; a refusal (a turn or work started meanwhile) resumes
idle tracking and the preempting acquisition gives up at once. An unknown holder state
(main's report still in flight) is left out of the `Busy` message rather than guessed. Both Claude and Codex report their Chrome calls (`reportChromeCalls`), so the
banner always knows. An idle holder leaves the global banner, since another thread
preempts it: only the holding thread's live card shows it, as a one-line "Chrome idle"
strip with **Release**.

- **Idle release:** a Chrome-enabled Claude session stops `CLAUDE_CHROME_IDLE_MS` (10 min)
  after its last turn or Chrome call, as Codex's runtime does after `CODEX_CHROME_IDLE_MS`.
  The session exits gracefully with "Stopped while idle to free Chrome…"; main releases the
  lease once it sees the CLI exit, and the next message resumes the session with Chrome.
- **Preemption:** `broker.acquireChromeLease` (Claude and Codex Chrome setup) goes through
  `withChromePreemption`: on a same-profile `Busy` naming a Chrome holder, the broker asks
  that holder's registered releaser to give way. Only an idle holder agrees (Claude stops its
  session, Codex stops its runtime with `release`); the broker then waits up to
  `CHROME_PREEMPT_WAIT_MS` (8 s) for main to report the lease gone and retries once. A
  working, mid-turn, other-profile or slow holder returns the attributed `Busy`.
- Native `leaseAcquire` and foreground takeovers wait in main's admission queue behind a
  Chrome holder, so the broker calls `preemptChromeFor` first: when this profile's Chrome
  holder is another thread and the scope conflicts with Chrome (foreground, takeover, or a
  registered browser in background), an idle holder is released before the request is
  queued, and the queue admits as soon as main reports the lease gone. A working holder
  keeps Chrome and the request waits as usual; a refusal after the wait names the holder.
- **Release** in the banner calls `computer.chrome.release`, the same path. It answers an
  `outcome` (`released`, `not-holder`, `working`, `timeout`) so the banner says why a
  release didn't happen.

The first background mutation in a session needs a native session approval (“F5 may keep
acting in granted apps while you work elsewhere”), including full-access sessions. Electron
mints the session receipt; it is bound to profile, backend incarnation, thread, session and
policy revision. Every tool call is classified before display selection or screenshot
preparation:

- `screenshot`, `zoom`, `type`, `inspect`, `openApp` and `elementAction` (`press` and
  `setValue` only) need `app` in background;
  otherwise the tool reports `app-required` (“Specify app: the app to act in.”).
- App screenshots show only that app's windows (`captureScope: "app"`, no cursor or menu
  bar) and never authorize display coordinates.
- `type` inserts text through accessibility and reads it back; `verification.verified:
false` means confirm with inspect or a screenshot. Secure text entry waits
  (`waiting: "secure-input"`).
- `click`, `drag`, `scroll`, `key`, `move` and `activateApp` report `ForegroundRequired`.
  Apps listed in `COMPUTER_BACKGROUND_POLICY.foregroundOnly` and apps that activate
  themselves during background actions also require the foreground.

`computer_request_foreground {app, reason}` asks for an explicit takeover of one app. Electron
reserves the takeover, shows a native dialog quoting the reason, waits until the user's input
has been idle for 1.5 s (30 s limit), drains every background holder, then asks the helper
for its current idle age and input sequence and arms the lease. The helper resumes the armed
generation only if its input sequence is unchanged; any input in between stops it. The approval
must name the reservation's exact thread, session, turn and app, or no receipt is minted.
Foreground steps on that app reuse it until the turn ends, the agent
passes `executionMode: "background"`, or a stop/policy event revokes it. While a takeover is
armed, other threads get `TargetBlocked foreground-busy`; acting in another app reports
`TargetBlocked other-app`. If the user is using the target app, background actions report
`TargetBlocked user-active` without latching a pause.

A settings change that alters effective computer policy (computer use, execution mode,
backend, browser access, or those per-project overrides) runs a policy admission barrier: the
server closes admissions, bumps the affected bindings' policy revision (every thread for global
changes, only that project's threads for overrides), cancels pending consent/takeovers and
execution, sends `observationInvalidate` and awaits its drain, applies the change and reopens.
Unrelated edits never pass the barrier. Electron rejects older revisions afterwards and the
session approval must be granted again. Background mode forces the F5 native backend.

Interruptions before dispatch report `Interrupted`; after dispatch, `OutcomeUnknown`, which
puts the thread into recovery until the user resumes locally. This covers cancellation,
timeouts and helper loss alike, and text cut short by a pause or stop. Foreground typing
checks the permit and focus before each 32-character chunk's keydown only, never before its
keyup, because the inserted text may move focus as its own effect (Chrome reports a
combobox's active option as focused). Focus counts as unchanged while the field keeps
keyboard focus or the new, non-editable focus lies inside the field or an element it
controls. A focus move after some text was sent stops typing with `verified: false`,
`charactersDelivered`/`charactersRequested` (UTF-16 code units) and `stoppedBy`; a move
caused by the last chunk is caught during settling and reported as `verified: false`.
`computer_batch` stops after either. Local Pause/Resume changes native
control and the thread's Chrome lease together, native first: a refusal about the thread's
target keeps Chrome paused, while an unavailable helper still lets a Chrome holder resume
Chrome and leaves native latched. Resuming only one would leave the other latched. Element
actions dispatch with a 2 s AX messaging timeout in both deliveries. A foreground press that
still times out but has removed its own element (a swatch closing its popover) is reported
unverified, not unknown. Main logs each `OutcomeUnknown` the helper reports as `computer
outcome-unknown` with the op, app, delivery and AX error code, plus `cause=<tag>[/<kind>]`
when the helper names the failure it escalated (macOS only); outcomes main infers itself
(request timeout, helper loss) are not logged there. The agent-facing error is unchanged.
A dispatched mutation keeps excluding conflicting scopes (including Chrome) after its lease is released, until the helper
answers or a drain confirms. A generation still stuck in its app after the helper's 5 s drain
bound reports `drained: false`: that work stays excluded and is drained again, a takeover
gets `foreground-busy`, and the shared helper is retired only if it stops answering
altogether. When the helper confirmed the OS action before an optional
screenshot, a later stop keeps `actionCompleted: true` and reports only `screenshotError`.
Only AX errors that prove nothing was written fall back to `ForegroundRequired
typing-unsupported`. Screenshots finishing after an invalidation are discarded and
app-scoped captures never authorize coordinates. The banner and live card show every
holder with its delivery, app, execution state (`active`, `waiting-secure-input`, `paused`,
`recovery`, pending takeover) and pause cause; background-only control uses a quieter style.

`bun apps/desktop/src/computer/rehearseBackgroundMacos.ts` is the Phase 0 delivery spike for
the certified background apps; it writes a bounded metadata report to
`docs/computer-certification/<date>-macos-background-delivery-spike.json`.

### Visual feedback and persistence

Main shows click-through, protected overlay windows on every display, with provider
colors, a labelled cursor, action labels and click ripples. Pause, release and display
changes clear/rebuild overlays. Chat shows transient activity, available action thumbnails,
granted apps with Revoke, and Pause/Resume/Stop. Thumbnails travel on `computer.activity`
and are not persisted. Native control of real browsers is separate from structured DOM
control, which remains in the F5 preview.

Adapter logging and central ingestion sanitize verified computer-tool provenance before
persistence. Typed text, semantic values, inspect names/values and raw error strings are
removed, including nested fields. Codex built-in `cua_repl` JavaScript and text output are
entirely omitted. This does not modify model-facing results or erase provider-managed
conversation history. Look-alike project server names do not acquire trusted provenance.
Verified tool identities survive nested Claude and Codex lifecycle envelopes, so MCP
cards show the server/tool name and sanitized summaries. Redacted historical metadata
cannot be reconstructed from the stored generic card. Raw tool I/O remains available
to the model but is never restored to these persisted cards.
The sanitizer retains at most 65,536 item/block identities across active sessions. At
saturation it conservatively redacts subsequent events for affected computer-enabled
threads until session release, rather than forgetting an identity and leaking late results.
Before queue admission, both adapters store bounded computer screenshots through the
attachment registry and enqueue only sanitized summaries and attachment references.
Missing storage, unknown threads, plan mode, or exhausted image budgets produce an
omitted count. Queued references survive session/provenance disposal. Central ingestion
keeps these references when creating activities and still extracts other MCP images.

## Provider-native integrations

| Integration      | Record           | Path                                                           | Lease                            | Status         |
| ---------------- | ---------------- | -------------------------------------------------------------- | -------------------------------- | -------------- |
| Claude in Chrome | `claude-chrome`  | CLI `--chrome`, native host registered by the CLI              | Until idle (10 min) or preempted | Gate closed    |
| Codex Chrome     | `codex-chrome`   | Codex starts ChatGPT.app's `node_repl`; desktop main adopts it | Until idle (10 min) or preempted | Gate closed    |
| Codex Sky        | `codex-computer` | Proxy to `SkyComputerUseClient mcp` (spike only)               | Foreground, per call             | No record      |
| Claude built-in  | none             | The CLI starts computer use only in interactive terminals      | n/a                              | Not applicable |

### Single certification source

`packages/shared/src/providerIntegrationCertification.ts` embeds the records in
`packages/shared/src/certification/*.generated.json`. `isIntegrationCertified(integration,
platform, arch)` is the only gate; desktop main's Chrome lease, the server's availability
checks and computer backend selection all call it, so they cannot disagree. A record
certifies only with an `evidenceId` naming a scrubbed report in
`docs/computer-certification/<evidenceId>.json`, the `evidenceCommit` (the clean F5
commit that run exercised), and what its runtime needs to work: `toolNames` for Claude;
for Codex Chrome, `toolInventorySha256`, `toolNames` covering the allowed tools and the
`turn_ended` drain hook, `identity.admission: "session"` and a `versions.codexMin`
floor; and `toolInventorySha256` for Sky. Runtime never reads `docs/`; the desktop smoke
test asserts the records are bundled into main. No record in this build carries an
`evidenceId`, so every gate is closed and each surface shows the specific reason
(platform, architecture, custom binary, home mismatch, isolated profile, awaiting
certification). A report supports a record only when every required assertion is `true`,
versions and inventory match, its `sourceCommit` equals the record's `evidenceCommit` and
it is not `dirty`; a unit test re-checks every cited report with `evidenceMismatches`.

Certification is a one-time **evidence** run: a live harness runs outside F5 on a clean
checkout of main and writes a report; the stamper validates it and stamps the record,
which lands on main by PR. Publication (the release publisher and
`bun run release:promote --tag vX.Y.Z`) then only requires every certifying record's
`evidenceCommit` to be in the source's history. It reads records at the commit the remote
tag names and refuses a local tag that differs; for a tagless draft (publishers create the
tag only right before undrafting) it reads them at the full source SHA the draft records,
and creates the tag there just before publishing.

Per-build **acceptance** is optional and never blocks a release. To check a build by
hand, install its DMG and run
`bun run integrations:accept --integration <i> --candidate-run <run-id> --artifact <dmg>`,
which hashes the DMG, requires the installed app's cdhash and version to match it, and
walks the `INTEGRATION_ACCEPTANCE_CHECKS` list: process stops, idle stop, background work
(fixture hits) and manifest bytes are observed; the rest are confirmed. It writes
`docs/computer-certification/acceptance-<version>-<integration>-darwin-<arch>.json`.

If a check fails, withdraw the record (`--withdraw <id> --reason <note>`), note it in
the CHANGELOG and cut a new release.

Codex records hold a **certified floor**: the stamper writes the exercised ChatGPT app,
plugin or service versions (and, for Codex Chrome, the Codex CLI version) as `appMin`,
`pluginMin`, `serviceMin` or `codexMin` with no `*Max`, so newer builds stay open
(settings note "Certified on ChatGPT <floor>; running <version>"). Every runtime start
still re-inspects signatures, extension IDs, origins, the host name and the helper, then
verifies the live tool inventory digest against the record; any mismatch closes that
session with its specific reason. Floors
can overlap: the installed version picks the record with the highest floor at or below
it (`recordForVersion`), so a newer floor stamped for a changed inventory takes over for
the builds it covers while older builds keep theirs. Acceptance exercises that same
record.

Floors are a deliberate trade-off. Behaviour is re-verified only by a new live run;
newer ChatGPT builds are trusted on their signatures, identity and unchanged inventory
(names and schemas; tool descriptions are not hashed, and F5 shows only the stamped
ones). A behaviour regression behind an unchanged inventory is handled by withdrawing the
record, and **withdrawal is not retroactive**: it reaches users only when they update F5.
Installed F5 builds keep accepting later ChatGPT builds until then.

`bun apps/server/scripts/generate-claude-chrome-descriptor.ts --check` (CI job
`macos-profiles`) verifies the Claude descriptor against the pinned CLI and fails
on drift. On a source build it compares parsed JSON. For a bytecode-only build,
run `bun apps/server/scripts/capture-claude-chrome-bytecode.ts` on the target Mac
before `--check`. The capture verifies the signed CLI in a temporary profile with
synthetic credentials and a loopback endpoint. It checks each native host registration,
the wrapper and the connected MCP tools without sending a prompt. The checker reads
the resulting receipt without launching Claude. A changed executable, SDK or descriptor
requires another capture. Only an existing matching floor can use this path.

Writing runs the repository formatter. Regenerating keeps older records, because journals reference them, and keeps
any withdrawal. Claude records are **floors** too (`sdkMin`, `cliMin`, no ceiling;
legacy `sdkVersion`/`cliVersion` keys are rewritten on the next write).
`claudeChromeRecordFor` is the one gate for server, desktop and acceptance: it picks the
record with the highest floor at or below the bundled SDK, withdrawn and unstamped ones
included, and admits it only if it certifies. A newer record therefore shadows older
floors for the builds it covers. An unchanged descriptor inherits the previous record.
For bytecode-only builds, the registration probe also compares the reported tools
with the live record. A changed descriptor or tool inventory
appends an unstamped record at the new floor, which closes the gate until its own live
run. `--evidence` always stamps the exercised floor. `--withdraw <id> --reason <note>`
retires any record, including the current CLI's: that is the emergency off-switch, since
the withdrawn record keeps shadowing older floors and the generator adds nothing for a
CLI it covers. `--evidence` refuses a withdrawn record unless `--reinstate` is passed.
Desktop has no bundled package of its own, so it uses the pinned SDK
(`CLAUDE_SDK_BASELINE_VERSION`), which `sdk:audit` requires the bundled package to match.
Claude Code 2.1.354 reported a different tool inventory in the isolated registration
probe. Its new floor awaits a live Chrome run.
`sdk:audit` also fails when no non-withdrawn `claude-chrome` record covers the pin on a
target, so support never disappears silently on an SDK bump.
`COMPUTER_CHROME_APP_IDS` is the union of every record's browser bundle IDs; native
control of those browsers is excluded while a Chrome lease is held, and other apps stay
available.

### Claude in Chrome

Identity is the realpath of the bundled CLI, its platform package (name, and a version
covered by a certified floor) and the instance home; the 240 MB binary is never hashed. A
custom binary or a mismatched home reports unavailable, and a build no certified floor
covers reports "isn't certified for this Claude build yet". A live server listing a tool
outside the stamped `toolNames`, while its command and arguments check out, fails
verification with "Claude in Chrome's tools changed in this Claude build; it needs a new
certification."; any other provenance failure keeps its own message. Disabled instances
do no Chrome I/O, and warm admission reuses manifests and wrappers cached by metadata
fingerprint. Claude launches with `--chrome`
only when the record certifies, the toggle is on and setup is approved; otherwise with
`--no-chrome`, and user overrides of either flag are stripped. The CLI's effective `HOME`
picks the path, not the isolation flag. On macOS, isolated F5 profiles keep the real `HOME`
for the login keychain and point only `CLAUDE_CONFIG_DIR` at the profile's provider home.
That is the shape the base record's live run used, so they take the base path: the CLI
writes its manifests straight into the real home's folders and nothing is copied. This
holds for every Claude instance of an isolated profile (each instance's `homePath` sits under
`provider-homes/`), while a default-profile instance with a custom `homePath` runs with that
`HOME` and reports a home mismatch. Every profile and instance writes the same real-home
manifest files but aims them at its own wrapper under its `CLAUDE_CONFIG_DIR`, so replacing
another one's setup is foreign: it asks for consent, is journaled, and Settings restores the
earlier bytes. Only an
isolated profile whose CLI runs with `HOME` set to the profile's provider home
(`<stateDir>/provider-homes/claude`) writes its manifests where Chrome never looks; that
doesn't happen on macOS today. For that case, when the covering record carries the
`isolated-profiles` capability, F5 copies them: after `connected`, it waits for the CLI's
manifests under that home and verifies each one (parsed, certified origins only, aimed at
the profile's wrapper, wrapper verified against the bundled realpath). Then it writes them
byte for byte, atomically, into the real home's seven folders. Nothing is written unless
every source verifies, and a failure is a startup failure. The copies go to the locations
the journal snapshotted before launch, so consent, conflict detection and restore are
unchanged. The session keeps its isolated `HOME`. The native host and the session meet at
`/tmp/claude-mcp-browser-bridge-<username>/`, which doesn't depend on `HOME`, and Claude
must be signed in to the same claude.ai account as the extension. Without the capability,
an isolated provider-home `HOME` reports unavailable; any other `HOME` that isn't the real
home reports a home mismatch. Settings readiness and session launch read these inputs
through one helper (`claudeChromeAvailabilityInput`), so they can't disagree.

Guards on the copy:

- **Fresh sources only.** `prepare` deletes the CLI's earlier manifests under the
  isolated home, so only what this launch writes is copied.
- **Serialized with restore.** The writes run in the journal's queue
  (`commitProjection`), so a restore can't interleave with them, and a restored setup is
  never written again.
- **Session-bound.** The copy stops when the session ends or is invalidated, and
  `finalize` waits for it before reconciling and releasing the lease.
- **Owner check.** A destination holding bytes the setup never approved (neither the
  original, consent included, nor this setup's own copy) is another owner's. A reconnect
  then reports `external-cli-conflict` instead of overwriting it, and fresh consent needs
  a new session.
- **Logged refusals.** Each refusal is logged with its reason.
- **Profile removal.** It is refused while a profile's unrestored setup still points
  Chrome at that profile's wrapper; the profile's own Settings restores it first.

Restores are ordered only within one profile's journal. If two profiles each took the
registration in turn, restore the newer setup first: restoring the older one first can
put back bytes aimed at a wrapper the newer restore then deletes. The session's
restart fingerprint covers only the launch decision and wrapper target, never connection
health, so a disconnect or reconnect does not restart the session.

Admission widens `evaluateAgentBrowserToolPolicy()`. Every call needs the live policy, the
current generation, a verified server and registration, healthy main-owned ownership with
no `recovery-required`, an unchanged wrapper and registration snapshot and a recognized
operation; unknown tools or action variants get `unsupported-operation`. Admission runs
again after approval waits and immediately before launch, within a 1 s budget whose
timeout denies with its own message. Chrome tool IDs and lookalikes
are masked from the first SDK message; DOM text, typed values and raw screenshots stay out
of logs and activity. Startup failure leaves the session running with Chrome `failed`;
reconnecting is explicit and failed actions are never replayed.

Ownership and coexistence: another F5 profile's registration is foreign and needs consent,
reusable only for the same profile, instance, target and exact snapshot. If a terminal
`claude --chrome` rewrites the registration during an F5 session, admission fails with
`external-cli-conflict`; F5 never rewrites it back and never touches the terminal CLI. A
standalone `claude --chrome` therefore reclaims the browser connection. In Full access
Claude skips the extension's per-site permission prompts; the toggle, consent and user
guide disclose this, along with the seven browser folders that get created.

That setup consent (`chrome-setup`, provider `claude`) is Claude in Chrome's only consent.
When every registration it would replace points at the user's own terminal Claude (the
wrapper under `~/.claude`), main's dialog offers "Always allow for this profile", kept
and signed exactly like Codex Chrome's grant under the `claude-chrome` key; a disclosure
line says so, so its digest covers it. Main then answers such requests itself, including
those already waiting, and the web inbox holds them for the same grace period. A setup
that would replace another F5 profile's or any other registration never offers the
checkbox and always asks, so the routing isolation that consent provides is kept.
Settings → Browser & Computer shows "Always allowed for this profile" with Revoke under
Claude in Chrome. The grant only skips this dialog; the toggle, ⌃⌘Esc and Restore are
unchanged.

Sharing across profiles: when the record claims `shared-native-host`
(`claudeChromeSupportsSharedNativeHost`) and main accepted `chrome-shared-v1` (only
beside call activity and call admission), a Claude session acquires with `shared: true`.
`ChromeLeaseAuthority` then keeps a list of holders (at most `CHROME_LEASE_HOLDERS_MAX`,
so `chromeLeaseChanged.holders` always fits): shared Claude holders from different
profiles coexist. Threads in one profile share one Claude config, wrapper and journal,
which certification didn't cover, so they still take turns, and a Codex, restore or
unshared holder excludes and is excluded by every other. Another profile's stopping
(draining or invalidated) session doesn't block a newcomer; the same thread's earlier
generation still does. Native control is exempt only while every holder is idle.

Calls go one at a time across holders: `chromeLeaseValidate` with a `callId` is refused
with the retryable `CHROME_WAITING_FOR_CHROME_CALL_MESSAGE` while another holder has a
call admitted or running, and the backend retries within the same 20 s budget as
`CHROME_WAITING_FOR_NATIVE_MESSAGE`. Setup validation (no `callId`) runs nothing in Chrome
and isn't held up. A call waiting for the user's approval runs nothing either: the adapter
ends its admission when the prompt opens and the approved call is admitted again
(`fresh`), so a prompt never stalls peers or native control.

Each CLI rewrites the manifest to point at its own wrapper. After a verified launch
(`recordLaunch`), a shared session sends `chromeRegistrationVerified` (manifest and
wrapper hashes); main keeps the latest per profile (at most 32, kept after the session
ends, since the manifest may still point at it) and relays them to shared backends as
`chromeRegistrations`. Admission's registration check accepts a manifest only when it
matches this session's own snapshot or a relayed peer registration whose wrapper bytes are
unchanged, and this session's own wrapper must still match. Anything else, terminal Claude
included, is `external-cli-conflict`. Shared launches are serialized by main's launch lock
(`chromeLaunchLock` / `chromeLaunchUnlock`), held from inspection until the launch is
recorded and let go while a consent dialog is open. Main tells the other shared backends
first (`chromeRegistrations.peerLaunching`), so a call that meets the launching peer's
rewrite before its registration arrives gets the retryable
`CHROME_WAITING_FOR_PEER_LAUNCH_MESSAGE` instead of a conflict. Main frees a lock its
holder never unlocks when that lease ends, on disconnect, or after
`CHROME_LAUNCH_LOCK_MAX_MS`. A shared session's registration conflict clears by itself
once the registration matches again (a peer's verified copy arrived late, or the peer
relaunched); other conflicts still need a reconnect. Setup consent is unchanged.

Shared sessions keep the `CLAUDE_CHROME_IDLE_MS` stop, and an exclusive acquisition (Codex)
releases each idle holder in its way in turn (`withChromePreemption`, at most
`CHROME_PREEMPT_MAX_RELEASES`); a working holder's refusal still comes back. Restore stays
exclusive: while another profile holds Chrome it returns `busy` after 5 s. Each Claude
config must still be paired with the browser once (`/chrome` → "Select browser…"); F5
doesn't detect an unpaired config, whose calls report that the extension isn't connected.

### Main-owned stop

Chrome-enabled CLIs and proxied integration children are spawned in their own process
group and registered with desktop main (`chromeProcessRegister`) before any stdio flows;
a refused registration kills the child. A process a provider starts itself (Codex's
`node_repl`) is adopted instead (`chromeProcessAdopt`, below). Main accepts a registration only for a group
leader that descends from that backend's own server process, so a server cannot have
main signal an arbitrary group. `ChromeProcessSupervisor` reads `ps` in UTC under the C
locale and guards against PID reuse with the observed start time. On ⌃⌘Esc, profile
disconnect, backend replacement or shutdown, main invalidates the generation
synchronously, sends `SIGTERM` to the group and `SIGKILL` after 1 s (normal shutdown gives
2 s), even when the server is frozen. Exit means the whole group is gone: the lease is
released only once no live member remains (zombies excluded), or the leader's PID now
belongs to a different process. A failed `ps` read, or a row whose IDs are unreadable,
counts as unknown and never as exit; a row with an unreadable start time still counts as a
live member. If no exit is seen within 5 s the holder becomes `recovery-required`,
persisted by desktop main, and new Chrome ownership and conflicting native control are
refused. Main keeps sending `SIGKILL` to a recovery group (start time re-checked each time)
and clears it once the group is gone. Live registrations are persisted too: after a
crash, the next launch treats them as orphans, stops them the same way (`SIGTERM`, then
`SIGKILL`) and blocks Chrome until they are gone. Quitting awaits the shutdown stop, until
every group has exited or been persisted for recovery, within the 6 s cleanup budget.
⌃⌘Esc also stops idle Chrome-enabled sessions; their generation stays invalidated,
refusing new registrations and leases, until the user resumes. Main never signals Chrome,
unrelated native hosts or terminal Claude. Server-side cleanup is an idempotent finalizer that runs even when
event publication or SDK cleanup throws.

### Journal and restore

`chromeNativeHostStorage.ts` writes journal v2 transactions atomically under
`claude-chrome/transactions/`. Before launch it persists identity, record, SDK version,
executable realpath and immutable restoration slots holding each artifact's original
bytes and mode or absence; after launch, the launch snapshot and `postLaunchHash`
per artifact. States are `approved`, `launched`, `restoring`, `partially-restored`,
`restored` and `recovery-required`. `reconcile` fills post-launch hashes on connection,
startup timeout, in the finalizer and at server start.

Listing and restore read storage directly, so history survives restarts, SDK upgrades
and retired records. Restore validates each slot against the transaction's own record
rules, never runs an old wrapper and restores an artifact only when its current bytes
equal `postLaunchHash` or its target equals the transaction's. Each artifact persists a
`restoring` intent, rechecks ownership, writes atomically and persists `restored`;
external changes are skipped and stay retryable. Restoring an older transaction while a
newer unresolved one owns an overlapping artifact is refused with the blocking ID before
anything is stopped. Restore takes a storage-only lease from main
(`chromeRestoreAcquire`) that needs no certification, so a closed or withdrawn gate never
strands written files, but it is still exclusive: if another profile holds Chrome,
restore retries for 5 s, then returns `busy` and writes nothing. Any other refusal is
reported with its reason and "No files were changed." Settings marks **stale** transactions (wrapper
missing or its target gone) with "Restore recommended", and shows legacy v1 journals,
whose unprovable slots are reported as unresolved.

### Codex Chrome: session admission

ChatGPT's Chrome host serves only a `node_repl` whose parent is a signed Codex (see Spike
D below), so F5 can't start or proxy it. Codex starts ChatGPT.app's
`Contents/Resources/cua_node/bin/node_repl` itself, from a stdio MCP entry named
`node_repl` that F5 adds at session start (`codexChromeMcpServer`): the verified path,
`codexChromeChildEnvironment` (no credentials or F5 secrets), `enabled_tools` = the
record's `js` and `js_reset` plus the `turn_ended` drain hook, and the old proxy's
per-call deadline as `tool_timeout_sec`. Codex asks no approval for its calls in Full
access, so F5 controls the session's runtime, not single calls (`identity.admission:
"session"`; the consent dialog and the toggle say so). `CodexChromeSession`
(`apps/server/src/provider/codexChromeSession.ts`) does it:

- the user consents once per session generation (consent kind `chrome-session`) before
  the MCP config that starts `node_repl` is built; declining leaves the entry out. Main's
  native dialog offers "Always allow for this profile" (Codex Chrome sessions, and
  Claude in Chrome's setup consent, below): main keeps
  that grant in `<userData>/computer/integration-consent.json`, keyed by profile,
  integration and a digest of the disclosures shown (changing them asks again), and
  signed with an HMAC key kept encrypted by the OS keychain (`safeStorage`,
  `integration-consent.key`). A grant written to the file by another process running as
  the user is ignored, since only the keychain releases the key to F5; without a
  keychain a grant lasts for the run. Main then answers the profile's Codex Chrome
  `chrome-session` requests itself without a dialog, including those already waiting
  when the user ticks the box, and the web inbox holds such a request for
  `AUTO_ANSWER_GRACE_MS` (1 s) so an answered one never flashes a dialog. Only that dialog
  adds a grant; the renderer can list and revoke it (Settings → Browser & Computer,
  "Always allowed for this profile"), and backends can't touch it. A revocation must
  reach disk: if the file can't be rewritten it is deleted (every profile is asked
  again), and if that fails too, Settings shows the error. Revoking doesn't stop sessions
  already admitted; they keep Chrome until they end. A
  session an automation starts (a scheduled run's turn) asks nothing and gets no
  `node_repl`; the next person's turn restarts it with Chrome, and an automation's turn
  never restarts a session for Chrome;
- when Codex reports `node_repl` ready (`mcpServer/startupStatus/updated`), the server
  asks main to adopt it (`chromeProcessAdopt`), naming the launch token first so a stop
  reaches a runtime main adopts after the request timed out. Main takes a `ps` snapshot
  and requires exactly one live child of the session's Codex process running the
  verified `node_repl`, leading its own process group, under a parent that descends from
  the backend. While it sees more than one, it re-reads every 250 ms for up to 5 s before
  refusing: Codex 0.165.0's `config/mcpServer/reload` starts its own short-lived set of
  servers, cancelled about a second later, while the thread refreshes and starts its own
  `node_repl` (seen in the beta.19 acceptance run, where an immediate refusal killed
  both and left Chrome unavailable after every restart). `codesign` then checks both running processes by PID (`ps` reports
  `argv[0]`, a bare `codex` when it was found on PATH): `node_repl` and a parent signed
  by team `2DC432GLL2` as `codex` or `com.openai.codex.*`. Then main registers the group
  as it would a spawned child. The listing comes first, so every refusal (recovery
  required, a generation ⌃⌘Esc stopped, a duplicate token included) SIGKILLs every
  candidate's group, re-checking start times first so a reused PID is never signalled. A
  stop that arrives during adoption is kept, and a runtime this session already
  supervises is returned unchanged;
- the app, plugin, `node_repl`, helper and registrations are inspected again and must
  match the snapshot taken at session start, and the inventory Codex lists
  (`mcpServerStatus/list`) must have exactly the enabled names and hash to the record's
  `toolInventorySha256`;
- live policy, session generation and pause are checked again, and the Chrome lease is
  acquired and held for the runtime's life, because `node_repl` keeps state and Node
  timers a call started outlive it. Only then is Chrome `connected`; any failure stops
  the runtime through main and reports the reason. Holding the lease isn't using Chrome,
  so the session reports whether a model call to `node_repl` is running
  (`reportChromeCalls`), from just before it acquires the lease (idle) until it releases
  it (idle while main drains); the broker drops the report when the lease ends. Every
  Chrome holder carries `browser` (`idle`, `working`, or `unknown` for sessions that
  don't report). Agent Chrome never takes the mouse or keyboard, so an active Chrome
  holder stays out of the global banner in every phase (`isQuietChromeHolder`). The
  holding thread's card shrinks to a one-line strip: "Agent is using Chrome" during a
  call and for 3 s after it (`CHROME_BANNER_LINGER_MS`, so back-to-back calls don't
  flicker), "Chrome ready" between calls in a running turn, "Chrome connected · activity
  not reported" for `unknown`, each with Pause and a quiet Stop, and "Chrome idle" with
  Release once the turn ends. Other threads show the same phases as a small "Chrome" chip
  in the chat header's status cluster (in the window's top-center stack on routes without a
  chat header); clicking it lists each holder with View, Pause and Stop. Each holder
  lingers on its own, so one thread's call never makes another read as in use. The chip
  hides an idle runtime with no turn, which another thread preempts. A local pause, a
  pending takeover, an unconfirmed Stop, a wait or recovery still shows in the banner,
  which never says "controlling this computer" for a Chrome holder.

- a turn waits up to 20 s for that adoption. A runtime still not supervised then is
  stopped for the turn (and swept through main), so the model never reaches an
  unverified, unleased runtime; the next turn starts it again.

Pause (and ⌃⌘Esc, which pauses) and turning the integration off stop the runtime at once:
main signals its process group (`SIGTERM`, then `SIGKILL` after 1 s) and releases the
lease once the group is gone. Ten minutes after a turn ends with no new one
(`CODEX_CHROME_IDLE_MS`; never during a turn, however long before its first call) the
runtime gets the graceful `release` stop instead. The window is long because a restart
runs `config/mcpServer/reload`, which takes no server name and reloads the session's
whole MCP config, the user's own servers included. Spike D showed a stop ends everything:
Chrome commands work only inside a running call, a call in flight fails with "Transport
closed", and Node timers stop with the process. The next turn re-checks the gates,
reloads (Codex starts a new `node_repl`) and adopts and verifies the new process before
the turn starts. A `node_repl` Codex reports ready while the session is stopped is
adopted only to be stopped; one Codex replaces while it runs (any MCP reload) is adopted
and verified under the lease already held, and a repeated `ready` for the supervised
process changes nothing. When a turn completes or is interrupted, F5 calls
`turn_ended` (`{hook_event_name: "Stop", session_id, turn_id}`) through
`mcpServer/tool/call`, once per turn, so the runtime releases that turn's browser session.
Codex ends an interrupted turn at once, but `node_repl` keeps running a call in flight,
still driving Chrome, until `turn_ended` returns (29 s in certification). So when a
model call to `node_repl` was running at the interrupt (Codex reported it started and
not completed), F5 stops the runtime before sending the interrupt, so it stops even if
the interrupt fails. Calls are tracked as Codex reports them, ahead of the session's
ordered output preparation, which an MCP app capture can hold. The cost: the REPL's
state is gone, and the next turn waits for the reload (every MCP server of the session,
as above) and the adoption. A completion F5 hasn't seen yet errs the same way: an
unneeded restart, never a missed stop.
The `node_repl` source and output are fully masked in F5's activity. A user MCP server
already named `node_repl` blocks the integration with that reason.

Requirements: an isolated effective Codex home (the instance's `homePath`, else an
inherited `CODEX_HOME`, else `~/.codex`, which never qualifies), Full access (`node_repl` runs
unsandboxed JavaScript that an approval UI cannot meaningfully show), an interactive
desktop session (workflow profiles and synthetic threads never get it), an OpenAI-signed
Codex at or above the record's `codexMin` ("F5's Codex isn't an OpenAI-signed build"
otherwise; the settings preflight checks the signature only, because it never runs Codex)
and a verified ChatGPT.app. Inspection is read-only: the app and `node_repl` signatures (team
`2DC432GLL2`), app and plugin versions, `extension-ids.json`, and the native-host
manifests in the record's browser folders with their `latest` helper target. F5 never
reads Codex's `config.toml` or auth and never writes the registrations. A helper whose
version lags the app reports "Open the ChatGPT app once to update its Chrome helper."
Toggling `enableCodexChrome` restarts the session before the next turn.

### Codex Chrome: moving `node_repl` under Codex (Spike D)

The proxy can't reach Chrome. ChatGPT's Chrome host (`ChatGPT for Chrome`) checks its
peer's audit token: it only serves a `node_repl` whose parent is signed by team
`2DC432GLL2` as `codex` or `com.openai.codex.*`. A probe of the two live host sockets
showed an F5-started `node_repl` being accepted and then disconnected within 7–14 ms,
with no answer to `ping`. The redesign has Codex start `node_repl` itself, as a stdio MCP
server. The spike tested it with `default_tools_approval_mode = "prompt"` (set only in
the spike harness, not in F5's MCP contract), planning for F5
to keep control in three ways:

- it answers Codex's approval request for each call;
- desktop main adopts and kills the Codex-started process;
- F5 checks the inventory through `mcpServerStatus/list`.

Codex asked for no approval in Full access, so the runtime uses the last two only
(session admission, above). The gate stays closed until a certification run is stamped.

`integration/codexChromeCodexHosted.live.test.ts` (Spike D) runs that configuration
against a real `codex app-server` in Full access. It writes a spike file, never
evidence:

- A browser probe, made of the harness's own `js` calls, connects to Chrome, opens a
  tab, loads a loopback fixture page and reads its title. Each step is a separate call,
  so a hang names the step that hung.
- One turn asks the model to make two `js` calls that each fetch their own fixture
  marker. The harness approves the first call once and declines the second.
- It then calls `turn_ended` and starts work that `node_repl` must stop:
  - a 100 ms `fetch` timer;
  - a sequential loop navigating the probe's tab, left running after its call;
  - a call still in flight that keeps navigating the tab.

  The two tab variants need the probe to have reached Chrome.

- Finally it kills the `node_repl` tree, reloads the MCP config and makes a direct `js`
  call.

The harness's own calls carry `_meta["x-codex-turn-metadata"]`. ChatGPT's browser runtime
refuses a call without it ("Missing required Codex turn metadata"), and Codex forwards
`_meta` on `mcpServer/tool/call` to `node_repl`.

The spike file records eight observations:

| Observation             | What it checks                                                                                                                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `codex-parent-accepted` | The browser probe reads the fixture's title.                                                                                            |
| `parent-identity`       | Exactly one verified `node_repl` runs below the app-server, and its parent is signed as above.                                          |
| `approval-requested`    | Each model `js` call produced an approval request; the approved call reached the fixture and the declined call never did.               |
| `own-process-group`     | `node_repl`'s pgid equals its pid.                                                                                                      |
| `inventory-via-status`  | `mcpServerStatus/list` lists the allowed tools with input schemas.                                                                      |
| `kill-stops-background` | Work driving Chrome was observably running before the kill, and every kind of work goes quiet within 2 s and stays quiet for 5 s.       |
| `reload-respawns`       | `config/mcpServer/reload` leads to a new `node_repl` process that serves a direct `js` call (through Chrome when the probe reached it). |
| `turn-ended-callable`   | `mcpServer/tool/call` of `turn_ended` succeeds.                                                                                         |

The file also names the Phase 1 branches these select:

- admission: `per-call`, `session`, or `blocked` when the host rejects the Codex parent;
- group or tree kill;
- whether idle stop is possible;
- whether interrupts drain through `turn_ended` or by kill.

A `blocked` result keeps the gate closed until ChatGPT changes upstream.

Two facts were verified against codex-cli 0.163.0 without signing in:

- Codex refuses `mcpServer/tool/call` for a tool outside `enabled_tools` ("tool
  'turn_ended' is disabled for MCP server 'node_repl'"). The spike therefore enables
  `turn_ended` next to `js` and `js_reset`. Admission must decline any model call to it.
- A client-initiated `mcpServer/tool/call` of `js` runs without an approval request,
  even with `prompt`. Only model calls can be admitted that way; calls F5 makes itself
  are its own.

The first signed-in run (Codex 0.163.0, ChatGPT 26.1016.62342) found:

- **Approval:** Full access sent no approval request for the model's `js` call, so
  admission per call isn't available and the `session` branch applies.
- **Parent identity:** the parent is `/usr/local/bin/codex`, signed `2DC432GLL2` as
  `codex`, and `node_repl` leads its own process group.
- **Browser:** the model's browser call timed out after 30 s, although Codex reported a
  connected Chrome browser in the result's `_meta`. That run couldn't tell which step
  hung, which is why the browser probe now runs step by step.
- **Respawn:** reload started a new `node_repl` process.

The second run, with the step-by-step probe, found:

- **Chrome accepts the Codex parent.** ChatGPT's Chrome host serves the Codex-started
  `node_repl`: connect, new tab, loading the loopback page and reading its title all
  passed. Reload respawned `node_repl`, and the next call reached Chrome again.
- **No approval in Full access.** The model's two calls ran without an approval request;
  the declined call reached the fixture.
- **The background check was inconclusive.** A 100 ms tab timer left running after its
  call never reached the fixture, so there was no positive control. The harness now
  checks three kinds of work separately: a Node timer, a tab loop left running after its
  call, and a tab loop in a call that is still running at the kill. The tab loop records
  why each navigation failed.

The third run settled every observation. It selects `session` admission, group kill,
idle stop through reload, and interrupt drain through `turn_ended`:

- **Chrome control is scoped to a running call.** The tab loop left behind made one
  navigation, then every command failed with "node_repl exec context not found". Code
  that outlives its call can't drive Chrome.
- **Node-side work does outlive its call.** The `fetch` timer made 42 requests before the
  kill. It stopped within 41 ms and stayed quiet.
- **A kill stops a call in flight.** The in-flight tab loop made 3 navigations, then
  stopped at the kill. Its call failed with "Transport closed".

Pause and the emergency stop therefore only need to kill `node_repl`'s process group.

### Codex Computer Use (Sky)

No `codex-computer` record exists. `inspectCodexComputer` reads nothing without one and
reports "awaiting a live safety certification". The spike
(`integration/codexComputerSpike.live.test.ts`) runs `SkyComputerUseClient mcp`
through the same proxy with a dev-only candidate record and checks launch, enforced and
refused targets, cancellation timing and the inventory; a performed case passes only with
its positive control (`mustContain`) in the observation. It cannot observe a launch from
F5's sandboxed backend or F5's window exclusion, so `launch` and `f5-windows-excluded`
stay false until the packaged-app run. Any failure keeps the gate closed. Backend selection
already requires a certified record, `auto`, Full access and an installed client;
otherwise F5's native control is used. Desktop main refuses the built-in's foreground
lease while `codex-computer` is uncertified.

### Side effects and live checks

Claude in Chrome creates or rewrites the Claude native-host manifest in each of the
record's browser folders and a wrapper in the instance home; restore puts the original
bytes back. Codex integrations change nothing on disk.

Live checks run from Terminal outside F5 and refuse `F5_AGENT_PROCESS=1`. An F5 agent
sandbox cannot run them: `sandbox-exec` inside the already-sandboxed backend exits 71,
and the browser folders are unreachable. Each writes a scrubbed report (no credentials,
DOM text or screenshots) for the operator gate and never stamps a record:

- `F5_CLAUDE_CHROME_LIVE=1 bun run --cwd apps/server test:file integration/claudeChromeNative.live.test.ts`
  with `F5_CLAUDE_CHROME_CONFIG_DIR=<dir>` (an isolated Claude config signed in once to
  claude.ai with `CLAUDE_CONFIG_DIR=<dir> claude`, then `/login`; Vitest drops an
  inherited `CLAUDE_CONFIG_DIR`) and `F5_CLAUDE_CHROME_REPORT=<file>`. Optionally, set
  `F5_CLAUDE_CHROME_ISOLATED_STATE_DIR=<dir>` (an isolated F5 profile's folder,
  `~/.f5/userdata-profiles/<id>`, whose Claude is signed in to the extension's claude.ai
  account) to add the isolated-profile phase, and
  `F5_CLAUDE_CHROME_SHARED_CONFIG_DIR=<dir>` (a second isolated Claude config signed in
  the same way) to add the shared-host phase;
- `F5_CODEX_NATIVE_LIVE=chrome … integration/codexChromeNative.live.test.ts` with
  `F5_CODEX_CHROME_HOME=<dir>` (a Codex home signed in once with
  `CODEX_HOME=<dir> codex login`), `F5_CODEX_CHROME_REPORT=<file>` and, optionally,
  `F5_CODEX_BINARY`;
- `F5_CODEX_NATIVE_LIVE=computer … integration/codexComputerSpike.live.test.ts` with
  `F5_CODEX_COMPUTER_SPIKE=<spike file>` and `F5_CODEX_COMPUTER_REPORT=<file>`;
- `F5_CODEX_NATIVE_LIVE=codex-hosted … integration/codexChromeCodexHosted.live.test.ts`
  (Spike D), with:
  - `F5_CODEX_HOSTED_HOME=<dir>`: a Codex home signed in once with
    `CODEX_HOME=<dir> codex login`. Vitest drops an inherited `CODEX_HOME`.
  - `F5_CODEX_HOSTED_SPIKE=<file>`: where the spike file is written.
  - `F5_CODEX_BINARY` (optional): a Codex 0.162.1 or newer, when the `codex` on `PATH`
    is older.

The certification runner (`scripts/computer-certification`) wraps these as its manual
`chrome` and `builtin` scenarios. Each report records `sourceCommit` and `dirty` from the
checkout (keep spike files outside it). `generate-claude-chrome-descriptor.ts --evidence`
(Claude) and `bun run integrations:stamp --integration codex-chrome|codex-computer
--evidence <report>` (Codex; `--template <spike file>` for Sky's first record) validate a
report against its record before stamping; the Codex stamper also takes `--withdraw`,
`--reinstate` and `--check`. Every assertion is computed from an observation. The Codex
Chrome harness has the configured Codex (`launches.codex` in the runner) start
`node_repl` from F5's own MCP entry, and runs F5's `CodexChromeSession` against it, with
main's adoption and group kill played the way main does them. Real Full-access turns
make the model's calls. It reports every tool's schema, the Codex, app and plugin
versions (stamped as floors) and `admission: "session"`, and computes:

- `codex-parent-verified`: adoption found exactly one `node_repl` child of the
  app-server, in its own process group, under a parent signed as above, and the session
  reached `connected`;
- `tool-inventory`: Codex lists exactly the enabled tools, with schemas;
- `open-tab-read-title`: the model's call opens a loopback fixture page and reads its
  title;
- `interrupt-drains`: a turn interrupted during a call's tab loop completes as
  `interrupted`, the session stops the runtime (or, with no call running, `turn_ended`
  succeeds), the loop goes quiet within 2 s and stays quiet for 5 s, and a fresh tab
  claim works on the next turn's runtime. The id predates the stop; the report's
  `interrupt.path` says which of the two (`stopped` or `drained`) happened;
- `background-work-stops-on-pause`: a `fetch` timer and a tab loop in a call still in
  flight drive the fixture, the session is paused, `node_repl` is gone and the fixture
  goes quiet within 2 s and stays quiet for 5 s;
- `policy-off-kills`: after the next turn restarts the runtime, turning the integration
  off does the same, and the following turn doesn't restart it. For this and the pause
  check, a tab loop that Chrome ends before it is observably running is recorded
  (`loopsEndedByChrome`) and started once more;
- `registrations-unchanged`. The Claude harness records manifest and `connected` timings,
  compares the origins it reads back and the bytes of two real launches, and reports the
  exercised SDK and CLI as `sdkMin`/`cliMin`. It also observes
  `terminal-claude-unaffected`: after the first restore, a new F5 session connects and a
  terminal `claude --chrome -p` (your own `~/.claude`, so `F5_CLAUDE_CHROME_CONFIG_DIR`
  must point elsewhere and the terminal Claude must be signed in) takes the registration. F5's
  launch snapshot no longer matches (what admission reports as `external-cli-conflict`),
  and F5's restore leaves the terminal's manifests untouched; an incomplete restore of
  F5's own wrapper keeps the journal. The terminal's registration stays in place
  afterwards, as running it yourself would.

  The optional isolated-profile phase runs Claude with the environment F5 builds for that
  profile and copies its registration with `projectClaudeRegistrations`. It observes three
  assertions:
  - `isolated-projection`: every destination is byte-identical to what the CLI wrote, and
    the launch verifies.
  - `isolated-read-only-call`: a tab listing succeeds from that session.
  - `isolated-restore`: the real-home folders and the profile's wrapper are back to their
    pre-run bytes.

  `--evidence` adds the `isolated-profiles` capability to the record only when all three
  passed. Without the phase, or if any of them fails, the record is still stamped and
  isolated profiles stay closed. `evidenceMismatches` checks a claimed capability's
  assertions like the base ones.

  The optional shared-host phase (`F5_CLAUDE_CHROME_SHARED_CONFIG_DIR`: a second
  isolated Claude config, neither `~/.claude` nor `F5_CLAUDE_CHROME_CONFIG_DIR`, signed
  in to the same claude.ai account) plays two F5 profiles holding Chrome at once. Each has
  its own journal and wrapper. Each session may list tabs (`tabs_context_mcp` with
  `createIfEmpty`, which opens one blank tab in that session's own group) and close only
  the tabs its own listings returned. The phase observes four assertions:

  Every listing in the run, including `read-only-call` and `isolated-read-only-call`,
  counts only when a tab listing comes back and parses. The read-only calls don't set
  `createIfEmpty`, so a new session may instead get the extension's "has no tab group of its
  own" answer; that also counts, because the call reached Chrome. When several Chrome browsers are
  connected to the claude.ai account, the CLI answers a session's first browser call with
  a browser choice instead of reaching Chrome. The harness then lets that session select
  the first browser listed under "Browsers on this computer", and only that one, and asks
  again. The report records each listing's outcome under `readOnlyListings` and
  `shared.listings`, without tab ids or device ids.
  - `shared-host-survives-flip`: the native hosts serving before the second profile's
    launch are still the same ones after that launch rewrote every manifest to its own
    wrapper. The host is a live `<pid>.sock` in `/tmp/claude-mcp-browser-bridge-$USER`.
    The first session also stays connected, and the second launch verifies.
  - `shared-calls-routed`: concurrent tab listings from both sessions succeed. Each comes
    from a different tab group with no tab in common, and the first session's group is the
    one it had before the flip.
  - `shared-peer-exit`: after the first profile's session (the one holding the original
    bytes) exits, the second session's next listing succeeds in the same group, served by
    the same hosts.
  - `shared-restore`: restoring the second journal and then the first returns every
    manifest and both wrappers to their pre-phase bytes.

  The report keeps only counts and booleans: whether the manifests flipped, whether the
  groups were stable and distinct, and `firstSeesConflict`, which is what per-call
  admission reports without the shared registration ledger ("Sharing across profiles"
  above). It leaves out pids and tab ids. `--evidence` adds `shared-native-host` only
  when all four pass; `claudeChromeSupportsSharedNativeHost` gates shared Claude in Chrome
  on it. Without the capability, Chrome stays exclusive and another profile's idle session
  hands it over between turns. CLI 2.1.317 honours `CLAUDE_CHROME_TAB_GROUP_KEY` only in remote sessions
  (`CLAUDE_CODE_REMOTE_SESSION_ID`). A local session gets a fresh tab group per process,
  so a thread can't keep its group across CLI restarts.

  Not required of the live run: permission-mode behaviour (disclosed in the toggle and
  consent), routing isolation (another profile's registration always asks, even with
  Always allow), stale native hosts (unit-tested), and frozen-server stop. Main's group
  kill is unit-tested in `ChromeProcessSupervisor`, but proving a queued browser call never
  completes needs a browser-side mutation fixture the Claude harness doesn't have yet.
  Never edit a report by hand.
  `bun apps/server/scripts/probe-computer-builtins.ts` prints read-only availability.

## Observation lifetime and turn ownership

Observation invalidation preserves in-flight invocation admission, so a retry with the
same ID joins the original result and cannot repeat input. Action invalidation also
preserves granted app-name resolutions. Connection replacement and session disposal
still invalidate invocation admission. Actions without a screenshot discard coordinate
evidence; capture again before using coordinates.

The active lifecycle turn is pinned before context lookup. Turn revisions reject stale
context and lease completions, and each binding stores only its latest ended turn.
Expired consent stops raising attention and leaves the pending dialog; its request is
retained until authoritative settlement or connection replacement. Remote clients still
receive attention because approval must be completed on the host desktop.

## Certification and validation

Certification records, validation runs and remaining release work live in [reviews/agent-browser-validation.md](reviews/agent-browser-validation.md).

The [computer-control follow-up verification](computer-certification/2026-10-18-computer-followups-verification.md) and [review corrections](computer-certification/2026-10-18-review-followups.md) record the current probe results and remaining certification prerequisites.
