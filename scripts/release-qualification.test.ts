import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { expect, it } from "vitest";
import {
  assertReleaseCiJobs,
  dryRunReleaseVersion,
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
      "ci-result": {
        "runs-on": "ubuntu-latest",
        needs: ["plain", "prOnly", "prOnlyExpr", "notPr", "mixed"],
      },
    },
  };
  expect(requiredReleaseCiJobs(synthetic, "all")).toEqual(["plain", "notPr", "mixed", "ci-result"]);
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
