- What an MCP app tells the agent reaches it once per change instead of with every message,
  which saves tokens on long threads. It is sent again after the agent's session restarts, a
  provider handoff or a compaction, and state from before a context clear is no longer sent.
