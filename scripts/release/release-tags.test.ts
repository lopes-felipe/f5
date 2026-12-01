import { describe, expect, it } from "vitest";
import { publicReleaseCommits, publishedStableCommits } from "./release-tags.ts";

const releases = [
  { tag_name: "v0.1.15-beta.53", draft: false },
  { tag_name: "v0.1.14", draft: false },
  { tag_name: "v0.1.15-beta.54", draft: true },
  { tag_name: "v0.1.16", draft: true },
  { tag_name: "v0.1.15-rc.1", draft: false },
  { tag_name: "mobile-1.0.0", draft: false },
];
const tagCommit = (tag: string) => "sha-of-" + tag;

describe("publicReleaseCommits", () => {
  it("counts published betas and stables, never drafts or other tags", () => {
    expect(publicReleaseCommits(releases, tagCommit)).toEqual([
      "sha-of-v0.1.15-beta.53",
      "sha-of-v0.1.14",
    ]);
  });
});

describe("publishedStableCommits", () => {
  it("maps published stable versions to their commits", () => {
    expect(publishedStableCommits(releases, tagCommit)).toEqual(
      new Map([["0.1.14", "sha-of-v0.1.14"]]),
    );
  });
});
