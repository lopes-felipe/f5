import { ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vitest";
import { continuationScope, useContinuationLinks } from "../../continuationLinks";
import { createPlanningWorkflow } from "../../test/workflowFixtures";
import { groupContinuations } from "./continuationGroups";

const project = ProjectId.make("project");
const scope = continuationScope(null, "local", project);
const thread = (id: string) => ({ id: ThreadId.make(id), pinnedAt: null });
const stage = thread("implementation");
const workflow = {
  type: "planning" as const,
  workflow: createPlanningWorkflow({ id: "parent", branchAThreadId: stage.id }),
};
const one = thread("one");
const two = thread("two");
const first = { scope, threadId: stage.id, child: "thread:one" };
const next = { scope, threadId: one.id, child: "thread:two" };

describe("sidebar continuation groups", () => {
  it("groups under the owner even when the source stage is snoozed and absent from the visible rows", () => {
    const { groups } = groupContinuations([first], [one], [workflow]);
    expect(groups.get("workflow:parent")).toEqual([{ key: first.child, thread: one }]);
  });
  it("keeps chains at one level and preserves descendants on unlink or archive", () => {
    for (const links of [
      [first, next],
      [next, first],
    ]) {
      const result = groupContinuations(links, [one, two], [workflow]);
      expect(result.groups.size).toBe(1);
      expect(result.groups.get("workflow:parent")?.map((row) => row.key)).toEqual(
        links.map((l) => l.child),
      );
      expect(result.nested.size).toBe(2);
    }
    for (const links of [[next], [first, next]]) {
      const { groups, nested } = groupContinuations(links, [one, two], []);
      expect(groups.get("thread:one")).toEqual([{ key: "thread:two", thread: two }]);
      expect(nested.has("thread:one")).toBe(false);
    }
  });

  it("does not hide pinned, missing, or cyclic rows", () => {
    expect(groupContinuations([first], [], [workflow]).nested.size).toBe(0);
    expect(groupContinuations([next], [one, { ...two, pinnedAt: "today" }], []).nested.size).toBe(
      0,
    );
    const cycle = [next, { ...first, threadId: two.id }];
    expect(groupContinuations(cycle, [one, two], []).nested.size).toBe(0);
  });

  it("separates identical ids in different environments, profiles and projects", () => {
    const store = useContinuationLinks.getState();
    const others = [
      continuationScope("different", "local", project),
      continuationScope(null, "ssh", project),
      continuationScope(null, "local", ProjectId.make("other")),
    ];
    for (const key of [scope, ...others]) store.link({ scope: key, threadId: one.id }, first.child);
    store.link(first, first.child);
    expect(useContinuationLinks.getState().links).toHaveLength(4);
    store.unlink(scope, first.child);
    expect(useContinuationLinks.getState().links.map((link) => link.scope)).toEqual(
      others.reverse(),
    );
    useContinuationLinks.setState({ links: [] });
  });
});
