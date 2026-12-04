import { describe, expect, it } from "vitest";
import type { Gh } from "./lib/github-cli.ts";
import {
  ciWallMinutes,
  daysBetween,
  formatReport,
  parseArgs,
  percentile,
  readCheckRuns,
  readMergedPullRequests,
  reviewGatePassed,
  summarize,
  type CheckRunTiming,
  type MergedPullRequest,
} from "./pr-throughput.ts";

const pull = (
  number: number,
  lines: number,
  hours: number,
  labels: string[] = [],
): MergedPullRequest => ({
  number,
  createdAt: "2026-12-01T00:00:00Z",
  mergedAt: new Date(Date.parse("2026-12-01T00:00:00Z") + hours * 3_600_000).toISOString(),
  headSha: `sha${number}`,
  files: [
    { path: "apps/web/src/a.ts", additions: lines, deletions: 0 },
    { path: "apps/web/src/a.test.ts", additions: 999, deletions: 0 },
  ],
  filesTruncated: false,
  changedFiles: 2,
  labels,
});

const run = (
  name: string,
  start: string,
  end: string,
  conclusion = "success",
  appSlug = "github-actions",
): CheckRunTiming => ({
  name,
  appSlug,
  startedAt: `2026-12-01T${start}:00Z`,
  completedAt: `2026-12-01T${end}:00Z`,
  conclusion,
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
  it("spans GitHub Actions runs only, ignoring skipped runs and the review gate", () => {
    expect(
      ciWallMinutes([
        run("static", "10:00", "10:08"),
        run("browser (1)", "10:01", "10:20"),
        run("windows-build", "09:00", "11:00", "skipped"),
        run("Review gate", "10:00", "13:00"),
        run("CodeRabbit", "09:30", "12:00", "success", "coderabbitai"),
      ]),
    ).toBe(20);
    expect(ciWallMinutes([])).toBeNull();
  });

  it("reads the latest review gate verdict", () => {
    expect(
      reviewGatePassed([
        run("Review gate", "10:00", "10:01", "failure"),
        run("Review gate", "11:00", "11:01"),
      ]),
    ).toBe(true);
    expect(reviewGatePassed([run("static", "10:00", "10:08")])).toBeNull();
  });
});

describe("summarize", () => {
  it("reports throughput, effective size, time to merge and human review share", () => {
    const pulls = [pull(1, 40, 2), pull(2, 100, 4, ["review:human"]), pull(3, 900, 30)];
    const checkRuns = new Map<number, CheckRunTiming[]>([
      [1, [run("static", "10:00", "10:10"), run("Review gate", "10:00", "10:30")]],
      [2, [run("static", "10:00", "10:30"), run("Review gate", "10:00", "10:30", "failure")]],
    ]);
    const report = summarize("o/r", "2026-12-01", "2026-12-03", pulls, checkRuns);
    expect(report).toEqual({
      repository: "o/r",
      since: "2026-12-01",
      until: "2026-12-03",
      days: 3,
      merged: 3,
      mergesPerDay: 1,
      effectiveLines: { median: 100, p90: 900 },
      changedFiles: { median: 2, p90: 2 },
      hoursToMerge: { median: 4, p90: 30 },
      humanReviewShare: 0.333,
      ci: { measured: 2, wallMinutes: { median: 10, p90: 30 }, reviewGatePassRate: 0.5 },
    });
    expect(formatReport(report)).toContain("Merged PRs:          3 (1/day)");
    expect(formatReport(report)).toContain(
      "CI wall time:        median 10 min, p90 30 min (2 PRs measured)",
    );
    expect(summarize("o/r", "2026-12-01", "2026-12-01", []).ci).toBeUndefined();
  });
});

describe("GitHub reads", () => {
  it("queries one day at a time and follows search pagination", async () => {
    const queries: string[] = [];
    const gh: Gh = async (args) => {
      const q = args.find((arg) => arg.startsWith("q="))!;
      const after = args.find((arg) => arg.startsWith("after="));
      queries.push(`${q}${after ? ` ${after}` : ""}`);
      const node = (number: number) => ({
        number,
        createdAt: "2026-12-01T00:00:00Z",
        mergedAt: "2026-12-01T01:00:00Z",
        headRefOid: `sha${number}`,
        changedFiles: 1,
        labels: { nodes: [{ name: "size:S" }] },
        files: {
          pageInfo: { hasNextPage: number === 2 },
          nodes: [{ path: "a.ts", additions: 1, deletions: 0 }],
        },
      });
      const firstPage = q.endsWith("2026-12-01") && !after;
      return JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: firstPage, endCursor: firstPage ? "c1" : null },
            nodes: q.endsWith("2026-12-01") ? [firstPage ? node(1) : node(2), {}] : [],
          },
        },
      });
    };
    const pulls = await readMergedPullRequests("o/r", "2026-12-01", "2026-12-02", gh);
    expect(queries).toEqual([
      "q=repo:o/r is:pr is:merged merged:2026-12-01",
      "q=repo:o/r is:pr is:merged merged:2026-12-01 after=c1",
      "q=repo:o/r is:pr is:merged merged:2026-12-02",
    ]);
    expect(pulls.map((p) => [p.number, p.headSha, p.filesTruncated, p.labels])).toEqual([
      [1, "sha1", false, ["size:S"]],
      [2, "sha2", true, ["size:S"]],
    ]);
  });

  it("flattens paginated check runs", async () => {
    const gh: Gh = async () =>
      JSON.stringify([
        {
          check_runs: [
            {
              name: "static",
              app: { slug: "github-actions" },
              started_at: "s",
              completed_at: "e",
              conclusion: "success",
            },
          ],
        },
        {
          check_runs: [
            {
              name: "CodeRabbit",
              app: null,
              started_at: null,
              completed_at: null,
              conclusion: null,
            },
          ],
        },
      ]);
    expect(await readCheckRuns("o/r", "abc", gh)).toEqual([
      {
        name: "static",
        appSlug: "github-actions",
        startedAt: "s",
        completedAt: "e",
        conclusion: "success",
      },
      { name: "CodeRabbit", appSlug: "", startedAt: null, completedAt: null, conclusion: null },
    ]);
  });
});

describe("cli", () => {
  it("defaults to the 28 days before today and validates dates", () => {
    expect(parseArgs([], new Date("2026-12-04T12:00:00Z"))).toEqual({
      since: "2026-11-06",
      until: "2026-12-03",
      ci: false,
      json: false,
    });
    expect(
      parseArgs([
        "--repo",
        "o/r",
        "--since",
        "2026-12-01",
        "--until",
        "2026-12-02",
        "--ci",
        "--json",
      ]),
    ).toEqual({
      repo: "o/r",
      since: "2026-12-01",
      until: "2026-12-02",
      ci: true,
      json: true,
    });
    expect(() => parseArgs(["--since", "12/01"])).toThrow("YYYY-MM-DD");
    expect(() => parseArgs(["--since", "2026-12-03", "--until", "2026-12-01"])).toThrow("after");
    expect(() => parseArgs(["--since"])).toThrow("needs a value");
    expect(() => parseArgs(["--bogus"])).toThrow("Unknown argument");
  });
});
