# Protocol compatibility

The local client and the profile backend always run the same build, so they compare
`F5_PROTOCOL_VERSION` exactly and a mismatch reloads the renderer. A
[remote environment](remote-environments.md) runs its own F5 server, which can lag behind
or run ahead of this computer. The compatibility window lets those builds keep talking
without reinstalling the remote runtime on every protocol bump.

## Replaying interrupted turns after a rollback

The event log can record a ready provider session with an interrupted turn in
`thread.session-set` using `settledTurnOutcome`. Older projectors ignore this optional
field. Replaying that event over a running turn with an older projector can classify
partial output as a completed answer. Preserve the event log and use a build that
understands `settledTurnOutcome` when rebuilding projections. If a rollback requires
an older projector, restore a consistent pre-upgrade backup in an isolated environment.
The client compatibility window does not protect replay by an older server.

## The window

`packages/contracts/src/protocol.ts` defines three numbers:

| Constant                 | Meaning                                                 |
| ------------------------ | ------------------------------------------------------- |
| `F5_PROTOCOL_VERSION`    | The protocol this build speaks.                         |
| `F5_PROTOCOL_MIN_CLIENT` | The oldest client protocol this build's server accepts. |
| `F5_PROTOCOL_MIN_SERVER` | The oldest server protocol this build's client accepts. |

A client sends `protocol` and `minServerProtocol` on the WebSocket URL (and the
`X-F5-Protocol` and `X-F5-Min-Server-Protocol` headers on HTTP mutations). Only the managed
remote runtime applies the window: it accepts a client when `client >= MIN_CLIENT` and
`server >= minServerProtocol`. The profile backend serves a renderer from the same build, so it
keeps exact admission for its own WebSocket and HTTP mutations, and a mismatch reloads the
renderer. Requests to `/env/<id>/` reach the remote runtime, which applies the window.

The welcome bootstrap and the `remote-host ensure` descriptor report
`minClientProtocolVersion`, so the client applies the same rule. A peer that reports no
minimum predates the window and only works with an exactly matching protocol, in both
directions. When a remote refuses this client, the remote transport stops reconnecting and
reports the refusal instead of asking the window to reload.

The two floors move independently because most protocol bumps only break one direction:

- A new push or domain-event variant breaks **older clients**, which cannot decode it.
  A newer client still reads an older server, so raise only `F5_PROTOCOL_MIN_CLIENT`.
- A push field that becomes required breaks **newer clients** that talk to older servers,
  which never send it. Make the field optional, or raise `F5_PROTOCOL_MIN_SERVER`.
- A request field that becomes required, or a removed method, breaks **older clients**.
  A removed request field breaks **older servers** that still require it.
- A new RPC method is unknown to older servers. Add it to `WS_METHOD_SINCE_PROTOCOL`
  with the protocol that introduced it. Every request on a remote transport is checked
  against it, so the client refuses to send the method to an older remote and tells the
  user to update that runtime.
- A new push channel needs no floor change. An older client fails to decode the envelope,
  logs a warning and drops it, and the feature that channel serves does not exist in that
  client anyway.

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
- A change without a protocol bump must stay compatible in both directions with the latest
  snapshot and with the first snapshot recorded at that protocol, and may not add or remove
  methods.
- The snapshot at the window floor must exist; the check fails rather than compare nothing.

After a bump, or after a compatible change at the same protocol, record the snapshot:

```sh
bun run protocol:compat:write
```

This writes `<F5_PROTOCOL_VERSION>.json` and deletes snapshots below both floors. The first
time it rewrites a snapshot at the same protocol, it keeps the previous one as
`<F5_PROTOCOL_VERSION>.base.json`. Two-way compatibility is not transitive: dropping an
optional field and re-adding it with another type passes each step, but breaks builds
released in between. Commit the result.

Limits of the check:

- It ignores value refinements such as patterns and lengths.
- Custom transformations (`Schema.decodeTo`) have no JSON Schema shape and stay untyped.
- Response coverage is limited to responses the client decodes with a schema.
- HTTP bodies (attachment uploads, storage restore) are not snapshotted. The local backend
  admits HTTP mutations only from its own build, and remote uploads use the attachment
  contract, which changes rarely; bump the protocol and the floors when it does.

The `protocol-window` job in `.github/workflows/remote-environments.yml` installs the
release at the lowest window-aware protocol at or above each floor over a real SSH fixture and runs the gateway
integration test in both directions once the window spans more than one protocol.
