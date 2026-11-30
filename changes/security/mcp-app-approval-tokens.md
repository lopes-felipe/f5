- Approving an MCP app tool call now gets a single-use token from the server, minted when you
  choose Allow, that binds the arguments you reviewed to one call within 60 seconds, so changed
  arguments or a new session are refused. This checks what F5 shows you; like before, any
  signed-in F5 client can still approve calls. A request retried with the same operation id
  never runs the tool a second time, and F5 keeps no copy of tool results.
