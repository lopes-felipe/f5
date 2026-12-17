#!/usr/bin/env node
// Remote environments release gate, agent phase. Run it after scripts/remote-gate/terminal.sh
// has run in Terminal for the same aliases; it reads that run's results directory.
//
//   node scripts/remote-gate/agent.ts check ALIAS... [--idle-minutes N]    host-side checks
//   node scripts/remote-gate/agent.ts record ALIAS CHECK pass|fail EVIDENCE  a manual check
//   node scripts/remote-gate/agent.ts uninstalled ALIAS...                   residue after uninstall
//   node scripts/remote-gate/agent.ts summarize [--date YYYY-MM-DD]          write the gate record
//   Every command also takes --run RUN_ID; the default is the latest Terminal run.
//
// Each check is a short, non-interactive SSH command (`sh -s` with the script on stdin, so the
// login shell does not matter). The idle check samples every host in parallel, two commands
// per host per minute. `summarize` writes docs/computer-certification/<date>-remote-environment-gate.json.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type CheckStatus = "pass" | "fail" | "info" | "skip";
export type CheckPhase = "terminal" | "agent" | "manual";
export interface CheckResult {
  readonly check: string;
  readonly status: CheckStatus;
  readonly evidence: string;
  readonly phase: CheckPhase;
}

/**
 * Checks recorded with `record` after driving the desktop app:
 * - provider-turn, terminal, diff: run each in a remote project.
 * - update-path: connect to a runtime from an older protocol inside the window, then below it.
 * - failure-modes: a stopped host, an expired SSH login, an unknown host key and the retry cap.
 * - workspace-guards: the mixed sidebar, and local-only actions hidden for remote projects.
 * - install-egress: the host's outbound connections during a first install.
 * - workstation-policy: the workstation's endpoint security stayed quiet through the gate.
 */
export const MANUAL_CHECKS = [
  "provider-turn",
  "terminal",
  "diff",
  "update-path",
  "failure-modes",
  "workspace-guards",
  "install-egress",
  "workstation-policy",
] as const;

/** Checks every host must pass. `host-key-policy` may also be `info` (consent given). */
export const REQUIRED_CHECKS = {
  terminal: [
    "openssh-version",
    "batch-login",
    "platform",
    "glibc",
    "disk",
    "host-tools",
    "upload-throughput",
    "sleep-resume-reconnect",
    "sleep-resume-turn",
  ],
  agent: [
    "runtime-status",
    "footprint-modes",
    "token-ps",
    "token-history",
    "idle-egress",
    "uninstall-residue",
  ],
  manual: MANUAL_CHECKS,
} as const;

/** The phase that owns each check. Rows from any other phase are ignored. */
const OWNER = new Map<string, CheckPhase>([
  ...[...REQUIRED_CHECKS.terminal, "host-key-policy", "route", "started", "finished"].map(
    (check) => [check, "terminal"] as const,
  ),
  ...[...REQUIRED_CHECKS.agent, "runtime-version"].map((check) => [check, "agent"] as const),
  ...MANUAL_CHECKS.map((check) => [check, "manual"] as const),
]);

const ALIAS = /^[A-Za-z0-9._@-]+$/u;
const RUN_ID = /^[A-Za-z0-9-]+$/u;
const RESULT_FILE = /^(terminal|agent|manual)-([A-Za-z0-9._@-]+)\.tsv$/u;
const gateDir = () => process.env.F5_REMOTE_GATE_DIR ?? join(homedir(), ".f5-remote-gate");

/** The run's results directory: --run, or the run terminal.sh started last. */
export function runDirectory(gate: string, run: string | undefined): string {
  let id = run;
  if (id === undefined) {
    try {
      id = readFileSync(join(gate, "current-run"), "utf8").trim();
    } catch {
      throw new Error("No gate run found. Run scripts/remote-gate/terminal.sh first.");
    }
  }
  if (!RUN_ID.test(id)) throw new Error(`Invalid run id: ${id}`);
  const directory = join(gate, "results", id);
  if (!existsSync(directory)) throw new Error(`No results for run ${id} in ${directory}.`);
  return directory;
}

export function parseTsv(text: string, phase: CheckPhase): CheckResult[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [check = "", status = "info", ...rest] = line.split("\t");
      return {
        check,
        status: (["pass", "fail", "info", "skip"].includes(status)
          ? status
          : "fail") as CheckStatus,
        evidence: rest.join("\t"),
        phase,
      };
    });
}

export interface HostVerdict {
  readonly alias: string;
  readonly route: string;
  readonly runtimeVersion: string | undefined;
  readonly missing: readonly string[];
  readonly failed: readonly string[];
  readonly checks: readonly CheckResult[];
}

export function hostVerdict(alias: string, results: readonly CheckResult[]): HostVerdict {
  // A row counts only from the phase that owns its check, so a manual `record` cannot replace
  // an automated result. Within a phase the latest row wins, so a rerun replaces earlier rows.
  const byCheck = new Map(
    results
      .filter((result) => OWNER.get(result.check) === result.phase)
      .map((result) => [result.check, result]),
  );
  const missing: string[] = [];
  const failed: string[] = [];
  for (const check of [
    ...REQUIRED_CHECKS.terminal,
    ...REQUIRED_CHECKS.agent,
    ...REQUIRED_CHECKS.manual,
  ]) {
    const result = byCheck.get(check);
    if (!result || result.status === "skip") missing.push(check);
    else if (result.status !== "pass") failed.push(check);
  }
  const policy = byCheck.get("host-key-policy");
  if (!policy) missing.push("host-key-policy");
  else if (policy.status === "fail") failed.push("host-key-policy");
  return {
    alias,
    route: byCheck.get("route")?.evidence ?? "unknown",
    runtimeVersion: byCheck.get("runtime-version")?.evidence,
    missing,
    failed,
    checks: [...byCheck.values()],
  };
}

/** Pass needs every required check on every host, one runtime version, and both route kinds. */
export function gateVerdict(hosts: readonly HostVerdict[]): {
  readonly verdict: "pass" | "fail" | "incomplete";
  readonly reasons: readonly string[];
} {
  const reasons: string[] = [];
  if (!hosts.length) reasons.push("No host results in this run.");
  for (const host of hosts) {
    if (host.failed.length) reasons.push(`${host.alias} failed: ${host.failed.join(", ")}`);
    if (host.missing.length) reasons.push(`${host.alias} is missing: ${host.missing.join(", ")}`);
  }
  const versions = new Set(hosts.map((host) => host.runtimeVersion ?? "unknown"));
  if (versions.size > 1)
    reasons.push(`Hosts ran different runtime versions: ${[...versions].join(", ")}`);
  if (!hosts.some((host) => host.route === "direct"))
    reasons.push("No host on a direct SSH route.");
  if (!hosts.some((host) => host.route !== "direct" && host.route !== "unknown"))
    reasons.push("No host behind a ProxyCommand or ProxyJump.");
  const failed = hosts.some((host) => host.failed.length);
  return { verdict: failed ? "fail" : reasons.length ? "incomplete" : "pass", reasons };
}

/**
 * Credential shapes, written so that each works as a JavaScript pattern and, through
 * `credentialPatternsEre`, as a POSIX ERE for grep on the host. F5 sends
 * `authorization: Bearer <64 hex>`.
 */
const CREDENTIAL_PATTERNS = [
  "(token|secret|password|passwd|authorization)\\s*[=:]\\s*(bearer\\s+)?\\S{12,}",
  "bearer\\s+\\S{12,}",
  "--[a-z-]*token[= ]\\S{12,}",
  "(f5|t3code)_[a-z_]*token=\\S+",
  // A bare 64-hex value as its own word; digests inside paths (/layers/<sha256>/) do not count.
  '(^|\\s|[=:"])[a-f0-9]{64}(\\s|"|$)',
];

/** The patterns as single-quotable POSIX EREs (for `grep -iE`). */
export function credentialPatternsEre(): string[] {
  return CREDENTIAL_PATTERNS.map((pattern) =>
    pattern.replaceAll("\\S", "[^[:space:]]").replaceAll("\\s", "[[:space:]]"),
  );
}

/** Process arguments or history lines that look like they carry a credential. */
export function credentialLines(text: string): string[] {
  const patterns = CREDENTIAL_PATTERNS.map((pattern) => new RegExp(pattern, "iu"));
  return text.split("\n").filter((line) => patterns.some((pattern) => pattern.test(line)));
}

/**
 * Prints the PID of every process whose executable lives under ~/.f5/remote, matched through
 * /proc/<pid>/exe. Matching argv instead would also match the shell running the check.
 */
export const RUNTIME_PIDS_SCRIPT = [
  'home=$(cd "$HOME" 2>/dev/null && pwd -P) || home=$HOME',
  "for p in /proc/[0-9]*; do",
  '  exe=$(readlink "$p/exe" 2>/dev/null) || continue',
  '  case "$exe" in "$HOME/.f5/remote/"* | "$home/.f5/remote/"*) echo "pid ${p#/proc/}" ;; esac',
  "done",
].join("\n");

export const FOOTPRINT_SCRIPT = [
  'd="$HOME/.f5/remote"',
  '[ -d "$d" ] || { echo missing; exit 0; }',
  'echo "uid $(id -u)"',
  // %f is the raw mode in hex, so type and permission bits parse from one token.
  'find "$d" -exec stat -c "entry %f %u %n" {} + || exit 4',
  'echo "size $(du -sk "$d" | cut -f1)"',
  "echo end",
].join("\n");

const historyScript = () =>
  [
    "n=0",
    'for f in "$HOME/.bash_history" "$HOME/.zsh_history" "$HOME/.local/share/fish/fish_history"; do',
    '  [ -r "$f" ] || continue',
    `  c=$(grep -aiE 'f5|remote-host' "$f" | grep -aciE ${credentialPatternsEre()
      .map((pattern) => `-e '${pattern}'`)
      .join(" ")})`,
    // grep -c exits 1 for no match and 2 for an error; an error must not read as zero.
    '  [ "$?" -le 1 ] || { echo "grep failed on $f" >&2; exit 4; }',
    "  n=$((n + ${c:-0}))",
    "done",
    'echo "count $n"',
    "echo end",
  ].join("\n");

const EGRESS_SCRIPT = [
  RUNTIME_PIDS_SCRIPT,
  "command -v ss >/dev/null 2>&1 || { echo NO_SS; echo end; exit 0; }",
  "out=$(ss -tnpH state established 2>/dev/null) || { echo SS_FAILED; echo end; exit 0; }",
  // With a state filter ss omits the State column, so the peer is the fourth field.
  'printf \'%s\\n\' "$out" | awk \'/pid=[0-9]+,/ { print "conn " $4 " " $0 }\'',
  "echo end",
].join("\n");

export const UNINSTALL_SCRIPT = [
  '[ -e "$HOME/.f5/remote" ] && echo "residue directory"',
  RUNTIME_PIDS_SCRIPT,
  "echo end",
].join("\n");

const STATUS_SCRIPT =
  'for f in "$HOME"/.f5/remote/bin/f5-remote-*; do [ -x "$f" ] && "$f" status; done; echo end';

export interface Remote {
  readonly ok: boolean;
  readonly out: string;
  readonly err: string;
}

/** A finished remote command; `ok` also needs the script's closing `end` line. */
export function settle(code: number | null, out: string, err: string): Remote {
  const ended = out.trimEnd().split("\n").at(-1) === "end";
  return { ok: code === 0 && ended, out, err: err.trim() };
}

/** Runs `script` with `sh -s` on the host. */
function remote(alias: string, script: string, timeoutMs = 60_000): Promise<Remote> {
  return new Promise((resolveRemote) => {
    const child = spawn(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=20",
        "-o",
        "LogLevel=ERROR",
        "--",
        alias,
        "sh",
        "-s",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolveRemote({ ok: false, out, err: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRemote(settle(code, out, err));
    });
    child.stdin.end(script + "\n");
  });
}

const sshFailure = (result: Remote) =>
  `Could not run the check over SSH${result.err ? `: ${result.err.split("\n").at(-1)}` : ""}`;

const lines = (out: string) => out.split("\n").filter(Boolean);

/** Footprint verdict: every entry private to the owner, no foreign owners, no symlinks. */
export function evaluateFootprint(result: Remote): { status: CheckStatus; evidence: string } {
  if (lines(result.out).includes("missing"))
    return { status: "fail", evidence: "~/.f5/remote is missing. Connect from F5 first." };
  if (!result.ok) return { status: "fail", evidence: sshFailure(result) };
  const all = lines(result.out);
  const uid = all.find((line) => line.startsWith("uid "))?.slice(4);
  const size = Number(all.find((line) => line.startsWith("size "))?.slice(5));
  const entries = all
    .filter((line) => line.startsWith("entry "))
    .map((line) => {
      const [, hex = "", owner = "", ...name] = line.split(" ");
      const path = name.join(" ");
      return {
        mode: Number.parseInt(hex, 16),
        owner,
        path: `~/.f5/remote${path.slice(path.indexOf("/.f5/remote") + 11)}`,
      };
    });
  if (!uid || !entries.length)
    return { status: "fail", evidence: "The listing of ~/.f5/remote was empty." };
  const problems: string[] = [];
  for (const entry of entries) {
    const type = entry.mode & 0o170000;
    const permissions = entry.mode & 0o7777;
    if (Number.isNaN(entry.mode)) problems.push(`${entry.path} (unreadable mode)`);
    else if (type === 0o120000) problems.push(`${entry.path} (symlink)`);
    else if (permissions & 0o6077)
      problems.push(`${entry.path} (${(permissions & 0o7777).toString(8)})`);
    if (entry.owner !== uid) problems.push(`${entry.path} (owner ${entry.owner})`);
  }
  if (problems.length)
    return {
      status: "fail",
      evidence: `${problems.length} entr${problems.length === 1 ? "y" : "ies"} not private: ${problems.slice(0, 5).join("; ")}`,
    };
  const megabytes = Number.isFinite(size) ? `, ${Math.round(size / 1024)} MB` : "";
  return {
    status: "pass",
    evidence: `${entries.length} entries private to the owner${megabytes}`,
  };
}

/** PIDs of F5 runtime processes, from `RUNTIME_PIDS_SCRIPT` output. */
export function runtimePids(out: string): string[] {
  return lines(out)
    .filter((line) => line.startsWith("pid "))
    .map((line) => line.slice(4));
}

const LOOPBACK = /^\[?(127\.|::1\]?:|::ffff:127\.)/u;

/** One idle sample: the F5 runtime PIDs and their non-loopback peers, or why it failed. */
export function evaluateEgressSample(result: Remote): {
  readonly error?: string;
  readonly pids: readonly string[];
  readonly peers: readonly string[];
} {
  const all = lines(result.out);
  if (all.includes("NO_SS"))
    return { error: "ss is not installed on the host", pids: [], peers: [] };
  if (all.includes("SS_FAILED")) return { error: "ss failed on the host", pids: [], peers: [] };
  if (!result.ok) return { error: sshFailure(result), pids: [], peers: [] };
  const pids = runtimePids(result.out);
  if (!pids.length)
    return {
      error: "No F5 runtime process was running. Keep the host connected during the idle period.",
      pids,
      peers: [],
    };
  const owned = new Set(pids);
  const peers = all
    .filter((line) => line.startsWith("conn "))
    .filter((line) => [...line.matchAll(/pid=(\d+),/gu)].some((match) => owned.has(match[1]!)))
    .map((line) => line.split(" ")[1] ?? "")
    .filter((peer) => peer && !LOOPBACK.test(peer));
  return { pids, peers };
}

/** `--idle-minutes`: absent skips the check; anything else must be a whole hour or more. */
export function parseIdleMinutes(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 60)
    throw new Error("--idle-minutes must be a whole number of at least 60.");
  return minutes;
}

/** One line of evidence: control characters (tabs and newlines among them) become spaces. */
const clean = (text: string) =>
  Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? " " : char;
  })
    .join("")
    .replace(/ {2,}/gu, " ")
    .trim();

function recorder(directory: string, phase: "agent" | "manual", alias: string) {
  const file = join(directory, `${phase}-${alias}.tsv`);
  return (check: string, status: CheckStatus, evidence: string) => {
    appendFileSync(file, `${check}\t${status}\t${clean(evidence)}\n`);
    console.log(`[${status}] ${alias} ${check}: ${clean(evidence)}`);
  };
}

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function check(directory: string, alias: string) {
  const record = recorder(directory, "agent", alias);
  console.log(`== ${alias}`);
  const status = await remote(alias, STATUS_SCRIPT);
  const report = lines(status.out)
    .filter((line) => line !== "end")
    .at(-1);
  try {
    const parsed = JSON.parse(report ?? "") as { version?: string | null; layers?: unknown[] };
    record("runtime-version", "info", parsed.version ?? "none");
    record(
      "runtime-status",
      parsed.version ? "pass" : "fail",
      `version ${parsed.version ?? "none"}, ${parsed.layers?.length ?? 0} base layer(s)`,
    );
  } catch {
    record(
      "runtime-status",
      "fail",
      status.ok ? "No bootstrap status. Connect from F5 first." : sshFailure(status),
    );
  }

  const footprint = evaluateFootprint(await remote(alias, FOOTPRINT_SCRIPT));
  record("footprint-modes", footprint.status, footprint.evidence);

  const processes = await remote(alias, 'ps -u "$(id -u)" -o args= || exit 4; echo end');
  if (!processes.ok) record("token-ps", "fail", sshFailure(processes));
  else {
    const exposed = credentialLines(processes.out);
    record(
      "token-ps",
      exposed.length ? "fail" : "pass",
      exposed.length
        ? `${exposed.length} process argument line(s) look like credentials`
        : "No credential-like process arguments",
    );
  }

  // Shell history stays on the host: it is filtered there and only a count comes back.
  const history = await remote(alias, historyScript());
  const count = Number(
    lines(history.out)
      .find((line) => line.startsWith("count "))
      ?.slice(6),
  );
  if (!history.ok || !Number.isInteger(count))
    record("token-history", "fail", `Incomplete. ${sshFailure(history)}`);
  else
    record(
      "token-history",
      count ? "fail" : "pass",
      count
        ? `${count} history line(s) mention F5 with a credential`
        : "No F5 credential in shell history",
    );
}

async function idleEgress(alias: string, minutes: number) {
  const peers = new Set<string>();
  const samples = Math.round((minutes * 60) / 30);
  for (let sample = 0; sample < samples; sample++) {
    const result = evaluateEgressSample(await remote(alias, EGRESS_SCRIPT));
    if (result.error)
      return { status: "fail" as const, evidence: `Sample ${sample + 1}: ${result.error}` };
    for (const peer of result.peers) peers.add(peer);
    if (sample < samples - 1) await sleep(30_000);
  }
  return peers.size
    ? {
        status: "fail" as const,
        evidence: `F5 processes held non-loopback connections: ${[...peers].join(", ")}`,
      }
    : {
        status: "pass" as const,
        evidence: `No non-loopback F5 connections over ${minutes} min (${samples} samples)`,
      };
}

async function uninstalled(directory: string, alias: string) {
  const record = recorder(directory, "agent", alias);
  const residue = await remote(alias, UNINSTALL_SCRIPT);
  if (!residue.ok) {
    record("uninstall-residue", "fail", sshFailure(residue));
    return;
  }
  const found = [
    ...(lines(residue.out).includes("residue directory") ? ["~/.f5/remote"] : []),
    ...runtimePids(residue.out).map((pid) => `process ${pid}`),
  ];
  record(
    "uninstall-residue",
    found.length ? "fail" : "pass",
    found.length ? `Left behind: ${found.join(", ")}` : "No ~/.f5/remote and no F5 processes",
  );
}

/** Reads one run's results, ignoring files that are not `<phase>-<alias>.tsv`. */
export function collectRun(directory: string): Map<string, CheckResult[]> {
  const byAlias = new Map<string, CheckResult[]>();
  for (const name of readdirSync(directory).toSorted()) {
    const match = RESULT_FILE.exec(name);
    if (!match) continue;
    const [, phase, alias] = match as unknown as [string, CheckPhase, string];
    const rows = parseTsv(readFileSync(join(directory, name), "utf8"), phase);
    byAlias.set(alias, [...(byAlias.get(alias) ?? []), ...rows]);
  }
  return byAlias;
}

const IPV4 = /\b(?!127\.)(?:\d{1,3}\.){3}\d{1,3}\b/gu;
const IPV6 = /\[?(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\]?/giu;
// Dots and @ separate words here, so `user@alias` and `alias.domain` redact their parts.
const WORD = "A-Za-z0-9_-";
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Redacts evidence for the committed record: aliases become host-N (longest first, as whole
 * words), other identifying strings (resolved hostnames, users) become <redacted>, and IP
 * addresses other than loopback become <ip>.
 */
export function redactor(
  aliases: ReadonlyMap<string, string>,
  identifiers: readonly string[],
): (text: string) => string {
  const replacements = [
    ...[...aliases].map(([alias, name]) => [alias, name] as const),
    ...identifiers
      .filter((value) => value.length >= 3)
      .map((value) => [value, "<redacted>"] as const),
  ].toSorted(([a], [b]) => b.length - a.length);
  return (text) => {
    let result = text;
    for (const [value, replacement] of replacements)
      result = result.replace(
        new RegExp(`(?<![${WORD}])${escape(value)}(?![${WORD}])`, "gu"),
        replacement,
      );
    return result
      .replace(IPV4, "<ip>")
      .replace(IPV6, (match) =>
        (match.includes("::") && !/^\[?::1\]?$/u.test(match)) ||
        (match.match(/:/gu)?.length ?? 0) >= 7
          ? "<ip>"
          : match,
      );
  };
}

function summarize(directory: string, date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error("--date must be YYYY-MM-DD.");
  const results = collectRun(directory);
  const aliases = new Map(
    [...results.keys()].toSorted().map((alias, index) => [alias, `host-${index + 1}`]),
  );
  const identifiers = [...aliases.keys()].flatMap((alias) => {
    try {
      return readFileSync(join(directory, `identity-${alias}.txt`), "utf8")
        .split("\n")
        .map((line) => line.split("\t")[1]?.trim() ?? "")
        .filter(Boolean);
    } catch {
      return [];
    }
  });
  const redact = redactor(aliases, identifiers);
  const hosts = [...aliases].map(([alias, name]) => {
    console.log(`${name} is ${alias}`);
    return hostVerdict(
      name,
      (results.get(alias) ?? []).map((result) => ({
        ...result,
        evidence: redact(result.evidence),
      })),
    );
  });
  const { verdict, reasons } = gateVerdict(hosts);
  const repo = resolve(fileURLToPath(import.meta.url), "../../..");
  const output = join(repo, "docs/computer-certification", `${date}-remote-environment-gate.json`);
  writeFileSync(
    output,
    JSON.stringify(
      {
        gate: "remote-environments-release",
        date,
        verdict,
        reasons,
        hosts: hosts.map((host) => ({
          host: host.alias,
          route: host.route,
          runtimeVersion: host.runtimeVersion ?? "unknown",
          checks: host.checks
            .filter((result) => result.check !== "started" && result.check !== "finished")
            .map(({ check, status, evidence, phase }) => ({ check, status, phase, evidence })),
        })),
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`Wrote ${output}: ${verdict}. Review its evidence before committing it.`);
  for (const reason of reasons) console.log(`  - ${reason}`);
}

/** Splits arguments into positional values and `--name value` or `--name=value` options. */
export function parseArguments(args: readonly string[]): {
  readonly positional: readonly string[];
  readonly options: ReadonlyMap<string, string>;
} {
  const positional: string[] = [];
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const value = args[index]!;
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    const equals = value.indexOf("=");
    if (equals > 0) options.set(value.slice(0, equals), value.slice(equals + 1));
    else {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${value} needs a value.`);
      options.set(value, next);
      index++;
    }
  }
  return { positional, options };
}

function requireAliases(aliases: readonly string[], usage: string) {
  if (!aliases.length) throw new Error(`Usage: ${usage}`);
  for (const alias of aliases) if (!ALIAS.test(alias)) throw new Error(`Invalid alias: ${alias}`);
}

async function main(args: readonly string[]) {
  const [command, ...rest] = args;
  const { positional, options } = parseArguments(rest);
  const directory = () => runDirectory(gateDir(), options.get("--run"));
  switch (command) {
    case "check": {
      requireAliases(positional, "agent.ts check ALIAS... [--idle-minutes N]");
      const idle = parseIdleMinutes(options.get("--idle-minutes"));
      const run = directory();
      for (const alias of positional) await check(run, alias);
      if (idle === undefined) {
        for (const alias of positional)
          recorder(run, "agent", alias)(
            "idle-egress",
            "skip",
            "Run with --idle-minutes 60 to observe an idle hour",
          );
        return;
      }
      console.log(`Observing ${positional.length} host(s) for ${idle} min.`);
      const verdicts = await Promise.all(positional.map((alias) => idleEgress(alias, idle)));
      positional.forEach((alias, index) =>
        recorder(run, "agent", alias)(
          "idle-egress",
          verdicts[index]!.status,
          verdicts[index]!.evidence,
        ),
      );
      return;
    }
    case "record": {
      const [alias = "", name = "", status = "", ...evidence] = positional;
      if (
        !ALIAS.test(alias) ||
        !(MANUAL_CHECKS as readonly string[]).includes(name) ||
        !["pass", "fail"].includes(status)
      )
        throw new Error(
          `Usage: agent.ts record ALIAS CHECK pass|fail EVIDENCE, where CHECK is one of ${MANUAL_CHECKS.join(", ")}`,
        );
      recorder(directory(), "manual", alias)(
        name,
        status as CheckStatus,
        evidence.join(" ") || "manual",
      );
      return;
    }
    case "uninstalled": {
      requireAliases(positional, "agent.ts uninstalled ALIAS...");
      const run = directory();
      for (const alias of positional) await uninstalled(run, alias);
      return;
    }
    case "summarize":
      summarize(directory(), options.get("--date") ?? new Date().toISOString().slice(0, 10));
      return;
    default:
      console.log(
        readFileSync(fileURLToPath(import.meta.url), "utf8")
          .split("\n")
          .slice(1, 13)
          .join("\n"),
      );
      process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  });
