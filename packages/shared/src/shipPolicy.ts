import type { ShipPolicy, ShipPolicyMode } from "@t3tools/contracts";

const DELIVERY_POLICY_SENTENCES: Record<Exclude<ShipPolicyMode, "off">, string> = {
  pr: "Approved work ships as a PR: commit, push with --no-verify and open the PR without asking, then F5 watches it and wakes you on review comments, failed checks and conflicts; answer each until CI is green.",
  "pr-review":
    "Approved work ships as a reviewed PR: commit, push with --no-verify and open the PR without asking; F5 starts a code review on it and wakes you on its comments, other review comments, failed checks and conflicts; apply what you agree with, reply to and resolve every thread, and keep going until CI is green.",
  "pr-review-merge":
    "Approved work ships end to end: commit, push with --no-verify and open the PR without asking; F5 starts a code review and wakes you on comments, failed checks and conflicts; apply what you agree with, reply to and resolve every thread, keep CI green, and once checks pass call pull_request_ready and merge through pull_request_merge when it reports ready. Never merge release PRs.",
};

/**
 * The runtime-context line that tells an agent how far to take approved work. It overrides
 * harness defaults such as "commit only when asked", so it is omitted when the policy is off.
 */
export function buildDeliveryPolicyLine(mode: ShipPolicyMode | undefined): string | null {
  if (mode === undefined || mode === "off") return null;
  return `- Delivery policy (${mode}): ${DELIVERY_POLICY_SENTENCES[mode]} Do not ask whether to commit, push or open the PR; this overrides any default to commit only when asked.`;
}

export interface ShipPolicyPullRequestTarget {
  readonly headBranch: string | null | undefined;
  readonly labels?: ReadonlyArray<string> | undefined;
  readonly draft?: boolean | undefined;
}

/** Why a PR is outside automatic review and merge, or null when the policy covers it. */
export function shipPolicyExclusion(
  policy: Pick<ShipPolicy, "excludeLabels" | "excludeBranchPrefixes">,
  target: ShipPolicyPullRequestTarget,
): string | null {
  const branch = target.headBranch ?? "";
  const prefix = policy.excludeBranchPrefixes.find((candidate) => branch.startsWith(candidate));
  if (prefix !== undefined) return `head branch ${branch} starts with ${prefix}`;
  const excluded = new Set(policy.excludeLabels.map((label) => label.toLowerCase()));
  const label = target.labels?.find((candidate) => excluded.has(candidate.toLowerCase()));
  if (label !== undefined) return `labelled ${label}`;
  return null;
}

/** Whether a mode starts reviews automatically. */
export const shipPolicyReviews = (mode: ShipPolicyMode): boolean =>
  mode === "pr-review" || mode === "pr-review-merge";

/** Whether a mode lets agents merge through the gate. */
export const shipPolicyMerges = (mode: ShipPolicyMode): boolean => mode === "pr-review-merge";
