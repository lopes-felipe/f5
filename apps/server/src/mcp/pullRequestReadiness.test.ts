import { ShipPolicy } from "@t3tools/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  evaluatePullRequestReadiness,
  type PullRequestReadinessInput,
  reviewStatusFor,
} from "./pullRequestReadiness.ts";

const slot = { provider: "codex" as const, model: "gpt-6.2-sol" };
const policy = (overrides: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(ShipPolicy)({
    mode: "pr-review-merge",
    reviewPreset: { reviewerA: slot, reviewerB: slot, consolidation: slot },
    ...overrides,
  });

const ready = (overrides: Partial<PullRequestReadinessInput> = {}): PullRequestReadinessInput => ({
  policy: policy(),
  state: "open",
  isDraft: false,
  labels: [],
  headRefName: "f5/feat/x",
  mergeable: "mergeable",
  checks: [
    { name: "CI result", status: "success", required: true },
    { name: "Review gate", status: "pending" },
  ],
  checksTruncated: false,
  unresolvedThreads: 0,
  review: { status: "completed" },
  ...overrides,
});
const kinds = (input: PullRequestReadinessInput) =>
  evaluatePullRequestReadiness(input).blockers.map((blocker) => blocker.kind);

describe("evaluatePullRequestReadiness", () => {
  it("is ready when required checks pass, threads are resolved and the review completed", () => {
    expect(evaluatePullRequestReadiness(ready())).toEqual({ ready: true, blockers: [] });
  });

  it("reports one blocker per problem", () => {
    expect(kinds(ready({ policy: policy({ mode: "pr-review" }) }))).toEqual(["policy-off"]);
    expect(kinds(ready({ policy: null }))).toEqual(["policy-off"]);
    expect(kinds(ready({ headRefName: "release/prepare-0.1.16" }))).toEqual(["excluded"]);
    expect(kinds(ready({ labels: ["no-automerge"] }))).toEqual(["excluded"]);
    expect(kinds(ready({ isDraft: true }))).toEqual(["draft"]);
    expect(kinds(ready({ mergeable: "conflicting" }))).toEqual(["conflict"]);
    expect(kinds(ready({ mergeable: "unknown" }))).toEqual(["conflict"]);
    expect(kinds(ready({ unresolvedThreads: 2 }))).toEqual(["unresolved-threads"]);
    expect(kinds(ready({ review: null }))).toEqual(["review-missing"]);
    expect(kinds(ready({ review: { status: "running" } }))).toEqual(["review-missing"]);
    expect(kinds(ready({ review: { status: "failed" } }))).toEqual(["review-missing"]);
    expect(kinds(ready({ state: "merged" }))).toEqual(["closed"]);
  });

  it("gates on required checks when reported, on every check otherwise", () => {
    expect(
      kinds(ready({ checks: [{ name: "CI result", status: "failure", required: true }] })),
    ).toEqual(["ci"]);
    expect(kinds(ready({ checks: [{ name: "lint", status: "pending" }] }))).toEqual(["ci"]);
    expect(kinds(ready({ checks: [{ name: "lint", status: "skipped" }] }))).toEqual([]);
    expect(kinds(ready({ checks: [] }))).toEqual(["ci"]);
    expect(kinds(ready({ checksTruncated: true }))).toEqual(["ci"]);
  });

  it("lets GitHub auto-merge wait for pending checks, but never for failed ones", () => {
    const pending = ready({ checks: [{ name: "CI result", status: "pending", required: true }] });
    expect(kinds({ ...pending, allowPendingChecks: true })).toEqual([]);
    // With no checks at all, auto-merge has nothing to wait for and could merge at once.
    expect(kinds({ ...ready({ checks: [] }), allowPendingChecks: true })).toEqual(["ci"]);
    expect(
      kinds({
        ...ready({ checks: [{ name: "CI result", status: "failure", required: true }] }),
        allowPendingChecks: true,
      }),
    ).toEqual(["ci"]);
  });

  it("does not require a review when the policy has no preset", () => {
    expect(kinds(ready({ policy: policy({ reviewPreset: null }), review: null }))).toEqual([]);
  });

  it("keeps the built-in exclusions without a policy or when the lists drop them", () => {
    expect(kinds(ready({ policy: null, headRefName: "release/prepare-0.1.16" }))).toContain(
      "excluded",
    );
    const emptied = policy({ excludeLabels: [], excludeBranchPrefixes: [] });
    expect(kinds(ready({ policy: emptied, labels: ["No-Automerge"] }))).toEqual(["excluded"]);
    expect(kinds(ready({ labelsTruncated: true }))).toEqual(["excluded"]);
  });

  it("blocks on every fact it could not verify", () => {
    expect(kinds(ready({ unverified: ["the PR details", "the head commit"] }))).toEqual([
      "unverified",
      "unverified",
    ]);
  });
});

describe("reviewStatusFor", () => {
  const url = "https://github.com/o/r/pull/7";
  const workflow = (
    createdAt: string,
    consolidation: string,
    post: string | null = null,
    deletedAt: string | null = null,
  ) => ({
    deletedAt,
    createdAt,
    pullRequest: { url },
    consolidation: { status: consolidation },
    post: post === null ? null : { status: post },
  });

  it("reads the newest review for the PR", () => {
    expect(reviewStatusFor([], url)).toBeNull();
    expect(
      reviewStatusFor(
        [workflow("2026-12-01T00:00:00Z", "error"), workflow("2026-12-02T00:00:00Z", "running")],
        url,
      ),
    ).toEqual({ status: "running" });
    expect(reviewStatusFor([workflow("2026-12-02T00:00:00Z", "completed", "posted")], url)).toEqual(
      { status: "completed" },
    );
    expect(reviewStatusFor([workflow("2026-12-02T00:00:00Z", "completed", "failed")], url)).toEqual(
      { status: "failed" },
    );
    expect(
      reviewStatusFor([workflow("2026-12-02T00:00:00Z", "completed", null, "2026-12-03")], url),
    ).toBeNull();
  });

  it("counts a review set to post only once its current consolidation is posted", () => {
    const posting = (post: { status: string; consolidationTurnId?: string | null } | null) =>
      reviewStatusFor(
        [
          {
            deletedAt: null,
            createdAt: "2026-12-02T00:00:00Z",
            pullRequest: { url },
            autoPost: true,
            consolidation: { status: "completed", pinnedTurnId: "turn-2" },
            post,
          },
        ],
        url,
      );
    expect(posting(null)).toEqual({ status: "running" });
    expect(posting({ status: "posted", consolidationTurnId: "turn-1" })).toEqual({
      status: "running",
    });
    expect(posting({ status: "posted", consolidationTurnId: "turn-2" })).toEqual({
      status: "completed",
    });
  });
});
