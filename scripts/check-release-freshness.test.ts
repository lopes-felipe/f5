import { describe, expect, it } from "vitest";
import {
  checkReleaseFreshness,
  quiet,
  type FreshnessDeps,
  type FreshnessJob,
} from "./check-release-freshness.ts";
import type { StableRequest } from "./release/release-candidate.ts";
import type { WorkflowRun } from "./release/release-github.ts";

const sha = (name: string) => name.padEnd(40, "0");
const BETA = sha("b");
const STABLE = sha("5");
const LATER = sha("c");
const NEWEST = sha("d");
const REQUEST = "6f1c2d3e-4b5a-4c6d-8e7f-0123456789ab";
const now = Date.parse("2026-12-01T16:00:00Z");
/** release-status.yml's fingerprint pattern. */
const ERROR_LINE = /(^|[^A-Za-z])([A-Z][A-Za-z]*)?Error( \[[A-Z_]+\])?: /;

interface Scenario {
  history?: string[];
  times?: Record<string, string>;
  requests?: StableRequest[];
  fail?: string;
  ciRun?: () => WorkflowRun | undefined;
  jobs?: FreshnessJob[];
}

function harness(scenario: Scenario = {}) {
  const history = scenario.history ?? [BETA, LATER, NEWEST];
  const times: Record<string, string> = {
    [BETA]: "2026-12-01T11:00:00Z",
    [STABLE]: "2026-12-01T11:30:00Z",
    [LATER]: "2026-12-01T11:33:48Z",
    [NEWEST]: "2026-12-01T15:29:10Z",
    ...scenario.times,
  };
  const logs: string[] = [];
  const gitCalls: string[][] = [];
  const deps: FreshnessDeps = {
    git: (args) => {
      gitCalls.push([...args]);
      if (scenario.fail && args[0] === scenario.fail) throw new Error(scenario.fail + " failed");
      if (args[0] === "fetch") return "";
      if (args[0] === "rev-parse") return history.at(-1)!;
      if (args[0] === "rev-list" && args[1] === "--first-parent")
        return history.toReversed().join("\n");
      if (args[0] === "rev-list") return args[3] === "v0.1.15-beta.53" ? BETA : sha("0");
      if (args[0] === "show") return times[args.at(-1)!]!;
      throw new Error("Unexpected git " + args.join(" "));
    },
    releases: () => [{ tag_name: "v0.1.15-beta.53", draft: false }],
    stableRequests: () => scenario.requests ?? [],
    acceptanceOnly: () => false,
    ciRun:
      scenario.ciRun ??
      ((source) =>
        ({
          id: 46679637705,
          head_sha: source,
          run_attempt: 2,
          status: "queued",
          conclusion: null,
        }) as WorkflowRun),
    jobs: () =>
      scenario.jobs ?? [
        { name: "static", status: "completed", created_at: "2026-12-01T15:29:15Z" },
        { name: "macos-profiles", status: "queued", created_at: "2026-12-01T15:29:15Z" },
        { name: "macos-desktop", status: "queued", created_at: "2026-12-01T15:30:00Z" },
      ],
    log: (message) => logs.push(message),
  };
  const run = (env: Record<string, string | undefined> = {}) =>
    checkReleaseFreshness({ RELEASE_AUTOMATION_MODE: "all", ...env }, deps, now);
  return { run, logs, gitCalls };
}

const stableRequest = (sourceSha = STABLE): StableRequest => ({
  version: "0.1.16",
  requestId: REQUEST,
  sourceSha,
});

describe("checkReleaseFreshness", () => {
  it("fails with one identity-only error line and logs the volatile details", () => {
    const { run, logs } = harness();
    let message = "";
    try {
      run();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(
      "Release publication stalled: main commit " +
        LATER.slice(0, 12) +
        " (merged 2026-12-01T11:33:48.000Z) has no published release after 180 minutes. " +
        "This run's log names the newest source and its CI run; older queued runs are superseded by ci-supersede.yml.",
    );
    expect(logs).toEqual([
      "Newest source " +
        NEWEST.slice(0, 12) +
        " CI run https://github.com/lopes-felipe/f5/actions/runs/46679637705 attempt 2 is queued",
      "2 of 3 jobs unfinished; oldest queued: macos-profiles since 2026-12-01T15:29:15.000Z",
    ]);
    for (const line of logs) expect(line).not.toMatch(ERROR_LINE);
  });

  it("keeps the error line identical while merges, reruns and job progress change", () => {
    const messages = [
      harness(),
      harness({
        history: [BETA, LATER, NEWEST, sha("e")],
        times: { [sha("e")]: "2026-12-01T15:50:00Z" },
      }),
      harness({ ciRun: () => undefined }),
      harness({ jobs: [] }),
    ].map(({ run }) => {
      try {
        run();
      } catch (error) {
        return (error as Error).message;
      }
      return "";
    });
    expect(new Set(messages).size).toBe(1);
  });

  it("stays green while the oldest unpublished commit is within the threshold", () => {
    const { run, logs } = harness();
    expect(() => run({ RELEASE_STALL_MINUTES: "300" })).not.toThrow();
    expect(logs).toEqual(["Release publication is current within 300 minutes."]);
  });

  it.each(["fetch", "rev-parse", "show"])(
    "warns instead of failing when git %s fails",
    (command) => {
      const { run, logs } = harness({ fail: command });
      expect(() => run()).not.toThrow();
      expect(logs).toEqual([
        "::warning::Release freshness could not be checked: " + command + " failed",
      ]);
    },
  );

  it("still reports the stall when CI diagnostics fail, without an error-shaped line", () => {
    const { run, logs } = harness({
      ciRun: () => {
        throw new TypeError("Error: HTTP 502");
      },
    });
    expect(() => run()).toThrow("Release publication stalled");
    expect(logs).toEqual(["CI diagnostics unavailable: error - HTTP 502"]);
    expect(logs[0]).not.toMatch(ERROR_LINE);
  });

  it("does not time a stable request held by beta mode", () => {
    const { run, logs } = harness({ history: [BETA, STABLE], requests: [stableRequest()] });
    expect(() => run({ RELEASE_AUTOMATION_MODE: "beta" })).not.toThrow();
    expect(logs).toEqual(["Release publication is current within 180 minutes."]);
  });

  it("names the stable request that holds later betas in beta mode", () => {
    const { run } = harness({ history: [BETA, STABLE, LATER], requests: [stableRequest()] });
    expect(() => run({ RELEASE_AUTOMATION_MODE: "beta" })).toThrow(
      "main commit " +
        LATER.slice(0, 12) +
        " (merged 2026-12-01T11:33:48.000Z) has no published release after 180 minutes; stable request " +
        REQUEST +
        " (0.1.16) holds later betas until all mode.",
    );
  });

  it("times a pending stable request in all mode, which can publish it", () => {
    const { run } = harness({ history: [BETA, STABLE], requests: [stableRequest()] });
    expect(() => run()).toThrow(
      "main commit " +
        STABLE.slice(0, 12) +
        " (merged 2026-12-01T11:30:00.000Z) has no published release after 180 minutes; stable request " +
        REQUEST +
        " (0.1.16) is pending.",
    );
  });

  it("does nothing in shadow mode", () => {
    const { run, gitCalls } = harness();
    expect(() => run({ RELEASE_AUTOMATION_MODE: undefined })).not.toThrow();
    expect(() => run({ RELEASE_AUTOMATION_MODE: "shadow" })).not.toThrow();
    expect(gitCalls).toEqual([]);
  });

  it("fails loudly on a malformed threshold", () => {
    const { run } = harness();
    expect(() => run({ RELEASE_STALL_MINUTES: "3h" })).toThrow("RELEASE_STALL_MINUTES");
  });
});

describe("quiet", () => {
  it.each([
    ["Error: boom", "error - boom"],
    ["gh failed: TypeError: x", "gh failed: Typeerror - x"],
    ["SystemError [ERR_X]: y", "Systemerror [ERR_X] - y"],
  ])("defuses %j", (input, output) => {
    expect(quiet(new Error(input))).toBe(output);
    expect(quiet(new Error(input))).not.toMatch(ERROR_LINE);
  });
});
