import { Schema } from "effect";

import { TrimmedNonEmptyString } from "./baseSchemas";
import { WorkflowModelSlot } from "./planningWorkflow";
import { WORKFLOW_MAX_ADDITIONAL_PARTICIPANTS } from "./workflowParticipants";

/**
 * How far agents take approved work on their own, from least to most autonomous.
 *
 * - `off`: agents follow the harness defaults (no delivery instructions from F5).
 * - `pr`: commit, push and open the PR without asking, and watch it.
 * - `pr-review`: also start the review preset when the PR opens and sweep its comments.
 * - `pr-review-merge`: also merge through the F5 merge gate once the PR is ready.
 */
export const SHIP_POLICY_MODES = ["off", "pr", "pr-review", "pr-review-merge"] as const;
export const ShipPolicyMode = Schema.Literals(SHIP_POLICY_MODES);
export type ShipPolicyMode = typeof ShipPolicyMode.Type;

export const SHIP_POLICY_MAX_SWEEP_ROUNDS = 10;
export const SHIP_POLICY_MAX_EXCLUSIONS = 20;

/** The code review F5 starts on each new PR under a `pr-review*` mode. */
export const ShipPolicyReviewPreset = Schema.Struct({
  reviewerA: WorkflowModelSlot,
  reviewerB: WorkflowModelSlot,
  additionalReviewers: Schema.optional(
    Schema.Array(WorkflowModelSlot).check(Schema.isMaxLength(WORKFLOW_MAX_ADDITIONAL_PARTICIPANTS)),
  ),
  consolidation: WorkflowModelSlot,
});
export type ShipPolicyReviewPreset = typeof ShipPolicyReviewPreset.Type;

const Exclusions = Schema.Array(TrimmedNonEmptyString).check(
  Schema.isMaxLength(SHIP_POLICY_MAX_EXCLUSIONS),
);

export const DEFAULT_SHIP_POLICY_EXCLUDE_LABELS = ["no-automerge"] as const;
export const DEFAULT_SHIP_POLICY_EXCLUDE_BRANCH_PREFIXES = ["release/"] as const;
export const DEFAULT_SHIP_POLICY_MAX_SWEEP_ROUNDS = 3;

/** Off until the user opts in: the policy lets agents push and open PRs without asking. */
export const ShipPolicy = Schema.Struct({
  mode: ShipPolicyMode.pipe(Schema.withDecodingDefault(() => "off" as const)),
  reviewPreset: Schema.NullOr(ShipPolicyReviewPreset).pipe(Schema.withDecodingDefault(() => null)),
  /** Comment-only watch wakes before F5 stops and hands the PR back to the user. */
  maxSweepRounds: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: SHIP_POLICY_MAX_SWEEP_ROUNDS }),
  ).pipe(Schema.withDecodingDefault(() => DEFAULT_SHIP_POLICY_MAX_SWEEP_ROUNDS)),
  /** PRs with any of these labels are never reviewed or merged automatically. */
  excludeLabels: Exclusions.pipe(
    Schema.withDecodingDefault(() => [...DEFAULT_SHIP_POLICY_EXCLUDE_LABELS]),
  ),
  /** PRs whose head branch starts with any of these are never reviewed or merged automatically. */
  excludeBranchPrefixes: Exclusions.pipe(
    Schema.withDecodingDefault(() => [...DEFAULT_SHIP_POLICY_EXCLUDE_BRANCH_PREFIXES]),
  ),
});
export type ShipPolicy = typeof ShipPolicy.Type;

/**
 * A partial ship policy: a settings patch, and also how a project override is stored, so each
 * field the project does not set keeps following the global policy.
 */
export const ShipPolicyPatch = Schema.Struct({
  mode: Schema.optionalKey(ShipPolicyMode),
  reviewPreset: Schema.optionalKey(Schema.NullOr(ShipPolicyReviewPreset)),
  maxSweepRounds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SHIP_POLICY_MAX_SWEEP_ROUNDS })),
  ),
  excludeLabels: Schema.optionalKey(Exclusions),
  excludeBranchPrefixes: Schema.optionalKey(Exclusions),
});
export type ShipPolicyPatch = typeof ShipPolicyPatch.Type;
