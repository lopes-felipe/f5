import { describe, expect, it } from "vitest";

import {
  collapseHookApprovalFailures,
  hookPluginIdFromSourcePath,
  isHookApprovalRequired,
} from "./hookApproval";
import { makeEntry, turn } from "../test/workLogFixtures";

const refusal = (
  id: string,
  sourcePath: string,
  output = "plugin contents changed; hook approval required",
) =>
  makeEntry({
    id,
    turnId: turn("t1"),
    tone: "error",
    activityKind: "hook.completed",
    diagnostic: { type: "hook", id, status: "failed", outcome: "error", sourcePath, output },
  });

const core = "/Users/me/.codex/plugins/cache/market/core/1.0.0/hooks/hooks.json";

describe("hookPluginIdFromSourcePath", () => {
  it("reads plugin@marketplace from Codex's plugin cache path", () => {
    expect(hookPluginIdFromSourcePath(core)).toBe("core@market");
    expect(hookPluginIdFromSourcePath("/Users/me/.codex/hooks.json")).toBeUndefined();
  });
});

describe("collapseHookApprovalFailures", () => {
  it("replaces a turn's refusals with one row at the first and reuses it", () => {
    const first = refusal("a", core);
    const second = refusal("b", core);
    const other = makeEntry({ id: "read" });
    const collapsed = collapseHookApprovalFailures([first, other, second]);
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0]).toMatchObject({
      id: "hook-approval:a",
      label: "2 hooks need approval after a plugin changed (core@market)",
      isIssue: true,
      hookApproval: { plugins: ["core@market"], entries: [first, second] },
    });
    expect(collapsed[1]).toBe(other);
    expect(collapseHookApprovalFailures([first, other, second])[0]).toBe(collapsed[0]);
  });

  it("only counts a line that is exactly Codex's refusal", () => {
    expect(isHookApprovalRequired(refusal("a", core))).toBe(true);
    expect(
      isHookApprovalRequired(
        refusal("a", core, "note: plugin contents changed; hook approval required!"),
      ),
    ).toBe(false);
  });
});
