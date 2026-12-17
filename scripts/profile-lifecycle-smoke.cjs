// Real backend isolation checks. Run after building the server; no provider accounts required.
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { createRequire } = require("node:module");
const { writeDiagnostics } = require("./lib/ci-diagnostics.cjs");
const artifactDirectory = process.env.F5_CI_ARTIFACT_DIR;
const WebSocket = createRequire(path.join(process.cwd(), "apps/server/package.json"))("ws");
(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "f5-real-profiles-"));
  const state = path.join(root, "state");
  const children = [];
  const sockets = [];
  const authToken = require("node:crypto").randomBytes(24).toString("hex");
  const cookies = new Map();
  let failure = "";
  const cookieHeader = () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  const env = {
    ...process.env,
    F5_HOME: root,
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: path.join(root, ".codex"),
  };
  delete env.F5_CI_ARTIFACT_DIR;
  for (const key of Object.keys(env))
    if (/TOKEN|API_KEY|AUTH_TOKEN|F5_PROFILE|T3CODE_PORT|F5_STATE_DIR|T3CODE_STATE_DIR/i.test(key))
      delete env[key];
  async function freePort() {
    const s = net.createServer();
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    const p = s.address().port;
    await new Promise((r) => s.close(r));
    return p;
  }
  function launch(args) {
    const child = spawn(
      process.execPath,
      [
        path.resolve("apps/server/dist/index.mjs"),
        "--state-dir",
        state,
        "--host",
        "127.0.0.1",
        "--no-browser",
        "--auth-token",
        authToken,
        ...args,
      ],
      { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (d) => (child.output = (child.output + d).slice(-10000)));
    children.push(child);
    return child;
  }
  async function stop(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "exit");
    child.kill("SIGTERM");
    await Promise.race([
      done,
      new Promise((_, reject) =>
        setTimeout(() => reject(Error("Backend did not stop")), 15000).unref(),
      ),
    ]);
  }
  async function connect(port, child) {
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null)
        throw Error("Backend exited " + child.exitCode + " " + child.output);
      try {
        const login = await fetch(`http://127.0.0.1:${port}/auth/session`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: authToken }),
        });
        if (login.status !== 204) throw Error("Authentication failed");
        const cookie = login.headers.get("set-cookie").split(";")[0];
        const separator = cookie.indexOf("=");
        cookies.set(cookie.slice(0, separator), cookie.slice(separator + 1));
        const bootstrap = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, {
          headers: { Cookie: cookieHeader() },
        }).then((response) => response.json());
        return await new Promise((resolve, reject) => {
          const ws = new WebSocket(
            `ws://127.0.0.1:${port}/?protocol=${bootstrap.protocolVersion}`,
            {
              headers: { Cookie: cookieHeader() },
            },
          );
          const timeout = setTimeout(() => {
            ws.terminate();
            reject(Error("welcome timeout"));
          }, 1000);
          ws.on("error", () => {
            clearTimeout(timeout);
            reject(Error("not ready"));
          });
          ws.on("message", (raw) => {
            const msg = JSON.parse(raw);
            if (msg.channel === "server.welcome") {
              clearTimeout(timeout);
              sockets.push(ws);
              resolve({ ws, welcome: msg.data });
            }
          });
        });
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    throw Error("Startup timeout " + child.output);
  }
  let requestId = 0;
  async function rpc(ws, method, body = {}) {
    const id = String(++requestId);
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("RPC timeout " + method)), 15000);
      const listener = (raw) => {
        const value = JSON.parse(raw);
        if (value.id === id) {
          clearTimeout(timer);
          ws.off("message", listener);
          resolve(value);
        }
      };
      ws.on("message", listener);
      ws.send(JSON.stringify({ id, body: { _tag: method, ...body } }));
    });
  }
  function check(value, detail) {
    if (!value) throw Error(detail);
  }
  try {
    const port = await freePort();
    const parent = launch(["--port", String(port)]);
    const first = await connect(port, parent);
    check(first.welcome.profile.isDefault, "Default welcome");
    const created = await rpc(first.ws, "profiles.create", { name: "Work" });
    check(!created.error, JSON.stringify(created));
    const work = created.result;
    check(work && /^[a-f0-9]{32}$/.test(work.id), "created profile id " + JSON.stringify(created));
    const occupied = net.createServer();
    occupied.listen(work.port, "127.0.0.1");
    await once(occupied, "listening");
    const conflict = launch(["--profile", "work"]);
    const [conflictExit] = await once(conflict, "exit");
    check(conflictExit === 78, "Occupied port must exit 78");
    await new Promise((r) => occupied.close(r));
    // A newer CLI must reach startup/account operations with managed storage.
    const fixtureLog = path.join(root, "codex-invocations.jsonl");
    const fixture = path.join(root, "codex-fixture.cjs");
    await fs.writeFile(
      fixture,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(fixtureLog)}, JSON.stringify({ args, home: process.env.CODEX_HOME, isolated: process.env.F5_PROFILE_ISOLATED }) + "\\n");
if (args.includes("--version")) { console.log("codex-cli 0.147.0"); }
else if (args.includes("status")) { console.error("Not logged in"); process.exitCode = 1; }
else { console.error("Unexpected fixture command"); process.exitCode = 2; }
`,
      { mode: 0o700 },
    );
    const workSettingsPath = path.join(work.stateDir, "settings.json");
    const workSettings = JSON.parse(await fs.readFile(workSettingsPath, "utf8"));
    workSettings.providerInstances.codex.config.binaryPath = fixture;
    await fs.writeFile(workSettingsPath, JSON.stringify(workSettings));
    const secondChild = launch(["--profile", "work"]);
    let second = await connect(work.port, secondChild);
    check(second.welcome.profile.id === work.id, "Work welcome identity");
    check(cookies.size === 2, "Profile authentication cookies must have distinct names");
    const codexStatus = await rpc(second.ws, "providerAccount.status", { instanceId: "codex" });
    check(
      !codexStatus.error && codexStatus.result.status === "unauthenticated",
      "Newer Codex account probe must be allowed: " + JSON.stringify(codexStatus),
    );
    const profileList = await rpc(second.ws, "profiles.list");
    const codexAccount = profileList.result.profiles
      .find((p) => p.id === work.id)
      .providerAccounts.find((a) => a.driver === "codex");
    check(
      codexAccount.status === "unauthenticated" && codexAccount.message.includes("0.147.0"),
      "Newer Codex startup must preserve auth status and expose the notice",
    );
    const invocations = (await fs.readFile(fixtureLog, "utf8")).trim().split("\n").map(JSON.parse);
    const accountProbes = invocations.filter((entry) => entry.args.includes("login"));
    check(accountProbes.length >= 2, "Startup and account probes must run");
    for (const entry of accountProbes) {
      check(
        entry.home === path.join(work.stateDir, "provider-homes", "codex"),
        "Managed Codex home",
      );
      check(
        entry.args.includes('cli_auth_credentials_store="file"'),
        "Managed file-backed credentials",
      );
    }

    const claudeStatus = await rpc(second.ws, "providerAccount.status", {
      instanceId: "claudeAgent",
    });
    check(
      !claudeStatus.error,
      "Bundled isolated Claude account status failed: " + JSON.stringify(claudeStatus.error),
    );
    check(
      claudeStatus.result.status === "unauthenticated",
      "Fresh managed Claude home must not inherit host login",
    );

    for (const profilePort of [port, work.port]) {
      const status = await fetch(`http://127.0.0.1:${profilePort}/auth/status`, {
        headers: { Cookie: cookieHeader() },
      });
      check(
        (await status.json()).authenticated,
        "Signing into Work must preserve Default authentication",
      );
    }
    const logout = await fetch(`http://127.0.0.1:${work.port}/auth/logout`, {
      method: "POST",
      headers: { Cookie: cookieHeader() },
    });
    check(logout.status === 204, "Work logout");
    if (second.ws.readyState !== WebSocket.CLOSED) {
      await once(second.ws, "close", { signal: AbortSignal.timeout(10_000) });
    }
    const workStatus = await fetch(`http://127.0.0.1:${work.port}/auth/status`, {
      headers: { Cookie: cookieHeader() },
    });
    check(!(await workStatus.json()).authenticated, "Work logout must revoke its session");
    const defaultStatus = await fetch(`http://127.0.0.1:${port}/auth/status`, {
      headers: { Cookie: cookieHeader() },
    });
    check(
      (await defaultStatus.json()).authenticated,
      "Work logout must preserve Default authentication",
    );
    second = await connect(work.port, secondChild);

    check(second.welcome.profile.stateDir !== state, "isolated state");
    const repo = path.join(root, "repo");
    await fs.mkdir(repo);
    execFileSync("git", ["init", repo], { env, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Repository Identity"], { cwd: repo, env });
    execFileSync("git", ["config", "user.email", "repository@example.com"], { cwd: repo, env });
    execFileSync("git", ["commit", "--allow-empty", "-m", "Seed"], {
      cwd: repo,
      env,
      stdio: "ignore",
    });
    await fs.writeFile(path.join(repo, "change.txt"), "Work profile change");
    const identity = await rpc(second.ws, "server.updateSettings", {
      gitAuthorName: "Work Profile",
      gitAuthorEmail: "work@example.com",
    });
    check(!identity.error, "Git identity save " + JSON.stringify(identity));
    const commit = await rpc(second.ws, "git.runStackedAction", {
      cwd: repo,
      action: "commit",
      commitMessage: "Profile author check",
      filePaths: ["change.txt"],
    });
    check(!commit.error, "Managed commit " + JSON.stringify(commit));
    const author = execFileSync("git", ["log", "-1", "--format=%an <%ae>"], {
      cwd: repo,
      env,
      encoding: "utf8",
    }).trim();
    check(author === "Work Profile <work@example.com>", "Managed Git author: " + author);
    const duplicate = launch(["--profile", "work"]);
    const [exit] = await once(duplicate, "exit");
    check(exit === 78, "duplicate exit " + exit + " " + duplicate.output);
    const busy = await rpc(first.ws, "profiles.delete", { profileId: work.id });
    check(!!busy.error, "Live deletion must fail");
    second.ws.close();
    await stop(secondChild);
    const removed = await rpc(first.ws, "profiles.delete", { profileId: work.id });
    check(!removed.error, "Removal " + JSON.stringify(removed));
    const trash = await fs.readdir(path.join(state + "-profiles", ".trash"));
    check(
      trash.some((name) => name.startsWith(work.id)),
      "Trash preserves state",
    );
    first.ws.close();
    await stop(parent);
    const registryFile = path.join(state + "-profiles", "profiles.json");
    await fs.writeFile(registryFile, "{");
    const corrupt = launch(["--profile", "work"]);
    const [corruptExit] = await once(corrupt, "exit");
    check(corruptExit === 78, "Explicit corrupt selection must fail");
    const fallbackChild = launch(["--port", String(port)]);
    const fallback = await connect(port, fallbackChild);
    check(
      fallback.welcome.profileDiagnostic?.code === "malformed",
      "Default must carry diagnostic",
    );
    const refused = await rpc(fallback.ws, "profiles.create", { name: "Blocked" });
    check(!!refused.error, "Corrupt registry mutations must fail");
    check(
      (await fs.readFile(registryFile, "utf8")) === "{",
      "Corrupt registry must not be rewritten",
    );
    console.log(
      "PASS: independent same-host authentication cookies and logout, configured author through real managed Git RPC, simultaneous isolated backends, occupied-port exit 78 without scan, duplicate-instance exit 78, live-delete exclusion, trash removal, explicit corrupt selection failure, Default diagnostic fallback, mutation refusal with byte-identical corrupt registry",
    );
  } catch (error) {
    failure = String(error?.stack ?? error);
    throw error;
  } finally {
    for (const ws of sockets) ws.terminate();
    for (const child of children) await stop(child).catch(() => child.kill("SIGKILL"));
    try {
      writeDiagnostics(artifactDirectory, "profile-lifecycle", {
        logs: children
          .map(
            (child, index) =>
              `Child ${index}: exit=${child.exitCode} signal=${child.signalCode}\n${child.output}`,
          )
          .join("\n"),
        failure,
        secrets: [authToken, ...cookies.values()],
        paths: [root, process.cwd(), process.env.HOME, process.env.USERPROFILE],
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
