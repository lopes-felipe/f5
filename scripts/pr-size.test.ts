import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { Gh } from "./lib/github-cli.ts";
import { labelChanges, labelPullRequest } from "./pr-size.ts";

describe("labelChanges", () => {
  it("keeps exactly one size label and leaves other labels alone", () => {
    expect(labelChanges(["bug", "size:L", "size:XS"], "size:L")).toEqual({
      add: [],
      remove: ["size:XS"],
    });
    expect(labelChanges(["bug"], "size:M")).toEqual({ add: ["size:M"], remove: [] });
  });
});

describe("labelPullRequest", () => {
  it("sizes from the paginated files API, swaps labels and creates a missing label", async () => {
    const calls: string[][] = [];
    const gh: Gh = async (args) => {
      calls.push([...args]);
      const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
      if (path.includes("/files")) {
        return JSON.stringify([
          [{ filename: "apps/web/src/a.ts", additions: 25, deletions: 10 }],
          [{ filename: "apps/web/src/a.test.ts", additions: 400, deletions: 0 }],
        ]);
      }
      if (path.endsWith("/labels") && args.length === 2)
        return JSON.stringify([{ name: "size:XL" }]);
      if (path === "repos/o/r/labels") throw new Error("gh api exited 1: HTTP 422 already_exists");
      return "{}";
    };
    const result = await labelPullRequest("o/r", 7, gh);
    expect(result).toEqual({ lines: 35, label: "size:M", add: ["size:M"], remove: ["size:XL"] });
    expect(calls.map((args) => args.join(" "))).toEqual([
      "api --paginate --slurp repos/o/r/pulls/7/files?per_page=100",
      "api repos/o/r/issues/7/labels",
      "api -X DELETE repos/o/r/issues/7/labels/size%3AXL",
      expect.stringContaining("api repos/o/r/labels -f name=size:M -f color=fbca04"),
      "api repos/o/r/issues/7/labels -f labels[]=size:M",
    ]);
  });
});

describe("pr-size workflow", () => {
  it("runs the default branch's script with least privilege and never checks out PR code", () => {
    const workflow = parse(
      readFileSync(new URL("../.github/workflows/pr-size.yml", import.meta.url), "utf8"),
    );
    expect(Object.keys(workflow.on)).toEqual(["pull_request_target"]);
    const job = workflow.jobs.label;
    expect(job.permissions).toEqual({
      contents: "read",
      issues: "write",
      "pull-requests": "write",
    });
    const checkout = job.steps.find((step: { uses?: string }) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout.with.ref).toBe("${{ github.event.repository.default_branch }}");
    expect(checkout.with["persist-credentials"]).toBe(false);
    expect(job["timeout-minutes"]).toBeLessThanOrEqual(5);
  });
});
