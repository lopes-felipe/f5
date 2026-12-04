import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  owningWorkspace,
  parseJsonc,
  readWorkspaceGraph,
  withDependencies,
  withDependents,
  workspacesForPath,
} from "./workspace-graph.ts";
import { sampleGraph } from "./workspace-graph.fixture.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(files: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), "workspace-graph-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(
      join(root, path),
      typeof content === "string" ? content : JSON.stringify(content, null, 2),
    );
  }
  return root;
}

describe("parseJsonc", () => {
  it("drops comments and trailing commas but keeps comment-like text in strings", () => {
    expect(
      parseJsonc(`{
        // line comment
        "a": "http://x/*y*/", /* block */
        "b": [1, 2,],
      }`),
    ).toEqual({ a: "http://x/*y*/", b: [1, 2] });
  });
});

describe("readWorkspaceGraph", () => {
  it("expands workspace globs, keeps workspace-only deps and reads outside tsconfig includes", () => {
    const root = fixture({
      "package.json": { workspaces: { packages: ["apps/*", "packages/*", "scripts"] } },
      "apps/web/package.json": {
        name: "web",
        dependencies: { shared: "workspace:*", react: "19" },
        devDependencies: { web: "workspace:*" },
      },
      "apps/web/tsconfig.json": `{
        // comment
        "include": ["src", "../../scripts/lib/test-home.ts", "../../scripts/lib/**/*",],
      }`,
      "apps/notes/README.md": "not a package",
      "packages/shared/package.json": { name: "shared" },
      "scripts/package.json": { name: "scripts", devDependencies: { shared: "workspace:*" } },
    });
    expect(readWorkspaceGraph(root).workspaces).toEqual([
      {
        name: "web",
        dir: "apps/web",
        deps: ["shared"],
        includes: ["scripts/lib", "scripts/lib/test-home.ts"],
      },
      { name: "shared", dir: "packages/shared", deps: [], includes: [] },
      { name: "scripts", dir: "scripts", deps: ["shared"], includes: [] },
    ]);
  });
});

describe("path mapping", () => {
  it("finds the owner and every workspace whose tsconfig includes the path", () => {
    expect(owningWorkspace(sampleGraph, "apps/web/src/a.ts")?.name).toBe("web");
    expect(owningWorkspace(sampleGraph, "README.md")).toBeUndefined();
    expect(workspacesForPath(sampleGraph, "scripts/lib/x.ts")).toEqual(["scripts", "server"]);
    expect(workspacesForPath(sampleGraph, "apps/server/src/spawn/resolveCommand.ts")).toEqual([
      "scripts",
      "server",
    ]);
    expect(workspacesForPath(sampleGraph, "apps/server-extra/a.ts")).toEqual([]);
  });

  it("closes over dependents and dependencies", () => {
    expect(withDependents(sampleGraph, ["contracts"])).toEqual([
      "contracts",
      "scripts",
      "server",
      "shared",
      "web",
    ]);
    expect(withDependents(sampleGraph, ["web"])).toEqual(["web"]);
    expect(withDependencies(sampleGraph, ["scripts"])).toEqual(["contracts", "scripts", "shared"]);
  });
});
