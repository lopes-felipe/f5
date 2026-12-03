import { F5_PROTOCOL_MIN_CLIENT, F5_PROTOCOL_VERSION } from "@t3tools/contracts";
import { assertPrivateDirectory, assertSshSocketPath } from "@t3tools/shared/ssh/socketPaths";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { request } from "node:http";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import * as path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { acquireInstanceLock, ProfileBusyError } from "../profiles/InstanceLock";
import { readOrCreateEnvironmentId, readServerAuthTokenFile } from "../serverRuntimeFiles";
import { atomicJson, readJson, syncDirectory } from "./files";
import { readInstalled, runtimePaths } from "./installation";
import { readLauncherLease } from "./launcher";
import { linuxProcessRunning, processBirth } from "./processIdentity";

type Owner = { readonly pid: number; readonly birth: string };
const ABSENT = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function parseOwner(value: unknown): Owner {
  if (
    !value ||
    typeof value !== "object" ||
    !("pid" in value) ||
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 1 ||
    !("birth" in value) ||
    typeof value.birth !== "string" ||
    !value.birth
  )
    throw new Error("Invalid managed remote process record.");
  return { pid: value.pid, birth: value.birth };
}

const ownsProcess = ({ pid, birth }: Owner) => linuxProcessRunning(pid, birth);

async function terminateFailedLaunch(child: ChildProcess, cli: string): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  const lease = await readLauncherLease(cli).catch(() => undefined);
  const backend =
    lease?.pid === pid && lease.child && lease.childBirth
      ? { pid: lease.child, birth: lease.childBirth }
      : undefined;
  const running = async () =>
    (child.exitCode === null && child.signalCode === null) ||
    (backend !== undefined && (await ownsProcess(backend)));
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  if (await running()) signalGroup("SIGTERM");
  for (let attempt = 0; attempt < 30 && (await running()); attempt++) await delay(100);
  if (await running()) signalGroup("SIGKILL");
  for (let attempt = 0; attempt < 30 && (await running()); attempt++) await delay(100);
  if (await running()) throw new Error("The failed remote launcher did not exit.");
}

function socketHasListener(socket: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const connection = createConnection(socket);
    connection.setTimeout(1000, () =>
      connection.destroy(new Error("Remote socket probe timed out.")),
    );
    connection.once("connect", () => {
      connection.destroy();
      resolve(true);
    });
    connection.once("error", (error: NodeJS.ErrnoException) => {
      if (ABSENT(error) || error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
  });
}

async function readOwner(file: string): Promise<Owner | undefined> {
  try {
    return parseOwner(await readJson(file));
  } catch (error) {
    if (ABSENT(error)) return undefined;
    throw error;
  }
}

function answers(socket: string, token: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request(
      {
        socketPath: socket,
        path: "/auth/status",
        headers: { host: "localhost", authorization: "Bearer " + token },
        signal: AbortSignal.timeout(1000),
      },
      (response) => {
        // 200 alone also describes an unauthenticated server with auth disabled.
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 1024) req.destroy();
        });
        response.once("error", () => resolve(false));
        response.once("end", () => {
          try {
            const value = JSON.parse(body);
            resolve(
              response.statusCode === 200 &&
                value.authenticated === true &&
                value.required === true,
            );
          } catch {
            resolve(false);
          }
        });
      },
    );
    req.once("error", () => resolve(false));
    req.once("close", () => resolve(false));
    req.end();
  });
}

async function activeTurns(state: string): Promise<number> {
  const file = path.join(state, "state.sqlite");
  const db = process.versions.bun
    ? new (await import("bun:sqlite")).Database(file, { readonly: true })
    : new (await import("node:sqlite")).DatabaseSync(file, { readOnly: true });
  try {
    const sql =
      "SELECT count(*) AS total FROM projection_thread_sessions WHERE active_turn_id IS NOT NULL";
    return Number((db.prepare(sql).get() as { total: number }).total);
  } finally {
    db.close();
  }
}

/** The parent and controlling terminal of one `/proc/PID/stat` line. */
export function parseProcStat(
  text: string,
): { readonly pid: number; readonly ppid: number; readonly tty: number } | undefined {
  // The command name may hold spaces and parentheses, so fields start after the last ")".
  const close = text.lastIndexOf(")");
  const pid = Number.parseInt(text, 10);
  if (close < 0 || !Number.isSafeInteger(pid)) return undefined;
  const fields = text.slice(close + 2).split(" ");
  const ppid = Number(fields[1]);
  const tty = Number(fields[4]);
  return Number.isSafeInteger(ppid) && Number.isSafeInteger(tty) ? { pid, ppid, tty } : undefined;
}

/**
 * Whether a descendant of `root` has a controlling terminal. Terminal sessions run shells on a
 * pty; the server and provider CLIs run detached or on pipes.
 */
export function hasTerminalDescendant(
  processes: ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly tty: number }>,
  root: number,
): boolean {
  const children = new Map<number, number[]>();
  for (const entry of processes)
    children.set(entry.ppid, [...(children.get(entry.ppid) ?? []), entry.pid]);
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const pending = [...(children.get(root) ?? [])];
  const seen = new Set<number>();
  while (pending.length) {
    const pid = pending.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    if ((byPid.get(pid)?.tty ?? 0) !== 0) return true;
    pending.push(...(children.get(pid) ?? []));
  }
  return false;
}

async function readProcesses() {
  const entries = await fs.readdir("/proc");
  const processes = await Promise.all(
    entries
      .filter((name) => /^\d+$/u.test(name))
      .map((name) =>
        fs
          .readFile(`/proc/${name}/stat`, "utf8")
          .then(parseProcStat)
          .catch(() => undefined),
      ),
  );
  return processes.filter((entry) => entry !== undefined);
}

export function waitForRemoteHoldEnd(input: Readable, silenceMs: number): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const done = () => {
      clearTimeout(timer);
      input.off("data", ping).off("end", done).off("close", done).off("error", done);
      process.off("SIGHUP", done).off("SIGTERM", done).off("SIGINT", done);
      input.pause();
      resolve();
    };
    const ping = () => {
      clearTimeout(timer);
      timer = setTimeout(done, silenceMs);
    };
    input.on("data", ping).once("end", done).once("close", done).once("error", done);
    process.once("SIGHUP", done).once("SIGTERM", done).once("SIGINT", done);
    ping();
    if (input.readableEnded) done();
  });
}

export async function runRemoteHostCommand(
  args: readonly string[],
  environment: { readonly home?: string } = {},
): Promise<void> {
  const [action, output] = args;
  if (
    !(
      (action === "ensure" && output === "--json" && args.length === 2) ||
      ((action === "stop" || action === "uninstall" || action === "idle") && args.length === 1) ||
      (action === "hold" && (args.length === 1 || (args.length === 2 && output === "--persistent")))
    )
  )
    throw new Error(
      "Usage: f5 remote-host ensure --json | stop | hold [--persistent] | idle | uninstall",
    );
  const report = process.report?.getReport() as
    | { header: { glibcVersionRuntime?: string } }
    | undefined;
  if (
    process.platform !== "linux" ||
    !["arm64", "x64"].includes(process.arch) ||
    !report?.header.glibcVersionRuntime
  )
    throw new Error("Remote host commands require Linux ARM64 or x64 with glibc.");

  const base = path.join(environment.home ?? homedir(), ".f5");
  const root = path.join(base, "remote");
  const cli = path.join(root, "cli");
  const state = path.join(root, "state");
  const run = path.join(root, "run");
  const socket = path.join(run, "server.sock");
  const tokenPath = path.join(root, "token");
  const record = path.join(run, "server.json");
  const holds = path.join(run, "holds");
  const lockPath = path.join(base, "remote.ensure.lock");
  const lastAcquire = path.join(run, "last-acquire.json");
  assertSshSocketPath(socket, "remote");
  process.umask(0o077);
  try {
    await assertPrivateDirectory(root);
  } catch (error) {
    if (ABSENT(error) && (action === "stop" || action === "uninstall" || action === "idle")) return;
    throw error;
  }
  const parent = await fs.lstat(base);
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o022) !== 0)
    throw new Error(
      "The F5 home must be owned by the current user and protected from writes by others.",
    );
  for (const dir of [run, state, holds]) {
    try {
      await fs.mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await assertPrivateDirectory(dir);
  }

  const locked = async <A>(operation: () => Promise<A>): Promise<A> => {
    const deadline = Date.now() + 30_000;
    while (true) {
      try {
        const lease = await acquireInstanceLock(lockPath, { createParent: false });
        try {
          return await operation();
        } finally {
          lease.release();
        }
      } catch (error) {
        if (!(error instanceof ProfileBusyError) || Date.now() >= deadline) throw error;
        await delay(100);
      }
    }
  };
  const noOtherLauncher = async () => {
    const lease = await readLauncherLease(cli);
    if (!lease) return;
    for (const owner of [
      { pid: lease.pid, birth: lease.birth },
      { pid: lease.child, birth: lease.childBirth },
    ]) {
      if (
        owner.pid !== null &&
        (!owner.birth || (await ownsProcess({ pid: owner.pid, birth: owner.birth })))
      )
        throw new Error("An unmanaged remote launcher or server is still running.");
    }
  };
  const requireManagedLease = async (owner: Owner) => {
    const lease = await readLauncherLease(cli);
    if (lease?.pid !== owner.pid || lease.birth !== owner.birth)
      throw new Error("The running process does not own the managed remote launcher lease.");
  };
  const stop = async () => {
    const owner = await readOwner(record);
    if (owner && (await ownsProcess(owner))) {
      await requireManagedLease(owner);
      try {
        process.kill(owner.pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      const deadline = Date.now() + 15_000;
      while (await ownsProcess(owner)) {
        if (Date.now() >= deadline) throw new Error("The managed remote launcher did not stop.");
        await delay(100);
      }
    }
    await noOtherLauncher();
    await fs.rm(record, { force: true });
  };

  if (action === "stop") return locked(stop);
  if (action === "idle") {
    // Run right before an automatic update restarts the server: it must not cut off a turn, a
    // terminal or another device. An unreadable database or process table counts as in use.
    return locked(async () => {
      const owner = await readOwner(record);
      if (!owner || !(await ownsProcess(owner))) return;
      const inUse = (what: string) => new Error(`The remote host is in use (${what}).`);
      for (const file of await fs.readdir(holds).catch(() => [] as string[])) {
        if (!file.endsWith(".json")) continue;
        const marker = await readOwner(path.join(holds, file)).catch(() => undefined);
        if (marker && (await ownsProcess(marker))) throw inUse("another device is attached");
      }
      const acquiring = await fs.stat(lastAcquire).catch(() => undefined);
      if (acquiring && Date.now() - acquiring.mtimeMs < 30_000)
        throw inUse("another device is connecting");
      if ((await activeTurns(state).catch(() => -1)) !== 0) throw inUse("turns are running");
      const processes = await readProcesses().catch(() => undefined);
      if (!processes || hasTerminalDescendant(processes, owner.pid))
        throw inUse("a terminal is open");
    });
  }
  if (action === "uninstall") {
    return locked(async () => {
      const owner = await readOwner(record);
      if (owner && (await ownsProcess(owner)))
        throw new Error("Stop the managed remote server before uninstalling.");
      await noOtherLauncher();
      const stat = await fs.lstat(socket).catch((error: unknown) => {
        if (ABSENT(error)) return undefined;
        throw error;
      });
      if (stat?.isSocket() && (await socketHasListener(socket)))
        throw new Error("The remote socket still has a listener. Stop it before uninstalling.");
      await fs.rm(root, { force: true, recursive: true });
    });
  }
  if (action === "hold") {
    const hold = path.join(holds, randomUUID() + ".json");
    await locked(async () => {
      const owner = await readOwner(record);
      if (!owner || !(await ownsProcess(owner)))
        throw new Error("No managed remote server is running.");
      await atomicJson(hold, { pid: process.pid, birth: await processBirth(process.pid) });
    });
    const absorbSignal = () => {};
    for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) process.on(signal, absorbSignal);
    try {
      await waitForRemoteHoldEnd(process.stdin, 60_000);
    } finally {
      try {
        if (output !== "--persistent") await delay(15_000);
        await locked(async () => {
          await fs.rm(hold, { force: true });
          if (output === "--persistent") return;
          for (const file of await fs.readdir(holds).catch((error: unknown) => {
            if (ABSENT(error)) return [];
            throw error;
          })) {
            if (!file.endsWith(".json")) continue;
            const marker = path.join(holds, file);
            const owner = await readOwner(marker).catch(() => undefined);
            if (owner && (await ownsProcess(owner))) return;
            await fs.rm(marker, { force: true });
          }
          const acquiring = await fs.stat(lastAcquire).catch(() => undefined);
          if (acquiring && Date.now() - acquiring.mtimeMs < 30_000) return;
          // An unreadable database cannot establish that stopping is safe.
          if ((await activeTurns(state).catch(() => -1)) === 0) await stop();
        });
      } finally {
        for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const)
          process.off(signal, absorbSignal);
      }
    }
    return;
  }

  const descriptor = await locked(async () => {
    const installed = await readInstalled(cli);
    if (
      !(await fs.lstat(tokenPath).catch((error: unknown) => {
        if (ABSENT(error)) return undefined;
        throw error;
      }))
    ) {
      const staging = tokenPath + "." + randomUUID();
      try {
        const handle = await fs.open(staging, "wx", 0o600);
        try {
          await handle.writeFile(randomBytes(32).toString("hex") + "\n");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.link(staging, tokenPath);
        await syncDirectory(root);
      } finally {
        await fs.rm(staging, { force: true });
      }
    }
    const token = await readServerAuthTokenFile(tokenPath);
    const owner = await readOwner(record);
    if (owner && (await ownsProcess(owner))) {
      await requireManagedLease(owner);
      const deadline = Date.now() + 20_000;
      while (!(await answers(socket, token))) {
        if (Date.now() >= deadline || !(await ownsProcess(owner)))
          throw new Error("The managed remote server is running but did not answer.");
        await delay(200);
      }
    } else {
      await noOtherLauncher();
      const existing = await fs.lstat(socket).catch((error: unknown) => {
        if (ABSENT(error)) return undefined;
        throw error;
      });
      if (existing) {
        if (!existing.isSocket() || (await socketHasListener(socket)))
          throw new Error("The remote socket is already in use.");
        await fs.unlink(socket);
      }
      const log = await fs.open(path.join(run, "server.log"), "a", 0o600);
      let child: ChildProcess | undefined;
      try {
        const launcher = (child = spawn(
          runtimePaths(cli, installed.version).executable,
          [
            "serve",
            "--install-dir",
            cli,
            "--state-dir",
            state,
            "--host",
            "127.0.0.1",
            "--quiet-network",
            "--auth-token-file",
            tokenPath,
            "--local-socket",
            socket,
          ],
          {
            detached: true,
            cwd: root,
            stdio: ["ignore", log.fd, log.fd],
            env: Object.fromEntries(
              Object.entries(process.env).filter(
                ([key]) => !/^(?:F5_|T3CODE_|VITE_DEV_SERVER_URL$)/u.test(key),
              ),
            ),
          },
        ));
        await new Promise<void>((resolve, reject) => {
          launcher.once("spawn", resolve);
          launcher.once("error", reject);
        });
        if (!launcher.pid) throw new Error("The remote launcher did not start.");
        const identity = { pid: launcher.pid, birth: await processBirth(launcher.pid) };
        await atomicJson(record, identity);
        const deadline = Date.now() + 20_000;
        while (!(await answers(socket, token))) {
          if (Date.now() >= deadline || !(await ownsProcess(identity)))
            throw new Error("The remote server failed its readiness check.");
          await delay(200);
        }
        launcher.unref();
      } catch (error) {
        if (child) {
          try {
            await terminateFailedLaunch(child, cli);
            await fs.rm(record, { force: true });
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], "Remote startup and rollback failed.");
          }
        }
        throw error;
      } finally {
        await log.close();
      }
    }
    await atomicJson(lastAcquire, {});
    return {
      environmentId: await readOrCreateEnvironmentId(state),
      version: installed.version,
      protocolVersion: F5_PROTOCOL_VERSION,
      minClientProtocolVersion: F5_PROTOCOL_MIN_CLIENT,
      platform: installed.target,
      socket,
      token,
      activeTurns: await activeTurns(state),
    };
  });
  console.log(JSON.stringify(descriptor));
}
