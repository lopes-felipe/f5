// Fails the release publisher when no release has shipped a main commit for too long.
// release-status.yml turns that failure into the "Release publication blocked" issue.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acceptanceOnlyCommit,
  pages,
  git,
  repository,
  runs,
  stableRequests,
  trustedRun,
} from "./release/release-github.ts";
import { pendingStableRequests } from "./release/release-candidate.ts";
import {
  findStalledPublication,
  parseStallMinutes,
  publicReleaseCommits,
} from "./release/release-freshness.ts";
import { latestRuns } from "./release/release-selection.ts";
import { fetchReleaseSummaries } from "./lib/release-profile.ts";

interface Job {
  name: string;
  status: string;
  created_at: string;
}

const short = (sha: string) => sha.slice(0, 12);
const runUrl = (id: number) => "https://github.com/" + repository + "/actions/runs/" + id;
// release-status.yml fingerprints every "...Error: " line; keep diagnostics out of it.
const quiet = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replaceAll("Error: ", "error - ");

export function checkReleaseFreshness(now = Date.now()): void {
  const thresholdMinutes = parseStallMinutes(process.env.RELEASE_STALL_MINUTES);
  // A release published earlier in this run must count.
  git(["fetch", "origin", "main", "--tags"]);
  const main = git(["rev-parse", "origin/main"]);
  const history = git(["rev-list", "--first-parent", main]).split("\n").toReversed();
  const releases = fetchReleaseSummaries(repository);
  const tagCommit = (tag: string) => git(["rev-list", "-n", "1", tag]);
  const commitTime = (sha: string) => Date.parse(git(["show", "-s", "--format=%cI", sha]));
  const stalled = findStalledPublication({
    history,
    publicCommits: publicReleaseCommits(releases, tagCommit),
    acceptanceOnly: acceptanceOnlyCommit,
    commitTime,
    now,
    thresholdMinutes,
  });
  if (!stalled) {
    console.log("Release publication is current within", thresholdMinutes, "minutes.");
    return;
  }
  const since = new Date(stalled.since).toISOString();
  const newestSha = history.findLast((sha) => !acceptanceOnlyCommit(sha)) ?? main;
  let ciRun: number | undefined;
  try {
    const ci = latestRuns(runs("ci.yml", since).filter((run) => trustedRun(run, "ci.yml"))).get(
      newestSha,
    );
    ciRun = ci?.id;
    if (ci) {
      console.log(
        "Newest source",
        short(newestSha),
        "CI run",
        runUrl(ci.id),
        "attempt",
        ci.run_attempt,
        "is",
        ci.status + (ci.conclusion ? " (" + ci.conclusion + ")" : ""),
      );
      const jobs = pages<{ jobs: Job[] }>("actions/runs/" + ci.id + "/jobs?per_page=100").flatMap(
        (page) => page.jobs,
      );
      const unfinished = jobs.filter((job) => job.status !== "completed");
      const oldestQueued = unfinished
        .filter((job) => job.status === "queued")
        .toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
      console.log(
        unfinished.length,
        "of",
        jobs.length,
        "jobs unfinished" +
          (oldestQueued
            ? "; oldest queued: " +
              oldestQueued.name +
              " for " +
              Math.round((now - Date.parse(oldestQueued.created_at)) / 60_000) +
              " minutes"
            : ""),
      );
    } else console.log("Newest source", short(newestSha), "has no main CI run yet.");
  } catch (error) {
    console.warn("CI diagnostics unavailable:", quiet(error));
  }
  try {
    const published = new Map(
      releases
        .filter((r) => !r.draft && /^v\d+\.\d+\.\d+$/.test(r.tag_name))
        .map((r) => [r.tag_name.slice(1), tagCommit(r.tag_name)]),
    );
    const pending = pendingStableRequests(stableRequests(main), published);
    if (pending.length)
      console.log(
        "Stable request",
        pending[0]!.requestId,
        "for",
        pending[0]!.version,
        "holds later betas.",
      );
  } catch (error) {
    console.warn("Stable request diagnostics unavailable:", quiet(error));
  }
  // Only identities appear here, so the issue gets a new comment only when they change.
  throw new Error(
    "Release publication stalled: main commit " +
      short(stalled.oldestSha) +
      " (merged " +
      since +
      ") has no published release after " +
      thresholdMinutes +
      " minutes; newest source " +
      short(newestSha) +
      " CI " +
      (ciRun ? runUrl(ciRun) : "not found") +
      ". Older queued runs are superseded by ci-supersede.yml; rerun the newest source's failed jobs if it is stuck.",
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  checkReleaseFreshness();
