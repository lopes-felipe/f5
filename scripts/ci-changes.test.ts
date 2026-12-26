import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyChanges,
  GATES,
  globToRegExp,
  outputLines,
  parseLabels,
  readLivePullRequest,
  readPlatformPaths,
  readPullRequestFileNames,
  workspaceTestFilters,
  type Gate,
  type PlatformPaths,
} from "./ci-changes.ts";
import { selectInventory } from "./ci-test-summary.ts";
import type { Gh } from "./lib/github-cli.ts";
import { readWorkspaceGraph, type WorkspaceGraph } from "./lib/workspace-graph.ts";

const graph: WorkspaceGraph = {
  workspaces: [
    { name: "@t3tools/contracts", dir: "packages/contracts", deps: [], includes: [] },
    { name: "@t3tools/shared", dir: "packages/shared", deps: ["@t3tools/contracts"], includes: [] },
    { name: "effect-acp", dir: "packages/effect-acp", deps: ["@t3tools/shared"], includes: [] },
    {
      name: "@t3tools/web",
      dir: "apps/web",
      deps: ["@t3tools/contracts", "@t3tools/shared"],
      includes: ["scripts/lib/test-home.ts"],
    },
    {
      name: "t3",
      dir: "apps/server",
      deps: ["@t3tools/contracts", "@t3tools/shared", "@t3tools/web", "effect-acp"],
      includes: ["scripts/lib"],
    },
    { name: "@t3tools/desktop", dir: "apps/desktop", deps: ["@t3tools/shared"], includes: [] },
    { name: "@t3tools/mobile", dir: "apps/mobile", deps: ["@t3tools/shared"], includes: [] },
    { name: "@t3tools/marketing", dir: "apps/marketing", deps: [], includes: [] },
    { name: "@t3tools/scripts", dir: "scripts", deps: ["@t3tools/shared"], includes: [] },
  ],
};
const platforms: PlatformPaths = {
  windows: ["apps/desktop/**", "apps/server/src/{git,spawn}/**", "packages/shared/src/path*"],
  macos: ["apps/desktop/**", "apps/server/src/profiles/**"],
};

const pr = (files: string[] | null, labels: string[] = []) =>
  classifyChanges(graph, platforms, { event: "pull_request", files, labels });
const running = (files: string[] | null, labels: string[] = []) =>
  GATES.filter((gate) => pr(files, labels).gates[gate]);

describe("classifyChanges", () => {
  it("runs everything outside pull requests", () => {
    for (const event of ["push", "schedule", "workflow_dispatch"]) {
      const verdict = classifyChanges(graph, platforms, { event, files: [], labels: [] });
      expect(
        GATES.every((gate) => verdict.gates[gate]),
        event,
      ).toBe(true);
      expect(verdict.testPackages).toBeNull();
    }
  });

  it("fails open when the file list is unknown or at the files API limit", () => {
    expect(running(null)).toEqual([...GATES]);
    expect(running(Array.from({ length: 3000 }, (_, i) => `docs/${i}.md`))).toEqual([...GATES]);
    expect(running(Array.from({ length: 2999 }, (_, i) => `docs/${i}.md`))).toEqual([]);
  });

  it("runs everything for root files, CI, scripts and patches", () => {
    for (const path of [
      "bun.lock",
      "package.json",
      ".github/workflows/ci.yml",
      "scripts/ci-repeat.ts",
      "patches/x.patch",
      "assets/icon.png",
    ]) {
      expect(running([path]), path).toEqual([...GATES]);
      expect(pr([path]).everythingReason, path).toContain(path);
    }
  });

  it("runs only the scripts tests for documentation", () => {
    const verdict = pr(["docs/ci.md", "changes/fixed/thing.md", "apps/web/README.md"]);
    expect(GATES.filter((gate) => verdict.gates[gate])).toEqual([]);
    expect(verdict.testPackages).toEqual(["@t3tools/scripts"]);
  });

  it("skips server suites for a web-only change but keeps the server integration suites", () => {
    expect(running(["apps/web/src/ChatView.tsx"])).toEqual([
      "code",
      "typecheck",
      "server_suites",
      "web",
      "desktop",
    ]);
    expect(pr(["apps/web/src/ChatView.tsx"]).testPackages).toEqual([
      "@t3tools/scripts",
      "@t3tools/web",
    ]);
  });

  it("skips the browser suite for a server-only change, except files the browser reads", () => {
    expect(running(["apps/server/src/orchestration/a.ts"])).toEqual([
      "code",
      "typecheck",
      "server",
      "server_suites",
      "desktop",
      "audits",
    ]);
    // The scripts tests read other workspaces' files, which the graph cannot see.
    expect(pr(["apps/server/src/orchestration/a.ts"]).testPackages).toEqual(["@t3tools/scripts"]);
    expect(pr(["apps/server/src/assetHttp.ts"]).gates.web).toBe(true);
  });

  it("fans a shared package change out to its dependents", () => {
    const verdict = pr(["packages/shared/src/model.ts"]);
    expect(verdict.gates).toMatchObject({ server: true, web: true, desktop: true, windows: false });
    expect(verdict.testPackages).toEqual([
      "@t3tools/desktop",
      "@t3tools/mobile",
      "@t3tools/scripts",
      "@t3tools/shared",
      "@t3tools/web",
      "effect-acp",
    ]);
  });

  it("runs only mobile tests for a mobile-only change", () => {
    expect(running(["apps/mobile/src/a.ts"])).toEqual(["code", "typecheck"]);
    expect(pr(["apps/mobile/src/a.ts"]).testPackages).toEqual([
      "@t3tools/mobile",
      "@t3tools/scripts",
    ]);
  });

  it("ignores the server's bundle-only dependency on the web package", () => {
    // t3 lists @t3tools/web to bundle its build; its tests never import it.
    expect(pr(["apps/web/src/a.ts"]).gates.server).toBe(false);
    // scripts/lib, which the server's tsconfig includes, is CI code and runs everything.
    expect(pr(["scripts/lib/x.ts"]).everythingReason).toBeDefined();
  });

  it("runs platform jobs for platform-sensitive paths or the ci:platforms label", () => {
    expect(running(["apps/server/src/git/GitCore.ts"])).toContain("windows_server");
    expect(running(["apps/server/src/git/GitCore.ts"])).not.toContain("macos");
    expect(running(["apps/desktop/src/main.ts"])).toEqual(
      expect.arrayContaining(["windows", "macos", "desktop", "audits"]),
    );
    // Windows build runs for shared path code, but Windows server shards need server code too.
    expect(pr(["packages/shared/src/path.ts"]).gates).toMatchObject({
      windows: true,
      windows_server: true,
    });
    const labeled = pr(["apps/web/src/a.tsx"], ["ci:platforms"]).gates;
    expect(labeled).toMatchObject({ windows: true, macos: true, windows_server: false });
    expect(pr(["docs/a.md"], ["ci:platforms"]).gates.windows).toBe(false);
  });

  it("runs release smoke for the workspace manifests it copies", () => {
    expect(pr(["apps/web/package.json"]).gates.audits).toBe(true);
    expect(pr(["apps/marketing/package.json"]).gates.audits).toBe(true);
    expect(pr(["apps/marketing/src/a.ts"]).gates.audits).toBe(false);
  });

  it("runs only the ledger check for ledger data", () => {
    expect(running(["upstream/intervals/0042.json"])).toEqual(["code", "ledger"]);
    expect(pr(["packages/shared/src/upstreamPorts.ts"]).gates.ledger).toBe(true);
  });
});

describe("helpers", () => {
  it.each([
    ["apps/desktop/**", "apps/desktop/src/a/b.ts", true],
    ["apps/desktop/**", "apps/desktop-other/a.ts", false],
    ["apps/server/src/{git,spawn}/**", "apps/server/src/spawn/x.ts", true],
    ["packages/shared/src/path*", "packages/shared/src/path.test.ts", true],
    ["packages/shared/src/path*", "packages/shared/src/sub/path.ts", false],
    ["scripts/*upstream*", "scripts/check-upstream-ports.ts", true],
    ["a/**/b.ts", "a/b.ts", true],
    ["a/?.ts", "a/x.ts", true],
  ])("glob %s matches %s: %s", (glob, path, expected) =>
    expect(globToRegExp(glob).test(path)).toBe(expected),
  );

  it("writes every gate and the workspace test selection", () => {
    const lines = outputLines(pr(["apps/web/src/a.tsx"]), "web" satisfies Gate);
    expect(lines).toContain("heavy=true");
    expect(lines).toContain("server=false");
    expect(lines).toContain("workspace_tests=true");
    expect(lines).toContain("test_filters=--filter=@t3tools/scripts --filter=@t3tools/web");
    expect(lines).toContain("test_packages=@t3tools/scripts @t3tools/web");
    const none = outputLines(pr(["upstream/intervals/1.json"]), "server");
    expect(none).toContain("workspace_tests=false");
    expect(workspaceTestFilters(null)).toBe("--filter=!t3");
    expect(outputLines(pr(null), "code")).toContain("test_packages=*");
  });

  it("parses payload labels, including the null a push sends", () => {
    expect(parseLabels('["ci:platforms"]')).toEqual(["ci:platforms"]);
    expect(parseLabels("null")).toEqual([]);
    expect(parseLabels(undefined)).toEqual([]);
    expect(parseLabels("{")).toEqual([]);
  });

  it("reads file names (with rename sources), current labels and whether the PR moved", async () => {
    const gh: Gh = async (args) =>
      args.some((arg) => arg.includes("/files"))
        ? JSON.stringify([
            [{ filename: "a.ts" }, { filename: "b.ts", previous_filename: "old.ts" }],
            [{ filename: "a.ts" }],
          ])
        : JSON.stringify({
            labels: [{ name: "ci:platforms" }],
            head: { sha: "abc" },
            base: { ref: "main" },
          });
    expect(await readPullRequestFileNames("o/r", 1, gh)).toEqual(["a.ts", "b.ts", "old.ts"]);
    expect(await readLivePullRequest("o/r", 1, { headSha: "abc", baseRef: "main" }, gh)).toEqual({
      labels: ["ci:platforms"],
      matchesEvent: true,
    });
    // A rerun of an older run, or a retargeted stack, tests another diff than the API lists.
    for (const expected of [
      { headSha: "old", baseRef: "main" },
      { headSha: "abc", baseRef: "f5/feat/base" },
    ]) {
      expect((await readLivePullRequest("o/r", 1, expected, gh)).matchesEvent).toBe(false);
    }
  });
});

describe("selectInventory", () => {
  const inventory = [
    { packageName: "@t3tools/web", event: "test" },
    { packageName: "@t3tools/scripts", event: "test" },
    { packageName: "suites", event: "server-git-smoke" },
  ];

  it("expects exactly the suites change detection selected", () => {
    expect(selectInventory(inventory, "@t3tools/web", "false")).toEqual([inventory[0]]);
    expect(selectInventory(inventory, "", "true")).toEqual([inventory[2]]);
    expect(selectInventory(inventory, "*", "true")).toEqual(inventory);
  });

  it("keeps the whole inventory when change detection did not run", () => {
    expect(selectInventory(inventory, undefined, undefined)).toEqual(inventory);
  });
});

describe("the repository's configuration", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const real = readWorkspaceGraph(root);
  const paths = readPlatformPaths(root);
  const tracked = execFileSync("git", ["ls-files", "apps", "packages"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 << 20,
  })
    .split("\n")
    .filter(Boolean);

  /** Every alternative of a brace glob, so each can be checked on its own. */
  const expandBraces = (glob: string): string[] => {
    const match = /\{([^{}]*)\}/.exec(glob);
    if (!match) return [glob];
    return match[1]!
      .split(",")
      .flatMap((option) =>
        expandBraces(
          glob.slice(0, match.index) + option + glob.slice(match.index + match[0].length),
        ),
      );
  };

  it("keeps every platform glob alternative matching a tracked file", () => {
    for (const glob of [...paths.windows, ...paths.macos]) {
      expect(glob, "platform globs never start at the root").toMatch(/^(apps|packages)\//);
      for (const alternative of expandBraces(glob)) {
        const pattern = globToRegExp(alternative);
        expect(
          tracked.some((path) => pattern.test(path)),
          `${alternative} matches no tracked file`,
        ).toBe(true);
      }
    }
  });

  it("runs Windows for every source file that branches on the platform", () => {
    const sources = tracked.filter(
      (path) =>
        /^(apps\/(server|desktop)|packages\/[^/]+)\/.*\.[cm]?tsx?$/.test(path) &&
        !/\.(test|testkit|browser)\.|\/testUtils\//.test(path),
    );
    const branching = sources.filter((path) =>
      /process\.platform|win32/.test(readFileSync(`${root}/${path}`, "utf8")),
    );
    expect(branching.length).toBeGreaterThan(0);
    const missed = branching.filter(
      (path) => !paths.windows.some((glob) => globToRegExp(glob).test(path)),
    );
    expect(missed).toEqual([]);
  });

  it("runs release smoke for every manifest it copies", () => {
    const smoke = readFileSync(`${root}/scripts/release-smoke.ts`, "utf8");
    const manifests = [...smoke.matchAll(/"((?:apps|packages)\/[^"]+\/package\.json)"/g)].map(
      (match) => match[1]!,
    );
    expect(manifests.length).toBeGreaterThan(0);
    for (const manifest of manifests) {
      const verdict = classifyChanges(real, paths, {
        event: "pull_request",
        files: [manifest],
        labels: [],
      });
      expect(verdict.gates.audits, manifest).toBe(true);
    }
  });

  it("classifies real paths as intended", () => {
    const classify = (files: string[]) =>
      classifyChanges(real, paths, { event: "pull_request", files, labels: [] }).gates;
    expect(classify(["apps/server/src/git/Layers/GitCore.ts"])).toMatchObject({
      windows: true,
      windows_server: true,
      web: false,
    });
    // Junction handling with Windows-only tests, outside the old hand-picked list.
    expect(classify(["apps/server/src/provider/Drivers/CodexHomeLayout.ts"])).toMatchObject({
      windows: true,
      windows_server: true,
      macos: true,
    });
    expect(classify(["apps/server/src/project/worktreeDirtyCache.ts"])).toMatchObject({
      windows_server: true,
    });
    expect(classify(["apps/web/src/components/ChatView.tsx"])).toMatchObject({
      server: false,
      web: true,
      windows: false,
      macos: false,
    });
    expect(classify(["apps/desktop/src/main.ts"])).toMatchObject({ windows: true, macos: true });
    expect(classify(["apps/server/src/profiles/ProfileStore.ts"])).toMatchObject({ macos: true });
  });
});
