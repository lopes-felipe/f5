/**
 * Boots `apps/server` the way `bun run dev` does (`bun run src/index.ts`) and
 * exits once it answers readiness. Catches Node-only built-ins such as
 * `node:sqlite` being imported eagerly from modules Bun loads.
 *
 * State, home and port are isolated so the check never reads or migrates a
 * developer's real F5 or legacy T3 state.
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import * as Path from "node:path";

const READY_TIMEOUT_MS = 90_000;
const repoRoot = Path.resolve(import.meta.dirname, "..");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

const root = mkdtempSync(Path.join(tmpdir(), "f5-bun-boot-"));
const insecure = process.argv.includes("--insecure-no-auth");
const browserSmoke = !insecure && process.argv.includes("--browser");
const stateDir = Path.join(root, "state");
const port = await freePort();
const output: string[] = [];
const cwd = Path.join(repoRoot, "apps/server");
if (browserSmoke) {
  const client = Path.join(root, "client");
  mkdirSync(client);
  writeFileSync(
    Path.join(client, "index.html"),
    "<!doctype html><title>F5 browser session smoke test</title>",
  );
  copyFileSync(
    Path.join(repoRoot, "apps/web/public/f5-browser-auth.js"),
    Path.join(client, "f5-browser-auth.js"),
  );
  const attachments = Path.join(stateDir, "attachments");
  mkdirSync(attachments, { recursive: true, mode: 0o700 });
  writeFileSync(
    Path.join(attachments, "browser-fixture.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL2sAAAAASUVORK5CYII=",
      "base64",
    ),
  );
}
const env = {
  PATH: process.env.PATH ?? "",
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  HOME: root,
  USERPROFILE: root,
  F5_HOME: Path.join(root, "f5"),
  F5_STATE_DIR: stateDir,
  ...(browserSmoke ? { F5_STANDALONE_DIR: root } : {}),
  T3CODE_PORT: String(port),
  T3CODE_NO_BROWSER: "1",
};
const child = spawn("bun", ["run", "src/index.ts", ...(insecure ? ["--insecure-no-auth"] : [])], {
  cwd,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", (chunk: Buffer) => output.push(chunk.toString()));
child.stderr.on("data", (chunk: Buffer) => output.push(chunk.toString()));
const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));

let ready = false;
let lastStatus: number | null = null;
const deadline = Date.now() + READY_TIMEOUT_MS;
const baseUrl = "http://127.0.0.1:" + port;
let token: string | undefined;
try {
  while (!ready && Date.now() < deadline && child.exitCode === null) {
    try {
      if (!insecure) token ??= readFileSync(Path.join(stateDir, "web-auth-token"), "utf8");
      const response = await fetch(baseUrl + "/api/bootstrap", {
        headers: token ? { Authorization: "Bearer " + token } : {},
        signal: AbortSignal.timeout(1_000),
      });
      await response.body?.cancel();
      ready = response.status === 200;
      if (!ready) lastStatus = response.status;
    } catch {
      // Not listening yet.
    }
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (ready) {
    const unsigned = await fetch(baseUrl + "/api/bootstrap");
    await unsigned.body?.cancel();
    if (unsigned.status !== (insecure ? 200 : 401))
      throw new Error("Unexpected HTTP admission for a client without a credential.");
    if (!insecure) {
      const { stdout } = await promisify(execFile)("bun", ["run", "src/index.ts", "web-url"], {
        cwd,
        env: { ...env, T3CODE_PORT: undefined },
        timeout: 10_000,
      });
      const link = new URL(stdout.trim());
      const launchCode = new URLSearchParams(link.hash.slice(1)).get("launch");
      if (link.origin !== baseUrl || !launchCode || (token && stdout.includes(token)))
        throw new Error("web-url did not return a valid sign-in link.");
      if (browserSmoke) {
        await promisify(execFile)(
          "node",
          [Path.join(repoRoot, "apps/web/scripts/browser-session-smoke.mjs"), link.href],
          { timeout: 30_000 },
        );
      } else {
        const session = await fetch(baseUrl + "/auth/session", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: baseUrl },
          body: JSON.stringify({ launchCode }),
        });
        const issued = (await session.json()) as { session?: string };
        if (session.status !== 200 || !issued.session || session.headers.has("set-cookie"))
          throw new Error("The launch code did not establish an origin-bound session.");
        const authorized = await fetch(baseUrl + "/auth/status", {
          headers: { Authorization: "Bearer " + issued.session },
        });
        if (!authorized.ok) throw new Error("The issued browser session was refused.");
      }
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(baseUrl.replace(/^http/u, "ws"));
        ws.addEventListener("error", () => resolve(), { once: true });
        ws.addEventListener(
          "open",
          () => {
            ws.close();
            reject(new Error("A WebSocket without credentials was admitted."));
          },
          { once: true },
        );
      });
    }
    const backup = await fetch(baseUrl + "/api/storage/backup", {
      headers: token ? { Authorization: "Bearer " + token } : {},
      signal: AbortSignal.timeout(30_000),
    });
    if (!backup.ok || backup.headers.get("content-type") !== "application/x-f5-backup")
      throw new Error(`Bun maintenance export failed: ${await backup.text()}`);
    const bytes = await backup.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength !== Number(backup.headers.get("content-length")))
      throw new Error("Bun maintenance export was incomplete.");
  }
} finally {
  child.kill("SIGTERM");
  const forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(forceKill);
  rmSync(root, { recursive: true, force: true });
}

if (!ready) {
  console.error(output.join("").slice(-8_000));
  console.error(
    `Server did not become ready under Bun${lastStatus === null ? "" : ` (last /api/bootstrap status ${lastStatus})`}.`,
  );
  process.exit(1);
}
console.log(`Server became ready and exported a backup under Bun on port ${port}.`);
