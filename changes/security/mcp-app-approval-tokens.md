- Approving an MCP app tool call now gets a token from the server that binds the arguments you
  reviewed to one call within 60 seconds, so changed arguments or a new session are refused.
  A request retried with the same operation id never runs the tool a second time.
