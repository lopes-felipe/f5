# Remote access

Run the F5 server on one machine and open it from another device, such as a phone, tablet or
another laptop.

> [!WARNING]
> F5 doesn't provide TLS. Over plain HTTP, the token and session cookie travel in cleartext, and
> anyone holding them controls agents that can run commands on this machine. Bind to a trusted,
> encrypted interface such as Tailscale, or put an HTTPS/WSS reverse proxy in front. Don't bind to
> `0.0.0.0` on an untrusted network.

## Phone access

To use the F5 iPhone companion, open **Settings → Phone access** on the host. The companion uses a dedicated Tailscale listener and a revocable device token. See the [iPhone pairing and push guide](docs/user/mobile.md).

## Run projects on a remote host

To keep the F5 interface on this computer and run selected projects elsewhere,
add an SSH host under **Settings → Environments**. See the
[remote environments guide](docs/remote-environments.md) for setup and host
requirements. SSH environments are on by default on macOS workstations and still
experimental on Linux workstations (`F5_REMOTE_ENVIRONMENTS=1`).

## Remote web access

1. Build the web app: `bun run build`. Remote access needs the built app, not Vite dev mode.
2. Generate a token in a private file:

   ```bash
   (umask 077; openssl rand -hex 24 > "$HOME/.f5-web-token")
   ```

3. Start the server on a trusted interface, here your Tailnet address:

   ```bash
   bun run --cwd apps/server start -- --host "$(tailscale ip -4)" --port 3773 --auth-token-file "$HOME/.f5-web-token" --no-browser
   ```

4. On the other device, open `http://<tailnet-ip>:3773/#token=<token>`. Get the token with
   `cat "$HOME/.f5-web-token"` on the server machine.
5. Make sure your firewall allows inbound TCP on that port.

> [!IMPORTANT]
> F5 listens on `127.0.0.1` by default and generates a persistent owner credential for that
> profile. Use `f5 web-url` on the server machine to print a single-use sign-in link.
> Non-loopback listeners require an explicitly configured credential.

## Other interfaces

To use a LAN address instead, pass that address (for example `--host 192.168.1.42`) and open
`http://<that-address>:3773/#token=<token>`. For a wildcard listener, configure a trusted
TLS reverse proxy with an external origin. For a direct LAN, Docker, or Tailscale connection through
a different hostname or port, set `--external-origin` to the exact browser-facing origin.

## Multiple profiles

Each [profile](docs/profiles.md) runs on its own port and browser origin. Expose each port, pass the
matching credential to each server, and open the sign-in link once per origin. If you override
ports, keeping origins separate is up to you.

## Good to know

- Tokens must be at least 24 bytes. Generate one; don't use a password.
- Configure trusted reverse proxies with both `--trusted-proxy` and `--external-origin`, including
  for proxies on the same machine. For example, use `--trusted-proxy 127.0.0.1 --external-origin
https://f5.example.com`. Keep the original `Host`, replace `X-Forwarded-Proto` with the original
  scheme, and append the client address to `X-Forwarded-For`.
- Loopback requests must use a loopback authority on the server port. F5 applies this Host check
  before authentication, including when a credential is configured.

<details>
<summary>Details and limits</summary>

**Options.** Every option can be set as a CLI flag or an environment variable. Run with `--help`
for the full list.

| CLI flag                   | Env var               | Notes                                                                      |
| -------------------------- | --------------------- | -------------------------------------------------------------------------- |
| `--mode <web\|desktop>`    | `F5_MODE`             | Runtime mode (`T3CODE_MODE` still works as legacy alias).                  |
| `--port <number>`          | `F5_PORT`             | HTTP/WebSocket port (`T3CODE_PORT` still works as legacy alias).           |
| `--host <address>`         | `F5_HOST`             | Bind interface/address (`T3CODE_HOST` still works as legacy alias).        |
| `--home-dir <path>`        | `F5_HOME`             | Base directory for F5 state.                                               |
| `--state-dir <path>`       | `F5_STATE_DIR`        | State directory.                                                           |
| `--dev-url <url>`          | `VITE_DEV_SERVER_URL` | Dev web URL redirect/proxy target.                                         |
| `--no-browser`             | `F5_NO_BROWSER`       | Disable auto-open browser (`T3CODE_NO_BROWSER` still works).               |
| `--auth-token <token>`     | `F5_AUTH_TOKEN`       | Remote HTTP and WebSocket token (`T3CODE_AUTH_TOKEN` still works).         |
| `--trusted-proxy <list>`   | `F5_TRUSTED_PROXIES`  | Reverse proxies to believe: comma-separated IP addresses or CIDR ranges.   |
| `--external-origin <url>`  | `F5_EXTERNAL_ORIGIN`  | Browser-facing HTTP(S) origin for a trusted proxy or direct remote access. |
| `--auth-token-file <path>` |                       | Absolute path to a private 0600 token file on POSIX.                       |
| `--insecure-no-auth`       | `F5_INSECURE_NO_AUTH` | Disable authentication for an otherwise unconfigured loopback web server.  |

Legacy `T3CODE_*` aliases remain supported for backwards compatibility, and the matching `F5_*`
variable always wins when both are set.

**Token exchange.** The token is passed once in the URL fragment, which is never sent in HTTP
requests or WebSocket URLs. Remote sign-in trades it for a short-lived HttpOnly session cookie and
removes it from the address bar.

**Other clients.** Non-browser WebSocket clients authenticate with
`Authorization: Bearer <token>`. The older `?token=` form is accepted only from loopback, for the
desktop app, and not from a request that carries a proxy's forwarding headers.

Default loopback sign-in uses browser origin storage. Services on another loopback port do not
receive that session. For an isolated local development session, run `F5_INSECURE_NO_AUTH=1 bun dev`
to keep authentication disabled across backend restarts.

**Failed attempts.** Five wrong tokens from one address within a minute lock that address out of
token checks for a minute; wrong logins and wrong bearer tokens count alike. A locked-out client
gets `429` with `Retry-After`. 100 wrong logins from all addresses together stop new logins for
everyone, but not bearer clients, so nobody can keep a client that holds the token out by sending
wrong ones. Signed-in browsers keep working during a lockout. Requests straight from the same
machine are never locked out of bearer checks; a request that a local proxy forwards is not one
of them. A tunnel that adds no forwarding headers looks like a local client, which is one more
reason to use a long generated token.

</details>

## Related

- [Environment variables](docs/environment.md)
- [Profiles](docs/profiles.md)
- [Standalone CLI](docs/user/standalone-cli.md)
