// `bun run release:status`: one read-only report on whether releases are flowing, for people and
// agents asking "it's been a while since the last beta, is something wrong?". It only reads the
// GitHub API through `gh`; see docs/agents/releases.md for what to do with the answer.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { api, gh, pages, repository } from "./release/release-github.ts";

const PUBLIC_TAG = /^v\d+\.\d+\.\d+(?:-beta\.\d+)?$/;
const BETA_TAG = /^v\d+\.\d+\.\d+-beta\.\d+$/;
const STABLE_TAG = /^v\d+\.\d+\.\d+$/;
const HOUR = 3_600_000;

export interface StatusRelease {
  readonly tag_name: string;
  readonly draft: boolean;
  readonly created_at: string;
  readonly published_at: string | null;
}
export interface StatusRun {
  readonly id: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly created_at: string;
  readonly head_sha: string;
  readonly html_url: string;
}
export interface StatusJob {
  readonly name: string;
  readonly status: string;
  readonly created_at: string;
}
export interface StatusPullRequest {
  readonly number: number;
  readonly title: string;
  readonly headRefName: string;
  readonly url: string;
  readonly autoMergeRequest: unknown;
}

export interface ReleaseStatusInput {
  readonly now: number;
  readonly releases: readonly StatusRelease[];
  /** Every `v*` tag in the repository. */
  readonly tags: readonly string[];
  /** Release publisher runs, newest first. */
  readonly publisherRuns: readonly StatusRun[];
  /** Main push CI runs, newest first. */
  readonly ciRuns: readonly StatusRun[];
  /** Jobs of the newest unfinished main CI run, if any. */
  readonly ciJobs: readonly StatusJob[];
  /** First-parent main commits since the newest public release, or null when unknown. */
  readonly commitsSinceRelease: number | null;
  readonly releasePullRequests: readonly StatusPullRequest[];
  /** Hours without a public release, while main has new commits, before calling it stalled. */
  readonly stallHours?: number;
}

export interface ReleaseStatus {
  readonly verdict: "ok" | "stalled" | "attention";
  readonly problems: readonly string[];
  readonly lines: readonly string[];
}

const ageHours = (now: number, iso: string) => (now - Date.parse(iso)) / HOUR;
const age = (now: number, iso: string) => {
  const hours = ageHours(now, iso);
  return hours < 1 ? `${Math.max(0, Math.round(hours * 60))}m ago` : `${hours.toFixed(1)}h ago`;
};

/**
 * Orders `vX.Y.Z` and `vX.Y.Z-beta.N` tags the way the updater does: a stable version sorts
 * above its betas. Null when either tag has another shape; callers treat that as "not newer".
 */
export function compareReleaseTags(a: string, b: string): number | null {
  const parse = (tag: string) => {
    const match = /^v(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/.exec(tag);
    if (!match) return null;
    const beta = match[4] === undefined ? Number.POSITIVE_INFINITY : Number(match[4]);
    return [Number(match[1]), Number(match[2]), Number(match[3]), beta];
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let index = 0; index < 4; index++) {
    if (left[index]! !== right[index]!) return left[index]! > right[index]! ? 1 : -1;
  }
  return 0;
}

function newestPublished(releases: readonly StatusRelease[], pattern: RegExp) {
  return releases
    .filter((release) => !release.draft && release.published_at && pattern.test(release.tag_name))
    .toSorted((a, b) => Date.parse(b.published_at!) - Date.parse(a.published_at!))[0];
}

export function summarizeReleaseStatus(input: ReleaseStatusInput): ReleaseStatus {
  const { now } = input;
  const stallHours = input.stallHours ?? 6;
  const lines: string[] = [];
  const problems: string[] = [];
  let stalled = false;

  const beta = newestPublished(input.releases, BETA_TAG);
  const stable = newestPublished(input.releases, STABLE_TAG);
  const latest = newestPublished(input.releases, PUBLIC_TAG);
  lines.push(
    `Latest beta:   ${beta ? `${beta.tag_name} (${age(now, beta.published_at!)})` : "none"}`,
    `Latest stable: ${stable ? `${stable.tag_name} (${age(now, stable.published_at!)})` : "none"}`,
  );
  if (input.commitsSinceRelease !== null)
    lines.push(
      `Main commits since ${latest?.tag_name ?? "any release"}: ${input.commitsSinceRelease}`,
    );
  if (
    latest &&
    (input.commitsSinceRelease ?? 0) > 0 &&
    ageHours(now, latest.published_at!) > stallHours
  ) {
    stalled = true;
    problems.push(
      `No release for ${ageHours(now, latest.published_at!).toFixed(1)}h while main has ${input.commitsSinceRelease} new commit(s).`,
    );
  }

  const drafts = input.releases.filter((release) => release.draft);
  const staleDrafts = drafts.filter((draft) => ageHours(now, draft.created_at) > 24);
  if (drafts.length > 0)
    lines.push(
      `Draft releases: ${drafts.map((d) => `${d.tag_name} (${age(now, d.created_at)})`).join(", ")}`,
    );
  if (staleDrafts.length > 0)
    problems.push(
      `Abandoned draft release(s) older than 24h: ${staleDrafts.map((d) => d.tag_name).join(", ")}.`,
    );
  // Other releases (VM guest images, `0.0.0-…`) are deliberate; odd `v*` ones confuse the updater.
  const oddReleases = input.releases.filter(
    (release) =>
      !release.draft && release.tag_name.startsWith("v") && !PUBLIC_TAG.test(release.tag_name),
  );
  if (oddReleases.length > 0)
    problems.push(
      `Published release(s) with non-release v* tags (they capture beta update checks): ${oddReleases.map((r) => r.tag_name).join(", ")}.`,
    );
  // A bare tag only captures update checks when it sorts above the newest release.
  const released = new Set(input.releases.map((release) => release.tag_name));
  const bareTags = input.tags.filter((tag) => !released.has(tag));
  const capturing = bareTags.filter(
    (tag) => !latest || (compareReleaseTags(tag, latest.tag_name) ?? 0) > 0,
  );
  if (bareTags.length > capturing.length)
    lines.push(`Older v* tags without a release: ${bareTags.length - capturing.length} (harmless)`);
  if (capturing.length > 0)
    problems.push(
      `v* tag(s) without a release, newer than ${latest?.tag_name ?? "any release"} (an admin must delete them): ${capturing.join(", ")}.`,
    );

  const recentPublisher = input.publisherRuns.filter((run) => ageHours(now, run.created_at) <= 24);
  const tally = new Map<string, number>();
  for (const run of recentPublisher) {
    const key = run.conclusion ?? run.status;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  const newestPublisher = input.publisherRuns[0];
  lines.push(
    `Publisher runs (24h): ${recentPublisher.length === 0 ? "none" : [...tally].map(([k, n]) => `${n} ${k}`).join(", ")}` +
      (newestPublisher
        ? `; newest ${newestPublisher.conclusion ?? newestPublisher.status} ${age(now, newestPublisher.created_at)} ${newestPublisher.html_url}`
        : ""),
  );
  if (newestPublisher?.conclusion === "failure")
    problems.push(`The newest publisher run failed: ${newestPublisher.html_url}`);

  const completed = input.ciRuns.filter(
    (run) => run.status === "completed" && run.conclusion !== "cancelled",
  );
  let redStreak = 0;
  for (const run of completed) {
    if (run.conclusion === "success") break;
    redStreak++;
  }
  const newestCi = input.ciRuns[0];
  lines.push(
    `Main CI: ${newestCi ? `newest ${newestCi.conclusion ?? newestCi.status} (${newestCi.head_sha.slice(0, 12)}, ${age(now, newestCi.created_at)})` : "no runs"}; red streak ${redStreak}`,
  );
  if (redStreak >= 2)
    problems.push(`Main CI failed ${redStreak} completed runs in a row: ${completed[0]!.html_url}`);

  const queued = input.ciJobs
    .filter((job) => job.status === "queued")
    .toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  if (input.ciJobs.length > 0) {
    const unfinished = input.ciJobs.filter((job) => job.status !== "completed").length;
    lines.push(
      `Unfinished main CI jobs: ${unfinished} of ${input.ciJobs.length}` +
        (queued[0] ? `; oldest queued ${queued[0].name} (${age(now, queued[0].created_at)})` : ""),
    );
    const starving = queued.filter((job) => ageHours(now, job.created_at) > 1);
    if (starving.length > 0)
      problems.push(
        `${starving.length} main CI job(s) queued over 1h (runner saturation; cancel superseded runs): ${starving.map((j) => j.name).join(", ")}.`,
      );
  }

  if (input.releasePullRequests.length === 0) lines.push("Release PRs: none open");
  for (const pr of input.releasePullRequests)
    lines.push(
      `Release PR #${pr.number} ${pr.title}${pr.autoMergeRequest ? " (auto-merge ON: never merge release PRs)" : ""} ${pr.url}`,
    );
  if (input.releasePullRequests.some((pr) => pr.autoMergeRequest))
    problems.push("A release PR has auto-merge enabled; only the maintainer merges release PRs.");

  return {
    verdict: stalled ? "stalled" : problems.length > 0 ? "attention" : "ok",
    problems,
    lines,
  };
}

function collect(now: number): ReleaseStatusInput {
  const releases = pages<StatusRelease>("releases?per_page=100");
  const tags = (
    JSON.parse(gh(["api", `repos/${repository}/git/matching-refs/tags/v`])) as { ref: string }[]
  ).map((ref) => ref.ref.replace(/^refs\/tags\//, ""));
  const runsOf = (workflow: string) =>
    api<{ workflow_runs: StatusRun[] }>(
      `actions/workflows/${workflow}/runs?branch=main&per_page=30`,
    ).workflow_runs;
  const publisherRuns = runsOf("release-publish.yml");
  const ciRuns = api<{ workflow_runs: StatusRun[] }>(
    "actions/workflows/ci.yml/runs?branch=main&event=push&per_page=30",
  ).workflow_runs;
  const unfinished = ciRuns.find((run) => run.status !== "completed");
  const ciJobs = unfinished
    ? api<{ jobs: StatusJob[] }>(`actions/runs/${unfinished.id}/jobs?per_page=100`).jobs
    : [];
  const latest = newestPublished(releases, PUBLIC_TAG);
  let commitsSinceRelease: number | null = null;
  if (latest) {
    try {
      commitsSinceRelease = api<{ ahead_by: number }>(
        `compare/${encodeURIComponent(latest.tag_name)}...main`,
      ).ahead_by;
    } catch {
      commitsSinceRelease = null;
    }
  }
  const releasePullRequests = (
    JSON.parse(
      gh([
        "pr",
        "list",
        "--repo",
        repository,
        "--state",
        "open",
        "--json",
        "number,title,headRefName,url,autoMergeRequest",
      ]),
    ) as StatusPullRequest[]
  ).filter((pr) => pr.headRefName.startsWith("release/"));
  return {
    now,
    releases,
    tags,
    publisherRuns,
    ciRuns,
    ciJobs,
    commitsSinceRelease,
    releasePullRequests,
  };
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const json = argv.includes("--json");
  const status = summarizeReleaseStatus(collect(Date.now()));
  if (json) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log(`Release status for ${repository}: ${status.verdict.toUpperCase()}`);
    for (const line of status.lines) console.log("  " + line);
    if (status.problems.length > 0) {
      console.log("Problems:");
      for (const problem of status.problems) console.log("  - " + problem);
      console.log("Diagnosis steps: docs/agents/releases.md");
    }
  }
  return status.verdict === "stalled" ? 2 : status.verdict === "attention" ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = main();
