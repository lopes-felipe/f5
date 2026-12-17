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

/** Start `run` unless `signal` already fired; an abort stops waiting but still observes it. */
const untilAborted = <A>(run: () => Promise<A>, signal: AbortSignal): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    run()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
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
    // An unreadable config stops before the host-key policy, the first check that reads it.
    const failed =
      error instanceof RemoteRouteError && error.configUnreadable
        ? "host-key"
        : (CHECK_FOR_OUTCOME[outcome] ?? "runtime");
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
    : await untilAborted(
        () => (input.resolvePin ?? resolveRuntimePin)(report.platform),
        signal,
      ).catch((error: unknown) => {
        // Cancelling is not an unresolvable pin; only a deadline or lookup failure estimates.
        if (input.signal?.aborted) throw error;
        return undefined;
      });
  const archiveBytes = pin?.size ?? FALLBACK_ARCHIVE_BYTES;
  const estimate = pin ? "" : " (estimated)";
  // A download on the host, or an upload to a host without the matching base layer, installs
  // the full archive. Only an upload that reuses a base layer sends the app layer alone, and
  // which happens is decided at connect time, so the full requirement is what the test checks.
  const needed = upToDate ? 0 : requiredInstallBytes(archiveBytes, archiveBytes * 3);
  const appOnly =
    !upToDate && report.version !== null && report.layers.length > 0
      ? requiredInstallBytes(archiveBytes / 4, archiveBytes / 2)
      : undefined;
  const free = report.freeKb === undefined ? undefined : report.freeKb * 1024;
  const disk: Check =
    free === undefined
      ? { id: "disk", status: "ok", detail: "Free space unknown" }
      : free < needed
        ? {
            // Without a pin, or when an app-layer update may still fit, the requirement is
            // uncertain, so it warns instead of failing.
            id: "disk",
            status: pin && (appOnly === undefined || free < appOnly) ? "fail" : "warn",
            detail:
              `${megabytes(free)} free; about ${megabytes(needed)} needed${estimate}` +
              (appOnly !== undefined && free >= appOnly
                ? ", unless only the app layer is uploaded"
                : ""),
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
