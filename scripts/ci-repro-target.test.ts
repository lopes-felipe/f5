import { describe, expect, it } from "vitest";
import { workspaceTarget } from "./ci-repro-target.ts";

const packages = new Set(["apps/web", "apps/desktop", "packages/shared", "scripts", "apps/server"]);
const exists = (dir: string) => packages.has(dir);

describe("workspace repro target", () => {
  it("splits a repository path into the package and the file inside it", () => {
    expect(workspaceTarget("apps/web/src/x.test.ts", exists)).toEqual({
      package: "apps/web",
      target: "src/x.test.ts",
    });
    expect(workspaceTarget("scripts/a.test.ts", exists)).toEqual({
      package: "scripts",
      target: "a.test.ts",
    });
    expect(workspaceTarget("packages/shared/src/deep/b.test.ts", exists)).toEqual({
      package: "packages/shared",
      target: "src/deep/b.test.ts",
    });
  });

  it.each([
    ["a whole package", "apps/web/"],
    ["a bare package", "scripts"],
    ["traversal", "apps/../scripts/x.test.ts"],
    ["a flag", "apps/web/--reporter=x"],
    ["the server", "apps/server/src/a.test.ts"],
    ["a browser test", "apps/web/src/X.browser.tsx"],
    ["a .browser.ts test", "apps/web/src/editorDrafts.browser.ts"],
    ["a missing package", "apps/nope/src/a.test.ts"],
    ["a path outside packages", "docs/a.test.ts"],
  ])("rejects %s", (_label, filter) => {
    expect(workspaceTarget(filter, exists)).toHaveProperty("error");
  });
});
