# Protocol compatibility

The local client and the profile backend always run the same build, so they compare
`F5_PROTOCOL_VERSION` exactly and a mismatch reloads the renderer. A
[remote environment](remote-environments.md) runs its own F5 server, which can lag behind
or run ahead of this computer. The compatibility window lets those builds keep talking
without reinstalling the remote runtime on every protocol bump.

## The window

`packages/contracts/src/protocol.ts` defines three numbers:

| Constant                 | Meaning                                                 |
| ------------------------ | ------------------------------------------------------- |
| `F5_PROTOCOL_VERSION`    | The protocol this build speaks.                         |
| `F5_PROTOCOL_MIN_CLIENT` | The oldest client protocol this build's server accepts. |
| `F5_PROTOCOL_MIN_SERVER` | The oldest server protocol this build's client accepts. |

A client sends `protocol` and `minServerProtocol` on the WebSocket URL (and the
`X-F5-Protocol` and `X-F5-Min-Server-Protocol` headers on HTTP mutations). The server
accepts it when `client >= MIN_CLIENT` and `server >= minServerProtocol`. The welcome
bootstrap reports `minClientProtocolVersion`, so the client applies the same rule. A client
that sends no minimum predates the window and only connects to an exactly matching server.

The two floors move independently because most protocol bumps only break one direction:

- A new push or domain-event variant breaks **older clients**, which cannot decode it.
  A newer client still reads an older server, so raise only `F5_PROTOCOL_MIN_CLIENT`.
- A push field that becomes required breaks **newer clients** that talk to older servers,
  which never send it. Make the field optional, or raise `F5_PROTOCOL_MIN_SERVER`.
- A request field that becomes required, or a removed method, breaks **older clients**.
  A removed request field breaks **older servers** that still require it.
- A new RPC method is unknown to older servers. Add it to `WS_METHOD_SINCE_PROTOCOL`
  with the protocol that introduced it. The client refuses to send it to an older remote
  and tells the user to update that runtime.

When a remote falls below `F5_PROTOCOL_MIN_SERVER`, Environments reports
**update required**. When this computer falls below the remote's minimum client protocol,
it reports **client outdated**.

Aim to keep both floors at least 14 days of releases behind `F5_PROTOCOL_VERSION`.
Raise a floor only when the check below requires it, or to drop support deliberately.

## The check

`bun lint` runs `bun scripts/check-protocol-compat.ts`. It reduces every RPC request,
push payload and the decoded RPC responses (startup snapshot, server config) to a
structural shape, then compares the current contracts with the snapshots in
`packages/contracts/protocol-snapshots/`:

- Against every snapshot at or above `F5_PROTOCOL_MIN_CLIENT`, an older client's requests
  must still decode and this server's pushes and responses must decode on that client.
- Against every snapshot at or above `F5_PROTOCOL_MIN_SERVER`, that server's pushes and
  responses must decode on this client, and methods it lacks need a
  `WS_METHOD_SINCE_PROTOCOL` entry.
- A change without a protocol bump must stay compatible in both directions and may not
  add or remove methods.

After a bump, or after a compatible change at the same protocol, record the snapshot:

```sh
bun run protocol:compat:write
```

This writes `<F5_PROTOCOL_VERSION>.json` and deletes snapshots below both floors. Commit
the result. The check ignores value refinements such as patterns and lengths. Response
coverage is limited to responses the client decodes with a schema.

The `protocol-window` job in `.github/workflows/remote-environments.yml` installs the
newest window-aware release at each floor over a real SSH fixture and runs the gateway
integration test in both directions once the window spans more than one protocol.
