import type { QueueHoldKind, QueueHoldReason } from "@t3tools/contracts";

export const holdKindForReason = {
  manual_pause: "user",
  turn_failed: "turn",
  turn_interrupted: "turn",
  turn_never_started: "turn",
  delivery_rejected: "delivery",
  delivery_ambiguous: "delivery",
  dispatch_rejected: "delivery",
  worktree_missing: "workspace",
  worktree_setup_failed: "workspace",
  worktree_setup_cancelled: "workspace",
  worktree_setup_cancelled_kept: "workspace",
  thread_archived: "lifecycle",
  thread_reverted: "lifecycle",
  thread_compacted: "lifecycle",
  reconciliation_required: "lifecycle",
  usage_limit_context_changed: "usage",
  condition_unmet: "item",
} as const satisfies Record<QueueHoldReason, QueueHoldKind>;
