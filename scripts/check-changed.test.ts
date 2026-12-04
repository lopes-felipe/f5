import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listChangedFiles,
  mergeChanges,
  parseArgs,
  parseNameStatus,
  planChecks,
  runPlan,
  typecheckNodeOptions,
  type ChangedFile,
  type Plan,
} from "./check-changed.ts";
import { sampleGraph } from "./lib/workspace-graph.fixture.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const changed = (...paths: string[]): ChangedFile[] =>
  paths.map((path) =>
    path.startsWith("-") ? { path: path.slice(1), deleted: true } : { path, deleted: false },
  );

const stepNames = (plan: Plan) => plan.steps.map((step) => step.name);
const argvOf = (plan: Plan, name: string) =>
  plan.steps.find((step) => step.name.startsWith(name))?.commands.map((c) => [c.cwd, ...c.argv]);

describe("changed-file discovery", () => {
  it("parses name-status output and merges untracked files", () => {
    const tracked = parseNameStatus("M\0apps/web/a.ts\0D\0apps/web/old.ts\0A\0b c.ts\0");
    expect(tracked).toEqual(changed("apps/web/a.ts", "-apps/web/old.ts", "b c.ts"));
    expect(mergeChanges(tracked, "new.ts\0apps/web/a.ts\0")).toEqual(
      changed("apps/web/a.ts", "-apps/web/old.ts", "b c.ts", "new.ts"),
    );
    expect(mergeChanges([], "")).toEqual([]);
  });

  it("lists committed, staged, unstaged, renamed, deleted and untracked files against the merge-base", () => {
    const root = mkdtempSync(join(tmpdir(), "check-changed-"));
    roots.push(root);
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      });
      expect(result.status, result.stderr).toBe(0);
    };
    for (const name of ["keep", "rename", "delete", "staged", "unstaged"]) {
      writeFileSync(join(root, `${name}.ts`), `export const ${name} = 1;\n`);
    }
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "base");
    git("checkout", "-qb", "feature");
    git("mv", "rename.ts", "renamed.ts");
    git("rm", "-q", "delete.ts");
    git("commit", "-qm", "feature");
    writeFileSync(join(root, "staged.ts"), "export const staged = 2;\n");
    git("add", "staged.ts");
    writeFileSync(join(root, "unstaged.ts"), "export const unstaged = 2;\n");
    writeFileSync(join(root, "untracked.ts"), "export const untracked = 1;\n");

    const { files } = listChangedFiles(root, "main");
    expect(files).toEqual(
      changed("-delete.ts", "-rename.ts", "renamed.ts", "staged.ts", "unstaged.ts", "untracked.ts"),
    );
  }, 60_000);
});

describe("planChecks", () => {
  it("plans nothing without changes", () => {
    expect(planChecks(sampleGraph, [])).toEqual({ steps: [], notes: [] });
  });

  it("formats every present file, lints scripts, and skips deleted files", () => {
    const plan = planChecks(sampleGraph, changed("docs/a.md", "-apps/web/gone.ts"));
    expect(argvOf(plan, "format")).toEqual([
      [".", "node", "node_modules/oxfmt/bin/oxfmt", "--check", "docs/a.md"],
    ]);
    expect(argvOf(plan, "lint")).toBeUndefined();
    // The deleted file still typechecks its package.
    expect(argvOf(plan, "typecheck")).toEqual([
      [".", "node", "node_modules/turbo/bin/turbo", "run", "typecheck", "--filter=web"],
    ]);
    expect(argvOf(plan, "related tests")).toBeUndefined();
  });

  it("typechecks changed packages with their dependents and tests only the touched packages", () => {
    const plan = planChecks(sampleGraph, changed("packages/shared/src/a.ts", "apps/web/src/b.tsx"));
    expect(argvOf(plan, "typecheck")).toEqual([
      [
        ".",
        "node",
        "node_modules/turbo/bin/turbo",
        "run",
        "typecheck",
        "--filter=scripts",
        "--filter=server",
        "--filter=shared",
        "--filter=web",
      ],
    ]);
    expect(argvOf(plan, "related tests")).toEqual([
      [
        "packages/shared",
        "node",
        "node_modules/vitest/vitest.mjs",
        "related",
        "--run",
        "--passWithNoTests",
        "src/a.ts",
      ],
      [
        "apps/web",
        "node",
        "node_modules/vitest/vitest.mjs",
        "related",
        "--run",
        "--passWithNoTests",
        "src/b.tsx",
      ],
    ]);
  });

  it("runs tests in every workspace that includes a shared file", () => {
    const plan = planChecks(sampleGraph, changed("scripts/lib/x.ts"));
    expect(argvOf(plan, "related tests")?.map(([cwd, ...argv]) => [cwd, argv.at(-1)])).toEqual([
      ["apps/server", "../../scripts/lib/x.ts"],
      ["scripts", "lib/x.ts"],
    ]);
  });

  it("typechecks everything for root manifests and runs protocol checks for contracts", () => {
    const plan = planChecks(sampleGraph, changed("bun.lock", "packages/contracts/src/ws.ts"));
    expect(stepNames(plan)).toEqual([
      "format",
      "lint",
      "protocol compatibility",
      "typecheck (all packages)",
      "related tests",
    ]);
    expect(argvOf(plan, "typecheck")).toEqual([
      [".", "node", "node_modules/turbo/bin/turbo", "run", "typecheck"],
    ]);
  });

  it("leaves browser tests to a note and flags Git changes", () => {
    const plan = planChecks(
      sampleGraph,
      changed("apps/web/src/a.browser.tsx", "apps/server/src/git/GitCore.ts"),
      { skipTests: true },
    );
    expect(argvOf(plan, "related tests")).toBeUndefined();
    expect(plan.notes).toEqual([
      expect.stringContaining("test:browser src/a.browser.tsx"),
      expect.stringContaining("test:server:git:extended"),
    ]);
  });
});

describe("typecheck heap", () => {
  it("raises the heap limit unless the caller set one", () => {
    expect(typecheckNodeOptions()).toBe("--max-old-space-size=8192");
    expect(typecheckNodeOptions("--enable-source-maps")).toBe(
      "--enable-source-maps --max-old-space-size=8192",
    );
    expect(typecheckNodeOptions("--max-old-space-size=4096")).toBe("--max-old-space-size=4096");
    const plan = planChecks(sampleGraph, changed("apps/web/a.ts"), { nodeOptions: "--trace-gc" });
    expect(plan.steps.find((step) => step.name.startsWith("typecheck"))?.commands[0]?.env).toEqual({
      NODE_OPTIONS: "--trace-gc --max-old-space-size=8192",
    });
  });
});

describe("cli", () => {
  it("parses flags and rejects unknown arguments", () => {
    expect(parseArgs(["--base", "origin/dev", "--dry-run", "--skip-tests"])).toEqual({
      base: "origin/dev",
      dryRun: true,
      skipTests: true,
    });
    expect(parseArgs(["--base=main"]).base).toBe("main");
    expect(() => parseArgs(["--all"])).toThrow("Unknown argument: --all");
  });

  it("exits 1 when any step fails, after running every step", () => {
    const node = process.execPath;
    const plan: Plan = {
      steps: [
        { name: "fails", commands: [{ argv: [node, "-e", "process.exit(3)"], cwd: "." }] },
        { name: "passes", commands: [{ argv: [node, "-e", ""], cwd: "." }] },
      ],
      notes: [],
    };
    expect(runPlan(process.cwd(), plan, false)).toBe(1);
    expect(runPlan(process.cwd(), { ...plan, steps: plan.steps.slice(1) }, false)).toBe(0);
    expect(runPlan(process.cwd(), plan, true)).toBe(0);
  });
});
