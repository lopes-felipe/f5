import {
  DEFAULT_SHIP_POLICY_EXCLUDE_BRANCH_PREFIXES,
  DEFAULT_SHIP_POLICY_EXCLUDE_LABELS,
  type PrHubCheckStatus,
  type ShipPolicy,
} from "@t3tools/contracts";
import {
  shipPolicyExclusion,
  shipPolicyMerges,
  shipPolicyReviews,
} from "@t3tools/shared/shipPolicy";

export type PullRequestReadinessBlockerKind =
  | "closed"
  | "policy-off"
  | "excluded"
  | "draft"
  | "conflict"
  | "ci"
  | "unresolved-threads"
  | "review-missing"
  | "unverified";

export interface PullRequestReadinessBlocker {
  readonly kind: PullRequestReadinessBlockerKind;
  readonly detail: string;
}

export interface PullRequestReadinessInput {
  /** The project's ship policy, or null when it cannot be read. */
  readonly policy: ShipPolicy | null;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly labels: ReadonlyArray<string>;
  /** The forge returned fewer labels than the PR has, so an excluding label may be missing. */
  readonly labelsTruncated?: boolean | undefined;
  readonly headRefName: string | null;
  readonly mergeable: "mergeable" | "conflicting" | "unknown";
  readonly checks: ReadonlyArray<{
    readonly name: string;
    readonly status: PrHubCheckStatus | "action-required";
    readonly required?: boolean | undefined;
  }>;
  /** The head has more checks than were read; readiness cannot be proven. */
  readonly checksTruncated: boolean;
  readonly unresolvedThreads: number;
  /** The newest auto-review for this PR, or null when none exists. */
  readonly review: { readonly status: "running" | "completed" | "failed" } | null;
  /** Pending checks are acceptable when GitHub auto-merge will wait for them. */
  readonly allowPendingChecks?: boolean | undefined;
  /** Facts F5 could not confirm fresh and whole, such as a cached read after a forge error. */
  readonly unverified?: ReadonlyArray<string> | undefined;
}

/**
 * Exclusions no setting can lift: release branches (F5's release bot opens `release/prepare-*`)
 * and the per-PR hold label. A user can add to the policy's lists, never remove these.
 */
const ALWAYS_EXCLUDED = {
  excludeLabels: DEFAULT_SHIP_POLICY_EXCLUDE_LABELS,
  excludeBranchPrefixes: DEFAULT_SHIP_POLICY_EXCLUDE_BRANCH_PREFIXES,
};

/** Why agents may never merge this PR, whatever the user asked, or null. */
export function pullRequestMergeExclusion(input: {
  readonly policy: Pick<ShipPolicy, "excludeLabels" | "excludeBranchPrefixes"> | null;
  readonly headRefName: string | null;
  readonly labels: ReadonlyArray<string>;
  readonly labelsTruncated?: boolean | undefined;
}): string | null {
  const target = { headBranch: input.headRefName, labels: input.labels };
  const excluded =
    shipPolicyExclusion(ALWAYS_EXCLUDED, target) ??
    (input.policy ? shipPolicyExclusion(input.policy, target) : null);
  if (excluded) return excluded;
  return input.labelsTruncated
    ? "F5 could not read every label, so it cannot rule out a hold label; merge it on the forge"
    : null;
}

const FAILED: ReadonlySet<string> = new Set(["failure", "cancelled", "action-required"]);
const SETTLED_OK: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);

/**
 * Whether an agent may merge this PR now, and every reason it may not. Required checks gate the
 * merge when the forge reports them; otherwise every check does.
 */
export function evaluatePullRequestReadiness(input: PullRequestReadinessInput): {
  readonly ready: boolean;
  readonly blockers: ReadonlyArray<PullRequestReadinessBlocker>;
} {
  const blockers: Array<PullRequestReadinessBlocker> = [];
  const add = (kind: PullRequestReadinessBlockerKind, detail: string) =>
    blockers.push({ kind, detail });

  if (input.state !== "open") add("closed", `The PR is ${input.state}.`);
  const policy = input.policy;
  if (!policy || !shipPolicyMerges(policy.mode))
    add(
      "policy-off",
      "The project's Agent delivery does not include merging (Settings → Git → Shipping). Hand the PR back to the user.",
    );
  // An unreadable policy still applies the built-in exclusions: they must never fail open.
  const excluded = pullRequestMergeExclusion({
    policy,
    headRefName: input.headRefName,
    labels: input.labels,
    labelsTruncated: input.labelsTruncated,
  });
  if (excluded) add("excluded", `Agents never merge this PR: ${excluded}.`);
  for (const fact of input.unverified ?? [])
    add("unverified", `F5 could not verify ${fact}. Check again shortly.`);
  if (input.isDraft) add("draft", "The PR is a draft.");
  if (input.mergeable === "conflicting")
    add("conflict", "The branch conflicts with its base. Merge the base branch and push.");
  else if (input.mergeable === "unknown")
    add("conflict", "The forge is still computing mergeability. Check again shortly.");

  const required = input.checks.filter((check) => check.required === true);
  const gate = required.length > 0 ? required : input.checks;
  const failed = gate.filter((check) => FAILED.has(check.status));
  const pending = gate.filter(
    (check) => !FAILED.has(check.status) && !SETTLED_OK.has(check.status),
  );
  if (failed.length > 0)
    add("ci", `Failed checks: ${failed.map((check) => check.name).join(", ")}.`);
  if (pending.length > 0 && !input.allowPendingChecks)
    add("ci", `Checks still running: ${pending.map((check) => check.name).join(", ")}.`);
  // Even GitHub auto-merge needs checks to wait for: with none yet it could merge at once.
  if (gate.length === 0) add("ci", "No checks have reported on the head commit yet.");
  if (input.checksTruncated)
    add("ci", "The head commit has more checks than F5 could read; check them on the forge.");

  if (input.unresolvedThreads > 0)
    add(
      "unresolved-threads",
      `${input.unresolvedThreads} review thread${input.unresolvedThreads === 1 ? " is" : "s are"} unresolved. Reply to and resolve each one.`,
    );

  if (policy && shipPolicyReviews(policy.mode) && policy.reviewPreset) {
    if (input.review === null)
      add("review-missing", "The auto-review has not run on this PR. Wait for it or ask for one.");
    else if (input.review.status === "running")
      add("review-missing", "The auto-review is still running. Its comments will wake you.");
    else if (input.review.status === "failed")
      add("review-missing", "The auto-review failed. Ask the user to retry it before merging.");
  }

  return { ready: blockers.length === 0, blockers };
}

export type PullRequestReviewStatus = { readonly status: "running" | "completed" | "failed" };

/** The newest auto-review status for a PR URL among a project's code review workflows. */
export function reviewStatusFor(
  workflows: ReadonlyArray<{
    readonly deletedAt: string | null;
    readonly createdAt: string;
    readonly pullRequest?: { readonly url: string } | null | undefined;
    readonly autoPost?: boolean | undefined;
    readonly consolidation: { readonly status: string; readonly pinnedTurnId?: string | null };
    readonly post?:
      | { readonly status: string; readonly consolidationTurnId?: string | null }
      | null
      | undefined;
  }>,
  url: string,
): PullRequestReviewStatus | null {
  const newest = workflows
    .filter((workflow) => workflow.deletedAt === null && workflow.pullRequest?.url === url)
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  if (!newest) return null;
  if (newest.consolidation.status === "error") return { status: "failed" };
  if (newest.consolidation.status !== "completed") return { status: "running" };
  if (newest.post?.status === "failed" || newest.post?.status === "needs_recovery")
    return { status: "failed" };
  if (newest.post?.status === "posting") return { status: "running" };
  // A review set to post counts once its current consolidation is on the PR, where it can wake
  // the author and be answered.
  if (newest.autoPost) {
    const post = newest.post;
    const current =
      post?.status === "posted" &&
      (post.consolidationTurnId == null ||
        newest.consolidation.pinnedTurnId == null ||
        post.consolidationTurnId === newest.consolidation.pinnedTurnId);
    if (!current) return { status: "running" };
  }
  return { status: "completed" };
}

/** Blockers that stop any agent merge, even one the user asked for outside the ship policy. */
export const HARD_MERGE_BLOCKERS: ReadonlySet<PullRequestReadinessBlockerKind> = new Set([
  "excluded",
]);
