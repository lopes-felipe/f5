import * as fs from "node:fs/promises";
import type { DoctorCheck, RemoteEnvironmentView } from "@t3tools/contracts";
import { assertOpenSshVersion } from "@t3tools/shared/ssh/command";
import { remoteEnvironmentRecordsPath, remoteTransitionHistoryPath } from "./RemoteEnvironments";

export interface RemoteEnvironmentDiagnostics {
  /** Records hold names, SSH aliases and settings; they never hold credentials. */
  readonly records: unknown;
  readonly transitions: unknown;
}

/** Reads the profile's remote environment records and transition history for a support bundle. */
export async function readRemoteEnvironmentDiagnostics(
  stateDir: string,
): Promise<RemoteEnvironmentDiagnostics | undefined> {
  const read = async (file: string) => {
    try {
      return JSON.parse(await fs.readFile(file, "utf8")) as unknown;
    } catch {
      return undefined;
    }
  };
  const [records, transitions] = await Promise.all([
    read(remoteEnvironmentRecordsPath(stateDir)),
    read(remoteTransitionHistoryPath(stateDir)),
  ]);
  if (records === undefined && transitions === undefined) return undefined;
  return { records: records ?? [], transitions: transitions ?? [] };
}

export interface RemoteDoctorInput {
  readonly rows: readonly RemoteEnvironmentView[];
  readonly localVersion: string;
  /** Output of `ssh -V`, or null when ssh could not run. */
  readonly sshVersionOutput: string | null;
  readonly env: NodeJS.ProcessEnv;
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
    status: opensshOk ? "ok" : input.rows.length > 0 ? "error" : "warn",
    summary: version ? version : "ssh was not found on PATH.",
    ...(opensshOk ? {} : { hint: "Remote environments require OpenSSH 8.7 or newer." }),
  });
  const agent = Boolean(input.env.F5_REMOTE_SSH_AUTH_SOCK || input.env.SSH_AUTH_SOCK);
  checks.push({
    id: "remote.ssh-agent",
    category: "environment",
    title: "SSH agent",
    status: agent || input.rows.length === 0 ? "ok" : "warn",
    summary: agent ? "An SSH agent socket is available." : "No SSH agent socket is available.",
    ...(agent
      ? {}
      : {
          hint: "Hosts that need keys from an agent fail to sign in. Keys named in your SSH config still work.",
        }),
  });
  for (const row of input.rows) {
    const host = row.routes.find((route) => route.kind === "ssh")?.host ?? "unsupported route";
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
