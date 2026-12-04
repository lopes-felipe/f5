import { ShipPolicy } from "@t3tools/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { autoReviewSkipReason, isThreadCreatedPullRequestLink } from "./ShipPolicyAutopilot.ts";

const slot = { provider: "codex" as const, model: "gpt-6.2-sol" };
const policy = (overrides: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(ShipPolicy)({
    mode: "pr-review",
    reviewPreset: { reviewerA: slot, reviewerB: slot, consolidation: slot },
    ...overrides,
  });
const url = "https://github.com/o/r/pull/7";
const facts = { draft: false, headRefName: "f5/feat/x", labels: [] as string[] };

describe("isThreadCreatedPullRequestLink", () => {
  it("recognizes links from pull_request_create and from a shell gh pr create", () => {
    expect(isThreadCreatedPullRequestLink("pr-created:1234")).toBe(true);
    expect(isThreadCreatedPullRequestLink("provider:evt-1:thread-pr-link")).toBe(true);
    expect(isThreadCreatedPullRequestLink("watch-link:abc")).toBe(false);
    expect(isThreadCreatedPullRequestLink("0f4c-uuid")).toBe(false);
    expect(isThreadCreatedPullRequestLink(null)).toBe(false);
  });
});

describe("autoReviewSkipReason", () => {
  it("starts a review for a ready PR under a reviewing policy with a preset", () => {
    expect(autoReviewSkipReason({ policy: policy(), url, facts, workflows: [] })).toBeNull();
  });

  it("skips when the policy does not review or has no preset", () => {
    expect(
      autoReviewSkipReason({ policy: policy({ mode: "pr" }), url, facts, workflows: [] }),
    ).toMatch(/does not review/);
    expect(
      autoReviewSkipReason({ policy: policy({ reviewPreset: null }), url, facts, workflows: [] }),
    ).toMatch(/no auto-review preset/);
  });

  it("skips drafts, release branches, the no-automerge label and PRs already reviewed", () => {
    const skip = (overrides: Partial<{ draft: boolean; headRefName: string; labels: string[] }>) =>
      autoReviewSkipReason({
        policy: policy(),
        url,
        facts: { ...facts, ...overrides },
        workflows: [],
      });
    expect(skip({ draft: true })).toMatch(/draft/);
    expect(skip({ headRefName: "release/prepare-0.1.16" })).toMatch(/excluded/);
    expect(skip({ labels: ["no-automerge"] })).toMatch(/excluded/);
    expect(
      autoReviewSkipReason({
        policy: policy(),
        url,
        facts,
        workflows: [{ deletedAt: null, pullRequest: { url, key: "k" } }],
      }),
    ).toMatch(/already exists/);
    expect(
      autoReviewSkipReason({
        policy: policy(),
        url,
        facts,
        workflows: [{ deletedAt: "2026-12-01T00:00:00.000Z", pullRequest: { url, key: "k" } }],
      }),
    ).toBeNull();
  });
});
