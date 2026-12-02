import { randomBytes } from "node:crypto";
import type { RemoteEnvironmentTestResult } from "@t3tools/contracts";
import { compareCliReleaseVersions } from "@t3tools/shared/cliRelease";
import { isSshHost } from "@t3tools/shared/ssh/command";
import { version as localVersion } from "../../package.json" with { type: "json" };
import { resolveRuntimePin } from "./runtimePins";
import {
  connectSshRoute,
  RemoteRouteError,
  requiredInstallBytes,
  type BootstrapStatus,
  type RemoteOutcomeClass,
} from "./sshRoute";

type Check = RemoteEnvironmentTestResult["checks"][number];
const ORDER = [
  "openssh",
  "host-key",
  "sign-in",
  "platform",
  "glibc",
  "disk",
  "runtime",
] as const satisfies readonly Check["id"][];

const CHECK_FOR_OUTCOME: Partial<Record<RemoteOutcomeClass, Check["id"]>> = {
  openssh: "openssh",
  "host-key": "host-key",
  auth: "sign-in",
  transport: "sign-in",
  forward: "sign-in",
  platform: "platform",
  glibc: "glibc",
  disk: "disk",
  runtime: "runtime",
  identity: "runtime",
};

/** Used when the runtime pin cannot be resolved offline; roughly a release archive. */
const FALLBACK_ARCHIVE_BYTES = 700 * 1024 ** 2;
const TEST_TIMEOUT_MS = 60_000;
const megabytes = (bytes: number) => `${Math.ceil(bytes / 1024 ** 2)} MB`;

/** Outcomes a terminal `ssh <alias>` reproduces; anything later already signed in. */
const TERMINAL_OUTCOMES = new Set<RemoteOutcomeClass>(["auth", "host-key", "transport"]);

function outcomeOf(error: unknown): RemoteOutcomeClass {
  if (error instanceof RemoteRouteError) return error.state.outcomeClass ?? "runtime";
  if (error && typeof error === "object" && "outcomeClass" in error) {
    const value = (error as { outcomeClass: unknown }).outcomeClass;
    if (typeof value === "string") return value as RemoteOutcomeClass;
  }
  // Every sign-in failure is classified; an unclassified error happened after it.
  return "runtime";
}

const untilAborted = <A>(promise: Promise<A>, signal: AbortSignal): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });

/**
 * Run the connection checks for an alias that is not saved yet: OpenSSH, the host-key policy,
 * a non-interactive sign-in, then the bootstrap status. Installs no runtime and starts no
 * server; the content-addressed bootstrap script may be copied to `~/.f5/remote/bin`.
 */
export async function testRemoteHost(input: {
  readonly host: string;
  readonly allowUnverifiedHostKey?: boolean;
  readonly installationRoot: string;
  readonly cacheRoot: string;
  readonly profileId: string;
  readonly signal?: AbortSignal;
  readonly connector?: typeof connectSshRoute;
  readonly resolvePin?: typeof resolveRuntimePin;
  readonly timeoutMs?: number;
}): Promise<RemoteEnvironmentTestResult> {
  if (!isSshHost(input.host)) throw new Error("Invalid SSH host or alias.");
  const deadline = AbortSignal.timeout(input.timeoutMs ?? TEST_TIMEOUT_MS);
  const signal = AbortSignal.any([input.signal ?? new AbortController().signal, deadline]);
  let status: BootstrapStatus | undefined;
  try {
    await (input.connector ?? connectSshRoute)({
      record: {
        id: randomBytes(16).toString("hex"),
        name: input.host,
        routes: [
          {
            kind: "ssh",
            host: input.host,
            ...(input.allowUnverifiedHostKey ? { allowUnverifiedHostKey: true } : {}),
          },
        ],
      },
      installationRoot: input.installationRoot,
      cacheRoot: input.cacheRoot,
      profileId: input.profileId,
      signal,
      onState: () => {},
      action: "test",
      onTest: (report) => {
        status = report;
      },
    });
  } catch (error) {
    if (input.signal?.aborted) throw error;
    const outcome = outcomeOf(error);
    const failed = CHECK_FOR_OUTCOME[outcome] ?? "runtime";
    const index = ORDER.indexOf(failed);
    const detail = deadline.aborted
      ? "The checks did not finish within a minute."
      : error instanceof Error
        ? error.message
        : "The check failed.";
    return {
      checks: ORDER.map((id, position) =>
        position < index
          ? { id, status: "ok" }
          : position === index
            ? { id, status: "fail", detail }
            : { id, status: "skipped" },
      ),
      hostKeyConsentRequired: error instanceof RemoteRouteError && error.hostKeyConsentRequired,
      ...(TERMINAL_OUTCOMES.has(outcome) && !deadline.aborted
        ? { command: `ssh ${input.host}` }
        : {}),
    };
  }
  if (!status) throw new Error("The SSH bootstrap did not report a status.");
  const report = status;
  const upToDate =
    report.version !== null && compareCliReleaseVersions(report.version, localVersion) >= 0;
  // An up-to-date host transfers nothing, so it needs neither the pin nor free space.
  const pin = upToDate
    ? undefined
    : await untilAborted((input.resolvePin ?? resolveRuntimePin)(report.platform), signal).catch(
        () => undefined,
      );
  const archiveBytes = pin?.size ?? FALLBACK_ARCHIVE_BYTES;
  const estimate = pin ? "" : " (estimated)";
  const needed = upToDate
    ? 0
    : report.version === null
      ? requiredInstallBytes(archiveBytes, archiveBytes * 3)
      : requiredInstallBytes(archiveBytes / 4, archiveBytes / 2);
  const free = report.freeKb === undefined ? undefined : report.freeKb * 1024;
  const disk: Check =
    free === undefined
      ? { id: "disk", status: "ok", detail: "Free space unknown" }
      : free < needed
        ? {
            // Without a pin the requirement is only an estimate, so it warns instead of failing.
            id: "disk",
            status: pin ? "fail" : "warn",
            detail: `${megabytes(free)} free; about ${megabytes(needed)} needed${estimate}`,
          }
        : { id: "disk", status: "ok", detail: `${megabytes(free)} free` };
  const runtime: Check =
    report.version === null
      ? {
          id: "runtime",
          status: "ok",
          detail: `Not installed; the first connection installs about ${megabytes(archiveBytes)}${estimate}`,
        }
      : upToDate
        ? { id: "runtime", status: "ok", detail: `${report.version} installed` }
        : {
            id: "runtime",
            status: "ok",
            detail: `${report.version} installed; ${localVersion} updates it`,
          };
  return {
    checks: [
      { id: "openssh", status: "ok" },
      { id: "host-key", status: "ok" },
      { id: "sign-in", status: "ok" },
      { id: "platform", status: "ok", detail: report.platform },
      {
        id: "glibc",
        status: "ok",
        detail: report.glibc ? `glibc ${report.glibc}` : "glibc version unknown",
      },
      disk,
      runtime,
    ],
    hostKeyConsentRequired: false,
  };
}
