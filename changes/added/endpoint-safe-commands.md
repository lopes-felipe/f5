- **Endpoint-safe commands** (Settings → Threads, off by default) stops Claude, Cursor, Antigravity,
  Grok and custom ACP threads from running shell commands that corporate endpoint-security software
  tends to terminate F5 for, such as listing every process, scanning another vendor's executable,
  reading `~/.ssh` or other agents' home folders, or deleting recursively outside the thread's
  folder. Claude is told why the command did not run; the other agents only see that it was rejected.
  It is a guardrail, not a sandbox: commands an agent runs without asking F5 are not checked.
