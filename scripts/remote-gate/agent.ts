#!/usr/bin/env node
// Remote environments release gate, agent phase. Run from an F5 agent shell after the user ran
// scripts/remote-gate/terminal.sh in Terminal for the same aliases.
//
//   node scripts/remote-gate/agent.ts check ALIAS... [--idle-minutes N]   host-side checks
//   node scripts/remote-gate/agent.ts record ALIAS CHECK pass|fail|skip EVIDENCE
//   node scripts/remote-gate/agent.ts uninstalled ALIAS                    residue after uninstall
//   node scripts/remote-gate/agent.ts summarize [--date YYYY-MM-DD]        write the gate record
//
// Results share $F5_REMOTE_GATE_DIR (default ~/.f5-remote-gate)/results with the Terminal phase.
// `summarize` writes docs/computer-certification/<date>-remote-environment-gate.json.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type CheckStatus = "pass" | "fail" | "info" | "skip";
export interface CheckResult {
  readonly check: string;
  readonly status: CheckStatus;
  readonly evidence: string;
  readonly phase: "terminal" | "agent";
}

/** Checks every host must pass. `host-key-policy` may also be `info` (consent given). */
export const REQUIRED_CHECKS = {
  terminal: [
    "openssh-version",
    "batch-login",
    "platform",
    "glibc",
    "disk",
    "host-tools",
    "sleep-resume-reconnect",
    "sleep-resume-turn",
  ],
  agent: [
    "runtime-status",
    "footprint-modes",
    "token-ps",
    "token-history",
    "idle-egress",
    "provider-turn",
    "terminal",
    "diff",
    "update-path",
    "failure-modes",
    "workspace-guards",
    "uninstall-residue",
  ],
} as const;

/**
 * Manual checks the agent records with `record` after driving the desktop app:
 * - provider-turn, terminal, diff: run each in a remote project.
 * - update-path: connect to a runtime from an older protocol inside the window, then below it.
 * - failure-modes: a stopped host, an expired SSH login, an unknown host key and the retry cap.
 * - workspace-guards: the mixed sidebar, and local-only actions disabled for remote projects.
 */
export const MANUAL_CHECKS = [
  "provider-turn",
  "terminal",
  "diff",
  "update-path",
  "failure-modes",
  "workspace-guards",
] as const;

const ALIAS = /^[A-Za-z0-9._@-]+$/u;
const gateDir = () => process.env.F5_REMOTE_GATE_DIR ?? join(homedir(), ".f5-remote-gate");
const resultsDir = () => join(gateDir(), "results");

export function parseTsv(text: string, phase: CheckResult["phase"]): CheckResult[] {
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

/** The latest result per check wins, so a rerun or a later `record` replaces earlier ones. */
function latest(results: readonly CheckResult[]): Map<string, CheckResult> {
  return new Map(results.map((result) => [result.check, result]));
}

export interface HostVerdict {
  readonly alias: string;
  readonly route: string;
  readonly missing: readonly string[];
  readonly failed: readonly string[];
  readonly checks: readonly CheckResult[];
}

export function hostVerdict(alias: string, results: readonly CheckResult[]): HostVerdict {
  const byCheck = latest(results);
  const missing: string[] = [];
  const failed: string[] = [];
  for (const check of [...REQUIRED_CHECKS.terminal, ...REQUIRED_CHECKS.agent]) {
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
    missing,
    failed,
    checks: [...byCheck.values()],
  };
}

/** Pass needs every required check on every host, and a direct and a proxied route. */
export function gateVerdict(hosts: readonly HostVerdict[]): {
  readonly verdict: "pass" | "fail" | "incomplete";
  readonly reasons: readonly string[];
} {
  const reasons: string[] = [];
  for (const host of hosts) {
    if (host.failed.length) reasons.push(`${host.alias} failed: ${host.failed.join(", ")}`);
    if (host.missing.length) reasons.push(`${host.alias} is missing: ${host.missing.join(", ")}`);
  }
  if (!hosts.some((host) => host.route === "direct"))
    reasons.push("No host on a direct SSH route.");
  if (!hosts.some((host) => host.route !== "direct" && host.route !== "unknown"))
    reasons.push("No host behind a ProxyCommand or ProxyJump.");
  const failed = hosts.some((host) => host.failed.length);
  return { verdict: failed ? "fail" : reasons.length ? "incomplete" : "pass", reasons };
}

/** Process arguments or history lines that look like they carry a credential. */
export function credentialLines(text: string): string[] {
  return text
    .split("\n")
    .filter((line) =>
      /(token|secret|password|authorization)\s*[=:]\s*\S{12,}|--token[= ]\S{12,}|F5_[A-Z_]*TOKEN=\S+/iu.test(
        line,
      ),
    );
}

function ssh(alias: string, script: string, timeoutMs = 60_000) {
  const result = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "--", alias, script],
    {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  return { ok: result.status === 0, out: result.stdout ?? "", err: result.stderr ?? "" };
}

function recorder(alias: string) {
  mkdirSync(resultsDir(), { recursive: true });
  const file = join(resultsDir(), `agent-${alias}.tsv`);
  return (check: string, status: CheckStatus, evidence: string) => {
    appendFileSync(file, `${check}\t${status}\t${evidence.replace(/[\t\n]+/gu, " ").trim()}\n`);
    console.log(`[${status}] ${check}: ${evidence}`);
  };
}

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function check(alias: string, idleMinutes: number) {
  const record = recorder(alias);
  console.log(`== ${alias}`);
  const status = ssh(
    alias,
    'for f in "$HOME"/.f5/remote/bin/f5-remote-*; do [ -x "$f" ] && "$f" status; done',
  );
  const report = status.out.trim().split("\n").filter(Boolean).at(-1);
  try {
    const parsed = JSON.parse(report ?? "") as { version?: string | null; layers?: unknown[] };
    record(
      "runtime-status",
      parsed.version ? "pass" : "fail",
      `version ${parsed.version ?? "none"}, ${parsed.layers?.length ?? 0} base layer(s)`,
    );
  } catch {
    record(
      "runtime-status",
      "fail",
      status.err.trim() || "No bootstrap status. Connect from F5 first.",
    );
  }

  const modes = ssh(
    alias,
    'cd "$HOME/.f5/remote" 2>/dev/null || exit 3; stat -c "%a %u %n" . * 2>/dev/null; echo "uid $(id -u)"; du -sk . | cut -f1',
  );
  if (!modes.ok) record("footprint-modes", "fail", "~/.f5/remote is missing");
  else {
    const lines = modes.out.trim().split("\n");
    const uid = lines.find((line) => line.startsWith("uid "))?.slice(4);
    const kilobytes = lines.at(-1);
    const loose = lines.filter(
      (line) =>
        /^\d+ \d+ /u.test(line) && !line.startsWith("700 ") && !/\.json$|f5-remote-/u.test(line),
    );
    const foreign = lines.filter((line) => /^\d+ \d+ /u.test(line) && line.split(" ")[1] !== uid);
    record(
      "footprint-modes",
      loose.length || foreign.length ? "fail" : "pass",
      loose.length || foreign.length
        ? `Unexpected modes or owners: ${[...loose, ...foreign].join("; ")}`
        : `Private directories, ${Math.round(Number(kilobytes) / 1024)} MB under ~/.f5/remote`,
    );
  }

  const processes = ssh(alias, 'ps -u "$(id -u)" -o args= 2>/dev/null');
  const exposed = credentialLines(processes.out);
  const f5Processes = processes.out.split("\n").filter((line) => line.includes("/.f5/remote/"));
  record(
    "token-ps",
    exposed.length ? "fail" : processes.ok ? "pass" : "fail",
    exposed.length
      ? `${exposed.length} process argument line(s) look like credentials`
      : `${f5Processes.length} F5 process(es); no credential-like arguments`,
  );

  const history = ssh(
    alias,
    'cat "$HOME/.bash_history" "$HOME/.zsh_history" "$HOME/.local/share/fish/fish_history" 2>/dev/null; true',
  );
  const leaked = credentialLines(history.out).filter((line) => /f5|remote-host/iu.test(line));
  record(
    "token-history",
    leaked.length ? "fail" : "pass",
    leaked.length
      ? `${leaked.length} history line(s) mention F5 with a credential`
      : "No F5 credential in shell history",
  );

  if (idleMinutes <= 0)
    record("idle-egress", "skip", "Run with --idle-minutes 60 to observe an idle hour");
  else {
    const peers = new Set<string>();
    const samples = Math.max(1, Math.round((idleMinutes * 60) / 30));
    let inconclusive = "";
    for (let sample = 0; sample < samples; sample++) {
      const snapshot = ssh(
        alias,
        'pids=$(pgrep -u "$(id -u)" -f "/.f5/remote/" | tr "\\n" "|"); command -v ss >/dev/null || { echo NO_SS; exit; }; [ -n "$pids" ] && ss -tnpH state established 2>/dev/null | grep -E "pid=(${pids%|})," || true',
      );
      if (snapshot.out.includes("NO_SS")) {
        inconclusive = "ss is not installed on the host";
        break;
      }
      for (const line of snapshot.out.split("\n").filter(Boolean)) {
        const peer = line.trim().split(/\s+/u)[3] ?? "";
        if (!/^(127\.|\[::1\]|::1)/u.test(peer)) peers.add(peer);
      }
      if (sample < samples - 1) await sleep(30_000);
    }
    record(
      "idle-egress",
      inconclusive ? "fail" : peers.size ? "fail" : "pass",
      inconclusive ||
        (peers.size
          ? `F5 processes held non-loopback connections: ${[...peers].join(", ")}`
          : `No non-loopback F5 connections over ${idleMinutes} min (${samples} samples)`),
    );
  }
}

function uninstalled(alias: string) {
  const record = recorder(alias);
  const residue = ssh(
    alias,
    'test -e "$HOME/.f5/remote" && echo "remote directory"; pgrep -u "$(id -u)" -f "/.f5/remote/" >/dev/null && echo "running processes"; true',
  );
  const found = residue.out.trim().split("\n").filter(Boolean);
  record(
    "uninstall-residue",
    residue.ok && !found.length ? "pass" : "fail",
    found.length ? `Left behind: ${found.join(", ")}` : "No ~/.f5/remote and no F5 processes",
  );
}

function summarize(date: string) {
  const files = readdirSync(resultsDir()).filter((name) => name.endsWith(".tsv"));
  const aliases = [
    ...new Set(files.map((name) => name.replace(/^(terminal|agent)-|\.tsv$/gu, ""))),
  ];
  // Aliases are the user's SSH config names and the record is committed, so hosts become
  // host-1, host-2, ... everywhere, including inside evidence.
  const hosts = aliases.map((alias, index) => {
    const name = `host-${index + 1}`;
    console.log(`${name} is ${alias}`);
    const read = (phase: CheckResult["phase"]) => {
      try {
        const text = readFileSync(join(resultsDir(), `${phase}-${alias}.tsv`), "utf8");
        return parseTsv(text.split(alias).join(name), phase);
      } catch {
        return [];
      }
    };
    return hostVerdict(name, [...read("terminal"), ...read("agent")]);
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

async function main(args: readonly string[]) {
  const [command, ...rest] = args;
  const option = (name: string) => {
    const index = rest.indexOf(name);
    return index < 0 ? undefined : rest[index + 1];
  };
  const aliases = rest.filter(
    (value, index) => !value.startsWith("--") && !rest[index - 1]?.startsWith("--"),
  );
  switch (command) {
    case "check": {
      const idle = Number(option("--idle-minutes") ?? "0");
      for (const alias of aliases) {
        if (!ALIAS.test(alias)) throw new Error(`Invalid alias: ${alias}`);
        await check(alias, idle);
      }
      return;
    }
    case "record": {
      const [alias = "", name = "", status = "", ...evidence] = rest;
      if (!ALIAS.test(alias) || !["pass", "fail", "skip"].includes(status) || !name)
        throw new Error("Usage: agent.ts record ALIAS CHECK pass|fail|skip EVIDENCE");
      recorder(alias)(name, status as CheckStatus, evidence.join(" ") || "manual");
      return;
    }
    case "uninstalled":
      for (const alias of aliases) {
        if (!ALIAS.test(alias)) throw new Error(`Invalid alias: ${alias}`);
        uninstalled(alias);
      }
      return;
    case "summarize":
      summarize(option("--date") ?? new Date().toISOString().slice(0, 10));
      return;
    default:
      console.log(
        readFileSync(fileURLToPath(import.meta.url), "utf8")
          .split("\n")
          .slice(1, 11)
          .join("\n"),
      );
      process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2));
