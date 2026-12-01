import { describe, expect, it } from "vitest";
import {
  findStalledPublication,
  parseStallMinutes,
  publicReleaseCommits,
  type FreshnessInput,
} from "./release-freshness.ts";

const minute = 60_000;
const at = (iso: string) => Date.parse(iso);

/** Commits a..e landed ten minutes apart from 10:00Z. */
function input(changes: Partial<FreshnessInput> = {}): FreshnessInput {
  const history = ["a", "b", "c", "d", "e"];
  return {
    history,
    publicCommits: ["b"],
    acceptanceOnly: () => false,
    commitTime: (sha) => at("2026-12-01T10:00:00Z") + history.indexOf(sha) * 10 * minute,
    now: at("2026-12-01T16:00:00Z"),
    thresholdMinutes: 180,
    ...changes,
  };
}

describe("findStalledPublication", () => {
  it("is current when the newest commit is published", () => {
    expect(findStalledPublication(input({ publicCommits: ["b", "e"] }))).toBeNull();
  });

  it("reports the oldest unpublished commit once it waited past the threshold", () => {
    // c landed at 10:20Z; 180 minutes later is 13:20Z.
    expect(findStalledPublication(input({ now: at("2026-12-01T13:20:00Z") }))).toBeNull();
    expect(findStalledPublication(input({ now: at("2026-12-01T13:21:00Z") }))).toEqual({
      oldestSha: "c",
      since: at("2026-12-01T10:20:00Z"),
    });
  });

  it("measures from the newest published commit, whichever channel published it", () => {
    // An older beta and a newer stable: only the newer boundary matters.
    expect(findStalledPublication(input({ publicCommits: ["a", "d"] }))?.oldestSha).toBe("e");
  });

  it("skips acceptance-only commits", () => {
    const acceptanceOnly = (sha: string) => sha === "c";
    expect(findStalledPublication(input({ acceptanceOnly }))?.oldestSha).toBe("d");
    expect(
      findStalledPublication(input({ acceptanceOnly: (sha) => ["c", "d", "e"].includes(sha) })),
    ).toBeNull();
  });

  it("moves the boundary when a release published during this run is listed", () => {
    expect(findStalledPublication(input())?.oldestSha).toBe("c");
    expect(findStalledPublication(input({ publicCommits: ["b", "d"] }))?.oldestSha).toBe("e");
  });

  it("replays 2026-12-01: beta.53 at 3990d85, first unpublished f3e9f911 at 11:33:48Z", () => {
    const times: Record<string, string> = {
      "3990d85": "2026-12-01T11:33:29Z",
      f3e9f911: "2026-12-01T11:33:48Z",
      "41b48967": "2026-12-01T11:33:58Z",
      ab506093: "2026-12-01T15:29:10Z",
    };
    const today = (now: string) =>
      findStalledPublication({
        history: Object.keys(times),
        publicCommits: ["3990d85"],
        acceptanceOnly: () => false,
        commitTime: (sha) => at(times[sha]!),
        now: at(now),
        thresholdMinutes: 180,
      });
    expect(today("2026-12-01T14:32:00Z")).toBeNull();
    expect(today("2026-12-01T14:34:00Z")).toEqual({
      oldestSha: "f3e9f911",
      since: at("2026-12-01T11:33:48Z"),
    });
  });
});

describe("publicReleaseCommits", () => {
  it("counts published betas and stables, never drafts or other tags", () => {
    const commits = publicReleaseCommits(
      [
        { tag_name: "v0.1.15-beta.53", draft: false },
        { tag_name: "v0.1.14", draft: false },
        { tag_name: "v0.1.15-beta.54", draft: true },
        { tag_name: "v0.1.15-rc.1", draft: false },
        { tag_name: "mobile-1.0.0", draft: false },
      ],
      (tag) => "sha-of-" + tag,
    );
    expect(commits).toEqual(["sha-of-v0.1.15-beta.53", "sha-of-v0.1.14"]);
  });

  it("lets a draft-only newest release leave publication stalled", () => {
    const publicCommits = publicReleaseCommits(
      [
        { tag_name: "v0.1.15-beta.1", draft: false },
        { tag_name: "v0.1.15-beta.4", draft: true },
      ],
      (tag) => (tag.endsWith(".1") ? "b" : "e"),
    );
    expect(findStalledPublication(input({ publicCommits }))?.oldestSha).toBe("c");
  });
});

describe("parseStallMinutes", () => {
  it.each([
    [undefined, 180],
    ["", 180],
    ["  ", 180],
    ["240", 240],
  ])("reads %j as %d", (value, minutes) => {
    expect(parseStallMinutes(value)).toBe(minutes);
  });

  it.each(["0", "-5", "1.5", "three hours"])("rejects %j", (value) => {
    expect(() => parseStallMinutes(value)).toThrow("RELEASE_STALL_MINUTES");
  });
});
