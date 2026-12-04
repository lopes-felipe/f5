import { describe, expect, it } from "vitest";
import {
  compareReleaseTags,
  summarizeReleaseStatus,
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
  commitsSinceRelease: 2,
  releasePullRequests: [],
};

describe("summarizeReleaseStatus", () => {
  it("reports a healthy pipeline as ok", () => {
    const status = summarizeReleaseStatus(healthy);
    expect(status.verdict).toBe("ok");
    expect(status.problems).toEqual([]);
    expect(status.lines).toContain("Latest beta:   v0.1.16-beta.3 (1.0h ago)");
    expect(status.lines).toContain("Latest stable: v0.1.15 (40.0h ago)");
  });

  it("calls it stalled when main moved and nothing shipped for the threshold", () => {
    const status = summarizeReleaseStatus({
      ...healthy,
      releases: [release("v0.1.16-beta.3", 7), release("v0.1.15", 40)],
    });
    expect(status.verdict).toBe("stalled");
    expect(status.problems[0]).toMatch(/No release for 7\.0h while main has 2 new commit/);
    expect(
      summarizeReleaseStatus({
        ...healthy,
        releases: [release("v0.1.16-beta.3", 7)],
        commitsSinceRelease: 0,
      }).verdict,
    ).toBe("ok");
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
      "v* tag(s) without a release, newer than v0.1.16-beta.3 (an admin must delete them): v0.1.17-beta.1.",
    ]);
    expect(status.lines).toContain("Older v* tags without a release: 1 (harmless)");
  });

  it("counts the main CI red streak past cancelled runs and flags starving jobs", () => {
    const status = summarizeReleaseStatus({
      ...healthy,
      ciRuns: [
        run(24, null, 2),
        run(23, "failure", 3),
        run(22, "cancelled", 4),
        run(21, "failure", 5),
        run(20, "success", 6),
      ],
      ciJobs: [
        { name: "macos-profiles", status: "queued", created_at: hoursAgo(2) },
        { name: "lint", status: "completed", created_at: hoursAgo(2) },
      ],
    });
    expect(status.lines.some((line) => line.endsWith("red streak 2"))).toBe(true);
    expect(status.problems).toEqual([
      "Main CI failed 2 completed runs in a row: https://example.test/runs/23",
      "1 main CI job(s) queued over 1h (runner saturation; cancel superseded runs): macos-profiles.",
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
      "The newest publisher run failed: https://example.test/runs/11",
      "A release PR has auto-merge enabled; only the maintainer merges release PRs.",
    ]);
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
