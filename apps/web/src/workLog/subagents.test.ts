import { describe, expect, it } from "vitest";

import { correlateSubagentActivities } from "./subagents";
import { item, makeEntry } from "../test/workLogFixtures";

describe("correlateSubagentActivities", () => {
  it("moves a child's thread onto the call that spawned it and hides the child row", () => {
    const spawn = makeEntry({
      id: "spawn",
      providerItemId: item("spawn-1"),
      subagentType: "spawnAgent",
      subagentReceiverThreadIds: ["child"],
    });
    const child = makeEntry({
      id: "child-activity",
      activityKind: "subagent.activity",
      subagentThreadId: "child",
      subagentPath: "/root/child",
    });
    const later = makeEntry({ id: "spawn-done", providerItemId: item("spawn-1") });
    const correlated = correlateSubagentActivities([spawn, child, later]);
    expect(correlated.map((entry) => entry.id)).toEqual(["spawn", "spawn-done"]);
    expect(correlated[0]).toMatchObject({ subagentThreadId: "child", subagentPath: "/root/child" });
    // Later snapshots of the same call learn the correlation too.
    expect(correlated[1]).toMatchObject({ subagentThreadId: "child" });
    expect(correlateSubagentActivities([spawn, child, later])[0]).toBe(correlated[0]);
  });
});
