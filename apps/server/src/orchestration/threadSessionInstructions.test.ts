import type { OrchestrationProject, OrchestrationThread } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";

import { buildThreadInstructionContext } from "./threadSessionInstructions.ts";

const thread = {
  id: "thread-1",
  title: "Thread",
  runtimeMode: "full-access",
  messages: [],
  activities: [],
  checkpoints: [],
  latestTurn: null,
  tasks: [],
  proposedPlans: [],
} as unknown as OrchestrationThread;
const project = (kind?: string) =>
  ({
    id: "project-1",
    title: "Project",
    memories: [],
    ...(kind ? { kind } : {}),
  }) as unknown as OrchestrationProject;

describe("buildThreadInstructionContext", () => {
  it("passes the project's delivery policy to the session", () => {
    expect(
      buildThreadInstructionContext({ thread, project: project(), shipPolicyMode: "pr" })
        .shipPolicyMode,
    ).toBe("pr");
  });

  it("omits the delivery policy for scratch projects, which have nothing to ship to", () => {
    expect(
      buildThreadInstructionContext({
        thread,
        project: project("scratch"),
        shipPolicyMode: "pr-review-merge",
      }).shipPolicyMode,
    ).toBeUndefined();
  });
});
