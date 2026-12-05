# Remote environments

One F5 profile can list projects on this computer and on Linux SSH hosts. A
remote project runs against an F5 server on its host. The profile backend
authenticates the local client and forwards traffic over SSH. Provider CLIs use
the remote user's own logins.

## Add a remote

SSH environments are available in F5 on macOS workstations. On a Linux workstation they
are still experimental: start F5 with `F5_REMOTE_ENVIRONMENTS=1`. Setting the variable to
`0` turns them off on macOS; the desktop app also reads it from your login shell, so an
`export` in `~/.zshrc` works for an app started from Finder or the Dock. The older name
`F5_EXPERIMENTAL_REMOTE_ENVIRONMENTS` still works.

If the saved remotes cannot be read when F5 starts (for example a `remote-environments.json`
owned by another user), F5 starts without remote environments, leaves the file in place, and
Doctor explains what to fix.

1. Verify that your SSH alias connects in Terminal. F5 needs OpenSSH 8.7 or
   later, a non-interactive login, and permission to forward Unix sockets.
2. Open **Settings → Environments** and choose **Add remote**. The host field
   suggests the aliases in `~/.ssh/config`. **Test connection** checks OpenSSH,
   the host key, sign-in, platform, glibc, disk space and the installed runtime
   without installing anything. This route supports Linux ARM64 and x64 with
   glibc 2.28 or later.
3. Open **Add project** and choose the host under **Location**, which shows each
   remote's status. **Add remote…** opens the same dialog in place. Enter a path on
   that host or browse its directories.

Projects and threads on a remote carry an "on <remote>" chip with a status dot.
Hover it for the status, the last reason and **Connect** or **Disconnect**. An
offline thread shows when F5 last synced it and a **Connect** button. The command
palette lists **Connect to** and **Disconnect from** each remote, **Add remote** and
**Open Environments settings**.

Remote projects support the terminal, files, Git, provider CLIs, provider sign-in
and the preview browser. Workflows and computer use stay local for now, and their
controls are hidden on remote projects. Remote projects are listed but cannot be
chosen when creating a scheduled task; a task already on one cannot be saved, and
the dialog says why.

### Provider sign-in on a remote

Open **Settings → Environments**, expand a connected remote's **Details** and find
**Providers on <remote>**. It lists the providers enabled on that host with their
sign-in state. For Codex, Claude, Cursor (CLI harness) and Antigravity, **Sign in**,
**Sign out** and **Recheck** run the CLI's own commands on the host as the remote user.
Other providers keep their credentials in their settings on the host, and F5 shows only
their state. When a turn in a remote thread fails because the login expired, its
**Sign in** button signs in on that host. F5 then resends the message only if the turn did
no work first: no tool call, approval, question or reply text. Otherwise the sign-in still
succeeds, and you continue the thread yourself. F5 does not install provider CLIs on a
remote; install them there yourself.

- Device-code sign-in (Codex) works as on this computer.
- A browser sign-in whose CLI listens on a fixed callback port (Codex uses 1455) forwards
  that port from this computer to the same port on the host while the login runs. The
  browser's redirect to `localhost:1455` then reaches the CLI. The forward closes when the
  login ends. If no end ever arrives, F5 closes it a minute after the CLI's 10-minute login
  timeout, even if the window that started it closed. If SSH refuses to cancel it, F5 tries
  again every minute, so the port can stay bound a little longer. A dropped connection to
  the host ends the login and its forward. The forward is separate from preview forwards and
  is not listed with them. If the port is busy here, F5 cancels the login and says so; free the port or
  use device code. A runtime older than protocol 58 cannot do this; update it or use device
  code.
- Claude's browser sign-in ends with a code on the provider's page. Paste it under
  **Reply to the prompt**.
- A browser sign-in that redirects to a random `localhost` port cannot reach the host. F5
  refuses Antigravity's Google sign-in on a remote for this reason; use a Gemini API key for
  Antigravity there. For other CLIs, sign in on the host in a terminal.
- Sign-in tokens stay in each CLI's own store on the host; F5 does not read them. The
  exception is Antigravity with a Gemini API key: the host's F5 keeps that key in its own
  secret store, referenced from the provider settings, and passes it to Antigravity when it
  connects.

### Preview servers on a remote

The preview panel of a remote thread lists the servers that F5 terminals on that host
printed, under **Servers on <remote>**. Opening one, entering a `localhost` URL (or any
`*.localhost` name) in the address bar, or clicking such a link in the thread opens an SSH
forward from a free loopback port on this computer to `localhost` on the host, so servers
bound to `127.0.0.1` or `::1` both work. This needs the desktop app: a browser on another
device cannot reach the forward.

- In the preview panel the page loads from `http://f5-<remote>-<port>.localhost:<local port>`.
  Each forwarded port is its own site, so its cookies never mix with F5's, with other local
  servers' or with another remote's. Editing that URL or opening it from **Recent** maps it
  back to the same remote port. A link opened in the system browser uses
  `http://127.0.0.1:<local port>` instead, which every browser resolves.
- Forwards listen on `127.0.0.1` only and reach only the host's loopback interface.
- Only ports 1024 to 65535 can be forwarded, and at most 16 per remote. The same remote
  port reuses its open forward.
- Closing or navigating away the last preview tab that shows a forward releases it. Open
  forwards, including those used by the system browser, are listed under **Forwarded to this
  computer**, where each can be closed.
- An open forward keeps the remote connected through the idle timeout. If the connection
  drops and F5 reconnects, it reopens the forwards on the same local ports; a disconnect
  ends them all.
- The preview browser itself, its sessions and agent browser automation stay on this
  computer. HTML previews of remote files are not available yet.

F5 uses known host keys by default. An alias configured to skip verification
needs explicit consent for that route; the dialog shows that switch only when the
connection check finds such an alias. F5 pins the environment identity on the
first connection. A remote runtime keeps working across F5 updates while its
protocol stays inside the [compatibility window](protocol-compatibility.md).

## Runtime updates

With **Update the remote runtime automatically** on (the default):

- When the remote runs an older F5 than this computer, F5 connects right away and stages
  the newer runtime in the background without restarting the remote server. A later
  connection applies it when the remote is idle. Environments shows "update … staged" until
  then.
- When the remote falls below the compatibility window, F5 uploads this computer's runtime
  and applies it during the connection if the remote is idle. Otherwise Environments reports
  **update required**.
- Idle means no running turns, no other device attached, no device connecting and no open
  terminal. The staged runtime checks this on the host right before it restarts the server.
  A reconnect after a dropped connection never applies an update.
- F5 only applies this computer's own runtime version. It never downgrades a remote, never
  applies a newer runtime that another workstation staged, and does not retry automatically a
  version the remote rolled back.

Turn the setting off to update only from **Update runtime**.

The first install sends the full runtime archive. The host keeps its Node binary and
`node_modules` as a base layer under `~/.f5/remote/layers`, keyed by the runtime's
dependency lock. Later releases with the same dependencies upload only the app layer, which
is much smaller. The host keeps the two newest base layers. Uploads go in verified 16 MiB
chunks, and an interrupted upload resumes from the chunks the host already verified for up
to a week.

Before uploading, F5 refuses hosts with glibc older than 2.28 and hosts without room under
`~/.f5/remote` for the transfer and the extracted runtime plus 10%.

## Host footprint

| Area            | Behavior                                                                                                                |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Access          | User-authenticated SSH. F5 does not forward the SSH agent or X11.                                                       |
| Listener        | Authenticated loopback HTTP and a Unix socket in a private directory.                                                   |
| Runtime install | Pinned size and SHA-256. Alias routes with a ProxyCommand default to upload in verified, resumable chunks.              |
| Egress          | Upload makes runtime requests from the workstation. The host server runs in [quiet mode](privacy.md#quiet-server-mode). |
| Processes       | A detached user-level launcher, with an optional session-bound hold.                                                    |
| Files           | Runtime, base layers, state, and token are under `~/.f5/remote`.                                                        |
| Connection      | On demand, with a ten-minute idle disconnect and at most five reconnect attempts after a connection loss in use.        |
| Removal         | Remove clears the profile's record. Uninstall stops the managed runtime and removes its state from the host.            |

## Diagnose a connection

- **Settings → Diagnostics → System health check** lists the OpenSSH version, whether an SSH agent socket is
  available, and each remote's last state, outcome class, last connection time and
  versions.
- The server log records every status change with the remote id, SSH alias, action,
  attempt, duration and an outcome class (`host-key`, `auth`, `platform`, `glibc`, `disk`,
  `openssh`, `forward`, `transport`, `version`, `identity`, `runtime`, `not-installed`).
  It never records the remote token, the server descriptor or archive URLs.
- `f5 doctor --bundle <file>` adds the profile's remote records and the last 100
  transitions, kept in `<state>/remote/transitions.json`.
- After a laptop sleeps, the backend notices the late timer tick and checks each live
  SSH transport right away instead of waiting for the SSH keepalive to expire.

Users on different workstations who connect as the same remote OS user share that
host environment. The backend keeps the remote token in memory and the offline
index contains project and thread metadata.

The shared SSH argument and socket handling lives in `packages/shared/src/ssh`.
The profile-scoped connector, lifecycle management and gateway live in
`apps/server/src/remoteEnvironments`. `remoteEnvironmentsEnabled` in `enabled.ts` decides
where the feature is on. The macOS default depends on the
[real-host release gate](computer-certification/2026-12-01-remote-environment-gate.json):
do not merge it until a gate record with `"verdict": "pass"` covers a direct host and a
`ProxyCommand` or `ProxyJump` host, and this link points at that record. A Linux
workstation needs its own real-host gate before it leaves the experimental flag.

## Release gate

The kit in `scripts/remote-gate/` certifies real hosts. It needs one host on a direct route
and one behind a `ProxyCommand` or `ProxyJump`. Each Terminal run creates
`$F5_REMOTE_GATE_DIR` (default `~/.f5-remote-gate`)`/results/<run>/` and makes it the
current run. The agent phase writes to the same directory, and `summarize` reads only that
run, so results from an earlier build or a retired host never count. Pass `--run RUN` to
`agent.ts` to pick another run.

1. Add each host in F5, connect it, and open a project on it.
2. In Terminal, outside F5, run `scripts/remote-gate/terminal.sh ALIAS...`. It checks
   OpenSSH, the host-key policy, non-interactive login, platform, glibc, disk, and the host
   tools (`flock`, `sha256sum`, and GNU tar at `/usr/bin/tar` or `/bin/tar`). It measures
   upload throughput, which must complete, and then walks through a sleep and resume during
   a turn in the project from step 1.
3. From an F5 agent shell, run
   `node scripts/remote-gate/agent.ts check ALIAS... --idle-minutes 60`. It checks the runtime
   status, that everything under `~/.f5/remote` is private to its owner, and credentials in
   process arguments and shell history. History is filtered on the host and only a count comes
   back. It then samples every host in parallel every 30 seconds for an hour, about two short
   SSH commands per host per minute. Each sample must find an F5 runtime process and no
   non-loopback connection from one, so keep the hosts connected throughout.
4. Record the manual checks with
   `node scripts/remote-gate/agent.ts record ALIAS CHECK pass|fail EVIDENCE`. The checks are
   `provider-turn`, `terminal`, `diff`, `update-path`, `failure-modes`, `workspace-guards`,
   `install-egress` (the host's outbound connections during a first install) and
   `workstation-policy` (endpoint security on the workstation stayed quiet). These stay
   manual. A manual record cannot replace an automated result.
5. Uninstall each host from Settings and run `node scripts/remote-gate/agent.ts uninstalled ALIAS...`.
6. Run `node scripts/remote-gate/agent.ts summarize` to write
   `docs/computer-certification/<date>-remote-environment-gate.json`. The record names hosts
   `host-1`, `host-2` and so on. Aliases, resolved host names, user names and IP addresses are
   redacted from the evidence. The verdict is `pass` only when every required check passed on
   every host and all hosts ran the same runtime version.
