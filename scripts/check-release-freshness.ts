// Fails the release publisher when no release has shipped a main commit for too long.
// release-status.yml turns that failure into the "Release publication blocked" issue.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acceptanceOnlyCommit,
  api,
  git,
  pages,
  repository,
  stableRequests,
  trustedRun,
  type WorkflowRun,
} from "./release/release-github.ts";
import { pendingStableRequests, type StableRequest } from "./release/release-candidate.ts";
import { findStalledPublication, parseStallMinutes } from "./release/release-freshness.ts";
import { automationMode } from "./release/release-publication.ts";
import { latestRuns } from "./release/release-selection.ts";
import {
  publicReleaseCommits,
  publishedStableCommits,
  type ReleaseTag,
} from "./release/release-tags.ts";
import { fetchReleaseSummaries } from "./lib/release-profile.ts";

export interface FreshnessJob {
  name: string;
  status: string;
  created_at: string;
}

export interface FreshnessDeps {
  git(args: readonly string[]): string;
  releases(): readonly ReleaseTag[];
  stableRequests(main: string): StableRequest[];
  acceptanceOnly(sha: string): boolean;
  /** The newest trusted main push CI run for exactly this commit. */
  ciRun(sha: string): WorkflowRun | undefined;
  jobs(runId: number): FreshnessJob[];
  log(message: string): void;
}

const short = (sha: string) => sha.slice(0, 12);
const runUrl = (id: number) => "https://github.com/" + repository + "/actions/runs/" + id;
/**
 * release-status.yml fingerprints every line matching `...Error: ` or `...Error [CODE]: `,
 * so diagnostics must never contain one; only the stall line below may.
 */
export const quiet = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(
    /Error( \[[A-Z_]+\])?: /g,
    "error$1 - ",
  );

const defaultDeps: FreshnessDeps = {
  git,
  releases: () => fetchReleaseSummaries(repository),
  stableRequests,
  acceptanceOnly: acceptanceOnlyCommit,
  ciRun: (sha) =>
    latestRuns(
      api<{ workflow_runs: WorkflowRun[] }>(
        "actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=" + sha + "&per_page=100",
      ).workflow_runs.filter((run) => trustedRun(run, "ci.yml")),
    ).get(sha),
  jobs: (id) =>
    pages<{ jobs: FreshnessJob[] }>("actions/runs/" + id + "/jobs?per_page=100").flatMap(
      (page) => page.jobs,
    ),
  log: (message) => console.log(message),
};

export function checkReleaseFreshness(
  env: Record<string, string | undefined> = process.env,
  deps: FreshnessDeps = defaultDeps,
  now = Date.now(),
): void {
  // A bad threshold is configuration, not an outage: fail loudly.
  const thresholdMinutes = parseStallMinutes(env.RELEASE_STALL_MINUTES);
  const mode = automationMode(env.RELEASE_AUTOMATION_MODE);
  if (mode === "shadow") return;
  let evaluation;
  try {
    evaluation = evaluate(deps, mode, thresholdMinutes, now);
  } catch (error) {
    // Transient git or API failures are not a stalled publication. The publisher's own
    // reconciliation uses the same calls and fails visibly if they stay broken.
    deps.log("::warning::Release freshness could not be checked: " + quiet(error));
    return;
  }
  if (!evaluation.stalled) {
    deps.log("Release publication is current within " + thresholdMinutes + " minutes.");
    return;
  }
  const { stalled, main, history, pending } = evaluation;
  const since = new Date(stalled.since).toISOString();
  diagnose(deps, history, main);
  const hold = pending
    ? "; stable request " +
      pending.requestId +
      " (" +
      pending.version +
      ")" +
      (mode === "beta" ? " holds later betas until all mode" : " is pending")
    : "";
  // Only identities appear here, so the issue gets a new comment only when they change.
  throw new Error(
    "Release publication stalled: main commit " +
      short(stalled.oldestSha) +
      " (merged " +
      since +
      ") has no published release after " +
      thresholdMinutes +
      " minutes" +
      hold +
      ". This run's log names the newest source and its CI run; older queued runs are superseded by ci-supersede.yml.",
  );
}

function evaluate(
  deps: FreshnessDeps,
  mode: "beta" | "all",
  thresholdMinutes: number,
  now: number,
) {
  // A release published earlier in this run must count.
  deps.git(["fetch", "origin", "main", "--tags"]);
  const main = deps.git(["rev-parse", "origin/main"]);
  const history = deps.git(["rev-list", "--first-parent", main]).split("\n").toReversed();
  const releases = deps.releases();
  const tagCommit = (tag: string) => deps.git(["rev-list", "-n", "1", tag]);
  const requests = deps.stableRequests(main);
  const pending = pendingStableRequests(requests, publishedStableCommits(releases, tagCommit))[0];
  // Beta mode holds stable requests until all mode, so their own commits cannot publish.
  const heldStable = new Set(mode === "beta" ? requests.map((r) => r.sourceSha) : []);
  const stalled = findStalledPublication({
    history,
    publicCommits: publicReleaseCommits(releases, tagCommit),
    ineligible: (sha) => heldStable.has(sha) || deps.acceptanceOnly(sha),
    // Main only takes squash merges, whose committer date is when they landed.
    commitTime: (sha) => Date.parse(deps.git(["show", "-s", "--format=%cI", sha])),
    now,
    thresholdMinutes,
  });
  return { stalled, main, history, pending };
}

function diagnose(deps: FreshnessDeps, history: readonly string[], main: string): void {
  try {
    const newestSha = history.findLast((sha) => !deps.acceptanceOnly(sha)) ?? main;
    const ci = deps.ciRun(newestSha);
    if (!ci) {
      deps.log("Newest source " + short(newestSha) + " has no main CI run yet.");
      return;
    }
    deps.log(
      "Newest source " +
        short(newestSha) +
        " CI run " +
        runUrl(ci.id) +
        " attempt " +
        ci.run_attempt +
        " is " +
        ci.status +
        (ci.conclusion ? " (" + ci.conclusion + ")" : ""),
    );
    const jobs = deps.jobs(ci.id);
    const unfinished = jobs.filter((job) => job.status !== "completed");
    const oldestQueued = unfinished
      .filter((job) => job.status === "queued")
      .toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
    deps.log(
      unfinished.length +
        " of " +
        jobs.length +
        " jobs unfinished" +
        (oldestQueued
          ? "; oldest queued: " +
            quiet(oldestQueued.name) +
            " since " +
            new Date(Date.parse(oldestQueued.created_at)).toISOString()
          : ""),
    );
  } catch (error) {
    deps.log("CI diagnostics unavailable: " + quiet(error));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  checkReleaseFreshness();
