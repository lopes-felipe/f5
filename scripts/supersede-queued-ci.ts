import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import { acceptanceOnlyFiles } from "./lib/release-source.ts";
import {
  protectsReleaseIntent,
  trustedMainCiRun,
  trustedMainPushRun,
  type CommitPage,
} from "./lib/main-ci-runs.ts";
import type { WorkflowRun as BaseWorkflowRun } from "./release/release-github.ts";

type WorkflowRun = BaseWorkflowRun & {
  /** Who started this attempt; reruns by people are deliberate, bot retries are not. */
  triggering_actor?: { login: string; type: string } | null;
};
interface Job {
  name?: string;
  status: string;
  conclusion?: string | null;
  runner_id: number | null;
}
const PASSING = new Set(["success", "skipped", "neutral"]);
/** Queued only after every other job finished; a run waiting on it alone is all but done. */
const RESULT_JOB = "CI result";
/** A finished job that did not pass: CI result fails this attempt whatever else runs. */
const failedJob = (jobs: readonly Job[]): boolean =>
  jobs.some((job) => job.status === "completed" && !PASSING.has(job.conclusion ?? ""));

/**
 * Supersede older main CI runs only while they are still observed queued, together
 * with the release candidates of the same commits.
 */
export async function supersedeQueuedCi(repository: string, gh: Gh = runGh): Promise<number[]> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid repository");
  const root = "repos/" + repository + "/";
  const read = async <T>(path: string): Promise<T> =>
    JSON.parse(await gh(["api", root + path])) as T;
  const pages = async <T>(path: string): Promise<T[]> =>
    JSON.parse(await gh(["api", "--paginate", "--slurp", root + path])) as T[];
  const trusted = (run: WorkflowRun) => trustedMainCiRun(run, repository);
  const workflow = "actions/workflows/ci.yml/runs?branch=main&event=push&";
  const newestRuns = (await read<{ workflow_runs: WorkflowRun[] }>(workflow + "per_page=100"))
    .workflow_runs;
  const newest = newestRuns.find(trusted);
  if (!newest) return [];
  const queued = await pages<{ total_count: number; workflow_runs: WorkflowRun[] }>(
    workflow + "status=queued&per_page=100",
  );
  if (queued.some((page) => page.total_count >= 1000))
    throw new Error("Too many queued CI runs to supersede safely");
  const cancelled: number[] = [];
  const protectedSources = new Map<string, boolean>();
  const commitFiles = new Map<string, CommitPage["files"]>();
  const readCommit = async (sha: string): Promise<CommitPage["files"]> => {
    const cached = commitFiles.get(sha);
    if (cached) return cached;
    const commits = await pages<CommitPage>("commits/" + sha + "?per_page=100");
    const files = commits.flatMap((commit) => commit.files);
    protectedSources.set(sha, protectsReleaseIntent(commits));
    commitFiles.set(sha, files);
    return files;
  };
  /** A source the publisher could ship as a beta: no release intent, not acceptance-only. */
  const betaSource = async (candidate: WorkflowRun): Promise<boolean> => {
    const files = await readCommit(candidate.head_sha);
    if (protectedSources.get(candidate.head_sha)) return false;
    return !acceptanceOnlyFiles(
      files.flatMap((file) => [
        file.filename,
        ...(file.previous_filename ? [file.previous_filename] : []),
      ]),
    );
  };
  let replacementRun: WorkflowRun | undefined;
  let replacementChecked = false;
  const eligibleReplacement = async (): Promise<WorkflowRun | undefined> => {
    if (replacementChecked) return replacementRun;
    replacementChecked = true;
    for (const candidate of newestRuns) {
      if (!trusted(candidate) || !(await betaSource(candidate))) continue;
      if (candidate.status === "completed" && candidate.conclusion !== "success") return undefined;
      // A replacement still waiting on macOS can already have a failed Linux or Windows
      // job; it cannot pass this attempt, so it must not displace older runs.
      if (candidate.status !== "completed") {
        const jobs = await pages<{ jobs: Job[] }>(
          "actions/runs/" + candidate.id + "/jobs?per_page=100",
        );
        if (failedJob(jobs.flatMap((page) => page.jobs))) return undefined;
      }
      replacementRun = candidate;
      return candidate;
    }
    return undefined;
  };
  // Publication needs a green main CI run for the exact commit. Once GitHub has
  // accepted that run's cancellation the commit's candidate cannot publish, so its
  // packaging jobs (three of them on macOS) only take runners from newer commits. The
  // caller has already established that the commit carries no release intent and has
  // a newer replacement. A CI run with a test job still unassigned is not green on
  // this attempt, so the publisher cannot have selected this source; only a manual rerun of
  // an already qualified source could make that untrue, and the identity re-read
  // below leaves a candidate alone when its attempt changed under us.
  // `settled` holds candidates already dealt with, so a retry does not POST to a run
  // that is still winding down from an accepted cancellation.
  const cancelCandidates = async (sha: string, settled: Set<number>): Promise<void> => {
    const candidates = await read<{ workflow_runs: WorkflowRun[] }>(
      "actions/workflows/release.yml/runs?branch=main&event=push&head_sha=" + sha + "&per_page=100",
    );
    for (const candidate of candidates.workflow_runs) {
      if (
        settled.has(candidate.id) ||
        !trustedMainPushRun(candidate, repository, "release.yml") ||
        candidate.head_sha !== sha ||
        candidate.status === "completed"
      )
        continue;
      // Re-read mutable identity immediately before the cancellation request, as
      // the Release coordinator does.
      const current = await read<WorkflowRun>("actions/runs/" + candidate.id);
      if (
        !trustedMainPushRun(current, repository, "release.yml") ||
        current.id !== candidate.id ||
        current.head_sha !== sha ||
        current.run_attempt !== candidate.run_attempt ||
        current.status === "completed"
      )
        continue;
      try {
        await gh(["api", "--method", "POST", root + "actions/runs/" + candidate.id + "/cancel"]);
      } catch (error) {
        // Completion racing cancellation is success; other failures stay visible.
        if ((await read<WorkflowRun>("actions/runs/" + candidate.id)).status !== "completed")
          throw error;
        settled.add(candidate.id);
        continue;
      }
      settled.add(candidate.id);
      console.log("Cancelled release candidate run", candidate.id, "of superseded source", sha);
    }
  };
  // A source whose release candidate already built only needs its remaining CI jobs to
  // publish. Superseding it throws that build away, and while merges outpace macOS
  // runners every source loses its CI this way and no beta ships (2026-12-03). Keep it.
  // A failed listing must not stop the sweep, so it falls back to superseding.
  const candidateBuilt = async (sha: string): Promise<boolean> => {
    try {
      const candidates = await read<{ workflow_runs: WorkflowRun[] }>(
        "actions/workflows/release.yml/runs?branch=main&event=push&head_sha=" +
          sha +
          "&per_page=100",
      );
      return candidates.workflow_runs.some(
        (candidate) =>
          trustedMainPushRun(candidate, repository, "release.yml") &&
          candidate.head_sha === sha &&
          candidate.status === "completed" &&
          candidate.conclusion === "success",
      );
    } catch (error) {
      console.warn("Could not read release candidates of", sha + "; superseding anyway:", error);
      return false;
    }
  };
  // A superseded source's CI run has left the queue, so no later invocation looks at
  // its candidate again. Retry once here, and never let one source's candidate stop
  // the sweep: the remaining queued runs are still superseded before the failure is
  // reported.
  const candidateFailures: { sha: string; error: unknown }[] = [];
  const cancelCandidatesOrRecord = async (sha: string): Promise<void> => {
    const settled = new Set<number>();
    for (let attempt = 1; ; attempt++) {
      try {
        await cancelCandidates(sha, settled);
        return;
      } catch (error) {
        if (attempt === 1) {
          console.warn("Release candidate cleanup failed for", sha + "; retrying once:", error);
          continue;
        }
        candidateFailures.push({ sha, error });
        return;
      }
    }
  };
  // A newer beta source with green CI is what the publisher ships, so an older source can
  // no longer be selected and its built candidate earns it nothing.
  const newerSourceQualified = async (run: WorkflowRun): Promise<boolean> => {
    for (const newer of newestRuns)
      if (
        trusted(newer) &&
        newer.run_number > run.run_number &&
        newer.head_sha !== run.head_sha &&
        newer.status === "completed" &&
        newer.conclusion === "success" &&
        (await betaSource(newer))
      )
        return true;
    return false;
  };
  // At most one built source is kept per sweep: the oldest, whose queued jobs are first in
  // line for runners. Keeping every built source would stop the cleanup altogether.
  let keptBuilt = false;
  const queuedRuns = [
    ...new Map(queued.flatMap((page) => page.workflow_runs).map((run) => [run.id, run])).values(),
  ].toSorted((a, b) => a.run_number - b.run_number);
  for (const run of queuedRuns) {
    if (
      !trusted(run) ||
      run.status !== "queued" ||
      // A person's rerun is deliberate, so it stays. ci-runner-retry's automatic retries
      // (a bot actor) supersede like first attempts. Without actor data, keep the run.
      (run.run_attempt !== 1 && run.triggering_actor?.type !== "Bot") ||
      run.run_number >= newest.run_number ||
      run.head_sha === newest.head_sha
    )
      continue;
    await readCommit(run.head_sha);
    if (protectedSources.get(run.head_sha)) continue;
    const replacement = await eligibleReplacement();
    if (
      !replacement ||
      run.run_number >= replacement.run_number ||
      run.head_sha === replacement.head_sha
    )
      continue;
    const comparison = await read<{ status: string }>(
      "compare/" + run.head_sha + "..." + replacement.head_sha + "?per_page=1",
    );
    if (comparison.status !== "ahead") continue;
    const jobs = await pages<{ jobs: Job[] }>("actions/runs/" + run.id + "/jobs?per_page=100");
    // Linux and Windows jobs start within seconds of a push, so waiting for every job
    // to be unassigned would never supersede anything while macOS runners are saturated.
    // Finished jobs are fine; every unfinished one must still lack a runner, which keeps
    // the run short of green. A job that is running stays: a later sweep sees it again.
    // A run waiting only on its result job has finished every test: keep it.
    const runJobs = jobs.flatMap((page) => page.jobs);
    const unfinished = runJobs.filter((job) => job.status !== "completed");
    if (
      unfinished.every((job) => job.name === RESULT_JOB) ||
      unfinished.some((job) => job.status !== "queued" || job.runner_id !== 0)
    )
      continue;
    // Keep a source whose candidate already built only while it can still publish: its CI
    // has no failed job, no newer source has qualified, and no other built source is kept.
    if (
      !keptBuilt &&
      !failedJob(runJobs) &&
      !(await newerSourceQualified(run)) &&
      (await candidateBuilt(run.head_sha))
    ) {
      keptBuilt = true;
      console.log("Kept queued main CI run", run.id, "because its release candidate is built");
      continue;
    }
    // Re-read mutable identity immediately before the cancellation request.
    // GitHub has no conditional queued-only cancel; a start can still race the POST.
    const current = await read<WorkflowRun>("actions/runs/" + run.id);
    if (
      !trusted(current) ||
      current.id !== run.id ||
      current.head_sha !== run.head_sha ||
      current.run_attempt !== run.run_attempt ||
      current.status !== "queued"
    )
      continue;
    try {
      await gh(["api", "--method", "POST", root + "actions/runs/" + run.id + "/cancel"]);
    } catch (error) {
      // A run may leave the queue while the request is in flight.
      if ((await read<WorkflowRun>("actions/runs/" + run.id)).status === "queued") throw error;
      continue;
    }
    cancelled.push(run.id);
    console.log("Superseded queued main CI run", run.id, "with", replacement.id);
    await cancelCandidatesOrRecord(run.head_sha);
  }
  if (candidateFailures.length)
    throw new AggregateError(
      candidateFailures.map((failure) => failure.error),
      "Superseded main CI runs " +
        (cancelled.join(", ") || "none") +
        ", but release candidates of " +
        candidateFailures.map((failure) => failure.sha).join(", ") +
        " are still running. Cancel them with gh run cancel <candidate-run-id>. Causes: " +
        candidateFailures.map((failure) => String(failure.error)).join("; "),
    );
  return cancelled;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) throw new Error("GITHUB_REPOSITORY is required");
  await supersedeQueuedCi(repository);
}
