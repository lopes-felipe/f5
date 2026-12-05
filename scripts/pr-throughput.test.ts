import { describe, expect, it } from "vitest";
import type { Gh } from "./lib/github-cli.ts";
import {
  ciWallMinutes,
  daysBetween,
  formatReport,
  latestGateStatus,
  parseArgs,
  percentile,
  readCiFacts,
  readMergedPullRequests,
  summarize,
  type CiFacts,
  type CiRunTiming,
  type CommitStatus,
  type MergedPullRequest,
} from "./pr-throughput.ts";

const pull = (
  number: number,
  lines: number,
  hours: number,
  labels: string[] = [],
  filesTruncated = false,
): MergedPullRequest => ({
  number,
  createdAt: "2026-12-01T00:00:00Z",
  mergedAt: new Date(Date.parse("2026-12-01T00:00:00Z") + hours * 3_600_000).toISOString(),
  headSha: `sha${number}`,
  files: [
    { path: "apps/web/src/a.ts", additions: lines, deletions: 0 },
    { path: "apps/web/src/a.test.ts", additions: 999, deletions: 0 },
  ],
  filesTruncated,
  changedFiles: 2,
  labels,
});

const at = (time: string) => `2026-12-01T${time}:00Z`;
const ciRun = (start: string, end: string, status = "completed"): CiRunTiming => ({
  startedAt: at(start),
  updatedAt: at(end),
  status,
});
const gate = (state: string, time: string, description = "x"): CommitStatus => ({
  context: "Review gate",
  state,
  description,
  createdAt: at(time),
});

describe("statistics", () => {
  it("uses nearest-rank percentiles", () => {
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([5, 1, 3], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2);
  });

  it("lists every UTC day inclusively", () => {
    expect(daysBetween("2026-11-30", "2026-12-02")).toEqual([
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
    ]);
    expect(daysBetween("2026-12-02", "2026-12-02")).toEqual(["2026-12-02"]);
  });
});

describe("CI timings", () => {
  it("spans CI runs from the first attempt's start to the last completion", () => {
    expect(ciWallMinutes([ciRun("10:00", "10:12"), ciRun("10:05", "10:20")])).toBe(20);
    // An unfinished run still moves the start, but not the end.
    expect(ciWallMinutes([ciRun("09:50", "11:00", "in_progress"), ciRun("10:00", "10:10")])).toBe(
      20,
    );
    expect(ciWallMinutes([ciRun("10:00", "10:10", "queued")])).toBeNull();
    expect(ciWallMinutes([])).toBeNull();
  });

  it("reads the latest review gate verdict, ignoring pending and other contexts", () => {
    expect(
      latestGateStatus([
        gate("failure", "10:00"),
        gate("success", "11:00"),
        gate("pending", "12:00"),
      ])?.state,
    ).toBe("success");
    expect(
      latestGateStatus([
        { context: "ci", state: "success", description: null, createdAt: at("10:00") },
      ]),
    ).toBeNull();
  });
});

describe("summarize", () => {
  it("reports throughput, size, time to merge, CI wall time and gate outcomes", () => {
    const pulls = [
      pull(1, 40, 2),
      pull(2, 100, 4, ["review:human"]),
      pull(3, 900, 30),
      pull(4, 5000, 1, [], true),
    ];
    const ci = new Map<number, CiFacts>([
      [
        1,
        { runs: [ciRun("10:00", "10:10")], statuses: [gate("success", "13:00", "CodeRabbit ok")] },
      ],
      [
        2,
        {
          runs: [ciRun("10:00", "10:30")],
          statuses: [
            gate("failure", "10:00"),
            gate("success", "12:00", "Reviewed by lopes-felipe"),
          ],
        },
      ],
      [3, { runs: [], statuses: [gate("failure", "10:00")] }],
    ]);
    const report = summarize("o/r", "main", "2026-12-01", "2026-12-04", pulls, ci);
    expect(report).toEqual({
      repository: "o/r",
      base: "main",
      since: "2026-12-01",
      until: "2026-12-04",
      days: 4,
      merged: 4,
      mergesPerDay: 1,
      effectiveLines: { median: 100, p90: 900 },
      sizeExcluded: 1,
      changedFiles: { median: 2, p90: 2 },
      hoursToMerge: { median: 2, p90: 30 },
      mergedWithHumanLabelShare: 0.25,
      ci: {
        measured: 2,
        wallMinutes: { median: 10, p90: 30 },
        reviewGatePassRate: 0.667,
        humanApprovalShare: 0.333,
      },
    });
    const text = formatReport(report);
    expect(text).toContain("o/r into main");
    expect(text).toContain("Merged PRs:          4 (1/day)");
    expect(text).toContain("(1 PRs over 3,000 files left out)");
    expect(text).toContain("CI wall time:        median 10 min, p90 30 min (2 PRs measured)");
    expect(text).toContain("Passed by a human:   33.3%");
    expect(summarize("o/r", "main", "2026-12-01", "2026-12-01", []).ci).toBeUndefined();
  });
});

describe("GitHub reads", () => {
  const node = (number: number, truncated = false) => ({
    number,
    createdAt: "2026-12-01T00:00:00Z",
    mergedAt: "2026-12-01T01:00:00Z",
    headRefOid: `sha${number}`,
    changedFiles: 1,
    labels: { nodes: [{ name: "size:S" }] },
    files: {
      pageInfo: { hasNextPage: truncated },
      nodes: [{ path: "a.ts", additions: 1, deletions: 0 }],
    },
  });

  it("queries PRs merged into the base one day at a time, pages search and files", async () => {
    const queries: string[] = [];
    const gh: Gh = async (args) => {
      if (args.some((arg) => arg.includes("/pulls/2/files"))) {
        return JSON.stringify([
          [{ filename: "a.ts", additions: 1, deletions: 0 }],
          [{ filename: "b.ts", additions: 2, deletions: 0 }],
        ]);
      }
      const q = args.find((arg) => arg.startsWith("q="))!;
      const after = args.find((arg) => arg.startsWith("after="));
      queries.push(`${q}${after ? ` ${after}` : ""}`);
      const firstPage = q.endsWith("2026-12-01") && !after;
      return JSON.stringify({
        data: {
          search: {
            issueCount: 2,
            pageInfo: { hasNextPage: firstPage, endCursor: firstPage ? "c1" : null },
            nodes: q.endsWith("2026-12-01") ? [firstPage ? node(1) : node(2, true), {}] : [],
          },
        },
      });
    };
    const pulls = await readMergedPullRequests("o/r", "main", "2026-12-01", "2026-12-02", gh);
    expect(queries).toEqual([
      "q=repo:o/r is:pr is:merged base:main merged:2026-12-01",
      "q=repo:o/r is:pr is:merged base:main merged:2026-12-01 after=c1",
      "q=repo:o/r is:pr is:merged base:main merged:2026-12-02",
    ]);
    expect(pulls.map((p) => [p.number, p.headSha, p.filesTruncated, p.files.length])).toEqual([
      [1, "sha1", false, 1],
      [2, "sha2", false, 2],
    ]);
  });

  it("fails on a day that reaches the search cap", async () => {
    const gh: Gh = async () =>
      JSON.stringify({
        data: {
          search: { issueCount: 1000, pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [] },
        },
      });
    await expect(
      readMergedPullRequests("o/r", "main", "2026-12-01", "2026-12-01", gh),
    ).rejects.toThrow("2026-12-01 has 1000 merged PRs");
  });

  it("reads only the CI workflow's pull request runs, from their first attempt", async () => {
    const calls: string[] = [];
    const gh: Gh = async (args) => {
      calls.push(args.at(-1)!);
      const url = args.at(-1)!;
      if (url.includes("/actions/runs?")) {
        return JSON.stringify([
          {
            workflow_runs: [
              {
                id: 7,
                path: ".github/workflows/ci.yml",
                event: "pull_request",
                status: "completed",
                run_attempt: 2,
                run_started_at: at("12:00"),
                updated_at: at("12:20"),
              },
              {
                id: 8,
                path: ".github/workflows/review-gate.yml",
                event: "pull_request",
                status: "completed",
                run_attempt: 1,
                run_started_at: at("15:00"),
                updated_at: at("15:01"),
              },
            ],
          },
        ]);
      }
      if (url.endsWith("/actions/runs/7/attempts/1")) {
        return JSON.stringify({ run_started_at: at("10:00") });
      }
      return JSON.stringify([
        [{ context: "Review gate", state: "success", description: "ok", created_at: at("13:00") }],
      ]);
    };
    const facts = await readCiFacts("o/r", "abc", "ci.yml", gh);
    expect(calls[0]).toBe("repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100");
    expect(facts.runs).toEqual([
      { startedAt: at("10:00"), updatedAt: at("12:20"), status: "completed" },
    ]);
    expect(ciWallMinutes(facts.runs)).toBe(140);
    expect(facts.statuses).toEqual([
      { context: "Review gate", state: "success", description: "ok", createdAt: at("13:00") },
    ]);
  });
});

describe("cli", () => {
  it("defaults to the 28 days before today and validates arguments", () => {
    expect(parseArgs([], new Date("2026-12-04T12:00:00Z"))).toEqual({
      since: "2026-11-06",
      until: "2026-12-03",
      workflow: "ci.yml",
      ci: false,
      json: false,
    });
    expect(
      parseArgs([
        "--repo",
        "o/r",
        "--base",
        "dev",
        "--since",
        "2026-12-01",
        "--until",
        "2026-12-02",
        "--ci",
        "--json",
      ]),
    ).toEqual({
      repo: "o/r",
      base: "dev",
      workflow: "ci.yml",
      since: "2026-12-01",
      until: "2026-12-02",
      ci: true,
      json: true,
    });
    expect(parseArgs(["--since", "2028-02-29", "--until", "2028-02-29"]).since).toBe("2028-02-29");
    expect(() => parseArgs(["--since", "12/01"])).toThrow("YYYY-MM-DD");
    expect(() => parseArgs(["--since", "2026-13-01"])).toThrow("YYYY-MM-DD");
    expect(() => parseArgs(["--since", "2026-02-31"])).toThrow("YYYY-MM-DD");
    expect(() => parseArgs(["--since", "2026-12-03", "--until", "2026-12-01"])).toThrow("after");
    expect(() => parseArgs(["--since"])).toThrow("needs a value");
    expect(() => parseArgs(["--repo", "--ci"])).toThrow("needs a value");
    expect(() => parseArgs(["--repo", "o/r is:open"])).toThrow("owner/name");
    expect(() => parseArgs(["--bogus"])).toThrow("Unknown argument");
  });
});
