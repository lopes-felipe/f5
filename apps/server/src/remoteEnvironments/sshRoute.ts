import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { EnvironmentId, F5_PROTOCOL_MIN_SERVER, F5_PROTOCOL_VERSION } from "@t3tools/contracts";
import type { RemoteEnvironmentRecord, RemoteEnvironmentView } from "@t3tools/contracts";
import { compareCliReleaseVersions, versionToken } from "@t3tools/shared/cliRelease";
import {
  assertOpenSshVersion,
  resolveSshHostPolicy,
  sshChildEnvironment,
  sshControlArgs,
  sshForwardArgs,
  sshHostKeyRefusal,
  sshMasterArgs,
  sshMuxArgs,
  sshResolveArgs,
} from "@t3tools/shared/ssh/command";
import { assertSshSocketPath, prepareSshSocketDirectory } from "@t3tools/shared/ssh/socketPaths";
import {
  remoteBootstrapCommand,
  remoteBootstrapInstallCommand,
  REMOTE_BOOTSTRAP_SCRIPT,
} from "../distribution/remoteBootstrap";
import { uploadRemoteArchive } from "../distribution/remoteUpload";
import { runProcess, type ProcessRunResult } from "../processRunner";
import { cacheRuntime, leaseRuntimeArchive, resolveRuntimePin } from "./runtimePins";

export type RemoteState = Pick<
  RemoteEnvironmentView,
  | "status"
  | "reason"
  | "outcomeClass"
  | "installed"
  | "version"
  | "platform"
  | "activeTurns"
  | "bytesReceived"
  | "bytesTotal"
>;
export class RemoteRouteError extends Error {
  constructor(readonly state: RemoteState) {
    super(state.reason ?? "Remote environment unavailable.");
  }
}
/** Stop and uninstall found no runtime on the host; the RPC reports it instead of succeeding. */
export class RemoteNothingInstalledError extends Error {
  readonly outcomeClass = "not-installed" as const;
  constructor() {
    super("No F5 runtime is installed on this host.");
  }
}
/** A transport failure that is not a refusal: unreachable, stopped or dropped hosts. */
export class RemoteTransportError extends Error {
  readonly outcomeClass: RemoteOutcomeClass;
  constructor(message: string, outcomeClass: RemoteOutcomeClass = "transport") {
    super(message);
    this.outcomeClass = outcomeClass;
  }
}
export type RemoteOutcomeClass = NonNullable<RemoteEnvironmentView["outcomeClass"]>;
const refused = (reason: string, outcomeClass: RemoteOutcomeClass) =>
  new RemoteRouteError({ status: "refused", reason, outcomeClass });
const runtimeCommand = (args: readonly string[]) => [
  "sh",
  "-c",
  'exec "$HOME/.f5/remote/cli/bin/f5" remote-host "$@"',
  "f5-remote",
  ...args,
];

function descriptor(raw: string) {
  let item: unknown;
  try {
    item = JSON.parse(raw);
  } catch {
    throw refused("The installed F5 runtime did not return a server descriptor.", "runtime");
  }
  if (
    !item ||
    typeof item !== "object" ||
    !("environmentId" in item) ||
    typeof item.environmentId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(item.environmentId) ||
    !("version" in item) ||
    !("protocolVersion" in item) ||
    typeof item.protocolVersion !== "number" ||
    !Number.isSafeInteger(item.protocolVersion) ||
    !("socket" in item) ||
    typeof item.socket !== "string" ||
    !("token" in item) ||
    typeof item.token !== "string" ||
    !/^[a-f0-9]{64}$/u.test(item.token) ||
    !("platform" in item) ||
    (item.platform !== "linux-arm64" && item.platform !== "linux-x64") ||
    !("activeTurns" in item) ||
    typeof item.activeTurns !== "number" ||
    !Number.isSafeInteger(item.activeTurns) ||
    item.activeTurns < 0
  )
    throw refused("The host returned an invalid F5 server descriptor.", "runtime");
  assertSshSocketPath(item.socket, "remote");
  // Runtimes from before the compatibility window report no floor and only talk to an exactly
  // matching client; remoteVersionPolicy treats an absent floor that way.
  const minClient =
    "minClientProtocolVersion" in item &&
    typeof item.minClientProtocolVersion === "number" &&
    Number.isSafeInteger(item.minClientProtocolVersion) &&
    item.minClientProtocolVersion >= 0 &&
    item.minClientProtocolVersion <= item.protocolVersion
      ? item.minClientProtocolVersion
      : undefined;
  return {
    environmentId: EnvironmentId.makeUnsafe(item.environmentId),
    version: versionToken(item.version),
    protocolVersion: item.protocolVersion,
    ...(minClient === undefined ? {} : { minClientProtocolVersion: minClient }),
    socket: item.socket,
    token: item.token,
    platform: item.platform,
    activeTurns: item.activeTurns,
  };
}

/**
 * The version policy inside the compatibility window. A remote below this client's minimum
 * server protocol needs a runtime update; a remote whose minimum client protocol is above this
 * client needs F5 on this computer updated. Everything between connects. A remote without a
 * floor predates the window and connects only on an exact match.
 */
export function remoteVersionPolicy(
  remote: { readonly protocolVersion: number; readonly minClientProtocolVersion?: number },
  local: { readonly protocolVersion: number; readonly minServerProtocolVersion: number } = {
    protocolVersion: F5_PROTOCOL_VERSION,
    minServerProtocolVersion: F5_PROTOCOL_MIN_SERVER,
  },
): "compatible" | "update-required" | "client-outdated" {
  if (remote.minClientProtocolVersion === undefined) {
    if (remote.protocolVersion < local.protocolVersion) return "update-required";
    if (remote.protocolVersion > local.protocolVersion) return "client-outdated";
    return "compatible";
  }
  if (remote.protocolVersion < local.minServerProtocolVersion) return "update-required";
  if (local.protocolVersion < remote.minClientProtocolVersion) return "client-outdated";
  return "compatible";
}

/**
 * Polls `ensure` until the runtime reports the target version. The old runtime may still answer
 * inside the protocol window, so running out of time is an update failure, not a connection.
 */
export async function awaitRuntimeSwitch<
  T extends {
    readonly version: string;
    readonly platform: string;
    readonly activeTurns: number;
  },
>(
  initial: T,
  target: string,
  poll: () => Promise<T | undefined>,
  timeoutMs = 90_000,
  now: () => number = Date.now,
): Promise<T> {
  let server = initial;
  const deadline = now() + timeoutMs;
  while (server.version !== target && now() < deadline) server = (await poll()) ?? server;
  if (server.version === target) return server;
  throw new RemoteRouteError({
    outcomeClass: "runtime",
    installed: true,
    status: "error",
    reason: `The remote runtime did not switch to ${target}. It still runs ${server.version}.`,
    version: server.version,
    platform: server.platform,
    activeTurns: server.activeTurns,
  });
}

function probe(socket: string, token: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const error = () =>
      reject(new RemoteTransportError("The private SSH forward could not reach F5.", "forward"));
    const req = request(
      {
        socketPath: socket,
        path: "/auth/status",
        headers: { host: "localhost", authorization: "Bearer " + token },
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8").on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 1024) req.destroy();
        });
        response.once("error", error);
        response.once("end", () => {
          try {
            const value = JSON.parse(body);
            if (
              response.statusCode === 200 &&
              value.authenticated === true &&
              value.required === true
            )
              resolve();
            else reject(refused("F5 did not authenticate the private SSH forward.", "forward"));
          } catch {
            error();
          }
        });
      },
    );
    req.once("error", error).once("close", error).end();
  });
}

export interface RemoteConnection {
  readonly descriptor: ReturnType<typeof descriptor>;
  readonly socket: string;
  readonly lost: Promise<void>;
  /**
   * Proves the SSH transport still carries traffic. A master can outlive a dead TCP path
   * after sleep, so this runs a short mux command; on failure it ends the master so `lost`
   * settles immediately instead of after the ServerAlive window.
   */
  check(): Promise<boolean>;
  stopServer(): Promise<void>;
  installLatest(): Promise<string>;
  uninstall(): Promise<void>;
  close(): Promise<void>;
}

export async function connectSshRoute(input: {
  record: RemoteEnvironmentRecord;
  installationRoot: string;
  cacheRoot: string;
  cacheLeaseDirectory?: string;
  profileId: string;
  signal: AbortSignal;
  onState: (state: RemoteState) => void;
  action?: "stop" | "uninstall" | "update";
  runtime?: { resolve: typeof resolveRuntimePin; cache: typeof cacheRuntime };
}): Promise<RemoteConnection | undefined> {
  const route = input.record.routes.find((entry) => entry.kind === "ssh");
  if (!route?.host) throw refused("This remote has no supported SSH route.", "transport");
  const host = route.host;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([input.signal, lifetime.signal]);
  const env = sshChildEnvironment(process.env);
  const run = (
    args: readonly string[],
    stdin?: string | Uint8Array,
    timeoutMs: number | null = 10_000,
    requestSignal = signal,
  ) =>
    runProcess("ssh", args, {
      env,
      stdin,
      timeoutMs,
      signal: requestSignal,
      maxBufferBytes: 65_536,
      outputMode: "truncate",
      allowNonZeroExit: true,
    });
  const detail = (result: ProcessRunResult): Error => {
    if (/host key verification failed|identification has changed/i.test(result.stderr))
      return refused(sshHostKeyRefusal(host), "host-key");
    if (/permission denied|authentication failed|http (401|403)|not logged in/i.test(result.stderr))
      return refused(
        "F5 runs SSH where sign-in prompts cannot appear. Refresh the login in a terminal, then retry.",
        "auth",
      );
    return new RemoteTransportError("The SSH connection failed or the host is unavailable.");
  };
  let policy: ReturnType<typeof resolveSshHostPolicy>;
  try {
    const detected = await run(["-V"]);
    assertOpenSshVersion(detected.stderr || detected.stdout);
  } catch (error) {
    throw refused(error instanceof Error ? error.message : "SSH is unavailable.", "openssh");
  }
  const setup = await run(sshResolveArgs(host));
  if (setup.code !== 0)
    // `ssh -G` reads only the local configuration, so this is a config or alias problem.
    throw refused(
      `SSH could not read the configuration for ${host}. Run \`ssh -G ${host}\` in a terminal to see why.`,
      "transport",
    );
  try {
    policy = resolveSshHostPolicy(setup.stdout, route.allowUnverifiedHostKey);
  } catch (error) {
    throw refused(error instanceof Error ? error.message : "SSH setup failed.", "host-key");
  }
  const { directory, control, forward } = await prepareSshSocketDirectory(
    input.installationRoot,
    input.profileId,
    input.record.id,
  );
  const ctl = (operation: "check" | "exit") => sshControlArgs(host, control, operation);
  const check = () =>
    run(ctl("check"), undefined, 1500).then(
      (result) => result.code === 0,
      () => false,
    );
  let master: Promise<ProcessRunResult> | undefined;
  let completed: ProcessRunResult | Error | undefined;
  const startMaster = async () => {
    if (master && !completed && (await check())) return;
    if (await check()) await run(ctl("exit"));
    await fs.rm(control, { force: true });
    completed = undefined;
    const previous = run(sshMasterArgs(host, control, policy.hostKeyChecking), undefined, null);
    master = previous;
    void previous.then(
      (result) => {
        if (master === previous) completed = result;
      },
      (error: Error) => {
        if (master === previous) completed = error;
      },
    );
    const deadline = Date.now() + 15_000;
    while (!completed && Date.now() < deadline) {
      signal.throwIfAborted();
      if (await check()) return;
      await delay(150, undefined, { signal });
    }
    const outcome = completed as ProcessRunResult | Error | undefined;
    if (outcome && !(outcome instanceof Error)) throw detail(outcome);
    throw new RemoteTransportError("The SSH control connection did not become ready.");
  };
  const command = (args: readonly string[], stdin?: Buffer | string, timeout?: number) =>
    run(sshMuxArgs(host, control, args), stdin, timeout);
  const requireResult = (result: ProcessRunResult, message: string) => {
    if (result.code !== 0 || result.stdoutTruncated) {
      if (result.code === 255) throw detail(result);
      if (result.timedOut)
        throw new RemoteTransportError("The remote host stopped responding over SSH.");
      // The bootstrap refuses unsupported hosts before printing a status.
      if (/requires Linux with glibc|requires ARM64 or x64/u.test(result.stderr))
        throw refused("The remote runtime requires Linux ARM64 or x64 with glibc.", "platform");
      throw refused(message, "runtime");
    }
    return result.stdout.trim();
  };
  let hold: ReturnType<typeof spawn> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  // Once set, a late wake probe must not touch the control path: a reconnect reuses it.
  let closing = false;
  const close = async () => {
    closing = true;
    clearInterval(heartbeat);
    hold?.stdin?.end();
    await run(ctl("exit"), undefined, 2000, new AbortController().signal).catch(() => undefined);
    lifetime.abort();
    await master?.catch(() => undefined);
    await fs.rm(forward, { force: true });
    await fs.rm(control, { force: true });
    await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
    });
  };
  try {
    await startMaster();
    const boot = (args: readonly string[], data?: Buffer, timeout?: number) =>
      command(remoteBootstrapCommand(args), data, timeout);
    let status = await boot(["status"]);
    if (status.code === 126 || status.code === 127) {
      requireResult(
        await command(remoteBootstrapInstallCommand, REMOTE_BOOTSTRAP_SCRIPT),
        "Could not install the remote bootstrap.",
      );
      status = await boot(["status"]);
    }
    const report = requireResult(status, "The host did not report a supported Linux runtime.");
    let installed: { platform: unknown; version: unknown; environmentId: unknown };
    try {
      installed = JSON.parse(report);
    } catch {
      throw refused("The SSH bootstrap did not return a runtime status.", "runtime");
    }
    if (installed.platform !== "linux-arm64" && installed.platform !== "linux-x64")
      throw refused("The remote runtime requires Linux ARM64 or x64 with glibc.", "platform");
    input.onState({ status: "connecting", installed: installed.version !== null });
    const target = installed.platform;
    const verifyIdentity = (environmentId: unknown) => {
      if (input.record.pinnedEnvironmentId && input.record.pinnedEnvironmentId !== environmentId)
        throw refused(
          "This host now answers as a different F5 environment. Forget the identity to reconnect.",
          "identity",
        );
    };
    verifyIdentity(installed.environmentId);
    const installLatest = async (): Promise<string> => {
      const pin = await (input.runtime?.resolve ?? resolveRuntimePin)(target);
      if (
        installed.version !== null &&
        compareCliReleaseVersions(pin.version, versionToken(installed.version)) <= 0
      )
        throw new Error("The available runtime cannot upgrade this host.");
      input.onState({
        status: "installing",
        platform: target,
        version: pin.version,
        bytesTotal: pin.size,
      });
      const source = input.record.installSource ?? (policy.hasProxyCommand ? "upload" : "auto");
      if (source === "auto") {
        const fetched = await boot(
          ["fetch", pin.version, pin.sha256, pin.url, String(pin.size)],
          undefined,
          600_000,
        );
        if (fetched.code !== 3) {
          requireResult(
            fetched,
            "The remote runtime download failed verification or installation.",
          );
          return pin.version;
        }
      }
      const cached = await (input.runtime?.cache ?? cacheRuntime)(input.cacheRoot, pin, signal);
      const file =
        input.cacheLeaseDirectory && !input.runtime
          ? await leaseRuntimeArchive(cached, input.cacheLeaseDirectory)
          : cached;
      try {
        await uploadRemoteArchive(
          { ...pin, file },
          {
            chunk: async (args, bytes) => {
              try {
                await startMaster();
                const result = await boot(args, bytes, 120_000);
                if (result.code === 255 || result.timedOut) return "transport-lost";
                requireResult(result, "The remote rejected a runtime archive chunk.");
                return "accepted";
              } catch (error) {
                if (error instanceof RemoteRouteError) throw error;
                if (!signal.aborted && !(await check())) return "transport-lost";
                throw error;
              }
            },
            finish: async (args) => {
              requireResult(
                await boot(args, undefined, 600_000),
                "Remote runtime installation failed.",
              );
            },
          },
          {
            signal,
            progress: (bytesReceived, bytesTotal) =>
              input.onState({
                status: "installing",
                platform: target,
                version: pin.version,
                bytesReceived,
                bytesTotal,
              }),
          },
        );
      } finally {
        if (file !== cached) await fs.rm(file, { force: true });
      }
      return pin.version;
    };
    const stopServer = async () => {
      if (installed.version === null) throw new RemoteNothingInstalledError();
      requireResult(
        await command(runtimeCommand(["stop"]), undefined, 20_000),
        "The managed remote server could not stop.",
      );
    };
    const uninstall = async () => {
      // Without a runtime the bootstrap still removes any staged residue under ~/.f5/remote.
      if (installed.version !== null) await stopServer();
      requireResult(
        await boot(["uninstall"], undefined, 60_000),
        "The remote runtime could not uninstall.",
      );
    };
    if (input.action === "stop" || input.action === "uninstall") {
      if (input.action === "stop") await stopServer();
      else await uninstall();
      await close();
      return;
    }
    if (installed.version === null) await installLatest();
    let server = descriptor(
      requireResult(
        await command(runtimeCommand(["ensure", "--json"]), undefined, 45_000),
        "The managed remote server could not start.",
      ),
    );
    verifyIdentity(server.environmentId);
    installed.version = server.version;
    if (input.action === "update") {
      // installLatest refuses unless the pinned runtime is newer, so F5 never downgrades.
      const target = await installLatest();
      server = await awaitRuntimeSwitch(server, target, async () => {
        await delay(500, undefined, { signal });
        const result = await command(runtimeCommand(["ensure", "--json"]), undefined, 10_000);
        return result.code === 0 ? descriptor(result.stdout.trim()) : undefined;
      });
      verifyIdentity(server.environmentId);
    }
    const policyResult = remoteVersionPolicy(server);
    if (policyResult !== "compatible")
      throw new RemoteRouteError({
        outcomeClass: "version",
        installed: true,
        status: policyResult,
        reason:
          policyResult === "update-required"
            ? "Update the remote runtime to connect."
            : "Update F5 on this computer to connect.",
        version: server.version,
        platform: server.platform,
        activeTurns: server.activeTurns,
      });
    await fs.rm(forward, { force: true });
    const forwarded = await run(sshForwardArgs(host, control, forward, server.socket));
    if (forwarded.code !== 0)
      throw new RemoteTransportError("The SSH Unix-socket forward could not be opened.", "forward");
    await probe(forward, server.token, signal);
    {
      const holdArgs = input.record.keepRunning === false ? ["hold"] : ["hold", "--persistent"];
      hold = spawn("ssh", sshMuxArgs(host, control, runtimeCommand(holdArgs)), {
        env,
        stdio: ["pipe", "ignore", "ignore"],
      });
      hold.on("error", () => lifetime.abort());
      hold.stdin?.on("error", () => lifetime.abort());
      hold.once("exit", () => lifetime.abort());
      hold.stdin?.write("ping\n");
      heartbeat = setInterval(() => hold?.stdin?.write("ping\n"), 15_000);
      heartbeat.unref();
    }
    return {
      descriptor: server,
      socket: forward,
      lost: master!.then(
        () => undefined,
        () => undefined,
      ),
      stopServer,
      check: async () => {
        const probeOnce = (timeout: number) =>
          command(["true"], undefined, timeout).then(
            (result) => result.code === 0 && !result.timedOut,
            () => false,
          );
        // Right after wake the network may not be back yet, and a slow login shell can exceed
        // one probe. Retry once after a grace period before ending a master that may be fine.
        let alive = await probeOnce(5000);
        if (!alive && !closing && !lifetime.signal.aborted) {
          await delay(3000, undefined, { signal: lifetime.signal }).catch(() => undefined);
          alive = closing || lifetime.signal.aborted ? false : await probeOnce(10_000);
        }
        if (!alive && !closing && !lifetime.signal.aborted) {
          await run(ctl("exit"), undefined, 2000, new AbortController().signal).catch(
            () => undefined,
          );
          lifetime.abort();
        }
        return alive;
      },
      installLatest,
      uninstall,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
