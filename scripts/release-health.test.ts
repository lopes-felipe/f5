import { describe, expect, it } from "vitest";
import {
  collect,
  compareReleaseTags,
  isReleasePullRequest,
  main,
  summarizeReleaseStatus,
  type CollectDeps,
  type ReleaseStatusInput,
  type StatusRelease,
  type StatusRun,
} from "./release-health.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const release = (tag_name: string, hours: number, draft = false): StatusRelease => ({
  tag_name,
  draft,
  created_at: hoursAgo(hours),
  published_at: draft ? null : hoursAgo(hours),
});
const run = (id: number, conclusion: string | null, hours: number): StatusRun => ({
  id,
  status: conclusion ? "completed" : "queued",
  conclusion,
  created_at: hoursAgo(hours),
  head_sha: String(id).padEnd(40, "a"),
  html_url: `https://example.test/runs/${id}`,
});
const healthy: ReleaseStatusInput = {
  now: NOW,
  releases: [release("v0.1.16-beta.3", 1), release("v0.1.15", 40)],
  tags: ["v0.1.16-beta.3", "v0.1.15"],
  publisherRuns: [run(10, "success", 1)],
  ciRuns: [run(20, "success", 1)],
  ciJobs: [],
  unreleased: [
    { sha: "c1", committedAt: NOW - 0.5 * 3_600_000 },
    { sha: "c2", committedAt: NOW - 0.2 * 3_600_000 },
  ],
  releasePullRequests: [],
};
const commit = (sha: string, hours: number) => ({ sha, committedAt: NOW - hours * 3_600_000 });

describe("summarizeReleaseStatus", () => {
  it("reports a healthy pipeline as ok", () => {
    const status = summarizeReleaseStatus(healthy);
    expect(status.verdict).toBe("ok");
    expect(status.problems).toEqual([]);
    expect(status.lines).toContain("Latest beta:   v0.1.16-beta.3 (1.0h ago)");
    expect(status.lines).toContain("Latest stable: v0.1.15 (40.0h ago)");
  });

  it("calls it stalled only when the oldest unreleased commit waited past the threshold", () => {
    const status = summarizeReleaseStatus({
      ...healthy,
      unreleased: [commit("aaaaaaaaaaaaaaaa", 4), commit("b", 1)],
    });
    expect(status.verdict).toBe("stalled");
    expect(status.problems[0]).toMatch(/Main commit aaaaaaaaaaaa merged 4\.0h ago/);
    // A quiet period then one fresh commit is not a stall, however old the last release is.
    expect(
      summarizeReleaseStatus({
        ...healthy,
        releases: [release("v0.1.16-beta.3", 9)],
        unreleased: [commit("fresh", 0.2)],
      }).verdict,
    ).toBe("ok");
    expect(summarizeReleaseStatus({ ...healthy, unreleased: [] }).verdict).toBe("ok");
  });

  it("skips commits that never publish, like the publisher does", () => {
    const status = summarizeReleaseStatus({
      ...healthy,
      unreleased: [commit("acceptance", 5), commit("fresh", 0.5)],
      ineligible: (sha) => sha === "acceptance",
    });
    expect(status.verdict).toBe("ok");
  });

  it("reports facts it could not read instead of calling the pipeline healthy", () => {
    const status = summarizeReleaseStatus({
      ...healthy,
      unreleased: null,
      unknown: ["main's history since v0.1.16-beta.3"],
    });
    expect(status.verdict).toBe("attention");
    expect(status.problems).toEqual(["Could not read main's history since v0.1.16-beta.3."]);
  });

  it("flags abandoned drafts, odd v* releases and bare tags newer than the latest release", () => {
    const status = summarizeReleaseStatus({
      ...healthy,
      releases: [
        ...healthy.releases,
        release("v0.1.16-beta.9", 30, true),
        release("v0.1.16-beta.4", 1, true),
        release("vnext", 2),
        release("0.0.0-guest-image-abc", 2),
      ],
      tags: [...healthy.tags, "v0.1.16-beta.9", "v0.1.16-beta.4", "v0.1.17-beta.1", "v0.1.0"],
    });
    expect(status.verdict).toBe("attention");
    expect(status.problems).toEqual([
      "Abandoned draft release(s) older than 24h: v0.1.16-beta.9.",
      "Published release(s) with non-release v* tags (they capture beta update checks): vnext.",
      // A fresh draft's public tag captures checks too (the v0.1.14-beta.6 failure).
      "v* tag(s) without a published release that can capture beta update checks (an admin must delete them, or publish the draft): v0.1.16-beta.9, v0.1.16-beta.4, v0.1.17-beta.1.",
    ]);
    expect(status.lines).toContain("Older v* tags without a release: 1 (harmless)");
  });

  it("treats odd bare v* tags as capturing whatever their version", () => {
    const status = summarizeReleaseStatus({
      ...healthy,
      tags: [...healthy.tags, "v0.0.11-computer-use-preview.1"],
    });
    expect(status.problems).toEqual([
      "v* tag(s) without a published release that can capture beta update checks (an admin must delete them, or publish the draft): v0.0.11-computer-use-preview.1.",
    ]);
  });

  it("says when drafts are hidden from the caller", () => {
    expect(summarizeReleaseStatus({ ...healthy, draftsVisible: false }).lines).toContain(
      "Draft releases: not visible (needs push access to the repository)",
    );
  });

  it("counts the main CI red streak past cancelled and skipped runs and flags starving jobs", () => {
    const status = summarizeReleaseStatus({
      ...healthy,
      ciRuns: [
        run(24, null, 2),
        run(23, "failure", 3),
        run(22, "cancelled", 4),
        run(25, "skipped", 4.5),
        run(21, "timed_out", 5),
        run(20, "success", 6),
      ],
      ciJobs: [
        {
          runUrl: "https://example.test/runs/24",
          jobs: [
            { name: "macos-profiles", status: "queued", created_at: hoursAgo(2) },
            { name: "lint", status: "completed", created_at: hoursAgo(2) },
          ],
        },
        {
          runUrl: "https://example.test/runs/19",
          jobs: [{ name: "windows", status: "waiting", created_at: hoursAgo(3) }],
        },
      ],
    });
    expect(status.lines.some((line) => line.endsWith("red streak 2"))).toBe(true);
    expect(status.problems).toEqual([
      "Main CI failed 2 completed runs in a row: https://example.test/runs/23",
      "1 main CI job(s) waiting over 1h (runner saturation) in https://example.test/runs/24: macos-profiles.",
      "1 main CI job(s) waiting over 1h (runner saturation) in https://example.test/runs/19: windows.",
    ]);
  });

  it("judges the publisher by its newest finished run", () => {
    const queuedAfterFailure = summarizeReleaseStatus({
      ...healthy,
      publisherRuns: [
        run(13, null, 0.1),
        { ...run(12, "cancelled", 0.2) },
        run(11, "failure", 0.5),
      ],
    });
    expect(queuedAfterFailure.problems).toEqual([
      "The newest finished publisher run failed: https://example.test/runs/11",
    ]);
  });

  it("flags a failed newest publisher run and an auto-merging release PR", () => {
    const status = summarizeReleaseStatus({
      ...healthy,
      publisherRuns: [run(11, "failure", 0.5), run(10, "success", 1)],
      releasePullRequests: [
        {
          number: 9,
          title: "Release v0.1.16",
          headRefName: "release/prepare-0.1.16",
          url: "https://example.test/pull/9",
          autoMergeRequest: { enabledAt: hoursAgo(1) },
        },
      ],
    });
    expect(status.problems).toEqual([
      "The newest finished publisher run failed: https://example.test/runs/11",
      "A release PR has auto-merge enabled; only the maintainer merges release PRs.",
    ]);
    // Titles are written by whoever opened the PR, so the report never prints them.
    expect(status.lines.join("\n")).not.toContain("Release v0.1.16");
  });
});

describe("isReleasePullRequest", () => {
  const pr = {
    number: 9,
    title: "Release",
    headRefName: "release/prepare-abc",
    baseRefName: "main",
    isCrossRepository: false,
    author: { login: "app/f5-release-automation-lopes-felipe" },
    url: "https://example.test/pull/9",
    autoMergeRequest: null,
  };
  it("accepts only the release App's same-repository PRs into main", () => {
    expect(isReleasePullRequest(pr)).toBe(true);
    expect(isReleasePullRequest({ ...pr, isCrossRepository: true })).toBe(false);
    expect(isReleasePullRequest({ ...pr, author: { login: "someone" } })).toBe(false);
    expect(isReleasePullRequest({ ...pr, baseRefName: "dev" })).toBe(false);
  });
});

describe("collect", () => {
  const deps = (overrides: Partial<CollectDeps> = {}): CollectDeps => ({
    api: (<T>(path: string) => {
      if (path.startsWith("actions/workflows/ci.yml")) return { workflow_runs: [] } as T;
      if (path.startsWith("commits/")) return { files: [] } as T;
      throw new Error("unexpected " + path);
    }) as CollectDeps["api"],
    optionalApi: (<T>() =>
      ({
        commits: [{ sha: "c1", commit: { committer: { date: hoursAgo(0.5) } } }],
      }) as T) as CollectDeps["optionalApi"],
    pages: (<T>(path: string) =>
      (path.startsWith("releases")
        ? [release("v0.1.16-beta.3", 1)]
        : path.includes("release-publish")
          ? [{ workflow_runs: [] }]
          : []) as T[]) as CollectDeps["pages"],
    gh: (args) =>
      args.includes(".permissions.push")
        ? "true"
        : args[1]?.endsWith("matching-refs/tags/v")
          ? JSON.stringify([{ ref: "refs/tags/v0.1.16-beta.3" }])
          : "[]",
    env: {},
    ...overrides,
  });

  it("parses refs and history, and reports a failed compare as unknown", () => {
    const input = collect(NOW, deps());
    expect(input.tags).toEqual(["v0.1.16-beta.3"]);
    expect(input.unreleased).toEqual([{ sha: "c1", committedAt: Date.parse(hoursAgo(0.5)) }]);
    expect(input.stallMinutes).toBe(180);
    const failing = collect(
      NOW,
      deps({
        optionalApi: (() => {
          throw new Error("HTTP 502");
        }) as CollectDeps["optionalApi"],
      }),
    );
    expect(failing.unreleased).toBeNull();
    expect(failing.unknown).toEqual(["main's history since v0.1.16-beta.3"]);
  });
});

describe("main", () => {
  it("maps verdicts to exit codes and a crash to 3", () => {
    const lines: string[] = [];
    expect(
      main(
        [],
        () => healthy,
        (line) => lines.push(line),
      ),
    ).toBe(0);
    expect(
      main(
        [],
        () => ({ ...healthy, unknown: ["x"] }),
        (line) => lines.push(line),
      ),
    ).toBe(1);
    expect(
      main(
        [],
        () => ({ ...healthy, unreleased: [commit("old", 5)] }),
        (line) => lines.push(line),
      ),
    ).toBe(2);
    expect(
      main(
        [],
        () => {
          throw new Error("gh: not logged in");
        },
        (line) => lines.push(line),
      ),
    ).toBe(3);
    expect(lines.at(-1)).toMatch(/could not build the report: gh: not logged in/);
  });
});

describe("compareReleaseTags", () => {
  it.each([
    ["v0.1.16", "v0.1.16-beta.40", 1],
    ["v0.1.16-beta.2", "v0.1.16-beta.10", -1],
    ["v0.2.0-beta.1", "v0.1.16", 1],
    ["v0.1.15", "v0.1.15", 0],
    ["v0.0.11-computer-use-preview.1", "v0.1.15", null],
  ])("%s vs %s", (a, b, expected) => {
    expect(compareReleaseTags(a, b)).toBe(expected);
  });
});
