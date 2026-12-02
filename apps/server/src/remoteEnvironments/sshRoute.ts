import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { EnvironmentId, F5_PROTOCOL_MIN_SERVER, F5_PROTOCOL_VERSION } from "@t3tools/contracts";
import type { RemoteEnvironmentRecord, RemoteEnvironmentView } from "@t3tools/contracts";
import { compareCliReleaseVersions, versionToken } from "@t3tools/shared/cliRelease";
import {
  assertOpenSshVersion,
  resolveSshHostPolicy,
  SshHostKeyConsentRequiredError,
  sshChildEnvironment,
  sshControlArgs,
  sshForwardArgs,
  sshHostKeyRefusal,
  sshMasterArgs,
  sshMuxArgs,
  sshResolveArgs,
  sshTcpForwardArgs,
} from "@t3tools/shared/ssh/command";
import { assertSshSocketPath, prepareSshSocketDirectory } from "@t3tools/shared/ssh/socketPaths";
import {
  remoteBootstrapCommand,
  remoteBootstrapInstallCommand,
  REMOTE_BOOTSTRAP_SCRIPT,
  REMOTE_CHUNK_BYTES,
} from "../distribution/remoteBootstrap";
import {
  parsePresentChunks,
  uploadRemoteBlobs,
  type RemoteBlob,
} from "../distribution/remoteUpload";
import { runProcess, type ProcessRunResult } from "../processRunner";
import { version as localVersion } from "../../package.json" with { type: "json" };
import { prepareAppLayer } from "./runtimeLayers";
import { cacheRuntime, leaseRuntimeArchive, resolveRuntimePin } from "./runtimePins";

export type RemoteState = Pick<
  RemoteEnvironmentView,
  | "status"
  | "reason"
  | "outcomeClass"
  | "installed"
  | "version"
  | "updateStaged"
  | "platform"
  | "activeTurns"
  | "bytesReceived"
  | "bytesTotal"
>;
export class RemoteRouteError extends Error {
  /** The alias disables host-key checking; connecting needs explicit consent for it. */
  hostKeyConsentRequired = false;
  /** `ssh -G` failed, so the host-key policy was never read and sign-in never ran. */
  configUnreadable = false;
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
export interface RemoteUpdateEvent {
  readonly outcome: "staged" | "applied" | "busy" | "rolled-back" | "failed" | "fallback";
  readonly version?: string;
  /** Our own message, never host output. */
  readonly reason?: string;
}
const refused = (reason: string, outcomeClass: RemoteOutcomeClass) =>
  new RemoteRouteError({ status: "refused", reason, outcomeClass });
const runtimeCommand = (args: readonly string[]) => [
  "sh",
  "-c",
  'exec "$HOME/.f5/remote/cli/bin/f5" remote-host "$@"',
  "f5-remote",
  ...args,
];

/** The bundled Node needs glibc 2.28 or later. */
const MINIMUM_GLIBC = [2, 28] as const;

export interface BootstrapStatus {
  readonly platform: "linux-arm64" | "linux-x64";
  version: string | null;
  readonly environmentId: unknown;
  readonly glibc?: string;
  readonly freeKb?: number;
  readonly layers: readonly string[];
  staged?: string;
  /** The last version the launcher rolled back; automatic updates and staging skip it. */
  rolledBack?: string;
}

/** Parse and screen the bootstrap `status` report before anything is uploaded. */
export function parseBootstrapStatus(report: string): BootstrapStatus {
  let value: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(report);
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    value = parsed as Record<string, unknown>;
  } catch {
    throw refused("The SSH bootstrap did not return a runtime status.", "runtime");
  }
  if (value.platform !== "linux-arm64" && value.platform !== "linux-x64")
    throw refused("The remote runtime requires Linux ARM64 or x64 with glibc.", "platform");
  const glibc =
    typeof value.glibc === "string" && /^\d+\.\d+$/u.test(value.glibc) ? value.glibc : undefined;
  if (glibc) {
    const [major, minor] = glibc.split(".").map(Number) as [number, number];
    if (major < MINIMUM_GLIBC[0] || (major === MINIMUM_GLIBC[0] && minor < MINIMUM_GLIBC[1]))
      throw refused(
        `The remote runtime needs glibc ${MINIMUM_GLIBC.join(".")} or later; this host has ${glibc}. ` +
          "Use a newer Linux distribution.",
        "glibc",
      );
  }
  const validVersion = (input: unknown) => {
    try {
      return versionToken(input);
    } catch {
      return undefined;
    }
  };
  return {
    platform: value.platform,
    version: value.version === null ? null : (validVersion(value.version) ?? null),
    environmentId: value.environmentId,
    ...(glibc ? { glibc } : {}),
    ...(typeof value.freeKb === "number" && Number.isSafeInteger(value.freeKb) && value.freeKb >= 0
      ? { freeKb: value.freeKb }
      : {}),
    layers: Array.isArray(value.layers)
      ? value.layers.filter(
          (layer): layer is string => typeof layer === "string" && /^[0-9a-f]{64}$/u.test(layer),
        )
      : [],
    ...(validVersion(value.staged) ? { staged: validVersion(value.staged)! } : {}),
    ...(validVersion(value.rolledBack) ? { rolledBack: validVersion(value.rolledBack)! } : {}),
  };
}

export type RuntimeUpdatePlan =
  | { readonly kind: "none" }
  /** Activate the runtime already staged on the host. */
  | { readonly kind: "apply"; readonly version: string; readonly mode: "auto" | "now" }
  /** Bring this build's runtime to the host, then activate it. */
  | { readonly kind: "install"; readonly mode: "auto" | "now" };

/**
 * Decides whether this connect updates the remote runtime. `auto` updates restart the server
 * only after the host confirms it is idle (no turns, other devices or terminals); `now` is an
 * explicit request the user already confirmed. Updates only ever move to this build's pinned
 * runtime: never down, never to another build's staged runtime, whose protocol window may
 * exclude this client, and never automatically to a version the launcher rolled back.
 */
export function planRuntimeUpdate(input: {
  readonly action?: "stop" | "uninstall" | "update";
  readonly reconnect: boolean;
  readonly autoUpdate: "idle" | "off";
  readonly serverVersion: string;
  readonly pinnedVersion: string;
  readonly staged?: string;
  readonly rolledBack?: string;
  readonly policy: "compatible" | "update-required" | "client-outdated";
}): RuntimeUpdatePlan {
  if (input.action === "stop" || input.action === "uninstall") return { kind: "none" };
  if (compareCliReleaseVersions(input.pinnedVersion, input.serverVersion) <= 0)
    return { kind: "none" };
  const staged = input.staged === input.pinnedVersion;
  if (input.action === "update")
    return staged
      ? { kind: "apply", version: input.pinnedVersion, mode: "now" }
      : { kind: "install", mode: "now" };
  // A retry after transport loss happens while someone uses the remote.
  if (input.reconnect || input.autoUpdate !== "idle" || input.rolledBack === input.pinnedVersion)
    return { kind: "none" };
  if (staged) return { kind: "apply", version: input.pinnedVersion, mode: "auto" };
  // A compatible remote stages in the background after connecting; only a remote below the
  // window has to update before this client can use it.
  return input.policy === "update-required" ? { kind: "install", mode: "auto" } : { kind: "none" };
}

/** Reads the launcher outcome from `f5 update-status` output. */
export function parseUpdateOutcome(
  report: string,
): { readonly id: string; readonly outcome: string; readonly version: string } | undefined {
  const line = report.split("\n").find((entry) => entry.startsWith("outcome.json: "));
  if (!line) return undefined;
  try {
    const value = JSON.parse(line.slice("outcome.json: ".length)) as Record<string, unknown>;
    return typeof value.id === "string" &&
      typeof value.outcome === "string" &&
      typeof value.version === "string"
      ? { id: value.id, outcome: value.outcome, version: value.version }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Space an install needs on the host: chunks, the assembled archive and the extracted tree. */
export function requiredInstallBytes(
  transferBytes: number,
  expandedBytes: number,
  presentBytes = 0,
): number {
  // Chunks already on the host already reduced its free space, so only the rest is budgeted.
  const missing = Math.max(0, transferBytes - presentBytes);
  return Math.ceil(((missing + transferBytes + expandedBytes) * 11) / 10);
}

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
  /** A newer runtime staged on the host, applied on a later connect without active turns. */
  readonly updateStaged?: string;
  /**
   * Stage this build's runtime on an older remote without restarting it. Resolves to the staged
   * version, or undefined when auto-update is off or the remote is current.
   */
  stageUpdate(): Promise<string | undefined>;
  /**
   * Forwards loopback `localPort` (a free one when omitted) to the host's loopback
   * `remotePort` over the master. Resolves to the local port. Closing the master drops it.
   */
  forwardPort(remotePort: number, localPort?: number): Promise<number>;
  cancelForward(localPort: number, remotePort: number): Promise<void>;
  uninstall(): Promise<void>;
  close(): Promise<void>;
}

/** A free loopback port. The forward binds it right after, so a race only fails that forward. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("No free local port."))));
    });
  });
}

export async function connectSshRoute(input: {
  record: RemoteEnvironmentRecord;
  installationRoot: string;
  cacheRoot: string;
  cacheLeaseDirectory?: string;
  profileId: string;
  signal: AbortSignal;
  onState: (state: RemoteState) => void;
  action?: "stop" | "uninstall" | "update" | "test";
  /** With `test`, receives the bootstrap status; nothing is installed or started. */
  onTest?: (status: BootstrapStatus) => void;
  /** A retry after transport loss; it never restarts the remote for an update. */
  reconnect?: boolean;
  /** Reports update and staging outcomes for the server log. */
  onUpdate?: (event: RemoteUpdateEvent) => void;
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
  if (setup.code !== 0) {
    // `ssh -G` reads only the local configuration, so this is a config or alias problem.
    const failure = refused(
      `SSH could not read the configuration for ${host}. Run \`ssh -G ${host}\` in a terminal to see why.`,
      "transport",
    );
    failure.configUnreadable = true;
    throw failure;
  }
  try {
    policy = resolveSshHostPolicy(setup.stdout, route.allowUnverifiedHostKey);
  } catch (error) {
    const failure = refused(
      error instanceof Error ? error.message : "SSH setup failed.",
      "host-key",
    );
    failure.hostKeyConsentRequired = error instanceof SshHostKeyConsentRequiredError;
    throw failure;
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
      // The bootstrap exits 5 when the host lacks space; its message is our own text.
      if (result.code === 5)
        throw refused(
          /The remote host needs about \d+ MB free under ~\/\.f5\/remote\./u.exec(
            result.stderr,
          )?.[0] ?? "The remote host does not have enough free disk space.",
          "disk",
        );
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
    const installed = parseBootstrapStatus(
      requireResult(status, "The host did not report a supported Linux runtime."),
    );
    if (input.action === "test") {
      input.onTest?.(installed);
      await close();
      return;
    }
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
    const ensureSpace = (bytes: number) => {
      if (installed.freeKb !== undefined && installed.freeKb * 1024 < bytes)
        throw refused(
          `The remote host needs about ${Math.ceil(bytes / 1024 ** 2)} MB free under ~/.f5/remote.`,
          "disk",
        );
    };
    /**
     * Install this build's runtime, or with `stage` prepare it without restarting the server.
     * When the host holds the matching base layer, only the app layer is uploaded.
     */
    const installLatest = async (mode: "install" | "stage" = "install"): Promise<string> => {
      const pin = await (input.runtime?.resolve ?? resolveRuntimePin)(target);
      if (
        installed.version !== null &&
        compareCliReleaseVersions(pin.version, versionToken(installed.version)) <= 0
      )
        throw new Error("The available runtime cannot upgrade this host.");
      // Background staging must not turn a connected remote into an installing one.
      const report = mode === "install" ? input.onState : () => {};
      report({
        status: "installing",
        platform: target,
        version: pin.version,
        bytesTotal: pin.size,
      });
      const source = input.record.installSource ?? (policy.hasProxyCommand ? "upload" : "auto");
      if (source === "auto") {
        // The host downloads the archive, verifies it and extracts about three times its size.
        ensureSpace(requiredInstallBytes(pin.size, pin.size * 3));
        const fetched = await boot(
          ["fetch", pin.version, pin.sha256, pin.url, String(pin.size), mode],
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
      // A full install seeds the base layer, so only hosts that report one get the app layer.
      const layer = installed.layers.length
        ? await prepareAppLayer({
            cacheRoot: input.cacheRoot,
            archive: cached,
            version: pin.version,
            sha256: pin.sha256,
            target,
          }).catch((error: unknown) => {
            input.onUpdate?.({
              outcome: "fallback",
              version: pin.version,
              reason: `The app layer could not be prepared (${error instanceof Error ? error.name : "error"}); uploading the full runtime.`,
            });
            return undefined;
          })
        : undefined;
      const app = layer && installed.layers.includes(layer.key) ? layer : undefined;
      const listPresent = async (sha256: string, size: number) => {
        const listed = await boot(["chunks", sha256, String(size)], undefined, 20_000);
        return listed.code === 0 && !listed.stdoutTruncated
          ? parsePresentChunks(listed.stdout, size)
          : new Set<number>();
      };
      const transfer = app?.size ?? pin.size;
      const resumed = (await listPresent(app?.sha256 ?? pin.sha256, transfer)).size;
      // A full archive expands to about three times its size.
      ensureSpace(
        requiredInstallBytes(
          transfer,
          app?.expanded ?? pin.size * 3,
          Math.min(transfer, resumed * REMOTE_CHUNK_BYTES),
        ),
      );
      // Uploads read a leased hard link, so a concurrent prepare that prunes the cache cannot
      // remove the file mid-upload.
      const uploadSource = app ? app.file : cached;
      const file =
        input.cacheLeaseDirectory && !input.runtime
          ? await leaseRuntimeArchive(uploadSource, input.cacheLeaseDirectory)
          : uploadSource;
      const blob: RemoteBlob = app
        ? {
            file,
            sha256: app.sha256,
            size: app.size,
            finish: ["app", pin.version, app.sha256, String(app.size), app.key, pin.sha256, mode],
          }
        : {
            file,
            sha256: pin.sha256,
            size: pin.size,
            finish: ["finish", pin.version, pin.sha256, String(pin.size), mode],
          };
      try {
        await uploadRemoteBlobs(
          [blob],
          {
            chunk: async (args, bytes) => {
              try {
                // Background staging must not start a replacement master while a lost
                // connection is being torn down; only an install reconnects here.
                if (mode === "install") await startMaster();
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
            present: listPresent,
          },
          {
            signal,
            progress: (bytesReceived, bytesTotal) =>
              report({
                status: "installing",
                platform: target,
                version: pin.version,
                bytesReceived,
                bytesTotal,
              }),
          },
        );
      } finally {
        if (file !== uploadSource) await fs.rm(file, { force: true });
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
    const autoUpdate = input.record.autoUpdate ?? "idle";
    const readOutcome = async () => {
      const result = await command(runtimeCommand(["update-status"]), undefined, 10_000).catch(
        () => undefined,
      );
      return result?.code === 0 ? parseUpdateOutcome(result.stdout) : undefined;
    };
    /**
     * Waits for the launcher to switch to `target`. A rollback recorded after `before` (the
     * outcome id seen before this request) ends the wait at once instead of after the timeout.
     */
    const awaitUpdate = async (target: string, before: string | undefined) => {
      server = await awaitRuntimeSwitch(server, target, async () => {
        await delay(1000, undefined, { signal });
        const outcome = await readOutcome();
        if (outcome && outcome.id !== before && outcome.version === target) {
          if (outcome.outcome === "rolled-back") {
            installed.rolledBack = target;
            throw new RemoteRouteError({
              outcomeClass: "runtime",
              installed: true,
              status: "error",
              reason: `The remote runtime rolled back the update to ${target}. It still runs ${server.version}.`,
              version: server.version,
              platform: server.platform,
              activeTurns: server.activeTurns,
            });
          }
        }
        const result = await command(runtimeCommand(["ensure", "--json"]), undefined, 10_000);
        return result.code === 0 ? descriptor(result.stdout.trim()) : undefined;
      });
      verifyIdentity(server.environmentId);
      installed.version = server.version;
    };
    /** Activates a staged runtime; an automatic apply returns "busy" when the host is in use. */
    const applyStaged = async (version: string, mode: "auto" | "now") => {
      const before = (await readOutcome())?.id;
      const result = await boot(["apply", version, mode], undefined, 120_000);
      if (mode === "auto" && result.code === 4) return "busy" as const;
      requireResult(result, "The staged remote runtime could not be applied.");
      // The launcher consumed staged.json once it queued the handoff.
      delete installed.staged;
      await awaitUpdate(version, before);
      return "applied" as const;
    };
    const pinnedVersion = async () =>
      (await (input.runtime?.resolve ?? resolveRuntimePin)(target)).version;
    const plan = planRuntimeUpdate({
      ...(input.action ? { action: input.action } : {}),
      reconnect: input.reconnect === true,
      autoUpdate,
      serverVersion: server.version,
      // Resolving the pin is only needed when the host is older than this build.
      pinnedVersion:
        compareCliReleaseVersions(localVersion, server.version) > 0 || input.action === "update"
          ? await pinnedVersion()
          : server.version,
      ...(installed.staged ? { staged: installed.staged } : {}),
      ...(installed.rolledBack ? { rolledBack: installed.rolledBack } : {}),
      policy: remoteVersionPolicy(server),
    });
    let busy = false;
    let autoFailure: unknown;
    if (plan.kind !== "none") {
      try {
        if (plan.kind === "install" && plan.mode === "now") {
          const before = (await readOutcome())?.id;
          // installLatest refuses unless the pinned runtime is newer, so F5 never downgrades.
          const version = await installLatest();
          delete installed.staged;
          await awaitUpdate(version, before);
          input.onUpdate?.({ outcome: "applied", version });
        } else {
          let version: string;
          if (plan.kind === "apply") version = plan.version;
          else {
            // Uploading while the remote is in use is harmless; only the restart waits.
            version = installed.staged = await installLatest("stage");
            input.onUpdate?.({ outcome: "staged", version });
          }
          const outcome = await applyStaged(version, plan.mode);
          busy = outcome === "busy";
          input.onUpdate?.({ outcome, version });
        }
      } catch (error) {
        if (plan.mode === "now") throw error;
        // The old runtime keeps serving; the policy check below decides whether it still works.
        autoFailure = error;
        input.onUpdate?.({
          outcome: installed.rolledBack ? "rolled-back" : "failed",
          reason: error instanceof Error ? error.message : "The automatic update failed.",
        });
      }
    }
    const policyResult = remoteVersionPolicy(server);
    if (policyResult !== "compatible") {
      if (autoFailure instanceof RemoteRouteError) throw autoFailure;
      throw new RemoteRouteError({
        outcomeClass: "version",
        installed: true,
        status: policyResult,
        reason:
          policyResult === "client-outdated"
            ? "Update F5 on this computer to connect."
            : busy
              ? "The remote is in use. Update its runtime once its turns and terminals finish."
              : "Update the remote runtime to connect.",
        version: server.version,
        platform: server.platform,
        activeTurns: server.activeTurns,
      });
    }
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
      ...(installed.staged && compareCliReleaseVersions(installed.staged, server.version) > 0
        ? { updateStaged: installed.staged }
        : {}),
      stageUpdate: async () => {
        if (autoUpdate !== "idle" || compareCliReleaseVersions(localVersion, server.version) <= 0)
          return undefined;
        const version = await pinnedVersion();
        // Nothing to do: already staged, or the launcher rolled this version back on this host.
        if (
          compareCliReleaseVersions(version, server.version) <= 0 ||
          installed.staged === version ||
          installed.rolledBack === version
        )
          return undefined;
        installed.staged = await installLatest("stage");
        return installed.staged;
      },
      forwardPort: async (remotePort, requested) => {
        const localPort = requested ?? (await freeLoopbackPort());
        const result = await run(
          sshTcpForwardArgs(host, control, "forward", localPort, remotePort),
          undefined,
          5000,
        );
        if (result.code !== 0) {
          // `-O forward` never reaches the remote port: it fails on a local bind or on the
          // server's forwarding policy (AllowTcpForwarding, PermitOpen), which stderr names.
          const reason = result.stderr.trim().split("\n").at(-1)?.slice(0, 300);
          throw new Error(
            `${
              requested
                ? `Port ${requested} on this computer is in use or could not be forwarded.`
                : `SSH could not forward port ${remotePort} from the remote host.`
            }${reason ? ` ssh said: ${reason}` : ""}`,
          );
        }
        return localPort;
      },
      cancelForward: async (localPort, remotePort) => {
        const result = await run(
          sshTcpForwardArgs(host, control, "cancel", localPort, remotePort),
          undefined,
          5000,
        );
        if (result.code !== 0)
          throw new Error(
            `SSH could not close the forward of port ${remotePort}.${
              result.stderr.trim()
                ? ` ssh said: ${result.stderr.trim().split("\n").at(-1)?.slice(0, 300)}`
                : ""
            }`,
          );
      },
      uninstall,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
