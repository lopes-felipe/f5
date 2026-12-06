// `bun run release:status`: one read-only report on whether releases are flowing, for people and
// agents asking "it's been a while since the last beta, is something wrong?". It only reads the
// GitHub API through `gh`; see docs/release.md#is-anything-stuck for what to do with the answer.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acceptanceOnlyFiles } from "./lib/release-source.ts";
import { findStalledPublication, parseStallMinutes } from "./release/release-freshness.ts";
import { api, gh, optionalApi, pages, repository } from "./release/release-github.ts";
import { BETA_TAG, PUBLIC_TAG, STABLE_TAG } from "./release/release-tags.ts";

const HOUR = 3_600_000;
const RELEASE_APP = "app/f5-release-automation-lopes-felipe";
/** Exit codes: 0 healthy, 1 needs attention, 2 stalled, 3 the report itself failed. */
export const EXIT_CODES = { ok: 0, attention: 1, stalled: 2, failed: 3 } as const;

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
  readonly baseRefName?: string;
  readonly isCrossRepository?: boolean;
  readonly author?: { readonly login: string } | null;
  readonly url: string;
  readonly autoMergeRequest: unknown;
}
export interface UnreleasedCommit {
  readonly sha: string;
  /** When it landed on main (main only takes squash merges, so the committer date). */
  readonly committedAt: number;
}

export interface ReleaseStatusInput {
  readonly now: number;
  readonly releases: readonly StatusRelease[];
  /** False when the caller lacks push access, so GitHub hides draft releases. */
  readonly draftsVisible?: boolean;
  /** Every `v*` tag in the repository. */
  readonly tags: readonly string[];
  /** Release publisher runs of the last 24 hours, newest first. */
  readonly publisherRuns: readonly StatusRun[];
  /** Main push CI runs, newest first. */
  readonly ciRuns: readonly StatusRun[];
  /** Jobs of every unfinished main CI run. */
  readonly ciJobs: readonly { readonly runUrl: string; readonly jobs: readonly StatusJob[] }[];
  /** Main commits since the newest public release, oldest first, or null when unknown. */
  readonly unreleased: readonly UnreleasedCommit[] | null;
  /** Commits that never publish on their own, such as acceptance-only reports. */
  readonly ineligible?: (sha: string) => boolean;
  readonly releasePullRequests: readonly StatusPullRequest[];
  /** Facts the report could not read; each one is a problem. */
  readonly unknown?: readonly string[];
  /** The publisher's stall threshold (`RELEASE_STALL_MINUTES`, 180 by default). */
  readonly stallMinutes?: number;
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
 * above its betas. Null when either tag has another shape.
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

const FAILED_RUN = new Set(["failure", "timed_out", "startup_failure"]);
const WAITING_JOB = new Set(["queued", "waiting", "pending", "requested"]);

export function summarizeReleaseStatus(input: ReleaseStatusInput): ReleaseStatus {
  const { now } = input;
  const lines: string[] = [];
  const problems: string[] = (input.unknown ?? []).map((fact) => `Could not read ${fact}.`);
  let stalled = false;

  const beta = newestPublished(input.releases, BETA_TAG);
  const stable = newestPublished(input.releases, STABLE_TAG);
  const latest = newestPublished(input.releases, PUBLIC_TAG);
  lines.push(
    `Latest beta:   ${beta ? `${beta.tag_name} (${age(now, beta.published_at!)})` : "none"}`,
    `Latest stable: ${stable ? `${stable.tag_name} (${age(now, stable.published_at!)})` : "none"}`,
  );
  if (input.unreleased !== null)
    lines.push(
      `Main commits since ${latest?.tag_name ?? "any release"}: ${input.unreleased.length}`,
    );
  // The publisher's own rule: the oldest commit that should ship has waited past the threshold.
  if (latest && input.unreleased) {
    const thresholdMinutes = input.stallMinutes ?? 180;
    const commitTime = new Map(input.unreleased.map((commit) => [commit.sha, commit.committedAt]));
    const stall = findStalledPublication({
      history: input.unreleased.map((commit) => commit.sha),
      publicCommits: [],
      ineligible: input.ineligible ?? (() => false),
      commitTime: (sha) => commitTime.get(sha)!,
      now,
      thresholdMinutes,
    });
    if (stall) {
      stalled = true;
      problems.push(
        `Main commit ${stall.oldestSha.slice(0, 12)} merged ${((now - stall.since) / HOUR).toFixed(1)}h ago and no release contains it (threshold ${thresholdMinutes} minutes; a stable request held in beta mode also shows here).`,
      );
    }
  }

  const drafts = input.releases.filter((release) => release.draft);
  if (input.draftsVisible === false)
    lines.push("Draft releases: not visible (needs push access to the repository)");
  else if (drafts.length > 0)
    lines.push(
      `Draft releases: ${drafts.map((d) => `${d.tag_name} (${age(now, d.created_at)})`).join(", ")}`,
    );
  const staleDrafts = drafts.filter((draft) => ageHours(now, draft.created_at) > 24);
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
  // A draft's tag is public too: only published releases make a tag safe.
  const published = new Set(
    input.releases.filter((release) => !release.draft).map((release) => release.tag_name),
  );
  const bareTags = input.tags.filter((tag) => !published.has(tag));
  // The updater follows feed order, not versions: an odd tag can capture checks whatever its
  // version, so only a well-formed tag below the newest release is known to be harmless.
  const capturing = bareTags.filter(
    (tag) => !latest || (compareReleaseTags(tag, latest.tag_name) ?? 1) > 0,
  );
  if (bareTags.length > capturing.length)
    lines.push(`Older v* tags without a release: ${bareTags.length - capturing.length} (harmless)`);
  if (capturing.length > 0)
    problems.push(
      `v* tag(s) without a published release that can capture beta update checks (an admin must delete them, or publish the draft): ${capturing.join(", ")}.`,
    );

  const tally = new Map<string, number>();
  for (const run of input.publisherRuns) {
    const key = run.conclusion ?? run.status;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  const newestPublisher = input.publisherRuns[0];
  lines.push(
    `Publisher runs (24h): ${input.publisherRuns.length === 0 ? "none" : [...tally].map(([k, n]) => `${n} ${k}`).join(", ")}` +
      (newestPublisher
        ? `; newest ${newestPublisher.conclusion ?? newestPublisher.status} ${age(now, newestPublisher.created_at)} ${newestPublisher.html_url}`
        : ""),
  );
  // Queued, running and cancelled runs say nothing about health; judge the newest finished one.
  const lastFinished = input.publisherRuns.find(
    (run) => run.status === "completed" && run.conclusion !== "cancelled",
  );
  if (lastFinished && FAILED_RUN.has(lastFinished.conclusion ?? ""))
    problems.push(`The newest finished publisher run failed: ${lastFinished.html_url}`);

  const completed = input.ciRuns.filter((run) => run.status === "completed");
  let redStreak = 0;
  let firstRed: StatusRun | undefined;
  for (const run of completed) {
    if (run.conclusion === "success") break;
    if (!FAILED_RUN.has(run.conclusion ?? "")) continue;
    firstRed ??= run;
    redStreak++;
  }
  const newestCi = input.ciRuns[0];
  lines.push(
    `Main CI: ${newestCi ? `newest ${newestCi.conclusion ?? newestCi.status} (${newestCi.head_sha.slice(0, 12)}, ${age(now, newestCi.created_at)})` : "no runs"}; red streak ${redStreak}`,
  );
  if (redStreak >= 2 && firstRed)
    problems.push(`Main CI failed ${redStreak} completed runs in a row: ${firstRed.html_url}`);

  for (const { runUrl, jobs } of input.ciJobs) {
    const waiting = jobs
      .filter((job) => WAITING_JOB.has(job.status))
      .toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const unfinished = jobs.filter((job) => job.status !== "completed").length;
    lines.push(
      `Unfinished main CI jobs: ${unfinished} of ${jobs.length} in ${runUrl}` +
        (waiting[0]
          ? `; oldest waiting ${waiting[0].name} (${age(now, waiting[0].created_at)})`
          : ""),
    );
    const starving = waiting.filter((job) => ageHours(now, job.created_at) > 1);
    if (starving.length > 0)
      problems.push(
        `${starving.length} main CI job(s) waiting over 1h (runner saturation) in ${runUrl}: ${starving.map((j) => j.name).join(", ")}.`,
      );
  }

  if (input.releasePullRequests.length === 0) lines.push("Release PRs: none open");
  for (const pr of input.releasePullRequests)
    lines.push(
      `Release PR #${pr.number}${pr.autoMergeRequest ? " (auto-merge ON: never merge release PRs)" : ""} ${pr.url}`,
    );
  if (input.releasePullRequests.some((pr) => pr.autoMergeRequest))
    problems.push("A release PR has auto-merge enabled; only the maintainer merges release PRs.");

  return {
    verdict: stalled ? "stalled" : problems.length > 0 ? "attention" : "ok",
    problems,
    lines,
  };
}

/** Release PRs come only from the release App, on this repository, into main. */
export function isReleasePullRequest(pr: StatusPullRequest): boolean {
  return (
    pr.headRefName.startsWith("release/") &&
    pr.baseRefName === "main" &&
    pr.isCrossRepository === false &&
    pr.author?.login === RELEASE_APP
  );
}

/** The `v*` tag names in a `git/matching-refs/tags/v` answer. */
export function tagNames(refs: readonly { readonly ref: string }[]): string[] {
  return refs.map((ref) => ref.ref.replace(/^refs\/tags\//, ""));
}

export interface CollectDeps {
  readonly api: typeof api;
  readonly optionalApi: typeof optionalApi;
  readonly pages: typeof pages;
  readonly gh: typeof gh;
  readonly env: Record<string, string | undefined>;
}

const defaultDeps: CollectDeps = { api, optionalApi, pages, gh, env: process.env };

export function collect(now: number, deps: CollectDeps = defaultDeps): ReleaseStatusInput {
  const unknown: string[] = [];
  const releases = deps.pages<StatusRelease>("releases?per_page=100");
  const draftsVisible =
    JSON.parse(deps.gh(["api", `repos/${repository}`, "--jq", ".permissions.push"])) === true;
  const tags = tagNames(
    JSON.parse(deps.gh(["api", `repos/${repository}/git/matching-refs/tags/v`])) as {
      ref: string;
    }[],
  );
  const since = new Date(now - 24 * HOUR).toISOString();
  const publisherRuns = deps
    .pages<{
      workflow_runs: StatusRun[];
    }>(
      `actions/workflows/release-publish.yml/runs?branch=main&per_page=100&created=%3E%3D${encodeURIComponent(since)}`,
    )
    .flatMap((page) => page.workflow_runs)
    .toSorted((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const ciRuns = deps.api<{ workflow_runs: StatusRun[] }>(
    "actions/workflows/ci.yml/runs?branch=main&event=push&per_page=30",
  ).workflow_runs;
  const ciJobs = ciRuns
    .filter((run) => run.status !== "completed")
    .map((run) => ({
      runUrl: run.html_url,
      jobs: deps
        .pages<{ jobs: StatusJob[] }>(`actions/runs/${run.id}/jobs?per_page=100`)
        .flatMap((page) => page.jobs),
    }));
  const latest = newestPublished(releases, PUBLIC_TAG);
  let unreleased: UnreleasedCommit[] | null = null;
  if (latest) {
    try {
      const compare = deps.optionalApi<{
        commits: { sha: string; commit: { committer: { date: string } | null } }[];
      }>(`compare/${encodeURIComponent(latest.tag_name)}...main?per_page=250`);
      if (compare)
        unreleased = compare.commits.map((commit) => ({
          sha: commit.sha,
          committedAt: Date.parse(commit.commit.committer?.date ?? ""),
        }));
      else unknown.push(`main's history since ${latest.tag_name} (the tag was not found)`);
    } catch {
      unknown.push(`main's history since ${latest.tag_name}`);
    }
  }
  const ineligible = (sha: string) => {
    const files = deps.api<{ files?: { filename: string }[] }>(`commits/${sha}`).files ?? [];
    return acceptanceOnlyFiles(files.map((file) => file.filename));
  };
  const releasePullRequests = (
    JSON.parse(
      deps.gh([
        "pr",
        "list",
        "--repo",
        repository,
        "--state",
        "open",
        "--base",
        "main",
        "--limit",
        "500",
        "--json",
        "number,title,headRefName,baseRefName,isCrossRepository,author,url,autoMergeRequest",
      ]),
    ) as StatusPullRequest[]
  ).filter(isReleasePullRequest);
  return {
    now,
    releases,
    draftsVisible,
    tags,
    publisherRuns,
    ciRuns,
    ciJobs,
    unreleased,
    ineligible,
    releasePullRequests,
    unknown,
    stallMinutes: parseStallMinutes(deps.env.RELEASE_STALL_MINUTES),
  };
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  read: (now: number) => ReleaseStatusInput = collect,
  print: (line: string) => void = console.log,
): number {
  let status: ReleaseStatus;
  try {
    status = summarizeReleaseStatus(read(Date.now()));
  } catch (error) {
    print(
      `release:status could not build the report: ${error instanceof Error ? error.message : String(error)}`,
    );
    return EXIT_CODES.failed;
  }
  if (argv.includes("--json")) {
    print(JSON.stringify(status, null, 2));
  } else {
    print(`Release status for ${repository}: ${status.verdict.toUpperCase()}`);
    for (const line of status.lines) print("  " + line);
    if (status.problems.length > 0) {
      print("Problems:");
      for (const problem of status.problems) print("  - " + problem);
      print("Diagnosis steps: docs/release.md#is-anything-stuck");
    }
  }
  return EXIT_CODES[status.verdict];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = main();
