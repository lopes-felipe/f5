import * as Http from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import {
  makeServerAuth,
  makeTrustedProxyCheck,
  requestUsesTls,
  webLaunchBearer,
} from "./serverAuth.ts";
import {
  currentDesktopBootstrapToken,
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
} from "@t3tools/shared/desktopBootstrapToken";

const servers: Http.Server[] = [];

async function startAuthServer(auth: ReturnType<typeof makeServerAuth>): Promise<string> {
  const server = Http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    void auth.handleHttpRequest(request, response, url).then((handled) => {
      if (handled) return;
      response.writeHead(auth.isHttpRequestAuthenticated(request) ? 200 : 401);
      response.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Auth test server did not bind.");
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );
});

describe("server authentication", () => {
  it("scopes a generated browser session to the frontend and backend origins", async () => {
    const auth = makeServerAuth("local-owner", { originBoundBrowserSessions: true });
    const first = await startAuthServer(auth);
    const second = await startAuthServer(auth);
    const login = await fetch(first + "/auth/session", {
      method: "POST",
      headers: { Origin: first, "Content-Type": "application/json" },
      body: JSON.stringify({ launchCode: auth.issueLaunchCode() }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.has("set-cookie")).toBe(false);
    const { session } = (await login.json()) as { session: string };
    const headers = { Authorization: "Bearer " + session };
    try {
      expect((await fetch(first + "/auth/status", { headers })).status).toBe(200);
      expect((await fetch(second + "/auth/status", { headers })).status).toBe(401);
      expect(
        (await fetch(first + "/auth/status", { headers: { ...headers, Origin: second } })).status,
      ).toBe(401);
      expect((await fetch(first + "/auth/logout", { method: "POST", headers })).status).toBe(204);
      expect((await fetch(first + "/auth/status", { headers })).status).toBe(401);
    } finally {
      auth.close();
    }
  });

  it("accepts rotating desktop tokens across restart and rejects expired tokens", () => {
    const secret = "desktop-process-secret";
    let now = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS * 10;
    const options = { rotateDesktopBootstrapToken: true, now: () => now };
    const token = currentDesktopBootstrapToken(secret, now);
    const request = {
      headers: { host: "127.0.0.1" },
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as Http.IncomingMessage;
    const url = new URL("ws://127.0.0.1/?token=" + token);
    expect(makeServerAuth(secret, options).isWebSocketRequestAuthenticated(request, url)).toBe(
      true,
    );
    now += DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS;
    expect(makeServerAuth(secret, options).isWebSocketRequestAuthenticated(request, url)).toBe(
      true,
    );
    now += DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS;
    expect(makeServerAuth(secret, options).isWebSocketRequestAuthenticated(request, url)).toBe(
      false,
    );
    expect(makeServerAuth(secret).isWebSocketRequestAuthenticated(request, url)).toBe(false);
    expect(
      makeServerAuth(secret, options).isWebSocketRequestAuthenticated(
        request,
        new URL("ws://127.0.0.1/?token=" + secret),
      ),
    ).toBe(false);
  });
  it("rate limits repeated failures and recovers after the lockout", async () => {
    let now = 1_000;
    const auth = makeServerAuth("correct-token", {
      now: () => now,
      maxFailuresPerSource: 2,
      maxFailuresGlobal: 100,
      failureWindowMs: 60_000,
      lockoutMs: 10_000,
    });
    const origin = await startAuthServer(auth);
    const authenticate = (token: string) =>
      fetch(`${origin}/auth/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });

    expect((await authenticate("wrong-once")).status).toBe(401);
    const limited = await authenticate("wrong-twice");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("10");
    expect((await authenticate("correct-token")).status).toBe(429);

    now += 10_001;
    expect((await authenticate("correct-token")).status).toBe(204);
    expect((await authenticate("wrong-after-recovery")).status).toBe(401);
  });

  it("marks proxy-terminated HTTPS sessions Secure and accepts bearer credentials", async () => {
    const auth = makeServerAuth("correct-token", { trustedProxies: ["127.0.0.1"] });
    const origin = await startAuthServer(auth);
    const session = await fetch(`${origin}/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
      body: JSON.stringify({ token: "correct-token" }),
    });
    expect(session.status).toBe(204);
    expect(session.headers.get("set-cookie")).toContain("Secure");

    expect((await fetch(`${origin}/private`)).status).toBe(401);
    expect(
      (
        await fetch(`${origin}/private`, {
          headers: { Authorization: "Bearer correct-token" },
        })
      ).status,
    ).toBe(200);
  });

  it("accepts legacy websocket query tokens only from loopback", () => {
    const auth = makeServerAuth("correct-token");
    const request = (remoteAddress: string, authorization?: string) =>
      ({
        headers: authorization ? { authorization } : {},
        socket: { remoteAddress },
      }) as unknown as Http.IncomingMessage;
    const url = new URL("ws://example.test/?token=correct-token");

    expect(auth.isWebSocketRequestAuthenticated(request("127.0.0.1"), url)).toBe(true);
    expect(auth.isWebSocketRequestAuthenticated(request("10.0.0.5"), url)).toBe(false);
    expect(
      auth.isWebSocketRequestAuthenticated(request("10.0.0.5", "Bearer correct-token"), url),
    ).toBe(true);
  });

  it("honors forwarded headers only from listed proxies", () => {
    const request = (remoteAddress: string, headers: Record<string, string>) =>
      ({ headers, socket: { remoteAddress } }) as unknown as Http.IncomingMessage;
    const https = { "x-forwarded-proto": "https" };

    expect(requestUsesTls(request("127.0.0.1", https))).toBe(false);
    expect(requestUsesTls(request("::ffff:127.0.0.1", https))).toBe(false);
    // A direct client wrote this header itself.
    expect(requestUsesTls(request("10.0.0.5", https))).toBe(false);
    const listed = makeTrustedProxyCheck(["10.0.0.5", " 172.16.0.0/12 ", "fd00::/8", ""]);
    for (const address of ["10.0.0.5", "::ffff:10.0.0.5", "172.31.4.4", "fd12::1"]) {
      expect(listed(address), address).toBe(true);
      expect(requestUsesTls(request(address, https), listed), address).toBe(true);
    }
    // Loopback is listed only when the operator lists it.
    for (const address of ["10.0.0.6", "172.32.0.1", "fe80::1", "unknown", "::1", "127.0.0.1"]) {
      expect(listed(address), address).toBe(false);
    }
    expect(makeTrustedProxyCheck(["127.0.0.0/8", "::1"])("::ffff:127.0.0.1")).toBe(true);
    for (const entry of [
      "proxy.example",
      "10.0.0.0/33",
      "10.0.0.0/8/8",
      "fd00::/129",
      "10.0.0.0/",
    ]) {
      expect(() => makeTrustedProxyCheck([entry]), entry).toThrow(/Invalid trusted proxy/u);
    }

    const auth = makeServerAuth("correct-token", { trustedProxies: ["10.0.0.5"] });
    const proxied = (remoteAddress: string) =>
      request(remoteAddress, { ...https, host: "f5.example", origin: "https://f5.example" });
    expect(auth.isWebSocketOriginAllowed(proxied("10.0.0.5"))).toBe(true);
    expect(auth.externalRequestOrigin(proxied("10.0.0.5"))).toBe("https://f5.example");
    expect(auth.ignoredForwardedProtoPeer(proxied("10.0.0.5"))).toBeNull();
    expect(auth.isWebSocketOriginAllowed(proxied("10.0.0.6"))).toBe(false);
    expect(auth.externalRequestOrigin(proxied("10.0.0.6"))).toBe("http://f5.example");
    expect(auth.ignoredForwardedProtoPeer(proxied("10.0.0.6"))).toBe("10.0.0.6");
    expect(auth.ignoredForwardedProtoPeer(request("10.0.0.6", {}))).toBeNull();
    expect(auth.isWebSocketOriginAllowed(proxied("127.0.0.1"))).toBe(false);
    expect(auth.ignoredForwardedProtoPeer(proxied("127.0.0.1"))).toBe("127.0.0.1");

    // The query token is for clients on this machine, not ones a local proxy forwards for,
    // whatever address the forwarded request claims.
    const url = new URL("ws://example.test/?token=correct-token");
    expect(auth.isWebSocketRequestAuthenticated(request("127.0.0.1", {}), url)).toBe(true);
    for (const [peer, headers] of [
      ["127.0.0.1", { "x-forwarded-for": "127.0.0.1" }],
      ["127.0.0.1", { "x-forwarded-for": "203.0.113.9" }],
      ["127.0.0.1", { "x-forwarded-for": "not an address" }],
      ["127.0.0.1", https],
      ["::1", { forwarded: "for=127.0.0.1" }],
      ["10.0.0.5", { "x-forwarded-for": "203.0.113.9, 10.0.0.5" }],
      ["10.0.0.5", { "x-forwarded-for": "127.0.0.1" }],
      ["10.0.0.6", { "x-forwarded-for": "127.0.0.1" }],
    ] as const) {
      expect(
        auth.isWebSocketRequestAuthenticated(request(peer, headers), url),
        `${peer} ${JSON.stringify(headers)}`,
      ).toBe(false);
    }
  });

  it("limits logins per client of a listed proxy, so one client cannot lock out the rest", async () => {
    const auth = makeServerAuth("correct-token", {
      maxFailuresPerSource: 2,
      trustedProxies: ["127.0.0.1"],
    });
    const origin = await startAuthServer(auth);
    const authenticate = (token: string, forwardedFor: string) =>
      fetch(`${origin}/auth/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": forwardedFor },
        body: JSON.stringify({ token }),
      });

    expect((await authenticate("wrong", "198.51.100.1")).status).toBe(401);
    expect((await authenticate("wrong", "198.51.100.1")).status).toBe(429);
    // Entries the client put in front of the one the proxy appended change nothing.
    expect((await authenticate("correct-token", "198.51.100.7, 198.51.100.1")).status).toBe(429);
    expect((await authenticate("correct-token", "[198.51.100.1]:4711")).status).toBe(429);
    expect((await authenticate("correct-token", "198.51.100.2")).status).toBe(204);
  });

  it("does not believe X-Forwarded-For from a loopback peer that is not listed", async () => {
    // A tunnel or a proxy that passes the header through: its clients write it themselves.
    const auth = makeServerAuth("correct-token", { maxFailuresPerSource: 2 });
    const origin = await startAuthServer(auth);
    const authenticate = (token: string, forwardedFor: string) =>
      fetch(`${origin}/auth/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": forwardedFor },
        body: JSON.stringify({ token }),
      });

    // A different claimed address on each attempt still counts against one client.
    expect((await authenticate("wrong", "198.51.100.1")).status).toBe(401);
    expect((await authenticate("wrong", "198.51.100.2")).status).toBe(429);
    expect((await authenticate("correct-token", "198.51.100.3")).status).toBe(429);
    expect((await authenticate("correct-token", "127.0.0.1")).status).toBe(429);
  });

  it("counts wrong bearer tokens toward their client's limit", () => {
    let now = 1_000;
    const auth = makeServerAuth("correct-token", {
      now: () => now,
      maxFailuresPerSource: 2,
      lockoutMs: 10_000,
    });
    const request = (remoteAddress: string, token: string, headers: Record<string, string> = {}) =>
      ({
        headers: { ...headers, authorization: `Bearer ${token}` },
        socket: { remoteAddress },
      }) as unknown as Http.IncomingMessage;
    const accepted = (remoteAddress: string, token = "correct-token") =>
      auth.isHttpRequestAuthenticated(request(remoteAddress, token));

    // One request is one failure, however often it is checked.
    const wrong = request("10.0.0.5", "wrong");
    expect(auth.isHttpRequestAuthenticated(wrong)).toBe(false);
    expect(auth.isHttpRequestAuthenticated(wrong)).toBe(false);
    expect(accepted("10.0.0.5")).toBe(true);

    expect(accepted("10.0.0.5", "wrong-again")).toBe(false);
    // Locked out: even the right token is refused, from this client only, and the refusal
    // can say how long to wait.
    expect(accepted("10.0.0.5")).toBe(false);
    expect(auth.bearerRetryAfterSeconds(request("10.0.0.5", "correct-token"))).toBe(10);
    expect(accepted("10.0.0.6")).toBe(true);
    expect(auth.bearerRetryAfterSeconds(request("10.0.0.6", "wrong"))).toBeNull();
    expect(
      auth.bearerRetryAfterSeconds({
        headers: {},
        socket: { remoteAddress: "10.0.0.5" },
      } as unknown as Http.IncomingMessage),
    ).toBeNull();
    now += 10_001;
    expect(accepted("10.0.0.5")).toBe(true);
    expect(auth.bearerRetryAfterSeconds(request("10.0.0.5", "correct-token"))).toBeNull();

    // The desktop app reconnects from loopback and is never locked out.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(accepted("127.0.0.1", "stale")).toBe(false);
    }
    expect(accepted("127.0.0.1")).toBe(true);
    expect(auth.bearerRetryAfterSeconds(request("127.0.0.1", "stale"))).toBeNull();
  });

  it("limits bearer tokens a loopback proxy forwards, whatever address it reports", () => {
    // Each case is a way a client behind a tunnel or pass-through proxy could try to look
    // local or to look like a new client on every attempt.
    const cases: ReadonlyArray<readonly [string, (attempt: number) => Record<string, string>]> = [
      ["claims loopback", () => ({ "x-forwarded-for": "127.0.0.1" })],
      ["unparsable address", () => ({ "x-forwarded-for": "not an address" })],
      ["new address each attempt", (attempt) => ({ "x-forwarded-for": `198.51.100.${attempt}` })],
      ["scheme only", () => ({ "x-forwarded-proto": "https" })],
    ];
    for (const trustedProxies of [[], ["127.0.0.1"]]) {
      for (const [name, headers] of cases) {
        const label = `${name}, listed: ${trustedProxies.length > 0}`;
        const auth = makeServerAuth("correct-token", { maxFailuresPerSource: 2, trustedProxies });
        const accepted = (token: string, attempt: number) =>
          auth.isHttpRequestAuthenticated({
            headers: { ...headers(attempt), authorization: `Bearer ${token}` },
            socket: { remoteAddress: "127.0.0.1" },
          } as unknown as Http.IncomingMessage);
        // A listed proxy vouches for the address it appended, so there each attempt from a
        // new address is a new client. That is the per-client limit working as intended.
        const perClient = trustedProxies.length > 0 && name === "new address each attempt";
        expect(accepted("correct-token", 0), label).toBe(true);
        expect(accepted("wrong", 1), label).toBe(false);
        expect(accepted("wrong", perClient ? 1 : 2), label).toBe(false);
        expect(accepted("correct-token", perClient ? 1 : 3), label).toBe(false);
      }
    }
  });

  it("keeps the limit across all clients away from bearer tokens", async () => {
    const auth = makeServerAuth("correct-token", {
      maxFailuresPerSource: 5,
      maxFailuresGlobal: 3,
      trustedProxies: ["127.0.0.1"],
    });
    const origin = await startAuthServer(auth);
    const login = (token: string, client: string) =>
      fetch(`${origin}/auth/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": client },
        body: JSON.stringify({ token }),
      });
    const bearer = (token: string, client: string) =>
      fetch(`${origin}/private`, {
        headers: { Authorization: `Bearer ${token}`, "X-Forwarded-For": client },
      });

    // Wrong bearer tokens from many clients lock out neither logins nor other bearer clients.
    for (let client = 1; client <= 6; client += 1) {
      expect((await bearer("wrong", `198.51.100.${client}`)).status).toBe(401);
    }
    expect((await bearer("correct-token", "203.0.113.1")).status).toBe(200);
    expect((await login("correct-token", "203.0.113.1")).status).toBe(204);

    // Wrong logins from many clients reach the limit across all clients, which stops logins...
    expect((await login("wrong", "198.51.100.11")).status).toBe(401);
    expect((await login("wrong", "198.51.100.12")).status).toBe(401);
    expect((await login("wrong", "198.51.100.13")).status).toBe(429);
    expect((await login("correct-token", "203.0.113.2")).status).toBe(429);
    // ...but not a client that already holds the token.
    expect((await bearer("correct-token", "203.0.113.2")).status).toBe(200);
  });

  it("answers a token-less server only under loopback names", () => {
    const request = (host: string | undefined) =>
      ({
        headers: host === undefined ? {} : { host },
        socket: { remoteAddress: "127.0.0.1" },
      }) as unknown as Http.IncomingMessage;
    const open = makeServerAuth(undefined);

    for (const host of [
      "localhost",
      "localhost:3773",
      "LOCALHOST.:3773",
      "work.localhost:3773",
      "127.0.0.1:3773",
      "127.8.9.10",
      "[::1]:3773",
    ]) {
      expect(open.isRequestHostAllowed(request(host)), String(host)).toBe(true);
    }
    expect(open.isRequestHostAllowed(request(undefined))).toBe(false);
    for (const host of [
      "attacker.example:3773",
      "attacker.example",
      "localhost.attacker.example:3773",
      "127.0.0.1.attacker.example",
      "notlocalhost:3773",
      "192.168.1.42:3773",
      "[fe80::1]:3773",
      "",
      "local host",
    ]) {
      expect(open.isRequestHostAllowed(request(host)), host).toBe(false);
    }

    const remote = makeServerAuth("correct-token-correct-token");
    expect(remote.isRequestHostAllowed(request("f5.tailnet.example:3773"))).toBe(false);
    const configuredRemote = makeServerAuth("correct-token-correct-token", {
      bindHost: "0.0.0.0",
      externalOrigin: "http://f5.tailnet.example:4433",
    });
    expect(configuredRemote.isRequestHostAllowed(request("f5.tailnet.example:4433"))).toBe(true);
    expect(configuredRemote.isRequestHostAllowed(request("f5.tailnet.example:3773"))).toBe(false);
  });

  it("allows configured websocket origins without weakening same-origin checks", () => {
    const auth = makeServerAuth("correct-token", {
      allowedWebSocketOrigins: ["t3://app", "http://localhost:5173"],
      trustedProxies: ["127.0.0.1"],
    });
    const request = (origin: string, host = "127.0.0.1:52243", forwardedProto?: "http" | "https") =>
      ({
        headers: {
          host,
          origin,
          ...(forwardedProto ? { "x-forwarded-proto": forwardedProto } : {}),
        },
        socket: { remoteAddress: "127.0.0.1" },
      }) as unknown as Http.IncomingMessage;

    expect(auth.isWebSocketOriginAllowed(request("t3://app"))).toBe(true);
    expect(auth.isWebSocketOriginAllowed(request("http://localhost:5173"))).toBe(true);
    expect(auth.isWebSocketOriginAllowed(request("http://127.0.0.1:52243"))).toBe(true);
    expect(auth.isWebSocketOriginAllowed(request("t3://other-app"))).toBe(false);
    expect(auth.isWebSocketOriginAllowed(request("https://attacker.example"))).toBe(false);
    expect(auth.isWebSocketOriginAllowed(request("t3://app/unexpected-path"))).toBe(false);
    expect(
      auth.isWebSocketOriginAllowed(request("http://secure.example", "secure.example", "https")),
    ).toBe(false);
    expect(
      auth.isWebSocketOriginAllowed(request("https://secure.example", "secure.example", "https")),
    ).toBe(true);
  });
});

it("issues a local bearer holder a single-use login code that survives a login lockout", async () => {
  let now = 100;
  const auth = makeServerAuth("owner-token", { now: () => now });
  const origin = await startAuthServer(auth);
  const issue = (headers?: Record<string, string>) =>
    fetch(origin + "/auth/launch-code", { method: "POST", ...(headers ? { headers } : {}) });
  const login = (launchCode: string) =>
    fetch(origin + "/auth/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ launchCode }),
    });
  const bearer = { Authorization: "Bearer owner-token" };
  expect((await issue()).status).toBe(403);
  expect((await issue({ ...bearer, "X-Forwarded-For": "127.0.0.1" })).status).toBe(403);
  const { launchCode } = (await (await issue(bearer)).json()) as { launchCode: string };
  expect(
    (await fetch(origin + "/private", { headers: { Authorization: "Bearer " + launchCode } }))
      .status,
  ).toBe(401);
  for (let i = 0; i < 4; i += 1) expect((await login("invalid")).status).toBe(401);
  expect((await login("invalid")).status).toBe(429);
  expect((await login(launchCode)).status).toBe(204);
  expect((await login(launchCode)).status).toBe(401);
  const expired = auth.issueLaunchCode();
  now += 10 * 60 * 1000;
  expect((await login(expired)).status).toBe(401);
});

it("accepts a scoped recovery bearer only once and only on its intended authority", async () => {
  const owner = "owner-token";
  let now = Date.now();
  const origin = await startAuthServer(makeServerAuth(owner, { now: () => now }));
  const proof = webLaunchBearer(owner, new URL(origin).host, now);
  const headers = { Authorization: "Bearer " + proof };
  expect((await fetch(origin + "/private", { headers })).status).toBe(401);
  const issued = await fetch(origin + "/auth/launch-code", { method: "POST", headers });
  expect(issued.status).toBe(200);
  await issued.body?.cancel();
  expect((await fetch(origin + "/auth/launch-code", { method: "POST", headers })).status).toBe(403);
  expect(
    (
      await fetch(origin + "/auth/launch-code", {
        method: "POST",
        headers: { Authorization: "Bearer " + webLaunchBearer(owner, "localhost:1", now) },
      })
    ).status,
  ).toBe(403);
  const expired = webLaunchBearer(owner, new URL(origin).host, now);
  now += 5_001;
  expect(
    (
      await fetch(origin + "/auth/launch-code", {
        method: "POST",
        headers: { Authorization: "Bearer " + expired },
      })
    ).status,
  ).toBe(403);
});

it("validates the loopback authority regardless of the authentication credential", () => {
  const auth = makeServerAuth("owner-token", {
    bindHost: "127.0.0.1",
    bindPort: 3773,
    trustedProxies: ["127.0.0.2"],
    externalOrigin: "https://f5.example",
  });
  const request = (host: string, remoteAddress = "127.0.0.1", scheme?: string, origin?: string) =>
    ({
      headers: { host, ...(scheme ? { "x-forwarded-proto": scheme } : {}), origin },
      socket: { remoteAddress },
    }) as unknown as Http.IncomingMessage;
  expect(auth.isRequestHostAllowed(request("localhost:3773"))).toBe(true);
  expect(auth.isRequestHostAllowed(request("localhost:3774"))).toBe(false);
  expect(auth.isRequestHostAllowed(request("f5.example", "127.0.0.1", "https"))).toBe(false);
  expect(auth.isRequestHostAllowed(request("f5.example", "127.0.0.2", "https"))).toBe(true);
  expect(auth.isRequestHostAllowed(request("f5.example", "127.0.0.2", "https, http"))).toBe(false);
  expect(
    auth.isWebSocketOriginAllowed(
      request("f5.example:443", "127.0.0.2", "https", "https://f5.example"),
    ),
  ).toBe(true);
  expect(
    auth.isWebSocketOriginAllowed(
      request("f5.example:444", "127.0.0.2", "https", "https://f5.example"),
    ),
  ).toBe(false);
  expect(
    auth.isWebSocketOriginAllowed(
      request("localhost:3773", "127.0.0.1", undefined, "http://localhost.:3773"),
    ),
  ).toBe(false);
});

it("keeps two authenticated profiles on one hostname independent", async () => {
  const a = await startAuthServer(makeServerAuth("shared-token", { profileId: "a".repeat(32) }));
  const b = await startAuthServer(makeServerAuth("shared-token", { profileId: "b".repeat(32) }));
  const login = async (origin: string) => {
    const result = await fetch(`${origin}/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "shared-token" }),
    });
    expect(result.status).toBe(204);
    return result.headers.get("set-cookie")!.split(";")[0]!;
  };
  const aCookie = await login(a);
  const bCookie = await login(b);
  expect(aCookie.split("=")[0]).not.toBe(bCookie.split("=")[0]);
  const cookie = `${aCookie}; ${bCookie}`;
  expect((await fetch(`${a}/private`, { headers: { cookie } })).status).toBe(200);
  expect((await fetch(`${b}/private`, { headers: { cookie } })).status).toBe(200);
  const logout = await fetch(`${b}/auth/logout`, { method: "POST", headers: { cookie } });
  expect(logout.headers.get("set-cookie")).toContain("f5_session_" + "b".repeat(32));
  expect((await fetch(`${a}/private`, { headers: { cookie } })).status).toBe(200);
  expect((await fetch(`${b}/private`, { headers: { cookie } })).status).toBe(401);
});

it("caps active sessions by evicting the oldest session on overflow", async () => {
  const origin = await startAuthServer(makeServerAuth("secret-token", { maxActiveSessions: 2 }));
  const login = async () => {
    const result = await fetch(`${origin}/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "secret-token" }),
    });
    expect(result.status).toBe(204);
    return result.headers.get("set-cookie")!.split(";")[0]!;
  };

  const first = await login();
  const second = await login();
  const third = await login();

  expect((await fetch(`${origin}/private`, { headers: { cookie: first } })).status).toBe(401);
  expect((await fetch(`${origin}/private`, { headers: { cookie: second } })).status).toBe(200);
  expect((await fetch(`${origin}/private`, { headers: { cookie: third } })).status).toBe(200);
});

it("caps per-source auth failure buckets without losing blocked peers", async () => {
  const origin = await startAuthServer(
    makeServerAuth("secret-token", {
      trustedProxies: ["127.0.0.1"],
      maxFailuresPerSource: 2,
      maxFailuresGlobal: 100,
      maxFailureSources: 2,
    }),
  );
  const badLogin = (forwardedFor: string) =>
    fetch(`${origin}/auth/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": forwardedFor,
      },
      body: JSON.stringify({ token: "wrong-token" }),
    });

  // Lock out 198.51.100.1 (2 failures).
  expect((await badLogin("198.51.100.1")).status).toBe(401);
  expect((await badLogin("198.51.100.1")).status).toBe(429);
  // Record one non-blocked failure for 198.51.100.2, then a third source 198.51.100.3.
  expect((await badLogin("198.51.100.2")).status).toBe(401);
  expect((await badLogin("198.51.100.3")).status).toBe(401);
  // 198.51.100.1 stays blocked because non-blocked buckets are evicted first.
  expect((await badLogin("198.51.100.1")).status).toBe(429);
});

it("preserves all active lockouts when every failure bucket is locked out", async () => {
  const auth = makeServerAuth("secret-token", {
    trustedProxies: ["127.0.0.1"],
    maxFailuresPerSource: 2,
    maxFailuresGlobal: 100,
    maxFailureSources: 2,
  });
  const bearerRequest = (forwardedFor: string, token: string) =>
    ({
      headers: {
        authorization: `Bearer ${token}`,
        "x-forwarded-for": forwardedFor,
      },
      socket: { remoteAddress: "127.0.0.1" },
    }) as unknown as Http.IncomingMessage;

  // Lock out two sources, filling maxFailureSources = 2 with active lockouts.
  expect(auth.isHttpRequestAuthenticated(bearerRequest("198.51.100.1", "wrong"))).toBe(false);
  expect(auth.isHttpRequestAuthenticated(bearerRequest("198.51.100.1", "wrong"))).toBe(false);
  expect(
    auth.bearerRetryAfterSeconds(bearerRequest("198.51.100.1", "secret-token")),
  ).not.toBeNull();
  expect(auth.isHttpRequestAuthenticated(bearerRequest("198.51.100.2", "wrong"))).toBe(false);
  expect(auth.isHttpRequestAuthenticated(bearerRequest("198.51.100.2", "wrong"))).toBe(false);
  expect(
    auth.bearerRetryAfterSeconds(bearerRequest("198.51.100.2", "secret-token")),
  ).not.toBeNull();

  // Overflow failures from new sources must not evict existing active lockouts,
  // and must not block an untracked client presenting a valid bearer token.
  expect(auth.isHttpRequestAuthenticated(bearerRequest("198.51.100.3", "wrong"))).toBe(false);
  expect(auth.isHttpRequestAuthenticated(bearerRequest("198.51.100.4", "wrong"))).toBe(false);
  expect(auth.bearerRetryAfterSeconds(bearerRequest("198.51.100.5", "secret-token"))).toBeNull();
  expect(auth.isHttpRequestAuthenticated(bearerRequest("198.51.100.5", "secret-token"))).toBe(true);

  // Both originally locked-out sources remain rejected even with the valid token.
  expect(auth.isHttpRequestAuthenticated(bearerRequest("198.51.100.1", "secret-token"))).toBe(
    false,
  );
  expect(auth.isHttpRequestAuthenticated(bearerRequest("198.51.100.2", "secret-token"))).toBe(
    false,
  );

  // Overflow bearer failures must also never trip the shared login overflow lockout.
  const origin = await startAuthServer(auth);
  const loginRes = await fetch(`${origin}/auth/session`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": "203.0.113.9",
    },
    body: JSON.stringify({ token: "secret-token" }),
  });
  expect(loginRes.status).toBe(204);
});

it("keeps an active login overflow lockout enforced after tracked buckets expire and recovers on expiry", async () => {
  let clock = 1_000;
  const origin = await startAuthServer(
    makeServerAuth("secret-token", {
      trustedProxies: ["127.0.0.1"],
      maxFailuresPerSource: 2,
      maxFailuresGlobal: 100,
      maxFailureSources: 2,
      failureWindowMs: 30_000,
      lockoutMs: 60_000,
      now: () => clock,
    }),
  );
  const login = (forwardedFor: string, token: string) =>
    fetch(`${origin}/auth/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": forwardedFor,
      },
      body: JSON.stringify({ token }),
    });

  // Lock out two tracked sources at t = 1_000 (blocked until 61_000).
  expect((await login("198.51.100.1", "wrong")).status).toBe(401);
  expect((await login("198.51.100.1", "wrong")).status).toBe(429);
  expect((await login("198.51.100.2", "wrong")).status).toBe(401);
  expect((await login("198.51.100.2", "wrong")).status).toBe(429);

  // Advance to t = 20_000 and trip the overflow lockout (blocked until 80_000).
  clock = 20_000;
  expect((await login("198.51.100.3", "wrong")).status).toBe(401);
  expect((await login("198.51.100.4", "wrong")).status).toBe(429);

  // Advance to t = 65_000: both tracked buckets have expired (map shrinks below capacity),
  // but the overflow lockout (until 80_000) must still apply to untracked login sources.
  clock = 65_000;
  expect((await login("198.51.100.5", "wrong")).status).toBe(429);

  // Advance past 80_000: overflow lockout expires and login recovers normally.
  clock = 81_000;
  expect((await login("198.51.100.5", "secret-token")).status).toBe(204);
});
