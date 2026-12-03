import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { expect, it } from "vitest";
import {
  assertReleaseCiJobs,
  dryRunReleaseVersion,
  jobCondition,
  requiredReleaseCiJobs,
  selectReleaseCiRun,
  type CiWorkflow,
  type CiRun,
} from "./lib/release-qualification.ts";
const workflow = parse(
  readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
) as CiWorkflow;
const main: CiRun = {
  id: 10,
  head_branch: "main",
  head_sha: "release",
  event: "push",
  status: "completed",
  conclusion: "success",
  run_attempt: 1,
  run_number: 10,
};
it("preserves beta feed selection and stable tags in release rehearsals", () => {
  expect(dryRunReleaseVersion("0.1.1-beta.2", "42")).toBe("0.1.1-beta.2.dryrun.42");
  expect(dryRunReleaseVersion("0.1.1", "42")).toBe("0.1.1");
  expect(() => dryRunReleaseVersion("v0.1.1", "42")).toThrow();
  expect(() => dryRunReleaseVersion("0.1.1", "42\nchannel=beta")).toThrow();
});
it("requires a main push run and rejects failed latest attempts instead of using older green runs", () => {
  expect(
    selectReleaseCiRun([main, { ...main, head_branch: "feature", run_number: 11 }], "release"),
  ).toEqual(main);
  expect(() => selectReleaseCiRun([{ ...main, head_branch: "feature" }], "release")).toThrow();
  expect(() =>
    selectReleaseCiRun([main, { ...main, run_attempt: 2, conclusion: "failure" }], "release"),
  ).toThrow();
  expect(() =>
    selectReleaseCiRun(
      [main, { ...main, id: 11, run_number: 11, conclusion: "failure" }],
      "release",
    ),
  ).toThrow();
});
it("drops only jobs whose condition limits them to pull requests", () => {
  const synthetic: CiWorkflow = {
    jobs: {
      plain: { "runs-on": "ubuntu-latest" },
      prOnly: { "runs-on": "ubuntu-latest", if: "github.event_name == 'pull_request'" },
      prOnlyExpr: { "runs-on": "ubuntu-latest", if: "${{  github.event_name == 'pull_request' }}" },
      notPr: { "runs-on": "ubuntu-latest", if: "github.event_name != 'pull_request'" },
      mixed: {
        "runs-on": "ubuntu-latest",
        if: "github.event_name == 'pull_request' || github.ref == 'refs/heads/main'",
      },
      compound: {
        "runs-on": "ubuntu-latest",
        if: "github.event_name == 'pull_request' && !github.event.pull_request.draft",
      },
      unspaced: { "runs-on": "ubuntu-latest", if: "github.event_name=='pull_request'" },
      "ci-result": {
        "runs-on": "ubuntu-latest",
        needs: ["plain", "prOnly", "prOnlyExpr", "notPr", "mixed", "compound", "unspaced"],
      },
    },
  };
  // Anything but the exact form stays required, so it fails loudly rather than silently.
  expect(requiredReleaseCiJobs(synthetic, "all")).toEqual([
    "plain",
    "notPr",
    "mixed",
    "compound",
    "unspaced",
    "ci-result",
  ]);
});
it("never exempts CI result itself or every job it needs", () => {
  const prOnly = "github.event_name == 'pull_request'";
  expect(
    requiredReleaseCiJobs(
      {
        jobs: {
          plain: { "runs-on": "ubuntu-latest" },
          "ci-result": { "runs-on": "ubuntu-latest", if: prOnly, needs: ["plain"] },
        },
      },
      "all",
    ),
  ).toEqual(["plain", "ci-result"]);
  expect(() =>
    requiredReleaseCiJobs(
      {
        jobs: {
          burn: { "runs-on": "ubuntu-latest", if: prOnly },
          "ci-result": { "runs-on": "ubuntu-latest", if: "always()", needs: ["burn"] },
        },
      },
      "all",
    ),
  ).toThrow("at least one job that runs on main pushes");
});
it("keeps jobs with YAML boolean conditions required instead of throwing", () => {
  const parsed = parse(`
jobs:
  on: { runs-on: ubuntu-latest, if: true }
  off: { runs-on: ubuntu-latest, if: false }
  ci-result: { runs-on: ubuntu-latest, needs: [on, off] }
`) as CiWorkflow;
  expect(requiredReleaseCiJobs(parsed, "all")).toEqual(["on", "off", "ci-result"]);
});
it("requires only jobs that can run on a main push in the real CI workflow", () => {
  // A job kept by the release gate but skipped on main pushes stalls every beta (#1182).
  // Add a new push-runnable condition here only after checking it runs on main pushes.
  const pushRunnable = new Set<unknown>([
    undefined,
    true,
    "always()",
    "github.event_name != 'pull_request'",
  ]);
  const kept = requiredReleaseCiJobs(workflow, "all");
  for (const id of [...workflow.jobs["ci-result"]!.needs!, "ci-result"]) {
    const job = workflow.jobs[id]!;
    const name = job.name ?? id;
    if (!kept.some((k) => k === name || k.startsWith(name + " ("))) continue;
    expect(pushRunnable.has(jobCondition(job)), `${id}: if ${String(job.if)}`).toBe(true);
  }
});
it("derives matrix jobs and release-platform skips from the workflow and release profile", () => {
  const windows = requiredReleaseCiJobs(workflow, "windows"),
    all = requiredReleaseCiJobs(workflow, "all");
  expect(windows).toContain("windows-server-unit (3)");
  expect(windows).toContain("server-unit (2)");
  expect(windows).not.toContain("macos-workspaces");
  expect(all).toContain("macos-workspaces");
  expect(all).toContain("macos-server-unit (2)");
  expect(all).toContain("macos-integration");
  // Pull-request-only jobs never run on the main push run a release is qualified on.
  expect(all).not.toContain("burn-in");
  expect(all).not.toContain("burn-in-browser");
  expect(all).toContain("CI result");
  // The browser job is sharded; the release gate requires every shard.
  expect(all).toEqual(expect.arrayContaining(["browser (1)", "browser (2)"]));
  const successful = all.map((name) => ({ name, conclusion: "success" }));
  expect(() => assertReleaseCiJobs(successful, all)).not.toThrow();
  expect(() =>
    assertReleaseCiJobs(
      successful.filter((job) => job.name !== "browser (2)"),
      all,
    ),
  ).toThrow("browser (2)");
  const skipped = successful.map((job) =>
    job.name.startsWith("macos") ? { ...job, conclusion: "skipped" } : job,
  );
  expect(() => assertReleaseCiJobs(skipped, windows)).not.toThrow();
  expect(() => assertReleaseCiJobs(skipped, all)).toThrow("macos");
  expect(() =>
    assertReleaseCiJobs(
      successful.map((job) =>
        job.name === "windows-build" ? { ...job, conclusion: "skipped" } : job,
      ),
      windows,
    ),
  ).toThrow("windows-build");
});
