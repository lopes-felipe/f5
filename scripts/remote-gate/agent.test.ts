import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectRun,
  credentialLines,
  credentialPatternsEre,
  evaluateEgressSample,
  evaluateFootprint,
  FOOTPRINT_SCRIPT,
  gateVerdict,
  hostVerdict,
  MANUAL_CHECKS,
  parseArguments,
  parseIdleMinutes,
  parseTsv,
  redactor,
  REQUIRED_CHECKS,
  runDirectory,
  RUNTIME_PIDS_SCRIPT,
  runtimePids,
  settle,
  type CheckResult,
} from "./agent.ts";

const temporary: string[] = [];
const scratch = (prefix: string) => {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(directory);
  return directory;
};
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const rows = (phase: CheckResult["phase"], checks: readonly string[]): CheckResult[] =>
  checks.map((check) => ({ check, status: "pass", evidence: "", phase }));

const passing = (route: string, version = "0.1.15"): CheckResult[] => [
  { check: "route", status: "info", evidence: route, phase: "terminal" },
  { check: "host-key-policy", status: "pass", evidence: "yes", phase: "terminal" },
  { check: "runtime-version", status: "info", evidence: version, phase: "agent" },
  ...rows("terminal", REQUIRED_CHECKS.terminal),
  ...rows("agent", REQUIRED_CHECKS.agent),
  ...rows("manual", REQUIRED_CHECKS.manual),
];

describe("remote gate verdict", () => {
  it("passes only with every required check on a direct and a proxied host", () => {
    const direct = hostVerdict("box", passing("direct"));
    const proxied = hostVerdict("vm", passing("proxycommand"));
    expect(gateVerdict([direct, proxied])).toEqual({ verdict: "pass", reasons: [] });
    expect(gateVerdict([direct]).verdict).toBe("incomplete");
    expect(gateVerdict([direct]).reasons).toContain("No host behind a ProxyCommand or ProxyJump.");
    expect(gateVerdict([]).verdict).toBe("incomplete");
  });

  it("fails on a failed check and reports skipped ones as missing", () => {
    const verdict = hostVerdict("box", [
      ...passing("direct"),
      { check: "token-ps", status: "fail", evidence: "token=…", phase: "agent" },
      { check: "idle-egress", status: "skip", evidence: "", phase: "agent" },
    ]);
    expect(verdict.failed).toEqual(["token-ps"]);
    expect(verdict.missing).toEqual(["idle-egress"]);
    expect(gateVerdict([verdict, hostVerdict("vm", passing("proxyjump"))]).verdict).toBe("fail");
  });

  it("fails a host whose upload failed", () => {
    const verdict = hostVerdict("box", [
      ...passing("direct"),
      { check: "upload-throughput", status: "fail", evidence: "stream failed", phase: "terminal" },
    ]);
    expect(verdict.failed).toEqual(["upload-throughput"]);
  });

  it("accepts consented host keys", () => {
    const verdict = hostVerdict("vm", [
      ...passing("proxycommand"),
      { check: "host-key-policy", status: "info", evidence: "consent", phase: "terminal" },
    ]);
    expect(verdict.failed).toEqual([]);
    expect(verdict.missing).toEqual([]);
  });

  it("ignores rows from a phase that does not own the check", () => {
    const verdict = hostVerdict("box", [
      ...passing("direct"),
      { check: "token-ps", status: "fail", evidence: "token=…", phase: "agent" },
      { check: "glibc", status: "fail", evidence: "2.17", phase: "terminal" },
      // A manual record cannot clear automated failures.
      { check: "token-ps", status: "pass", evidence: "ok", phase: "manual" },
      { check: "glibc", status: "pass", evidence: "ok", phase: "agent" },
    ]);
    expect(verdict.failed).toEqual(["glibc", "token-ps"]);
  });

  it("requires one runtime version across hosts", () => {
    const result = gateVerdict([
      hostVerdict("box", passing("direct", "0.1.15")),
      hostVerdict("vm", passing("proxycommand", "0.1.14")),
    ]);
    expect(result.verdict).toBe("incomplete");
    expect(result.reasons[0]).toContain("different runtime versions");
  });

  it("parses TSV results and treats unknown statuses as failures", () => {
    expect(parseTsv("disk\tpass\t9 GB free\nglibc\tmaybe\t2.17\n", "terminal")).toEqual([
      { check: "disk", status: "pass", evidence: "9 GB free", phase: "terminal" },
      { check: "glibc", status: "fail", evidence: "2.17", phase: "terminal" },
    ]);
  });

  it("lists the checks that stay manual", () => {
    expect(MANUAL_CHECKS).toContain("install-egress");
    expect(MANUAL_CHECKS).toContain("workstation-policy");
  });
});

describe("credential patterns", () => {
  const token = "0123456789abcdef".repeat(4);

  it("flags F5's real header and token shapes", () => {
    expect(
      credentialLines(
        [
          `curl -H "authorization: Bearer ${token}" http://127.0.0.1:1/`,
          "node server.js --token=abcdefghijklmnop",
          "node server.js --auth-token abcdefghijklmnop",
          "export T3CODE_AUTH_TOKEN=x",
          "export F5_AUTH_TOKEN=x",
          `echo ${token}`,
        ].join("\n"),
      ),
    ).toHaveLength(6);
  });

  it("does not flag runtime paths that contain digests", () => {
    expect(
      credentialLines(
        [
          `/home/u/.f5/remote/layers/${token}/bin/node /home/u/.f5/remote/app/server.js`,
          "/home/u/.f5/remote/cli/versions/1.0.0/runtime/node launcher.cjs serve",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("produces EREs that are safe inside single quotes and match the same lines", () => {
    const patterns = credentialPatternsEre();
    for (const pattern of patterns) {
      expect(pattern).not.toContain("'");
      expect(pattern).not.toContain("\\");
    }
    if (process.platform === "win32") return;
    const sample = `authorization: Bearer ${token}\n/home/u/.f5/remote/layers/${token}/bin/node\n`;
    const result = spawnSync("grep", ["-ciE", ...patterns.flatMap((p) => ["-e", p])], {
      input: sample,
      encoding: "utf8",
    });
    expect(result.stdout.trim()).toBe("1");
  });
});

describe("footprint", () => {
  const listing = (entries: readonly string[], extra: readonly string[] = []) =>
    settle(0, ["uid 1000", ...entries, "size 2048", ...extra, "end"].join("\n") + "\n", "");

  it("passes a realistic private tree, including the 0600 token", () => {
    const result = evaluateFootprint(
      listing([
        "entry 41c0 1000 /home/u/.f5/remote",
        "entry 8180 1000 /home/u/.f5/remote/token",
        "entry 41c0 1000 /home/u/.f5/remote/run",
        "entry 8180 1000 /home/u/.f5/remote/run/server.json",
        "entry 81c0 1000 /home/u/.f5/remote/bin/f5-remote-0.1.15",
      ]),
    );
    expect(result).toEqual({ status: "pass", evidence: "5 entries private to the owner, 2 MB" });
  });

  it("fails loose modes deep in the tree, foreign owners and symlinks", () => {
    const result = evaluateFootprint(
      listing([
        "entry 41c0 1000 /home/u/.f5/remote",
        "entry 81a4 1000 /home/u/.f5/remote/run/server.json",
        "entry 41c0 0 /home/u/.f5/remote/state",
        "entry a1ff 1000 /home/u/.f5/remote/bin/f5-remote-x",
      ]),
    );
    expect(result.status).toBe("fail");
    expect(result.evidence).toContain("~/.f5/remote/run/server.json (644)");
    expect(result.evidence).toContain("~/.f5/remote/state (owner 0)");
    expect(result.evidence).toContain("~/.f5/remote/bin/f5-remote-x (symlink)");
    expect(result.evidence).not.toContain("/home/u");
  });

  it("fails a missing directory, an SSH failure and an empty listing", () => {
    expect(evaluateFootprint(settle(0, "missing\n", "")).evidence).toContain("is missing");
    expect(evaluateFootprint(settle(255, "", "Connection closed")).evidence).toContain(
      "Connection closed",
    );
    expect(evaluateFootprint(listing([])).evidence).toContain("empty");
  });

  it.skipIf(process.platform !== "linux")("reads a real tree through sh", () => {
    const home = scratch("gate-home-");
    const root = join(home, ".f5/remote");
    mkdirSync(join(root, "run"), { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    writeFileSync(join(root, "token"), "x", { mode: 0o600 });
    writeFileSync(join(root, "run/server.json"), "{}", { mode: 0o644 });
    const run = () => {
      const result = spawnSync("sh", ["-s"], {
        input: FOOTPRINT_SCRIPT,
        env: { ...process.env, HOME: home },
        encoding: "utf8",
      });
      return evaluateFootprint(settle(result.status, result.stdout, result.stderr));
    };
    expect(run().evidence).toContain("~/.f5/remote/run/server.json (644)");
    chmodSync(join(root, "run/server.json"), 0o600);
    expect(run().status).toBe("pass");
  });
});

describe("idle egress", () => {
  const sample = (lines: readonly string[]) => settle(0, [...lines, "end"].join("\n") + "\n", "");

  it("rejects idle periods that are not a whole hour or more", () => {
    expect(parseIdleMinutes(undefined)).toBeUndefined();
    expect(parseIdleMinutes("60")).toBe(60);
    for (const value of ["abc", "1", "59", "60.5", ""])
      expect(() => parseIdleMinutes(value)).toThrow("at least 60");
  });

  it("fails samples without a runtime process, without ss, or over a broken connection", () => {
    expect(evaluateEgressSample(sample([])).error).toContain("No F5 runtime process");
    expect(evaluateEgressSample(sample(["pid 10", "NO_SS"])).error).toContain("ss");
    expect(evaluateEgressSample(settle(255, "", "Connection reset")).error).toContain(
      "Connection reset",
    );
    // A sample cut off before its end line is not a clean observation.
    expect(evaluateEgressSample(settle(0, "pid 10\n", "")).error).toBeDefined();
  });

  it("keeps loopback, including IPv4-mapped, and reports other peers of F5 processes", () => {
    const result = evaluateEgressSample(
      sample([
        "pid 10",
        'conn 127.0.0.1:5000 0 0 127.0.0.1:41000 127.0.0.1:5000 users:(("node",pid=10,fd=20))',
        'conn [::ffff:127.0.0.1]:5000 0 0 x [::ffff:127.0.0.1]:5000 users:(("node",pid=10,fd=21))',
        'conn [::1]:5000 0 0 x [::1]:5000 users:(("node",pid=10,fd=22))',
        'conn 203.0.113.9:443 0 0 x 203.0.113.9:443 users:(("node",pid=10,fd=23))',
        'conn 198.51.100.1:443 0 0 x 198.51.100.1:443 users:(("curl",pid=99,fd=3))',
      ]),
    );
    expect(result).toEqual({ pids: ["10"], peers: ["203.0.113.9:443"] });
  });

  it.skipIf(!existsSync("/proc/self/exe"))(
    "finds runtime processes by executable, not the shell running the check",
    async () => {
      const home = scratch("gate-home-");
      const bin = join(home, ".f5/remote/bin");
      mkdirSync(bin, { recursive: true });
      const sleeper = join(bin, "sleep");
      copyFileSync(realpathSync("/bin/sleep"), sleeper);
      chmodSync(sleeper, 0o700);
      const child = spawn(sleeper, ["30"]);
      try {
        await vi.waitFor(() =>
          expect(readlinkSync(`/proc/${child.pid}/exe`)).toBe(realpathSync(sleeper)),
        );
        const result = spawnSync("sh", ["-s"], {
          input: RUNTIME_PIDS_SCRIPT,
          env: { ...process.env, HOME: home },
          encoding: "utf8",
        });
        expect(runtimePids(result.stdout)).toEqual([String(child.pid)]);
      } finally {
        child.kill();
      }
    },
  );
});

describe("runs and records", () => {
  it("reads only the selected run and ignores stray files", () => {
    const gate = scratch("gate-");
    const old = join(gate, "results/20261101T000000Z");
    const current = join(gate, "results/20261202T000000Z");
    mkdirSync(old, { recursive: true });
    mkdirSync(current, { recursive: true });
    writeFileSync(join(old, "manual-box.tsv"), "provider-turn\tpass\told build\n");
    writeFileSync(join(current, "terminal-box.tsv"), "glibc\tpass\tglibc 2.35\n");
    writeFileSync(join(current, "agent-box.tsv.bak"), "token-ps\tpass\tx\n");
    writeFileSync(join(current, "notes.tsv"), "x\tpass\ty\n");
    writeFileSync(join(gate, "current-run"), "20261202T000000Z\n");
    const directory = runDirectory(gate, undefined);
    expect(directory).toBe(current);
    const results = collectRun(directory);
    expect([...results.keys()]).toEqual(["box"]);
    expect(results.get("box")?.map((result) => result.check)).toEqual(["glibc"]);
    expect(runDirectory(gate, "20261101T000000Z")).toBe(old);
    expect(() => runDirectory(gate, "../x")).toThrow("Invalid run id");
    expect(() => runDirectory(scratch("gate-"), undefined)).toThrow("terminal.sh first");
  });

  it("parses --name value and --name=value", () => {
    const parsed = parseArguments(["box", "--idle-minutes=60", "vm", "--run", "r1"]);
    expect(parsed.positional).toEqual(["box", "vm"]);
    expect(Object.fromEntries(parsed.options)).toEqual({ "--idle-minutes": "60", "--run": "r1" });
    expect(() => parseArguments(["box", "--run"])).toThrow("needs a value");
  });
});

describe("redaction", () => {
  it("redacts evidence without touching check names or unrelated words", () => {
    const redact = redactor(
      new Map([
        ["host", "host-1"],
        ["host.example", "host-2"],
      ]),
      ["alice", "ab", "gw.internal"],
    );
    expect(redact("ssh: connect to host host.example port 22: 203.0.113.5")).toBe(
      "ssh: connect to host-1 host-2 port 22: <ip>",
    );
    // Check names inside evidence keep their shape; too-short identifiers are left alone.
    expect(redact("alice@host via gw.internal: host-tools ok, ab /dev/null")).toBe(
      "<redacted>@host-1 via <redacted>: host-tools ok, ab /dev/null",
    );
    expect(redact("peers [2001:db8::1]:443 and 198.51.100.7:443, local 127.0.0.1")).toBe(
      "peers <ip>:443 and <ip>:443, local 127.0.0.1",
    );
    expect(redact("[::1]:5000 at 12:30:00")).toBe("[::1]:5000 at 12:30:00");
  });
});

describe.skipIf(process.platform === "win32")("terminal.sh", () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "terminal.sh");
  const facts = [
    "platform Linux x86_64",
    "glibc glibc 2.35",
    "free 9000000",
    "tool flock",
    "tool sha256sum",
    "tool curl",
    "tool gnu-tar",
    "end",
  ];
  const run = (env: Record<string, string>) => {
    const gate = scratch("gate-");
    const bin = scratch("gate-bin-");
    // A stand-in ssh that warns on stderr like a first contact under accept-new.
    writeFileSync(
      join(bin, "ssh"),
      [
        "#!/bin/sh",
        'case "$1" in',
        '  -V) echo "OpenSSH_9.6p1, OpenSSL 3.0.13" >&2; exit 0 ;;',
        "  -G) printf 'hostname 203.0.113.5\\nuser alice\\nstricthostkeychecking accept-new\\nproxycommand NONE\\n'; exit 0 ;;",
        "esac",
        'for arg in "$@"; do last=$arg; done',
        "echo \"Warning: Permanently added 'box' (ED25519) to the list of known hosts.\" >&2",
        'case "$last" in',
        '  "printf ok") printf ok ;;',
        '  -s) cat >/dev/null; printf "%s\\n" "$FAKE_FACTS" ;;',
        '  "cat >/dev/null") cat >/dev/null; [ -z "${FAKE_UPLOAD_FAIL:-}" ] ;;',
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
    const result = spawnSync("bash", [script, "box"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        F5_REMOTE_GATE_DIR: gate,
        F5_REMOTE_GATE_RUN: "run-a",
        F5_REMOTE_GATE_UPLOAD_MB: "1",
        F5_REMOTE_GATE_NO_PROMPT: "1",
        FAKE_FACTS: facts.join("\n"),
        ...env,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const directory = join(gate, "results/run-a");
    const results = new Map(
      parseTsv(readFileSync(join(directory, "terminal-box.tsv"), "utf8"), "terminal").map((row) => [
        row.check,
        row,
      ]),
    );
    return { gate, directory, results };
  };

  it("passes a healthy host despite ssh warnings and records the run", () => {
    const { gate, directory, results } = run({});
    for (const check of [
      "batch-login",
      "platform",
      "glibc",
      "disk",
      "host-tools",
      "upload-throughput",
      "host-key-policy",
    ])
      expect(results.get(check)?.status, check).toBe("pass");
    expect(results.get("route")?.evidence).toBe("direct");
    expect(results.get("sleep-resume-turn")?.status).toBe("skip");
    expect(readFileSync(join(gate, "current-run"), "utf8").trim()).toBe("run-a");
    expect(readFileSync(join(directory, "identity-box.txt"), "utf8")).toContain("203.0.113.5");
  });

  it("names each missing tool and fails a broken upload", () => {
    const { results } = run({
      FAKE_FACTS: facts.filter((line) => line !== "tool gnu-tar").join("\n"),
      FAKE_UPLOAD_FAIL: "1",
    });
    expect(results.get("host-tools")).toMatchObject({ status: "fail" });
    expect(results.get("host-tools")?.evidence).toContain("gnu-tar");
    expect(results.get("upload-throughput")?.status).toBe("fail");
  });
});
