import { randomBytes } from "node:crypto";
import type { RemoteEnvironmentTestResult } from "@t3tools/contracts";
import { compareCliReleaseVersions } from "@t3tools/shared/cliRelease";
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
const megabytes = (bytes: number) => `${Math.ceil(bytes / 1024 ** 2)} MB`;

function outcomeOf(error: unknown): RemoteOutcomeClass | undefined {
  if (error instanceof RemoteRouteError) return error.state.outcomeClass;
  if (error && typeof error === "object" && "outcomeClass" in error) {
    const value = (error as { outcomeClass: unknown }).outcomeClass;
    if (typeof value === "string") return value as RemoteOutcomeClass;
  }
  return undefined;
}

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
}): Promise<RemoteEnvironmentTestResult> {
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
      signal: AbortSignal.any([
        input.signal ?? new AbortController().signal,
        AbortSignal.timeout(60_000),
      ]),
      onState: () => {},
      action: "test",
      onTest: (report) => {
        status = report;
      },
    });
  } catch (error) {
    const failed = CHECK_FOR_OUTCOME[outcomeOf(error) ?? "transport"] ?? "sign-in";
    const index = ORDER.indexOf(failed);
    const detail = error instanceof Error ? error.message : "The check failed.";
    return {
      checks: ORDER.map((id, position) =>
        position < index
          ? { id, status: "ok" }
          : position === index
            ? { id, status: "fail", detail }
            : { id, status: "skipped" },
      ),
      hostKeyConsentRequired: /disables host-key checking/u.test(detail),
      ...(failed === "host-key" || failed === "sign-in" ? { command: `ssh ${input.host}` } : {}),
    };
  }
  if (!status) throw new Error("The SSH bootstrap did not report a status.");
  const report = status;
  const pin = await (input.resolvePin ?? resolveRuntimePin)(report.platform).catch(() => undefined);
  const archiveBytes = pin?.size ?? FALLBACK_ARCHIVE_BYTES;
  const needed =
    report.version === null
      ? requiredInstallBytes(archiveBytes, archiveBytes * 3)
      : requiredInstallBytes(archiveBytes / 4, archiveBytes / 2);
  const free = report.freeKb === undefined ? undefined : report.freeKb * 1024;
  const disk: Check =
    free === undefined
      ? { id: "disk", status: "ok", detail: "Free space unknown" }
      : free < needed
        ? {
            id: "disk",
            status: "fail",
            detail: `${megabytes(free)} free; about ${megabytes(needed)} needed`,
          }
        : { id: "disk", status: "ok", detail: `${megabytes(free)} free` };
  const runtime: Check =
    report.version === null
      ? {
          id: "runtime",
          status: "ok",
          detail: `Not installed; the first connection uploads about ${megabytes(archiveBytes)}`,
        }
      : compareCliReleaseVersions(report.version, localVersion) < 0
        ? {
            id: "runtime",
            status: "ok",
            detail: `${report.version} installed; ${localVersion} updates it`,
          }
        : { id: "runtime", status: "ok", detail: `${report.version} installed` };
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
