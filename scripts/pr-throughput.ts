// Read-only report of how fast pull requests flow into the default branch: merges per day,
// effective size, time from opening to merge, and (with --ci) CI wall time and review gate
// outcomes.
//
//   bun scripts/pr-throughput.ts                          last 28 days of this repository
//   bun scripts/pr-throughput.ts --since 2026-11-06 --until 2026-12-03 --ci
//   bun scripts/pr-throughput.ts --repo pingdotgg/t3code --since 2026-12-02 --until 2026-12-02 --json
import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import { effectiveLines, type SizedFile } from "./lib/pr-size.ts";
import { readPullRequestFiles } from "./pr-size.ts";

export const HUMAN_LABEL = "review:human";
const GATE_CONTEXT = "Review gate";
/** The search API returns at most this many results per query. */
const SEARCH_CAP = 1000;
/** The files API stops here, so larger PRs stay incomplete. */
const FILES_API_LIMIT = 3000;

export interface MergedPullRequest {
  number: number;
  createdAt: string;
  mergedAt: string;
  headSha: string;
  files: readonly SizedFile[];
  /** More files exist than were read, even after paging; such PRs are left out of sizes. */
  filesTruncated: boolean;
  changedFiles: number;
  labels: readonly string[];
}

/** One CI workflow run on the head commit, with when its first attempt started. */
export interface CiRunTiming {
  startedAt: string;
  /** When the latest attempt last changed; its completion time once completed. */
  updatedAt: string;
  status: string;
}

export interface CommitStatus {
  context: string;
  state: string;
  description: string | null;
  createdAt: string;
}

export interface CiFacts {
  runs: readonly CiRunTiming[];
  statuses: readonly CommitStatus[];
}

export interface Distribution {
  median: number;
  p90: number;
}

export interface ThroughputReport {
  repository: string;
  base: string;
  since: string;
  until: string;
  days: number;
  merged: number;
  mergesPerDay: number;
  /** Over PRs whose file list was complete. */
  effectiveLines: Distribution;
  /** PRs left out of `effectiveLines` because the files API could not list all their files. */
  sizeExcluded: number;
  changedFiles: Distribution;
  hoursToMerge: Distribution;
  /** Share of merged PRs that still carry `review:human`; labels can change after merge. */
  mergedWithHumanLabelShare: number;
  /** Present when CI timings were read. */
  ci?: {
    measured: number;
    wallMinutes: Distribution;
    /** Over PRs whose head has a `Review gate` status. */
    reviewGatePassRate: number | null;
    /** Share of gated PRs whose final verdict came from a maintainer's `review:human`. */
    humanApprovalShare: number | null;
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
 * Minutes from the first CI run's first attempt starting to the last completed run finishing,
 * reruns included. Only the CI workflow counts: the review gate, changelog and labeler rerun
 * on review and label events hours later.
 */
export function ciWallMinutes(runs: readonly CiRunTiming[]): number | null {
  const done = runs.filter((run) => run.status === "completed");
  if (done.length === 0) return null;
  const start = Math.min(...runs.map((run) => Date.parse(run.startedAt)));
  const end = Math.max(...done.map((run) => Date.parse(run.updatedAt)));
  return (end - start) / 60_000;
}

/** The latest `Review gate` status on the commit, or null when it has none. */
export function latestGateStatus(statuses: readonly CommitStatus[]): CommitStatus | null {
  return (
    statuses
      .filter((status) => status.context === GATE_CONTEXT && status.state !== "pending")
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ?? null
  );
}

const share = (part: number, whole: number) => (whole === 0 ? null : round(part / whole, 3));

export function summarize(
  repository: string,
  base: string,
  since: string,
  until: string,
  pulls: readonly MergedPullRequest[],
  ci?: ReadonlyMap<number, CiFacts>,
): ThroughputReport {
  const days = daysBetween(since, until).length;
  const sized = pulls.filter((pull) => !pull.filesTruncated);
  const report: ThroughputReport = {
    repository,
    base,
    since,
    until,
    days,
    merged: pulls.length,
    mergesPerDay: days === 0 ? 0 : round(pulls.length / days),
    effectiveLines: distribution(sized.map((pull) => effectiveLines(pull.files))),
    sizeExcluded: pulls.length - sized.length,
    changedFiles: distribution(pulls.map((pull) => pull.changedFiles)),
    hoursToMerge: distribution(
      pulls.map((pull) =>
        round((Date.parse(pull.mergedAt) - Date.parse(pull.createdAt)) / 3_600_000),
      ),
    ),
    mergedWithHumanLabelShare:
      share(pulls.filter((pull) => pull.labels.includes(HUMAN_LABEL)).length, pulls.length) ?? 0,
  };
  if (ci) {
    const walls = pulls.flatMap((pull) => {
      const minutes = ciWallMinutes(ci.get(pull.number)?.runs ?? []);
      return minutes === null ? [] : [round(minutes)];
    });
    const gates = pulls.flatMap((pull) => {
      const status = latestGateStatus(ci.get(pull.number)?.statuses ?? []);
      return status ? [status] : [];
    });
    report.ci = {
      measured: walls.length,
      wallMinutes: distribution(walls),
      reviewGatePassRate: share(
        gates.filter((gate) => gate.state === "success").length,
        gates.length,
      ),
      humanApprovalShare: share(
        gates.filter(
          (gate) => gate.state === "success" && /^Reviewed by /.test(gate.description ?? ""),
        ).length,
        gates.length,
      ),
    };
  }
  return report;
}

const SEARCH_QUERY = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number createdAt mergedAt headRefOid changedFiles
        labels(first: 100) { nodes { name } }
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

/**
 * PRs merged into `base`, one day at a time so no query reaches the search API's 1,000-result
 * cap. PRs merged into stack branches are left out: their lines land again with the parent.
 */
export async function readMergedPullRequests(
  repository: string,
  base: string,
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
        `q=repo:${repository} is:pr is:merged base:${base} merged:${day}`,
      ];
      if (after) args.push("-f", `after=${after}`);
      const page = JSON.parse(await gh(args)) as {
        data: {
          search: {
            issueCount: number;
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: (SearchNode | Record<string, never>)[];
          };
        };
      };
      if (page.data.search.issueCount >= SEARCH_CAP) {
        throw new Error(
          `${day} has ${page.data.search.issueCount} merged PRs, past the search API's ${SEARCH_CAP}-result cap`,
        );
      }
      for (const node of page.data.search.nodes) {
        if (!("number" in node)) continue;
        let files = node.files?.nodes ?? [];
        let filesTruncated = node.files?.pageInfo.hasNextPage ?? false;
        if (filesTruncated) {
          files = await readPullRequestFiles(repository, node.number, gh);
          filesTruncated = files.length >= FILES_API_LIMIT;
        }
        pulls.push({
          number: node.number,
          createdAt: node.createdAt,
          mergedAt: node.mergedAt,
          headSha: node.headRefOid,
          changedFiles: node.changedFiles,
          files,
          filesTruncated,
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

interface ApiWorkflowRun {
  id: number;
  path: string;
  event: string;
  status: string;
  run_attempt: number;
  run_started_at: string;
  updated_at: string;
}

/** CI workflow runs for `sha` from pull request events, and the commit's statuses. */
export async function readCiFacts(
  repository: string,
  sha: string,
  workflow: string,
  gh: Gh = runGh,
): Promise<CiFacts> {
  const pages = JSON.parse(
    await gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${repository}/actions/runs?head_sha=${sha}&event=pull_request&per_page=100`,
    ]),
  ) as { workflow_runs: ApiWorkflowRun[] }[];
  const runs: CiRunTiming[] = [];
  for (const run of pages.flatMap((page) => page.workflow_runs)) {
    if (run.path.replace(/@.*$/, "") !== `.github/workflows/${workflow}`) continue;
    // The run lists only its latest attempt; a rerun's clock starts at the first attempt.
    let startedAt = run.run_started_at;
    if (run.run_attempt > 1) {
      const first = JSON.parse(
        await gh(["api", `repos/${repository}/actions/runs/${run.id}/attempts/1`]),
      ) as { run_started_at: string };
      startedAt = first.run_started_at;
    }
    runs.push({ startedAt, updatedAt: run.updated_at, status: run.status });
  }
  const statusPages = JSON.parse(
    await gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${repository}/commits/${sha}/statuses?per_page=100`,
    ]),
  ) as { context: string; state: string; description: string | null; created_at: string }[][];
  return {
    runs,
    statuses: statusPages.flat().map((status) => ({
      context: status.context,
      state: status.state,
      description: status.description,
      createdAt: status.created_at,
    })),
  };
}

export function formatReport(report: ThroughputReport): string {
  const dist = (value: Distribution, unit = "") =>
    `median ${value.median}${unit}, p90 ${value.p90}${unit}`;
  const percent = (value: number | null) => (value === null ? "n/a" : `${round(value * 100)}%`);
  const lines = [
    `${report.repository} into ${report.base}: ${report.since} to ${report.until} (${report.days} days, UTC)`,
    `  Merged PRs:          ${report.merged} (${report.mergesPerDay}/day)`,
    `  Effective lines:     ${dist(report.effectiveLines)}${
      report.sizeExcluded > 0 ? ` (${report.sizeExcluded} PRs over 3,000 files left out)` : ""
    }`,
    `  Changed files:       ${dist(report.changedFiles)}`,
    `  Open to merge:       ${dist(report.hoursToMerge, " h")}`,
    `  Merged with ${HUMAN_LABEL}: ${percent(report.mergedWithHumanLabelShare)}`,
  ];
  if (report.ci) {
    lines.push(
      `  CI wall time:        ${dist(report.ci.wallMinutes, " min")} (${report.ci.measured} PRs measured)`,
      `  Review gate passed:  ${percent(report.ci.reviewGatePassRate)}`,
      `  Passed by a human:   ${percent(report.ci.humanApprovalShare)}`,
    );
  }
  return lines.join("\n");
}

export interface CliOptions {
  repo?: string;
  base?: string;
  workflow: string;
  since: string;
  until: string;
  ci: boolean;
  json: boolean;
}

const isCalendarDay = (day: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) &&
  new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;

export function parseArgs(argv: readonly string[], today = new Date()): CliOptions {
  const isoDay = (date: Date) => date.toISOString().slice(0, 10);
  const options: CliOptions = {
    since: isoDay(new Date(today.getTime() - 28 * 86_400_000)),
    until: isoDay(new Date(today.getTime() - 86_400_000)),
    workflow: "ci.yml",
    ci: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const next = argv[++i];
      if (!next || next.startsWith("-")) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--ci") options.ci = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--repo") options.repo = value();
    else if (arg === "--base") options.base = value();
    else if (arg === "--workflow") options.workflow = value();
    else if (arg === "--since") options.since = value();
    else if (arg === "--until") options.until = value();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(options.repo)) {
    throw new Error(`--repo is owner/name: ${options.repo}`);
  }
  if (options.base !== undefined && !/^[\w./-]+$/.test(options.base)) {
    throw new Error(`--base is a branch name: ${options.base}`);
  }
  if (!/^[\w.-]+\.ya?ml$/.test(options.workflow)) {
    throw new Error(`--workflow is a workflow file name: ${options.workflow}`);
  }
  for (const day of [options.since, options.until]) {
    if (!isCalendarDay(day)) throw new Error(`Dates are real YYYY-MM-DD days: ${day}`);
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
  const base =
    options.base ?? (await runGh(["api", `repos/${repository}`, "--jq", ".default_branch"])).trim();
  const pulls = await readMergedPullRequests(repository, base, options.since, options.until);
  let ci: Map<number, CiFacts> | undefined;
  if (options.ci) {
    ci = new Map();
    for (const pull of pulls) {
      ci.set(pull.number, await readCiFacts(repository, pull.headSha, options.workflow));
    }
  }
  const report = summarize(repository, base, options.since, options.until, pulls, ci);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
