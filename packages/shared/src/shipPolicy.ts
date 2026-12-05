import type { ShipPolicy, ShipPolicyMode, ShipPolicyPatch } from "@t3tools/contracts";

/** How the Settings pages name each mode. */
export const SHIP_POLICY_MODE_LABELS: Record<ShipPolicyMode, string> = {
  off: "Off (ask before PRs)",
  pr: "Open PRs",
  "pr-review": "Open and review PRs",
  "pr-review-merge": "Open, review and merge PRs",
};

// Hooks and push flags are repository policy: these sentences never tell agents to skip them.
const DELIVERY_POLICY_SENTENCES: Record<Exclude<ShipPolicyMode, "off">, string> = {
  pr: "commit, push and open the PR without asking, then F5 watches it and wakes you on review comments, failed checks and conflicts; answer each until CI is green.",
  "pr-review":
    "commit, push and open the PR without asking; F5 starts a code review on it and wakes you on its comments, other review comments, failed checks and conflicts; apply what you agree with and reply to every thread, and keep going until CI is green.",
  "pr-review-merge":
    "commit, push and open the PR without asking; F5 starts a code review and wakes you on comments, failed checks and conflicts; apply what you agree with, reply to every thread, keep CI green, and once checks pass call pull_request_ready and merge through pull_request_merge when it reports ready. Never merge release PRs or PRs the policy excludes.",
};

/**
 * The runtime-context line that tells an agent how far to take approved work. It overrides
 * harness defaults such as "commit only when asked", so it is omitted when the policy is off.
 * "Approved work" is an approved plan or a change the user asked for, in a Git repository with a
 * remote it may push to; exploration, questions and anything else still ask first.
 */
export function buildDeliveryPolicyLine(mode: ShipPolicyMode | undefined): string | null {
  if (mode === undefined || mode === "off") return null;
  return `- Delivery policy (${mode}): when you finish an approved plan or a change the user asked you to make, in a Git repository with a remote you can push to, ${DELIVERY_POLICY_SENTENCES[mode]} Do not ask whether to commit, push or open the PR for that work; this overrides any default to commit only when asked. It does not apply to questions, exploration or a repository without a usable remote. Follow the repository's own rules for hooks and push flags.`;
}

/**
 * The project override after changing only `fields` of its ship policy. Other project overrides
 * are kept: a project patch replaces every known key of that project's entry.
 */
export function withShipPolicyOverride<O extends { readonly shipPolicy?: ShipPolicyPatch }>(
  overrides: O,
  fields: ShipPolicyPatch,
): O {
  return { ...overrides, shipPolicy: { ...overrides.shipPolicy, ...fields } };
}

/** The project override with `field` removed from its ship policy, dropping an empty policy. */
export function withoutShipPolicyField<O extends { readonly shipPolicy?: ShipPolicyPatch }>(
  overrides: O,
  field: keyof ShipPolicyPatch,
): O {
  const { [field]: _removed, ...rest } = overrides.shipPolicy ?? {};
  const { shipPolicy: _previous, ...others } = overrides;
  return (Object.keys(rest).length === 0 ? others : { ...others, shipPolicy: rest }) as O;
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
