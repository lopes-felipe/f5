# Host commands

F5 agent shells run inside a macOS sandbox, and the machine may run endpoint security that
terminates F5 for commands that look like an attack. Some commands must run in the user's own
Terminal instead:

- `launchctl`, `log show`, GUI helpers and anything that needs a pinentry or keychain prompt;
- provider live gates whose sandbox cannot nest inside F5's (for example Cursor gates C2 to C4 and
  the Antigravity certification run);
- end-to-end kits that start VMs or remote hosts.

Commands the endpoint policy in `AGENTS.md` forbids (reading `~/.ssh`, `~/.aws`, `~/.gnupg`,
`~/.config/gh`, keychains and the like) are forbidden everywhere. Do not hand them to the user's
Terminal; use a temporary home as that policy says.

Try your own shell first unless the command is on this list. When one must run outside F5:

1. Batch everything into one request. Never send one command, wait, then send the next.
2. Give one copy-paste block that starts with an absolute `cd`, sets every environment variable
   inline, and ends with a command that prints a clear PASS/FAIL line.
3. If the output could contain tokens, keys or other credentials, ask only for the PASS/FAIL line
   or a redacted summary, never the full log.
4. Say what you will do with the output, then end your turn. When the output comes back, continue
   without asking again.

Never ask the user to run something your shell can run.
