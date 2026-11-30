- What an MCP app tells the agent reaches it once per change instead of with every message,
  which saves tokens on long threads, with Codex and Claude alike. It is sent again in a new
  agent conversation, after a provider handoff, a compaction (including Codex's and Claude's
  own) or a rewind. When state the agent received is cleared, replaced or rewound away, the next
  message says so once. A Claude slash command does not count as delivering it. State from before a context
  clear is no longer sent and no longer counts toward the app state limit.
