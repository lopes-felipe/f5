#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import * as net from "node:net";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { cliTarget, parseRelease, sha256File, tarExecutable } from "@t3tools/shared/cliRelease";
import { installedCliSmoke } from "./cli-installed-upgrade-smoke.ts";
import { waitForCliBootstrap } from "./cli-smoke-readiness.ts";
const exec = promisify(execFile);
const [archive, manifestFile] = process.argv.slice(2);
if (!archive || !manifestFile) throw new Error("Usage: cli-archive-smoke.ts ARCHIVE MANIFEST");
const release = parseRelease(JSON.parse(await fs.readFile(manifestFile, "utf8")));
const artifact = release.artifacts.find((item) => item.target === cliTarget());
if (
  !artifact ||
  artifact.sha256 !== (await sha256File(archive)) ||
  artifact.size !== (await fs.stat(archive)).size
)
  throw new Error("Smoke archive integrity/architecture mismatch.");
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "f5-cli-smoke-"));
let child: ReturnType<typeof spawn> | undefined;
try {
  await exec(tarExecutable(), ["-xzf", path.resolve(archive), "-C", directory]);
  const runtime = path.join(directory, `f5-${release.version}-${artifact.target}`);
  const executable = path.join(runtime, process.platform === "win32" ? "f5.exe" : "f5");
  const emptyPath = path.join(directory, "empty-path");
  await fs.mkdir(emptyPath);
  const home = path.join(directory, "home");
  await fs.mkdir(home);
  // Windows names it `Path`; drop every casing so the child cannot inherit the real one.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"),
  );
  const env = {
    ...inherited,
    PATH: emptyPath,
    SHELL: path.join(emptyPath, "no-login-shell"),
    HOME: home,
    USERPROFILE: home,
    F5_HOME: path.join(home, ".f5"),
    F5_STATE_DIR: path.join(directory, "state"),
    ELECTRON_RUN_AS_NODE: undefined,
  };
  const preflight = await exec(executable, ["runtime-preflight"], {
    env,
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  if (!preflight.stdout.includes('"launcherProtocol":1'))
    throw new Error("Native PTY/search preflight failed.");
  const port = await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("No smoke port."));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
  const log = await fs.open(path.join(directory, "server.log"), "w");
  child = spawn(
    executable,
    [
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--state-dir",
      env.F5_STATE_DIR,
      "--no-browser",
    ],
    { env, cwd: directory, stdio: ["ignore", log.fd, log.fd] },
  );
  child.once("error", (error) => {
    console.error(error.message);
  });
  await log.close();
  const owned = child;
  const readToken = () =>
    fs
      .readFile(path.join(env.F5_STATE_DIR, "web-auth-token"), "utf8")
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
  await waitForCliBootstrap(
    `http://127.0.0.1:${port}`,
    () => owned.exitCode !== null || owned.signalCode !== null,
    () => fs.readFile(path.join(directory, "server.log"), "utf8"),
    undefined,
    readToken,
  );
  const web = await fetch(`http://127.0.0.1:${port}/`);
  if (!web.ok || !(await web.text()).includes("<html"))
    throw new Error("Standalone web assets are unavailable.");
  // Exercises the owned child with no Node/Bun or provider CLIs on PATH.
  const backup = await fetch(`http://127.0.0.1:${port}/api/storage/backup`, {
    headers: { Authorization: "Bearer " + (await readToken()) },
    signal: AbortSignal.timeout(30_000),
  });
  if (!backup.ok || backup.headers.get("content-type") !== "application/x-f5-backup")
    throw new Error(`Standalone maintenance export failed: ${await backup.text()}`);
  const backupBytes = Buffer.from(await backup.arrayBuffer());
  if (
    backupBytes.length === 0 ||
    backupBytes.length !== Number(backup.headers.get("content-length"))
  )
    throw new Error("Standalone backup download is incomplete.");
  await fs.writeFile(path.join(directory, "standalone.f5backup"), backupBytes);
  if (process.env.GITHUB_ACTIONS === "true")
    await installedCliSmoke(executable, archive, release, path.join(directory, "installed"));
  console.log(
    `Standalone clean-PATH smoke passed for ${artifact.target}: server, migrations, web assets, native PTY, native search and backup maintenance. Artifacts: ${directory}`,
  );
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child!.kill("SIGKILL"), 5000);
      child!.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child!.kill("SIGTERM");
    });
  }
}
