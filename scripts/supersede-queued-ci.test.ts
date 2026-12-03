import { describe, expect, it, vi } from "vitest";
import { supersedeQueuedCi } from "./supersede-queued-ci.ts";
import type { Gh } from "./lib/github-cli.ts";
import type { WorkflowRun } from "./release/release-github.ts";

interface Job {
  name?: string;
  status: string;
  conclusion?: string;
  started_at: string | null;
  runner_id: number | null;
}
const finished = (conclusion = "success", name?: string): Job => ({
  ...(name ? { name } : {}),
  status: "completed",
  conclusion,
  started_at: "2026-11-02T10:00:00Z",
  runner_id: 12,
});
const waiting = (name?: string): Job => ({
  ...(name ? { name } : {}),
  status: "queued",
  started_at: null,
  runner_id: 0,
});
const repository = "lopes-felipe/f5";
const root = "repos/" + repository + "/";
const run = (id: number): WorkflowRun => ({
  id,
  head_sha: id.toString(16).padStart(40, "0"),
  head_branch: "main",
  event: "push",
  run_attempt: 1,
  run_number: id,
  status: "queued",
  conclusion: null,
  workflow_id: 1,
  path: ".github/workflows/ci.yml",
  repository: { full_name: repository },
  head_repository: { full_name: repository },
  created_at: "2026-11-02T10:00:00Z",
  updated_at: "2026-11-02T10:00:00Z",
  run_started_at: "",
});
/** The release candidate that a main push starts alongside CI run `source`. */
const candidate = (id: number, source: WorkflowRun, changes: Partial<WorkflowRun> = {}) => ({
  ...run(id),
  head_sha: source.head_sha,
  path: ".github/workflows/release.yml",
  status: "in_progress",
  ...changes,
});

function harness() {
  const state = {
    newest: run(3) as WorkflowRun | undefined,
    newestRuns: null as WorkflowRun[] | null,
    queued: [[run(1)], [run(2), run(3)]],
    total: 3,
    files: [[{ filename: "src/main.ts" }]] as {
      filename: string;
      previous_filename?: string;
      status?: string;
    }[][],
    filesBySha: new Map<string, { filename: string; previous_filename?: string }[]>(),
    parentsBySha: new Map<string, { sha: string }[]>(),
    comparison: "ahead",
    current: new Map<number, WorkflowRun>(),
    jobs: [[{ status: "queued", started_at: null, runner_id: 0 }]] as Job[][],
    // Per-run job pages; runs not listed here use `jobs`.
    jobsByRun: new Map<number, Job[][]>(),
    fileError: false,
    cancelError: false,
    afterCancel: "queued",
    candidates: [] as WorkflowRun[],
    // How many candidate cancel requests (to `candidateCancelErrorIds`, or to any
    // candidate when null) and candidate listings fail before they start succeeding.
    candidateCancelErrors: 0,
    candidateCancelErrorIds: null as Set<number> | null,
    candidateAfterCancel: "in_progress",
    candidateListErrors: 0,
  };
  const gh = vi.fn<Gh>(async (args) => {
    const path = args.at(-1)!.slice(root.length);
    let response: unknown;
    if (path.includes("status=queued"))
      response = state.queued.map((workflow_runs) => ({ total_count: state.total, workflow_runs }));
    else if (path.startsWith("actions/workflows/release.yml/")) {
      if (state.candidateListErrors-- > 0) throw new Error("candidate list API unavailable");
      // GitHub filters by head_sha; keep one mismatched row to prove the script rechecks it.
      const sha = /head_sha=([a-f0-9]+)/.exec(path)![1]!;
      response = {
        workflow_runs: state.candidates.filter(
          (item) => item.head_sha === sha || item.head_sha === "f".repeat(40),
        ),
      };
    } else if (path.startsWith("actions/workflows/"))
      response = {
        workflow_runs: state.newestRuns ?? (state.newest ? [state.newest] : []),
      };
    else if (path.startsWith("commits/")) {
      if (state.fileError) throw new Error("commit API unavailable");
      const sha = path.split("/")[1]!.split("?")[0]!;
      const files = state.filesBySha.get(sha);
      response = (files ? [files] : state.files).map((files) => ({
        files,
        parents: state.parentsBySha.get(sha) ?? [{ sha: "0".repeat(40) }],
      }));
    } else if (path.startsWith("compare/")) response = { status: state.comparison };
    else if (path.endsWith("/cancel")) {
      const id = Number(path.split("/").at(-2));
      const target = state.candidates.find((item) => item.id === id);
      if (target) {
        if (
          (state.candidateCancelErrorIds && !state.candidateCancelErrorIds.has(id)) ||
          state.candidateCancelErrors-- <= 0
        )
          return "";
        state.current.set(id, { ...target, status: state.candidateAfterCancel });
        throw new Error("candidate cancel API unavailable");
      }
      if (state.cancelError) {
        state.current.set(1, { ...run(1), status: state.afterCancel });
        throw new Error("cancel API unavailable");
      }
      return "";
    } else if (path.includes("/jobs?")) {
      const id = Number(path.split("/")[2]);
      response = (state.jobsByRun.get(id) ?? state.jobs).map((jobs) => ({ jobs }));
    } else if (/^actions\/runs\/\d+$/.test(path)) {
      const id = Number(path.split("/").at(-1));
      response =
        state.current.get(id) ?? state.candidates.find((item) => item.id === id) ?? run(id);
    } else throw new Error("Unexpected gh request: " + args.join(" "));
    return JSON.stringify(response);
  });
  const cancellations = () => gh.mock.calls.filter(([args]) => args.includes("POST"));
  return { state, gh, cancellations };
}

describe("supersedeQueuedCi", () => {
  it("cancels only older queued pushes across all result pages", async () => {
    const { gh, cancellations } = harness();
    expect(await supersedeQueuedCi(repository, gh)).toEqual([1, 2]);
    expect(cancellations().map(([args]) => args)).toEqual([
      ["api", "--method", "POST", root + "actions/runs/1/cancel"],
      ["api", "--method", "POST", root + "actions/runs/2/cancel"],
    ]);
    expect(gh).toHaveBeenCalledWith([
      "api",
      "--paginate",
      "--slurp",
      root + "actions/workflows/ci.yml/runs?branch=main&event=push&status=queued&per_page=100",
    ]);
  });

  it("uses the latest beta-eligible commit when the newest push is acceptance-only", async () => {
    const { state, gh, cancellations } = harness();
    state.newestRuns = [run(3), run(2), run(1)];
    state.filesBySha.set(run(3).head_sha, [
      { filename: "docs/computer-certification/acceptance-1.2.3-codex.json" },
    ]);
    state.filesBySha.set(run(2).head_sha, [{ filename: "src/main.ts" }]);
    expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
    expect(cancellations()).toHaveLength(1);
    expect(gh).toHaveBeenCalledWith([
      "api",
      "repos/" +
        repository +
        "/compare/" +
        run(1).head_sha +
        "..." +
        run(2).head_sha +
        "?per_page=1",
    ]);
  });

  it("keeps queued eligible sources when every newer run is acceptance-only", async () => {
    const { state, gh, cancellations } = harness();
    state.newestRuns = [run(3), run(2)];
    state.filesBySha.set(run(3).head_sha, [
      { filename: "docs/computer-certification/acceptance-3.json" },
    ]);
    state.queued = [[run(2)]];
    expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
    expect(cancellations()).toEqual([]);
  });

  it("does not mistake a rename of source code into an acceptance report for acceptance-only changes", async () => {
    const { state, gh } = harness();
    state.filesBySha.set(run(3).head_sha, [
      {
        filename: "docs/computer-certification/acceptance-3.json",
        previous_filename: "src/main.ts",
      },
    ]);
    expect(await supersedeQueuedCi(repository, gh)).toEqual([1, 2]);
  });

  it.each(["failure", "cancelled", "timed_out", "action_required"])(
    "keeps older sources when the newest eligible run already ended in %s",
    async (conclusion) => {
      const { state, gh, cancellations } = harness();
      state.newest = { ...run(3), status: "completed", conclusion };
      expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
      expect(cancellations()).toEqual([]);
    },
  );

  it("uses a successful newest eligible run to supersede queued sources", async () => {
    const { state, gh } = harness();
    state.newest = { ...run(3), status: "completed", conclusion: "success" };
    expect(await supersedeQueuedCi(repository, gh)).toEqual([1, 2]);
  });

  it("keeps true merge commits whose API diff cannot prove first-parent intent safety", async () => {
    const { state, gh, cancellations } = harness();
    state.parentsBySha.set(
      run(1).head_sha,
      [run(2), run(3)].map((run) => ({ sha: run.head_sha })),
    );
    state.queued = [[run(1)]];
    expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
    expect(cancellations()).toEqual([]);
  });

  it("does not use an ambiguous merge commit as a replacement source", async () => {
    const { state, gh, cancellations } = harness();
    state.parentsBySha.set(
      run(3).head_sha,
      [run(1), run(2)].map((run) => ({ sha: run.head_sha })),
    );
    expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
    expect(cancellations()).toEqual([]);
  });

  it.each(["added", "modified", "removed", "renamed"])(
    "protects %s release intent files",
    async (status) => {
      const { state, gh, cancellations } = harness();
      state.files = [[{ filename: "release-intent.json", status }]];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
      expect(cancellations()).toEqual([]);
    },
  );

  it("protects an intent renamed away on a later file page", async () => {
    const { state, gh, cancellations } = harness();
    state.files.push([
      { filename: "archived-intent.json", previous_filename: "release-intent.json" },
    ]);
    await supersedeQueuedCi(repository, gh);
    expect(cancellations()).toEqual([]);
  });

  it("preserves runs when the commit API file limit could hide intent changes", async () => {
    const { state, gh, cancellations } = harness();
    state.files = [Array.from({ length: 3000 }, (_, i) => ({ filename: "file-" + i }))];
    await supersedeQueuedCi(repository, gh);
    expect(cancellations()).toEqual([]);
  });

  it.each([
    { status: "in_progress" },
    { status: "completed" },
    { status: "waiting" },
    { event: "pull_request" },
    { event: "schedule" },
    { event: "workflow_dispatch" },
    { head_branch: "feature" },
    { path: ".github/workflows/release.yml" },
    { repository: { full_name: "another/repo" } },
    { head_repository: { full_name: "another/repo" } },
    { head_sha: "invalid" },
    { run_number: 4 },
    { head_sha: run(3).head_sha },
  ])("preserves ineligible run %j", async (changes) => {
    const { state, gh, cancellations } = harness();
    state.queued = [[{ ...run(1), ...changes }]];
    await supersedeQueuedCi(repository, gh);
    expect(cancellations()).toEqual([]);
  });

  it.each(["identical", "behind", "diverged"])(
    "preserves runs without a newer descendant (%s)",
    async (comparison) => {
      const { state, gh, cancellations } = harness();
      state.comparison = comparison;
      await supersedeQueuedCi(repository, gh);
      expect(cancellations()).toEqual([]);
    },
  );

  it.each([
    { status: "in_progress" },
    { status: "completed" },
    { run_attempt: 2 },
    { head_sha: run(2).head_sha },
    { id: 99 },
    { head_repository: { full_name: "another/repo" } },
  ])("rechecks mutable run identity before cancelling (%j)", async (changes) => {
    const { state, gh, cancellations } = harness();
    state.queued = [[run(1)]];
    state.current.set(1, { ...run(1), ...changes });
    await supersedeQueuedCi(repository, gh);
    expect(cancellations()).toEqual([]);
  });

  it.each([
    { status: "in_progress", started_at: null, runner_id: 12 },
    { status: "queued", started_at: "2026-11-02T10:00:00Z", runner_id: 12 },
    { status: "queued", started_at: null, runner_id: null },
  ])("preserves runs whose unfinished jobs have started (%j)", async (job) => {
    const { state, gh, cancellations } = harness();
    state.jobs.push([job]);
    await supersedeQueuedCi(repository, gh);
    expect(cancellations()).toEqual([]);
  });

  it.each(["success", "failure"])(
    "cancels a run whose finished jobs ended in %s while the rest await a runner",
    async (conclusion) => {
      const { state, gh, cancellations } = harness();
      state.queued = [[run(1)]];
      state.jobsByRun.set(1, [[finished(conclusion), waiting()], [waiting()]]);
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
      expect(cancellations()).toHaveLength(1);
    },
  );

  it("preserves a run whose jobs have all finished", async () => {
    const { state, gh, cancellations } = harness();
    state.queued = [[run(1)]];
    state.jobsByRun.set(1, [[finished()]]);
    expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
    expect(cancellations()).toEqual([]);
  });

  it("preserves a run whose tests all finished while only CI result awaits a runner", async () => {
    const { state, gh, cancellations } = harness();
    state.queued = [[run(1)]];
    state.jobsByRun.set(1, [[finished(), finished(), waiting("CI result")]]);
    expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
    expect(cancellations()).toEqual([]);
  });

  it("still supersedes a run waiting on CI result and a test job", async () => {
    const { state, gh } = harness();
    state.queued = [[run(1)]];
    state.jobsByRun.set(1, [[finished(), waiting("macos-desktop"), waiting("CI result")]]);
    expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
  });

  it("preserves a partly started run while any unfinished job is running", async () => {
    const { state, gh, cancellations } = harness();
    state.queued = [[run(1)]];
    state.jobsByRun.set(1, [
      [
        finished(),
        { status: "in_progress", started_at: "2026-11-02T10:00:00Z", runner_id: 13 },
        waiting(),
      ],
    ]);
    expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
    expect(cancellations()).toEqual([]);
  });

  it("keeps a healthy older run when the unfinished replacement already failed a job", async () => {
    const { state, gh, cancellations } = harness();
    state.queued = [[run(1)]];
    state.jobsByRun.set(1, [[finished(), waiting()]]);
    state.jobsByRun.set(3, [
      [finished(), finished("failure", "windows-server-unit (2)"), waiting()],
    ]);
    expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
    expect(cancellations()).toEqual([]);
  });

  it.each(["skipped", "neutral"])(
    "accepts an unfinished replacement whose finished jobs were %s",
    async (conclusion) => {
      const { state, gh } = harness();
      state.queued = [[run(1)]];
      state.jobsByRun.set(3, [[finished(conclusion), waiting()]]);
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
    },
  );

  it.each([
    { triggering_actor: { login: "lopes-felipe", type: "User" } },
    { triggering_actor: null },
    {},
  ])("never supersedes a rerun a person started (%j)", async (actor) => {
    const { state, gh, cancellations } = harness();
    const rerun = { ...run(1), run_attempt: 2, ...actor };
    state.queued = [[rerun]];
    state.current.set(1, rerun);
    state.jobsByRun.set(1, [[finished(), waiting()]]);
    expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
    expect(cancellations()).toEqual([]);
  });

  it("supersedes an automatic retry like a first attempt", async () => {
    const { state, gh } = harness();
    const retry = {
      ...run(1),
      run_attempt: 2,
      triggering_actor: { login: "github-actions[bot]", type: "Bot" },
    };
    state.queued = [[retry]];
    state.current.set(1, retry);
    state.jobsByRun.set(1, [[finished(), waiting()]]);
    expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
  });

  it("cancels a queued job with started_at set and runner_id zero", async () => {
    const { state, gh, cancellations } = harness();
    state.queued = [[run(1)]];
    state.jobs = [
      [
        {
          status: "queued",
          started_at: "2026-11-02T10:00:00Z",
          runner_id: 0,
        },
      ],
    ];
    expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
    expect(cancellations()).toHaveLength(1);
  });

  it.each([undefined, { ...run(3), event: "pull_request" }])(
    "does nothing without a trusted newest main push",
    async (newest) => {
      const { state, gh, cancellations } = harness();
      state.newest = newest;
      await supersedeQueuedCi(repository, gh);
      expect(cancellations()).toEqual([]);
      expect(gh).toHaveBeenCalledTimes(1);
    },
  );

  it("fails closed when the workflow search limit could truncate the queue", async () => {
    const { state, gh, cancellations } = harness();
    state.total = 1000;
    await expect(supersedeQueuedCi(repository, gh)).rejects.toThrow("Too many queued CI runs");
    expect(cancellations()).toEqual([]);
  });

  it("preserves runs when intent protection cannot be checked", async () => {
    const { state, gh, cancellations } = harness();
    state.fileError = true;
    await expect(supersedeQueuedCi(repository, gh)).rejects.toThrow("commit API unavailable");
    expect(cancellations()).toEqual([]);
  });

  it.each(["in_progress", "completed"])(
    "tolerates a cancellation rejected after the run becomes %s",
    async (status) => {
      const { state, gh } = harness();
      state.queued = [[run(1)]];
      state.cancelError = true;
      state.afterCancel = status;
      expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
    },
  );

  it("reports cancellation errors while the run remains queued", async () => {
    const { state, gh } = harness();
    state.cancelError = true;
    await expect(supersedeQueuedCi(repository, gh)).rejects.toThrow("cancel API unavailable");
  });

  describe("release candidates of superseded sources", () => {
    const posts = (cancellations: ReturnType<typeof harness>["cancellations"]) =>
      cancellations().map(([args]) => args.at(-1)!.slice(root.length));

    it("keeps a queued source whose release candidate already built", async () => {
      // 2026-12-03: 23b4099c's candidate passed at 14:01, then its CI lost its queued
      // macOS jobs to supersession at 14:40, so no beta could ship.
      const { state, gh, cancellations } = harness();
      state.candidates = [
        candidate(101, run(1), { status: "completed", conclusion: "success" }),
        candidate(102, run(2)),
      ];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([2]);
      expect(posts(cancellations)).toEqual(["actions/runs/2/cancel", "actions/runs/102/cancel"]);
    });

    const built = (source: WorkflowRun, id = source.id + 100) =>
      candidate(id, source, { status: "completed", conclusion: "success" });

    it("still supersedes a built source whose CI already failed a job", async () => {
      // CI result fails this attempt whatever macOS does, so the source cannot publish.
      const { state, gh } = harness();
      state.queued = [[run(1)]];
      state.jobsByRun.set(1, [[finished("failure", "server-unit (1)"), waiting("macos-profiles")]]);
      state.candidates = [built(run(1))];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
    });

    it("keeps only the oldest built source in one sweep", async () => {
      const { state, gh, cancellations } = harness();
      state.newest = run(4);
      state.queued = [
        [run(3), run(1)],
        [run(2), run(4)],
      ];
      state.total = 4;
      state.candidates = [built(run(1)), built(run(2)), built(run(3))];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([2, 3]);
      expect(posts(cancellations)).toEqual(["actions/runs/2/cancel", "actions/runs/3/cancel"]);
    });

    it("drops the exemption once a newer beta source has qualified", async () => {
      const { state, gh } = harness();
      state.newestRuns = [run(3), { ...run(2), status: "completed", conclusion: "success" }];
      state.queued = [[run(1)]];
      state.candidates = [built(run(1))];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
    });

    it("keeps the exemption when the newer green source is acceptance-only", async () => {
      // The publisher cannot ship an acceptance-only commit, so the older source can still.
      const { state, gh } = harness();
      state.newestRuns = [run(3), { ...run(2), status: "completed", conclusion: "success" }];
      state.filesBySha.set(run(2).head_sha, [
        { filename: "docs/computer-certification/acceptance-2.json" },
      ]);
      state.queued = [[run(1)]];
      state.candidates = [built(run(1))];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
    });

    it("supersedes as usual when the built-candidate listing cannot be read", async () => {
      const { state, gh } = harness();
      state.queued = [[run(1)]];
      state.candidates = [built(run(1))];
      state.candidateListErrors = 1;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
      expect(warn).toHaveBeenCalledWith(
        "Could not read release candidates of",
        run(1).head_sha + "; superseding anyway:",
        expect.any(Error),
      );
      warn.mockRestore();
    });

    it.each(["failure", "cancelled"])(
      "still supersedes a source whose candidate ended in %s",
      async (conclusion) => {
        const { state, gh } = harness();
        state.queued = [[run(1)]];
        state.candidates = [candidate(101, run(1), { status: "completed", conclusion })];
        expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
      },
    );

    it("ignores a built candidate that is not a trusted main push of the same commit", async () => {
      const { state, gh } = harness();
      state.queued = [[run(1)]];
      state.candidates = [
        candidate(101, run(1), {
          status: "completed",
          conclusion: "success",
          event: "workflow_dispatch",
        }),
        candidate(102, run(1), {
          status: "completed",
          conclusion: "success",
          head_sha: "f".repeat(40),
        }),
      ];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
    });

    it("cancels each superseded source's unfinished candidate after its CI run", async () => {
      const { state, gh, cancellations } = harness();
      state.candidates = [
        candidate(101, run(1)),
        candidate(102, run(2), { status: "queued" }),
        // The replacement's own candidate is the one that may publish.
        candidate(103, run(3)),
      ];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1, 2]);
      expect(posts(cancellations)).toEqual([
        "actions/runs/1/cancel",
        "actions/runs/101/cancel",
        "actions/runs/2/cancel",
        "actions/runs/102/cancel",
      ]);
      expect(gh).toHaveBeenCalledWith([
        "api",
        root +
          "actions/workflows/release.yml/runs?branch=main&event=push&head_sha=" +
          run(1).head_sha +
          "&per_page=100",
      ]);
    });

    it("cancels the candidate of a partly started run it supersedes", async () => {
      const { state, gh, cancellations } = harness();
      state.queued = [[run(1)]];
      state.jobsByRun.set(1, [[finished(), waiting()]]);
      state.candidates = [candidate(101, run(1))];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
      expect(posts(cancellations)).toEqual(["actions/runs/1/cancel", "actions/runs/101/cancel"]);
    });

    // A built (completed, success) candidate keeps its CI run instead; see above.
    it.each([
      { status: "completed", conclusion: "failure" },
      { event: "workflow_dispatch" },
      { head_branch: "feature" },
      { path: ".github/workflows/release-upgrade.yml" },
      { repository: { full_name: "another/repo" } },
      { head_repository: { full_name: "another/repo" } },
      { head_sha: "f".repeat(40) },
    ])("leaves candidate %j alone", async (changes) => {
      const { state, gh, cancellations } = harness();
      state.queued = [[run(1)]];
      state.candidates = [candidate(101, run(1), changes)];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
      expect(posts(cancellations)).toEqual(["actions/runs/1/cancel"]);
    });

    it("never looks for candidates of a release-intent source", async () => {
      const { state, gh, cancellations } = harness();
      state.files = [[{ filename: "release-intent.json", status: "modified" }]];
      state.candidates = [candidate(101, run(1)), candidate(102, run(2))];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
      expect(cancellations()).toEqual([]);
      expect(gh.mock.calls.some(([args]) => args.at(-1)!.includes("release.yml"))).toBe(false);
    });

    it.each(["in_progress", "completed"])(
      "keeps the candidate when the CI run became %s instead of being cancelled",
      async (status) => {
        const { state, gh, cancellations } = harness();
        state.queued = [[run(1)]];
        state.candidates = [candidate(101, run(1))];
        state.cancelError = true;
        state.afterCancel = status;
        expect(await supersedeQueuedCi(repository, gh)).toEqual([]);
        expect(posts(cancellations)).toEqual(["actions/runs/1/cancel"]);
        // Only the built-candidate check before the cancel reads candidates; none are
        // looked up for cancellation.
        expect(gh.mock.calls.filter(([args]) => args.at(-1)!.includes("release.yml"))).toHaveLength(
          1,
        );
      },
    );

    it("treats a candidate that completed during cancellation as done", async () => {
      const { state, gh, cancellations } = harness();
      state.candidates = [candidate(101, run(1)), candidate(102, run(2))];
      state.candidateCancelErrors = Infinity;
      state.candidateAfterCancel = "completed";
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1, 2]);
      expect(posts(cancellations)).toHaveLength(4);
    });

    it.each(["queued", "in_progress", "waiting", "pending", "requested"])(
      "cancels a candidate that is %s",
      async (status) => {
        const { state, gh, cancellations } = harness();
        state.queued = [[run(1)]];
        state.candidates = [candidate(101, run(1), { status })];
        expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
        expect(posts(cancellations)).toEqual(["actions/runs/1/cancel", "actions/runs/101/cancel"]);
      },
    );

    it("cancels every unfinished candidate run of one source", async () => {
      const { state, gh, cancellations } = harness();
      state.queued = [[run(1)]];
      state.candidates = [
        candidate(101, run(1)),
        candidate(111, run(1), { status: "queued", run_attempt: 2 }),
        candidate(121, run(1), { status: "completed", conclusion: "cancelled" }),
      ];
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
      expect(posts(cancellations)).toEqual([
        "actions/runs/1/cancel",
        "actions/runs/101/cancel",
        "actions/runs/111/cancel",
      ]);
    });

    it.each([
      { status: "completed", conclusion: "success" },
      { run_attempt: 2 },
      { head_sha: run(2).head_sha },
      { id: 999 },
      { path: ".github/workflows/release-upgrade.yml" },
      { head_repository: { full_name: "another/repo" } },
    ])("rechecks candidate identity before cancelling (%j)", async (changes) => {
      const { state, gh, cancellations } = harness();
      state.queued = [[run(1)]];
      state.candidates = [candidate(101, run(1))];
      state.current.set(101, candidate(101, run(1), changes));
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
      expect(posts(cancellations)).toEqual(["actions/runs/1/cancel"]);
    });

    it("retries a failed candidate cancellation once without repeating accepted ones", async () => {
      const { state, gh, cancellations } = harness();
      state.queued = [[run(1)]];
      state.candidates = [candidate(101, run(1)), candidate(111, run(1))];
      state.candidateCancelErrorIds = new Set([111]);
      state.candidateCancelErrors = 1;
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
      expect(posts(cancellations)).toEqual([
        "actions/runs/1/cancel",
        "actions/runs/101/cancel",
        "actions/runs/111/cancel",
        "actions/runs/111/cancel",
      ]);
    });

    it("retries a failed candidate listing once", async () => {
      const { state, gh, cancellations } = harness();
      state.queued = [[run(1)]];
      state.candidates = [candidate(101, run(1))];
      // The first failure is the built-candidate check, which falls back to superseding;
      // the second is the post-cancel lookup, which must be retried.
      state.candidateListErrors = 2;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(await supersedeQueuedCi(repository, gh)).toEqual([1]);
      expect(posts(cancellations)).toEqual(["actions/runs/1/cancel", "actions/runs/101/cancel"]);
      expect(gh.mock.calls.filter(([args]) => args.at(-1)!.includes("release.yml"))).toHaveLength(
        3,
      );
      expect(warn).toHaveBeenCalledWith(
        "Release candidate cleanup failed for",
        run(1).head_sha + "; retrying once:",
        expect.any(Error),
      );
      warn.mockRestore();
    });

    it("keeps superseding the queue when one source's candidate cannot be cancelled", async () => {
      const { state, gh, cancellations } = harness();
      state.candidates = [candidate(101, run(1)), candidate(102, run(2))];
      state.candidateCancelErrorIds = new Set([101]);
      state.candidateCancelErrors = Infinity;
      const failure = await supersedeQueuedCi(repository, gh).then(
        () => undefined,
        (error: unknown) => error as AggregateError,
      );
      // Both queued CI runs and the healthy candidate were still handled.
      expect(posts(cancellations)).toEqual([
        "actions/runs/1/cancel",
        "actions/runs/101/cancel",
        "actions/runs/101/cancel",
        "actions/runs/2/cancel",
        "actions/runs/102/cancel",
      ]);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure!.errors).toHaveLength(1);
      expect(failure!.message).toContain("Superseded main CI runs 1, 2");
      expect(failure!.message).toContain(run(1).head_sha);
      expect(failure!.message).not.toContain(run(2).head_sha);
      expect(failure!.message).toContain("candidate cancel API unavailable");
    });

    it("keeps superseding the queue when candidate listings keep failing", async () => {
      const { state, gh, cancellations } = harness();
      state.candidates = [candidate(101, run(1)), candidate(102, run(2))];
      state.candidateListErrors = Infinity;
      const failure = await supersedeQueuedCi(repository, gh).then(
        () => undefined,
        (error: unknown) => error as AggregateError,
      );
      expect(posts(cancellations)).toEqual(["actions/runs/1/cancel", "actions/runs/2/cancel"]);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure!.errors).toHaveLength(2);
      expect(failure!.message).toContain(run(1).head_sha);
      expect(failure!.message).toContain(run(2).head_sha);
      expect(failure!.message).toContain("candidate list API unavailable");
    });
  });
});
