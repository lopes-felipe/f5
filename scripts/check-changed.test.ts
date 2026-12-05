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

  it("treats a file recreated after `git rm --cached` as present", () => {
    expect(mergeChanges(changed("-apps/web/a.ts"), "apps/web/a.ts\0")).toEqual(
      changed("apps/web/a.ts"),
    );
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
      [
        ".",
        "node",
        "node_modules/oxfmt/bin/oxfmt",
        "--check",
        "--no-error-on-unmatched-pattern",
        "./docs/a.md",
      ],
    ]);
    expect(argvOf(plan, "lint")).toBeUndefined();
    // The deleted file still typechecks its package.
    expect(argvOf(plan, "typecheck")).toEqual([
      [".", "node", "node_modules/turbo/bin/turbo", "run", "typecheck", "--filter=web"],
    ]);
    expect(argvOf(plan, "related tests")).toBeUndefined();
  });

  it("typechecks and tests changed packages with their dependents", () => {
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
    const related = [
      "node",
      "node_modules/vitest/vitest.mjs",
      "related",
      "--run",
      "--passWithNoTests",
    ];
    expect(argvOf(plan, "related tests")).toEqual([
      ["packages/shared", ...related, "./src/a.ts"],
      ["apps/web", ...related, "../../packages/shared/src/a.ts", "./src/b.tsx"],
      ["apps/server", ...related, "--dir", "src", "../../packages/shared/src/a.ts"],
      ["scripts", ...related, "../packages/shared/src/a.ts"],
    ]);
  });

  it("runs tests in every workspace that includes a shared file", () => {
    const plan = planChecks(sampleGraph, changed("scripts/lib/x.ts"));
    expect(argvOf(plan, "related tests")?.map(([cwd, ...argv]) => [cwd, argv.at(-1)])).toEqual([
      ["apps/server", "../../scripts/lib/x.ts"],
      ["scripts", "./lib/x.ts"],
    ]);
  });

  it("keeps server related runs out of the integration and extended Git suites", () => {
    const plan = planChecks(sampleGraph, changed("apps/server/src/git/Layers/GitCore.ts"));
    expect(argvOf(plan, "related tests")).toContainEqual([
      "apps/server",
      "node",
      "node_modules/vitest/vitest.mjs",
      "related",
      "--run",
      "--passWithNoTests",
      "--dir",
      "src",
      "./src/git/Layers/GitCore.ts",
    ]);
  });

  it("never passes a path that a tool could read as an option", () => {
    const plan = planChecks(sampleGraph, changed("apps/web/-x.ts"));
    const paths = plan.steps.flatMap((step) =>
      step.commands.flatMap((command) => command.argv.filter((arg) => arg.includes("-x.ts"))),
    );
    expect(paths).toEqual(["./apps/web/-x.ts", "./apps/web/-x.ts", "./-x.ts"]);
  });

  it("notes Vitest configuration changes, which related tests miss", () => {
    expect(planChecks(sampleGraph, changed("vitest.config.ts")).notes).toEqual([
      expect.stringContaining("run `bun run test`"),
    ]);
    expect(planChecks(sampleGraph, changed("apps/web/vitest.browser.config.ts")).notes).toEqual([
      expect.stringContaining("`bun run --cwd apps/web test`"),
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

describe("cli", () => {
  it("parses flags and rejects unknown arguments", () => {
    expect(parseArgs(["--base", "origin/dev", "--dry-run", "--skip-tests"])).toEqual({
      base: "origin/dev",
      dryRun: true,
      skipTests: true,
    });
    expect(parseArgs(["--base=main"]).base).toBe("main");
    expect(() => parseArgs(["--all"])).toThrow("Unknown argument: --all");
    expect(() => parseArgs(["--base"])).toThrow("--base needs a ref");
    expect(() => parseArgs(["--base", "--dry-run"])).toThrow("--base needs a ref");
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
    const missing: Plan = {
      steps: [{ name: "missing", commands: [{ argv: ["f5-no-such-binary"], cwd: "." }] }],
      notes: [],
    };
    expect(runPlan(process.cwd(), missing, false)).toBe(1);
  });
});
