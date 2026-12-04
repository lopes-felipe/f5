// Read-only report of how fast pull requests flow: merges per day, effective size, time from
// opening to merge, how often the review gate needed a human, and (with --ci) CI wall time.
//
//   bun scripts/pr-throughput.ts                          last 28 days of this repository
//   bun scripts/pr-throughput.ts --since 2026-11-06 --until 2026-12-03 --ci
//   bun scripts/pr-throughput.ts --repo pingdotgg/t3code --since 2026-12-02 --until 2026-12-02 --json
import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import { effectiveLines, type SizedFile } from "./lib/pr-size.ts";

export interface MergedPullRequest {
  number: number;
  createdAt: string;
  mergedAt: string;
  headSha: string;
  files: readonly SizedFile[];
  /** More files exist than were read; effective lines are a lower bound. */
  filesTruncated: boolean;
  changedFiles: number;
  labels: readonly string[];
}

export interface CheckRunTiming {
  name: string;
  appSlug: string;
  startedAt: string | null;
  completedAt: string | null;
  conclusion: string | null;
}

export interface Distribution {
  median: number;
  p90: number;
}

export interface ThroughputReport {
  repository: string;
  since: string;
  until: string;
  days: number;
  merged: number;
  mergesPerDay: number;
  effectiveLines: Distribution;
  changedFiles: Distribution;
  hoursToMerge: Distribution;
  humanReviewShare: number;
  /** Present when CI timings were read. */
  ci?: {
    measured: number;
    wallMinutes: Distribution;
    reviewGatePassRate: number | null;
  };
}

/** Nearest-rank percentile of `values` (0 when empty). */
export function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[rank]!;
}

const distribution = (values: readonly number[]): Distribution => ({
  median: percentile(values, 0.5),
  p90: percentile(values, 0.9),
});

const round = (value: number, digits = 1) => Number(value.toFixed(digits));

/** Inclusive list of UTC dates from `since` to `until` (YYYY-MM-DD). */
export function daysBetween(since: string, until: string): string[] {
  const days: string[] = [];
  const end = Date.parse(`${until}T00:00:00Z`);
  for (let at = Date.parse(`${since}T00:00:00Z`); at <= end; at += 86_400_000) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

/**
 * Minutes from the first GitHub Actions check run starting to the last one completing, ignoring
 * skipped runs and the review gate (which waits on people, not machines).
 */
export function ciWallMinutes(runs: readonly CheckRunTiming[]): number | null {
  const timed = runs.filter(
    (run) =>
      run.appSlug === "github-actions" &&
      run.name !== "Review gate" &&
      run.conclusion !== "skipped" &&
      run.startedAt &&
      run.completedAt,
  );
  if (timed.length === 0) return null;
  const start = Math.min(...timed.map((run) => Date.parse(run.startedAt!)));
  const end = Math.max(...timed.map((run) => Date.parse(run.completedAt!)));
  return (end - start) / 60_000;
}

/** Whether the latest `Review gate` run passed, or null when the commit has none. */
export function reviewGatePassed(runs: readonly CheckRunTiming[]): boolean | null {
  const gates = runs
    .filter((run) => run.name === "Review gate" && run.completedAt)
    .sort((a, b) => Date.parse(b.completedAt!) - Date.parse(a.completedAt!));
  return gates.length === 0 ? null : gates[0]!.conclusion === "success";
}

export function summarize(
  repository: string,
  since: string,
  until: string,
  pulls: readonly MergedPullRequest[],
  checkRuns?: ReadonlyMap<number, readonly CheckRunTiming[]>,
): ThroughputReport {
  const days = daysBetween(since, until).length;
  const report: ThroughputReport = {
    repository,
    since,
    until,
    days,
    merged: pulls.length,
    mergesPerDay: days === 0 ? 0 : round(pulls.length / days),
    effectiveLines: distribution(pulls.map((pull) => effectiveLines(pull.files))),
    changedFiles: distribution(pulls.map((pull) => pull.changedFiles)),
    hoursToMerge: distribution(
      pulls.map((pull) =>
        round((Date.parse(pull.mergedAt) - Date.parse(pull.createdAt)) / 3_600_000),
      ),
    ),
    humanReviewShare:
      pulls.length === 0
        ? 0
        : round(
            pulls.filter((pull) => pull.labels.includes("review:human")).length / pulls.length,
            3,
          ),
  };
  if (checkRuns) {
    const walls = pulls.flatMap((pull) => {
      const minutes = ciWallMinutes(checkRuns.get(pull.number) ?? []);
      return minutes === null ? [] : [round(minutes)];
    });
    const gates = pulls.flatMap((pull) => {
      const passed = reviewGatePassed(checkRuns.get(pull.number) ?? []);
      return passed === null ? [] : [passed];
    });
    report.ci = {
      measured: walls.length,
      wallMinutes: distribution(walls),
      reviewGatePassRate:
        gates.length === 0 ? null : round(gates.filter(Boolean).length / gates.length, 3),
    };
  }
  return report;
}

const SEARCH_QUERY = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number createdAt mergedAt headRefOid changedFiles
        labels(first: 30) { nodes { name } }
        files(first: 100) { pageInfo { hasNextPage } nodes { path additions deletions } }
      }
    }
  }
}`;

interface SearchNode {
  number: number;
  createdAt: string;
  mergedAt: string;
  headRefOid: string;
  changedFiles: number;
  labels: { nodes: { name: string }[] };
  files: { pageInfo: { hasNextPage: boolean }; nodes: SizedFile[] } | null;
}

/** Merged PRs one day at a time, so no query reaches the search API's 1,000-result cap. */
export async function readMergedPullRequests(
  repository: string,
  since: string,
  until: string,
  gh: Gh = runGh,
): Promise<MergedPullRequest[]> {
  const pulls: MergedPullRequest[] = [];
  for (const day of daysBetween(since, until)) {
    let after: string | undefined;
    do {
      const args = [
        "api",
        "graphql",
        "-f",
        `query=${SEARCH_QUERY}`,
        "-f",
        `q=repo:${repository} is:pr is:merged merged:${day}`,
      ];
      if (after) args.push("-f", `after=${after}`);
      const page = JSON.parse(await gh(args)) as {
        data: {
          search: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: (SearchNode | Record<string, never>)[];
          };
        };
      };
      for (const node of page.data.search.nodes) {
        if (!("number" in node)) continue;
        pulls.push({
          number: node.number,
          createdAt: node.createdAt,
          mergedAt: node.mergedAt,
          headSha: node.headRefOid,
          changedFiles: node.changedFiles,
          files: node.files?.nodes ?? [],
          filesTruncated: node.files?.pageInfo.hasNextPage ?? false,
          labels: node.labels.nodes.map((label) => label.name),
        });
      }
      after = page.data.search.pageInfo.hasNextPage
        ? (page.data.search.pageInfo.endCursor ?? undefined)
        : undefined;
    } while (after);
  }
  return pulls;
}

export async function readCheckRuns(
  repository: string,
  sha: string,
  gh: Gh = runGh,
): Promise<CheckRunTiming[]> {
  const pages = JSON.parse(
    await gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${repository}/commits/${sha}/check-runs?per_page=100`,
    ]),
  ) as {
    check_runs: {
      name: string;
      app: { slug: string } | null;
      started_at: string | null;
      completed_at: string | null;
      conclusion: string | null;
    }[];
  }[];
  return pages.flatMap((page) =>
    page.check_runs.map((run) => ({
      name: run.name,
      appSlug: run.app?.slug ?? "",
      startedAt: run.started_at,
      completedAt: run.completed_at,
      conclusion: run.conclusion,
    })),
  );
}

export function formatReport(report: ThroughputReport): string {
  const dist = (value: Distribution, unit = "") =>
    `median ${value.median}${unit}, p90 ${value.p90}${unit}`;
  const lines = [
    `${report.repository}: ${report.since} to ${report.until} (${report.days} days, UTC)`,
    `  Merged PRs:          ${report.merged} (${report.mergesPerDay}/day)`,
    `  Effective lines:     ${dist(report.effectiveLines)}`,
    `  Changed files:       ${dist(report.changedFiles)}`,
    `  Open to merge:       ${dist(report.hoursToMerge, " h")}`,
    `  Needed review:human: ${round(report.humanReviewShare * 100)}%`,
  ];
  if (report.ci) {
    lines.push(
      `  CI wall time:        ${dist(report.ci.wallMinutes, " min")} (${report.ci.measured} PRs measured)`,
      `  Review gate passed:  ${
        report.ci.reviewGatePassRate === null
          ? "no gate runs"
          : `${round(report.ci.reviewGatePassRate * 100)}%`
      }`,
    );
  }
  return lines.join("\n");
}

export interface CliOptions {
  repo?: string;
  since: string;
  until: string;
  ci: boolean;
  json: boolean;
}

export function parseArgs(argv: readonly string[], today = new Date()): CliOptions {
  const isoDay = (date: Date) => date.toISOString().slice(0, 10);
  const options: CliOptions = {
    since: isoDay(new Date(today.getTime() - 28 * 86_400_000)),
    until: isoDay(new Date(today.getTime() - 86_400_000)),
    ci: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--ci") options.ci = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--repo") options.repo = value();
    else if (arg === "--since") options.since = value();
    else if (arg === "--until") options.until = value();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  for (const day of [options.since, options.until]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Dates are YYYY-MM-DD: ${day}`);
  }
  if (options.since > options.until) throw new Error("--since is after --until");
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const repository =
    options.repo ??
    process.env.GITHUB_REPOSITORY ??
    (await runGh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
  const pulls = await readMergedPullRequests(repository, options.since, options.until);
  let checkRuns: Map<number, CheckRunTiming[]> | undefined;
  if (options.ci) {
    checkRuns = new Map();
    for (const pull of pulls) {
      checkRuns.set(pull.number, await readCheckRuns(repository, pull.headSha));
    }
  }
  const report = summarize(repository, options.since, options.until, pulls, checkRuns);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
  const truncated = pulls.filter((pull) => pull.filesTruncated).length;
  if (truncated > 0 && !options.json) {
    console.log(
      `  (${truncated} PRs changed over 100 files; their effective lines are lower bounds)`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
