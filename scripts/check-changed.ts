// Runs formatting, lint, typecheck and related tests for what this branch changed, so agents
// verify their own change quickly and leave the full suite to CI.
//
//   bun run check:changed                  against the merge-base with origin/main
//   bun run check:changed --base <ref>     against the merge-base with <ref>
//   bun run check:changed --dry-run        print the plan without running it
//   bun run check:changed --skip-tests     formatting, lint and typecheck only
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  readWorkspaceGraph,
  withDependents,
  workspacesForPath,
  type WorkspaceGraph,
} from "./lib/workspace-graph.ts";

export interface ChangedFile {
  path: string;
  deleted: boolean;
}

export interface Command {
  argv: readonly string[];
  /** Repository-relative working directory. */
  cwd: string;
  /** Variables added to the inherited environment. */
  env?: Readonly<Record<string, string>>;
}

export interface Step {
  name: string;
  commands: readonly Command[];
}

export interface Plan {
  steps: readonly Step[];
  /** Advice printed after the run for checks this script does not execute. */
  notes: readonly string[];
}

export interface PlanOptions {
  skipTests?: boolean;
  /** The inherited NODE_OPTIONS. */
  nodeOptions?: string | undefined;
}

/**
 * The server's typecheck peaks near 5.6 GB, above Node's default heap on most machines, so the
 * typecheck step raises the limit unless the caller already set one.
 */
export function typecheckNodeOptions(inherited = ""): string {
  if (/--max-old-space-size\b/.test(inherited)) return inherited;
  return `${inherited} --max-old-space-size=8192`.trim();
}

const FILE_CHUNK = 200;
const LINTABLE = /\.(?:[cm]?[jt]sx?)$/;
const TESTABLE = /\.(?:[cm]?[jt]sx?)$/;
const BROWSER_TEST = /\.browser\.tsx?$/;
/** Root files every package's typecheck reads. */
const TYPECHECK_EVERYTHING =
  /^(?:package\.json|bun\.lock|tsconfig[^/]*\.json|turbo\.json|patches\/)/;
const PROTOCOL_INPUTS =
  /^(?:packages\/contracts\/|scripts\/check-protocol-compat\.ts$|scripts\/lib\/protocol-compat\.ts$)/;

/** Parses `git diff --name-status -z --no-renames` output. */
export function parseNameStatus(output: string): ChangedFile[] {
  const fields = output.split("\0").filter((field) => field.length > 0);
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    files.push({ path: fields[i + 1]!, deleted: fields[i]!.startsWith("D") });
  }
  return files;
}

/** Merges tracked changes with untracked files, sorted and without duplicates. */
export function mergeChanges(tracked: readonly ChangedFile[], untracked: string): ChangedFile[] {
  const byPath = new Map(tracked.map((file) => [file.path, file]));
  for (const path of untracked.split("\0")) {
    if (path.length > 0 && !byPath.has(path)) byPath.set(path, { path, deleted: false });
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

export function planChecks(
  graph: WorkspaceGraph,
  changed: readonly ChangedFile[],
  options: PlanOptions = {},
): Plan {
  const present = changed.filter((file) => !file.deleted).map((file) => file.path);
  const steps: Step[] = [];
  const notes: string[] = [];

  if (present.length > 0) {
    steps.push({
      name: "format",
      commands: chunk(present, FILE_CHUNK).map((files) => ({
        argv: ["node", "node_modules/oxfmt/bin/oxfmt", "--check", ...files],
        cwd: ".",
      })),
    });
  }
  const lintable = present.filter((path) => LINTABLE.test(path));
  if (lintable.length > 0) {
    steps.push({
      name: "lint",
      commands: chunk(lintable, FILE_CHUNK).map((files) => ({
        argv: [
          "node",
          "node_modules/oxlint/bin/oxlint",
          "--report-unused-disable-directives",
          ...files,
        ],
        cwd: ".",
      })),
    });
  }
  if (changed.some((file) => PROTOCOL_INPUTS.test(file.path))) {
    steps.push({
      name: "protocol compatibility",
      commands: [{ argv: ["bun", "scripts/check-protocol-compat.ts"], cwd: "." }],
    });
  }

  const touchedByPackage = new Map<string, string[]>();
  for (const file of changed) {
    for (const name of workspacesForPath(graph, file.path)) {
      const files = touchedByPackage.get(name) ?? [];
      files.push(file.path);
      touchedByPackage.set(name, files);
    }
  }
  const everything = changed.some((file) => TYPECHECK_EVERYTHING.test(file.path));
  if (everything || touchedByPackage.size > 0) {
    const filters = everything
      ? []
      : withDependents(graph, touchedByPackage.keys()).map((name) => `--filter=${name}`);
    steps.push({
      name: everything ? "typecheck (all packages)" : "typecheck (changed packages and dependents)",
      commands: [
        {
          argv: ["node", "node_modules/turbo/bin/turbo", "run", "typecheck", ...filters],
          cwd: ".",
          env: { NODE_OPTIONS: typecheckNodeOptions(options.nodeOptions) },
        },
      ],
    });
  }

  if (!options.skipTests) {
    const testCommands: Command[] = [];
    for (const workspace of graph.workspaces) {
      const files = (touchedByPackage.get(workspace.name) ?? []).filter(
        (path) => TESTABLE.test(path) && !BROWSER_TEST.test(path) && present.includes(path),
      );
      if (files.length === 0) continue;
      for (const group of chunk(files, FILE_CHUNK)) {
        testCommands.push({
          argv: [
            "node",
            "node_modules/vitest/vitest.mjs",
            "related",
            "--run",
            "--passWithNoTests",
            // Repository paths are POSIX; node:path.relative would emit backslashes on Windows.
            ...group.map((path) => posix.relative(workspace.dir, path)),
          ],
          cwd: workspace.dir,
        });
      }
    }
    if (testCommands.length > 0) steps.push({ name: "related tests", commands: testCommands });
  }

  const browserTests = present.filter((path) => BROWSER_TEST.test(path));
  if (browserTests.length > 0) {
    notes.push(
      "Browser tests changed; run them with `bun run --cwd apps/web test:browser " +
        browserTests.map((path) => path.replace(/^apps\/web\//, "")).join(" ") +
        "` (CI runs them on the pull request).",
    );
  }
  if (
    changed.some((file) =>
      /^(?:apps\/server\/src\/(?:git|checkpointing)\/|packages\/shared\/src\/git)/.test(file.path),
    )
  ) {
    notes.push("Git code changed; also run `bun run test:server:git:extended`.");
  }
  return { steps, notes };
}

function git(root: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || "").trim()}`);
  }
  return result.stdout;
}

/** Files changed between the merge-base of `baseRef` and HEAD, plus uncommitted and untracked. */
export function listChangedFiles(
  root: string,
  baseRef: string,
): { base: string; files: ChangedFile[] } {
  const base = git(root, ["merge-base", baseRef, "HEAD"]).trim();
  const tracked = parseNameStatus(git(root, ["diff", "--name-status", "-z", "--no-renames", base]));
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return { base, files: mergeChanges(tracked, untracked) };
}

function defaultBaseRef(root: string): string {
  for (const ref of ["origin/main", "main"]) {
    if (spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: root }).status === 0) {
      return ref;
    }
  }
  throw new Error("Neither origin/main nor main exists; pass --base <ref>.");
}

export interface CliOptions {
  base?: string;
  dryRun: boolean;
  skipTests: boolean;
}

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { dryRun: false, skipTests: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--skip-tests") options.skipTests = true;
    else if (arg === "--base" && argv[i + 1]) options.base = argv[++i]!;
    else if (arg.startsWith("--base=")) options.base = arg.slice("--base=".length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

const display = (command: Command) =>
  (command.cwd === "." ? "" : `(cd ${command.cwd} && `) +
  Object.entries(command.env ?? {})
    .map(([key, value]) => `${key}=${JSON.stringify(value)} `)
    .join("") +
  command.argv.join(" ") +
  (command.cwd === "." ? "" : ")");

/** Runs every step, continuing past failures so one run reports all of them. */
export function runPlan(root: string, plan: Plan, dryRun: boolean): number {
  const results: { name: string; ok: boolean }[] = [];
  for (const step of plan.steps) {
    console.log(`\n== ${step.name}`);
    let ok = true;
    for (const command of step.commands) {
      console.log(`$ ${display(command)}`);
      if (dryRun) continue;
      const result = spawnSync(command.argv[0]!, command.argv.slice(1), {
        cwd: resolve(root, command.cwd),
        env: { ...process.env, ...command.env },
        stdio: "inherit",
      });
      if (result.status !== 0) ok = false;
    }
    results.push({ name: step.name, ok });
  }
  for (const note of plan.notes) console.log(`\nNote: ${note}`);
  if (dryRun) return 0;
  console.log("\nSummary:");
  for (const result of results) console.log(`  ${result.ok ? "PASS" : "FAIL"}  ${result.name}`);
  return results.every((result) => result.ok) ? 0 : 1;
}

function main(): number {
  const root = resolve(import.meta.dirname, "..");
  let options: CliOptions;
  let changes: { base: string; files: ChangedFile[] };
  try {
    options = parseArgs(process.argv.slice(2));
    changes = listChangedFiles(root, options.base ?? defaultBaseRef(root));
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  if (changes.files.length === 0) {
    console.log(`No changes against ${changes.base.slice(0, 12)}.`);
    return 0;
  }
  console.log(`${changes.files.length} changed file(s) against ${changes.base.slice(0, 12)}.`);
  if (!existsSync(join(root, "node_modules"))) {
    console.error("node_modules is missing; run `bun install --frozen-lockfile` first.");
    return 2;
  }
  const plan = planChecks(readWorkspaceGraph(root), changes.files, {
    skipTests: options.skipTests,
    nodeOptions: process.env.NODE_OPTIONS,
  });
  return runPlan(root, plan, options.dryRun);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
