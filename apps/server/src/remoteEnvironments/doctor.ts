import * as fs from "node:fs/promises";
import type { DoctorCheck, RemoteEnvironmentView } from "@t3tools/contracts";
import { assertOpenSshVersion, sshChildEnvironment } from "@t3tools/shared/ssh/command";
import { runProcess } from "../processRunner";
import { remoteEnvironmentRecordsPath, remoteTransitionHistoryPath } from "./RemoteEnvironments";

/** A support-bundle projection: an allowlist of fields, never the raw files. */
export interface RemoteEnvironmentDiagnostics {
  readonly records: ReadonlyArray<{
    readonly id: string;
    readonly host: string;
    readonly keepRunning: boolean;
    readonly stayConnected: boolean;
    readonly identityPinned: boolean;
  }>;
  readonly transitions: ReadonlyArray<{
    readonly at: string;
    readonly id: string;
    readonly action: string;
    readonly attempt: number;
    readonly durationMs: number;
    readonly status: string;
    readonly outcomeClass?: string;
  }>;
}

const MAX_DIAGNOSTIC_FILE_BYTES = 1024 * 1024;
const text = (value: unknown, max = 200) => (typeof value === "string" ? value.slice(0, max) : "");
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

/** An SSH alias without any `user@` part, so bundles never carry account names. */
export function hostAlias(host: string) {
  return host.replace(/^[^@]*@/u, "");
}

/**
 * Reads the profile's remote environment records and transition history for a support bundle.
 * Only an allowlist of fields leaves the machine: no names, users, reasons or route extras.
 */
export async function readRemoteEnvironmentDiagnostics(
  stateDir: string,
): Promise<RemoteEnvironmentDiagnostics | undefined> {
  const read = async (file: string): Promise<unknown[] | undefined> => {
    try {
      if ((await fs.stat(file)).size > MAX_DIAGNOSTIC_FILE_BYTES) return [];
      const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return undefined;
    }
  };
  const [records, transitions] = await Promise.all([
    read(remoteEnvironmentRecordsPath(stateDir)),
    read(remoteTransitionHistoryPath(stateDir)),
  ]);
  if (records === undefined && transitions === undefined) return undefined;
  const objects = (rows: unknown[] | undefined) =>
    (rows ?? []).filter(
      (row): row is Record<string, unknown> => Boolean(row) && typeof row === "object",
    );
  return {
    records: objects(records).map((row) => {
      const routes = Array.isArray(row.routes) ? (row.routes as unknown[]) : [];
      const ssh = objects(routes).find((route) => route.kind === "ssh");
      return {
        id: text(row.id, 64),
        host: hostAlias(text(ssh?.host)),
        keepRunning: row.keepRunning !== false,
        stayConnected: row.stayConnected === true,
        identityPinned: typeof row.pinnedEnvironmentId === "string",
      };
    }),
    transitions: objects(transitions).map((row) => ({
      at: text(row.at, 40),
      id: text(row.id, 64),
      action: text(row.action, 20),
      attempt: number(row.attempt),
      durationMs: number(row.durationMs),
      status: text(row.status, 40),
      ...(typeof row.outcomeClass === "string" ? { outcomeClass: text(row.outcomeClass, 40) } : {}),
    })),
  };
}

export interface RemoteDoctorInput {
  readonly rows: readonly RemoteEnvironmentView[];
  readonly localVersion: string;
  /** Output of `ssh -V`, or null when ssh could not run. */
  readonly sshVersionOutput: string | null;
  readonly env: NodeJS.ProcessEnv;
  /** Remotes are configured, even when no live rows are known (the CLI reads files only). */
  readonly configured?: boolean;
}

const STATUS_LABEL: Record<RemoteEnvironmentView["status"], string> = {
  disconnected: "disconnected",
  connecting: "connecting",
  installing: "installing the runtime",
  connected: "connected",
  "update-required": "runtime update required",
  "client-outdated": "this computer's F5 is older than the host",
  refused: "refused",
  error: "error",
};

/** Doctor rows for remote environments. Reads only state the profile already holds. */
export function remoteEnvironmentDoctorChecks(input: RemoteDoctorInput): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const version = input.sshVersionOutput?.trim().split(/\r?\n/u)[0] ?? "";
  let opensshOk = false;
  try {
    assertOpenSshVersion(version);
    opensshOk = true;
  } catch {
    opensshOk = false;
  }
  checks.push({
    id: "remote.openssh",
    category: "environment",
    title: "OpenSSH for remote environments",
    // Without any remote, an old or missing ssh affects nothing yet: report it, don't warn.
    status: opensshOk || (input.rows.length === 0 && !input.configured) ? "ok" : "error",
    summary: version ? version : "ssh was not found on PATH.",
    ...(opensshOk ? {} : { hint: "Remote environments require OpenSSH 8.7 or newer." }),
  });
  const agent = Boolean(input.env.F5_REMOTE_SSH_AUTH_SOCK || input.env.SSH_AUTH_SOCK);
  checks.push({
    id: "remote.ssh-agent",
    category: "environment",
    title: "SSH agent",
    status: agent || (input.rows.length === 0 && !input.configured) ? "ok" : "warn",
    summary: agent ? "An SSH agent socket is available." : "No SSH agent socket is available.",
    ...(agent
      ? {}
      : {
          hint: "Hosts that need keys from an agent fail to sign in. Keys named in your SSH config still work.",
        }),
  });
  for (const row of input.rows) {
    const ssh = row.routes.find((route) => route.kind === "ssh")?.host;
    const host = ssh ? hostAlias(ssh) : "unsupported route";
    const details = [
      STATUS_LABEL[row.status],
      row.lastConnectedAt ? `last connected ${row.lastConnectedAt}` : "never connected",
      row.version ? `host v${row.version}` : undefined,
      `local v${input.localVersion}`,
      row.outcomeClass ? `last outcome ${row.outcomeClass}` : undefined,
    ].filter(Boolean);
    const status =
      row.status === "refused" || row.status === "error"
        ? "error"
        : row.status === "update-required" || row.status === "client-outdated"
          ? "warn"
          : "ok";
    checks.push({
      id: `remote.environment.${row.id}`,
      category: "environment",
      title: `Remote environment ${row.name}`,
      status,
      summary: `${host}: ${details.join(", ")}.`,
      ...(row.reason ? { hint: row.reason } : {}),
    });
  }
  return checks;
}

/** The Doctor row when the saved remotes could not load and the feature is off for the session. */
export function remoteEnvironmentLoadFailureCheck(cause: unknown): DoctorCheck {
  const code =
    cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string"
      ? ` (${cause.code})`
      : "";
  return {
    id: "remote.load",
    category: "environment",
    title: "Remote environments",
    status: "error",
    summary: `The saved remote environments could not be read${code}, so remote environments are off until F5 restarts.`,
    hint: "F5 left remote-environments.json in the profile's state directory untouched. Fix its owner or permissions, or move it aside, then restart F5.",
  };
}

/**
 * `f5 doctor` from the CLI: OpenSSH and agent checks when this profile has remotes configured.
 * Live per-remote state belongs to the running backend, so the CLI lists no per-remote rows.
 */
export async function cliRemoteEnvironmentChecks(stateDir: string): Promise<DoctorCheck[]> {
  try {
    await fs.access(remoteEnvironmentRecordsPath(stateDir));
  } catch {
    return [];
  }
  const sshVersionOutput = await runProcess("ssh", ["-V"], {
    env: sshChildEnvironment(process.env),
    timeoutMs: 5000,
    allowNonZeroExit: true,
  }).then(
    (result) => result.stderr || result.stdout,
    () => null,
  );
  return remoteEnvironmentDoctorChecks({
    rows: [],
    localVersion: "",
    sshVersionOutput,
    env: process.env,
    configured: true,
  });
}
