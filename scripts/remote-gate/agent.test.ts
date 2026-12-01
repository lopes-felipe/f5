import { describe, expect, it } from "vitest";
import {
  credentialLines,
  gateVerdict,
  hostVerdict,
  parseTsv,
  REQUIRED_CHECKS,
  type CheckResult,
} from "./agent.ts";

const passing = (route: string): CheckResult[] => [
  { check: "route", status: "info", evidence: route, phase: "terminal" },
  { check: "host-key-policy", status: "pass", evidence: "yes", phase: "terminal" },
  ...REQUIRED_CHECKS.terminal.map((check) => ({
    check,
    status: "pass" as const,
    evidence: "",
    phase: "terminal" as const,
  })),
  ...REQUIRED_CHECKS.agent.map((check) => ({
    check,
    status: "pass" as const,
    evidence: "",
    phase: "agent" as const,
  })),
];

describe("remote gate verdict", () => {
  it("passes only with every required check on a direct and a proxied host", () => {
    const direct = hostVerdict("box", passing("direct"));
    const proxied = hostVerdict("vm", passing("proxycommand"));
    expect(gateVerdict([direct, proxied])).toEqual({ verdict: "pass", reasons: [] });
    expect(gateVerdict([direct]).verdict).toBe("incomplete");
    expect(gateVerdict([direct]).reasons).toContain("No host behind a ProxyCommand or ProxyJump.");
  });

  it("fails on a failed check and reports skipped ones as missing", () => {
    const results = passing("direct");
    const verdict = hostVerdict("box", [
      ...results,
      { check: "token-ps", status: "fail", evidence: "token=…", phase: "agent" },
      { check: "idle-egress", status: "skip", evidence: "", phase: "agent" },
    ]);
    expect(verdict.failed).toEqual(["token-ps"]);
    expect(verdict.missing).toEqual(["idle-egress"]);
    expect(gateVerdict([verdict, hostVerdict("vm", passing("proxyjump"))]).verdict).toBe("fail");
  });

  it("lets a later record replace an earlier result and accepts consented host keys", () => {
    const verdict = hostVerdict("vm", [
      ...passing("proxycommand"),
      { check: "host-key-policy", status: "info", evidence: "consent", phase: "terminal" },
    ]);
    expect(verdict.failed).toEqual([]);
    expect(verdict.missing).toEqual([]);
  });

  it("parses TSV results and treats unknown statuses as failures", () => {
    expect(parseTsv("disk\tpass\t9 GB free\nglibc\tmaybe\t2.17\n", "terminal")).toEqual([
      { check: "disk", status: "pass", evidence: "9 GB free", phase: "terminal" },
      { check: "glibc", status: "fail", evidence: "2.17", phase: "terminal" },
    ]);
  });
});

it("flags credential-looking process arguments and history lines", () => {
  expect(
    credentialLines(
      [
        "/home/u/.f5/remote/cli/versions/1.0.0/runtime/node launcher.cjs serve",
        "node server.js --token=abcdefghijklmnop",
        "curl -H authorization: Bearer-abcdefghijklmnop",
        "export F5_AUTH_TOKEN=x",
      ].join("\n"),
    ),
  ).toHaveLength(3);
});
