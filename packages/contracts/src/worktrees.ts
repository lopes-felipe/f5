import { Schema } from "effect";
import { FilesystemPath, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas";
import { WorkspaceExpectedContext, WorkspaceTransitionIntent } from "./worktreeTransitionSchemas";
export { WorktreeRegistration } from "./worktreeRegistration";
export * from "./worktreeTransitionSchemas";
export * from "./worktreesResults";
export * from "./worktreesInventory";

/** Thread activity kind: the thread's folder moved to another branch. */
export const WORKSPACE_BRANCH_CHANGED_ACTIVITY_KIND = "workspace.branch-changed";
/**
 * Thread activity kind: anything else F5 did to, or could not do to, a thread's
 * workspace on its own, such as a switch that did not finish.
 */
export const WORKSPACE_NOTE_ACTIVITY_KIND = "workspace.note";

export const WorktreesInspectInput = Schema.Struct({ projectId: ProjectId, path: FilesystemPath });
export type WorktreesInspectInput = typeof WorktreesInspectInput.Type;

export const WorktreesRemoveInput = Schema.Struct({
  ...WorktreesInspectInput.fields,
  deleteBranch: Schema.Boolean,
  expectedHead: Schema.NullOr(Schema.String),
  // A complete listing is capped at 64 KiB, including a NUL after each nonempty path.
  approvedIgnoredEntries: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(65_535))).check(Schema.isMaxLength(32_768)),
  ),
  /**
   * Remove the ignored files without naming them, but only when every one is
   * build or cache output of the kind automatic cleanup already removes. The
   * server checks that under its locks and refuses otherwise.
   */
  disposableIgnoredOnly: Schema.optional(Schema.Boolean),
  /**
   * Nobody confirmed this removal. Under its locks the server then also refuses
   * a worktree any thread still uses, archived ones included, and a group of
   * worktrees, and it treats ignored files as `disposableIgnoredOnly` does. It
   * is everything `safeToRemoveSilently` promised, checked again.
   */
  silent: Schema.optional(Schema.Boolean),
});
export type WorktreesRemoveInput = typeof WorktreesRemoveInput.Type;

export const WorktreesThreadStateInput = Schema.Struct({ threadId: ThreadId });
export type WorktreesThreadStateInput = typeof WorktreesThreadStateInput.Type;

export const WorktreesSwitchAvailabilityInput = Schema.Struct({
  projectId: ProjectId,
  /** The project folder or one of this profile's managed worktrees; anything else fails. */
  path: FilesystemPath,
  /**
   * The asking conversation. Its own references, setup and idle session never block it;
   * its own running turn or queued messages are reported, since the switch would refuse.
   */
  threadId: Schema.optional(ThreadId),
});
export type WorktreesSwitchAvailabilityInput = typeof WorktreesSwitchAvailabilityInput.Type;

/**
 * `restore` does whatever brings the thread's worktree back without asking:
 * recreate it on its branch, recreate the branch from the default branch when
 * it is gone, or move to a new folder when the recorded one is taken. The
 * others are the choices `ThreadWorkspaceStatus` offers when it cannot.
 */
export const WorktreesRecoverInput = Schema.Struct({
  threadId: ThreadId,
  action: Schema.Literals(["restore", "attach", "newWorktree", "useProjectFolder", "cancel"]),
});
export type WorktreesRecoverInput = typeof WorktreesRecoverInput.Type;

export const WorktreesSwitchWorkspaceInput = Schema.Struct({
  operationId: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
  threadId: ThreadId,
  expected: WorkspaceExpectedContext,
  intent: WorkspaceTransitionIntent,
  targetPath: Schema.optional(FilesystemPath),
  branch: Schema.optional(Schema.NonEmptyString),
  sharedFilesystemConfirmed: Schema.optional(Schema.Boolean),
});
export type WorktreesSwitchWorkspaceInput = typeof WorktreesSwitchWorkspaceInput.Type;

export const WorktreesGetTransitionInput = WorktreesThreadStateInput;
export type WorktreesGetTransitionInput = typeof WorktreesGetTransitionInput.Type;

/** Inventory is informational; every mutation revalidates identity and claims. */

export const WorktreesListInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  /** Re-check every worktree's dirty state instead of reusing recent results. */
  refresh: Schema.optional(Schema.Boolean),
});
export type WorktreesListInput = typeof WorktreesListInput.Type;

export const WorktreesMoveThreadInput = Schema.Struct({
  threadId: ThreadId,
  branch: Schema.optional(Schema.NonEmptyString),
});
export type WorktreesMoveThreadInput = typeof WorktreesMoveThreadInput.Type;
export const WorktreesMoveThreadResult = Schema.Struct({
  operationId: Schema.String,
  branch: Schema.String,
  worktreePath: FilesystemPath,
  copiedFileCount: NonNegativeInt,
});
export type WorktreesMoveThreadResult = typeof WorktreesMoveThreadResult.Type;
export const WorktreesDiscardMovedChangesInput = Schema.Struct({
  threadId: ThreadId,
  operationId: Schema.String,
});
export type WorktreesDiscardMovedChangesInput = typeof WorktreesDiscardMovedChangesInput.Type;
export const WorktreesDiscardMovedChangesResult = Schema.Struct({ discarded: Schema.Boolean });
export type WorktreesDiscardMovedChangesResult = typeof WorktreesDiscardMovedChangesResult.Type;
