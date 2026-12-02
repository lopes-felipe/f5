// Adapted by behavior from upstream packages/ssh/src/command.ts at df2cbe3961.
import { SSH_HOST_PATTERN } from "@t3tools/contracts";
import { assertSshSocketPath } from "./socketPaths";

const HOST = SSH_HOST_PATTERN;
/** Whether F5 accepts this alias or `user@host`; anything else never reaches ssh. */
export const isSshHost = (value: string): boolean => HOST.test(value) && value.trim() === value;

/** The alias disables host-key checking and no consent was given for it. */
export class SshHostKeyConsentRequiredError extends Error {
  constructor() {
    super("This SSH host disables host-key checking. Explicit consent is required.");
    this.name = "SshHostKeyConsentRequiredError";
  }
}
const MASTER_OPTIONS = [
  "BatchMode=yes",
  "ControlMaster=yes",
  "ControlPersist=no",
  "ClearAllForwardings=yes",
  "StreamLocalBindUnlink=yes",
  "ForkAfterAuthentication=no",
  "SessionType=none",
  "ForwardAgent=no",
  "ForwardX11=no",
  "PermitLocalCommand=no",
  "RemoteCommand=none",
  "RequestTTY=no",
  "Tunnel=no",
  "UpdateHostKeys=no",
  "ServerAliveInterval=15",
  "ServerAliveCountMax=4",
] as const;

function sshHost(host: string): string {
  if (!isSshHost(host)) throw new Error("Invalid SSH host or alias.");
  return host;
}

export function assertOpenSshVersion(output: string): void {
  const version = /^OpenSSH_(\d+)\.(\d+)(?:p\d+)?(?:[,\s]|$)/u.exec(output.trim());
  if (!version || Number(version[1]) < 8 || (Number(version[1]) === 8 && Number(version[2]) < 7))
    throw new Error("Remote environments require OpenSSH 8.7 or newer.");
}

export function resolveSshHostPolicy(output: string, allowUnverifiedHostKey = false) {
  const config = new Map<string, string>();
  for (const line of output.split(/\r?\n/u)) {
    const [, key, value] = /^(\S+)\s+(.+)$/u.exec(line.trim()) ?? [];
    if (key && value && !config.has(key)) config.set(key, value);
  }
  const hasProxyCommand = ["proxycommand", "proxyjump"].some((key) => {
    const value = config.get(key);
    return value !== undefined && value.toLowerCase() !== "none";
  });
  switch (config.get("stricthostkeychecking")) {
    case "yes":
    case "true":
    case "ask":
    case "accept-new":
      return { hasProxyCommand, hostKeyChecking: "yes" as const };
    case "no":
    case "off":
    case "false":
      if (allowUnverifiedHostKey) return { hasProxyCommand, hostKeyChecking: "no" as const };
      throw new SshHostKeyConsentRequiredError();
    default:
      throw new Error("Could not verify the effective SSH host-key policy.");
  }
}

export const sshHostKeyRefusal = (host: string): string =>
  "Host-key verification failed. Connect once with \x60ssh " +
  sshHost(host) +
  "\x60 in a terminal.";

const controlArgs = (control: string): string[] => {
  assertSshSocketPath(control, "control");
  return ["-S", control];
};

export const sshResolveArgs = (host: string): string[] => ["-G", "-T", "--", sshHost(host)];

export function sshMasterArgs(
  host: string,
  control: string,
  hostKeyChecking: "yes" | "no",
): string[] {
  return [
    "-n",
    "-N",
    ...controlArgs(control),
    ...MASTER_OPTIONS.flatMap((option) => ["-o", option]),
    "-o",
    "StrictHostKeyChecking=" + hostKeyChecking,
    // OpenSSH otherwise records new keys even with StrictHostKeyChecking=no.
    ...(hostKeyChecking === "no" ? ["-o", "UserKnownHostsFile=/dev/null"] : []),
    "--",
    sshHost(host),
  ];
}

export function sshMuxArgs(host: string, control: string, remoteArgs: readonly string[]): string[] {
  // OpenSSH concatenates remote arguments into a shell command. Quote every word.
  const words = remoteArgs.map((argument) => {
    if (/\p{Cc}/u.test(argument.replaceAll("\n", "")))
      throw new Error("Invalid SSH command argument.");
    return "'" + argument.replaceAll("'", "'\\''") + "'";
  });
  if (words.length === 0) throw new Error("An SSH mux command requires an executable.");
  return [
    "-F",
    "none",
    ...controlArgs(control),
    "-o",
    "ControlMaster=no",
    "-o",
    "ProxyCommand=false",
    "-o",
    "BatchMode=yes",
    "-T",
    "--",
    sshHost(host),
    words.join(" "),
  ];
}

export function sshControlArgs(
  host: string,
  control: string,
  operation: "check" | "exit",
): string[] {
  return ["-F", "none", ...controlArgs(control), "-O", operation, "--", sshHost(host)];
}

export function sshForwardArgs(
  host: string,
  control: string,
  forward: string,
  remote: string,
): string[] {
  assertSshSocketPath(forward, "forward");
  assertSshSocketPath(remote, "remote");
  return [
    "-F",
    "none",
    ...controlArgs(control),
    "-O",
    "forward",
    "-L",
    forward + ":" + remote,
    "--",
    sshHost(host),
  ];
}

/** Remote dev-server ports F5 forwards: unprivileged only. */
export const MIN_FORWARDED_REMOTE_PORT = 1024;

/**
 * Adds or cancels a loopback-only TCP forward on an existing master: local
 * 127.0.0.1:<localPort> reaches 127.0.0.1:<remotePort> on the host.
 */
export function sshTcpForwardArgs(
  host: string,
  control: string,
  operation: "forward" | "cancel",
  localPort: number,
  remotePort: number,
): string[] {
  const valid = (port: number, min: number) =>
    Number.isInteger(port) && port >= min && port <= 65535;
  if (!valid(localPort, 1)) throw new Error(`Invalid local port: ${localPort}`);
  if (!valid(remotePort, MIN_FORWARDED_REMOTE_PORT))
    throw new Error(
      `Only ports ${MIN_FORWARDED_REMOTE_PORT} to 65535 on the remote host can be forwarded.`,
    );
  return [
    "-F",
    "none",
    ...controlArgs(control),
    "-O",
    operation,
    "-L",
    // The remote end is `localhost`, so sshd tries each address it resolves: a dev server
    // bound only to ::1 works as well as one on 127.0.0.1. The local end stays IPv4 loopback.
    `127.0.0.1:${localPort}:localhost:${remotePort}`,
    "--",
    sshHost(host),
  ];
}

const ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "NODE_EXTRA_CA_CERTS",
]);

export function sshChildEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(source).filter(([key]) => ENV_KEYS.has(key) || /^LC_[A-Z_]+$/u.test(key)),
  );
  const agent = source.F5_REMOTE_SSH_AUTH_SOCK || source.SSH_AUTH_SOCK;
  if (agent) env.SSH_AUTH_SOCK = agent;
  return env;
}

export function makeSshSpawner<Child>(
  spawn: (file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv }) => Child,
  source: NodeJS.ProcessEnv,
): (args: readonly string[]) => Child {
  return (args) => spawn("ssh", args, { env: sshChildEnvironment(source) });
}
