import type {
  WorktreesListInput,
  WorktreesListResult,
  WorktreesInspectInput,
  WorktreesInspectResult,
  WorktreesRemoveInput,
  WorktreesRemoveResult,
  WorktreesThreadStateInput,
  WorktreesThreadStateResult,
  WorktreesRecoverInput,
  WorktreesRecoverResult,
  WorktreesSwitchAvailabilityInput,
  WorktreesSwitchAvailabilityResult,
} from "@t3tools/contracts";
import { ServiceMap } from "effect";
import type { Effect } from "effect";
export interface WorktreeManagerShape {
  readonly list: (input: WorktreesListInput) => Effect.Effect<WorktreesListResult, Error>;
  readonly inspect: (input: WorktreesInspectInput) => Effect.Effect<WorktreesInspectResult, Error>;
  readonly remove: (input: WorktreesRemoveInput) => Effect.Effect<WorktreesRemoveResult, Error>;
  readonly threadState: (
    input: WorktreesThreadStateInput,
  ) => Effect.Effect<WorktreesThreadStateResult, Error>;
  readonly switchAvailability: (
    input: WorktreesSwitchAvailabilityInput,
  ) => Effect.Effect<WorktreesSwitchAvailabilityResult, Error>;
  readonly recover: (input: WorktreesRecoverInput) => Effect.Effect<WorktreesRecoverResult, Error>;
  /** Forgets listing dirty states at, inside or containing `path`; `null` forgets all. */
  readonly invalidateListing?: (path: string | null) => void;
}
export class WorktreeManager extends ServiceMap.Service<WorktreeManager, WorktreeManagerShape>()(
  "t3/project/Services/WorktreeManager",
) {}
