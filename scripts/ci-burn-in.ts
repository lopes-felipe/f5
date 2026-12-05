// Pull request burn-in: repeats the test files a PR adds or modifies, with retries off,
// so a new flaky test fails its own PR instead of reaching main.
//
//   node scripts/ci-burn-in.ts plan --base <sha>   # writes unit_files/browser_files outputs
//   node scripts/ci-burn-in.ts unit --base <sha>   # repeats unit and integration files
//
// Browser files run in CI's Playwright container; the workflow passes the planned
// `browser_files` to `ci-repeat.ts` there.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { renderSummary, repeat } from "./ci-repeat.ts";
import { annotation } from "./lib/workflow-commands.ts";

export const UNIT_REPEATS = 10;
export const BROWSER_REPEATS = 10;
/**
 * Test time for the browser job, inside its watchdog; the workflow reads the plan's output.
 * With setup and the image pull the job stays near 10 minutes.
 */
export const BROWSER_BUDGET_MINUTES = 5;
/** Process-heavy integration and Git fixture files repeat fewer times. */
export const INTEGRATION_REPEATS = 3;
export const MAX_FILES_PER_JOB = 15;
/** Test time for the unit job; with setup the job stays near 6 minutes. */
export const UNIT_BUDGET_MINUTES = 3;

export interface ChangedFile {
  file: string;
  /** Last commit time (seconds), for picking the most recently modified files. */
  time: number;
}

export interface UnitGroup {
  /** Package directory, relative to the repository root. */
  cwd: string;
  files: string[];
  repeats: number;
  args: string[];
}

export interface BurnInPlan {
  unit: UnitGroup[];
  /** Relative to `apps/web`, as the browser config resolves them. */
  browser: string[];
  /** Over the per-job cap; listed in the summary, not run. */
  overCap: string[];
}

const SAFE_PATH = /^[\w@./-]+$/;

/** `null` for files CI never runs as an ordinary test (live provider tests, fixtures). */
export function classify(
  file: string,
): { kind: "browser" } | { kind: "unit"; cwd: string; repeats: number; args: string[] } | null {
  if (!SAFE_PATH.test(file)) return null;
  if (/^apps\/web\/src\/.+\.browser\.tsx?$/.test(file)) return { kind: "browser" };
  // Vitest's default include: *.test.{js,mjs,cjs,ts,mts,cts,jsx,tsx}.
  if (!/\.test\.[cm]?[jt]sx?$/.test(file) || /\.live\.test\.[cm]?[jt]sx?$/.test(file)) return null;
  const parts = file.split("/");
  const cwd =
    (parts[0] === "apps" || parts[0] === "packages") && parts.length > 2
      ? `${parts[0]}/${parts[1]}`
      : parts[0] === "scripts" && parts.length > 1
        ? "scripts"
        : null;
  if (!cwd) return null;
  if (file.startsWith("apps/server/integration/git/extended/"))
    return {
      kind: "unit",
      cwd,
      repeats: INTEGRATION_REPEATS,
      args: ["--sequence.concurrent", "--maxConcurrency=4"],
    };
  if (file.startsWith("apps/server/integration/git/"))
    return { kind: "unit", cwd, repeats: INTEGRATION_REPEATS, args: [] };
  if (file.startsWith("apps/server/integration/"))
    return { kind: "unit", cwd, repeats: INTEGRATION_REPEATS, args: ["--testTimeout=60000"] };
  return { kind: "unit", cwd, repeats: UNIT_REPEATS, args: [] };
}

const newestFirst = (a: ChangedFile, b: ChangedFile) =>
  b.time - a.time || (a.file < b.file ? -1 : 1);

export function planBurnIn(changed: readonly ChangedFile[]): BurnInPlan {
  const unit: (ChangedFile & { group: Exclude<ReturnType<typeof classify>, null> })[] = [];
  const browser: ChangedFile[] = [];
  for (const entry of changed) {
    const group = classify(entry.file);
    if (group?.kind === "browser") browser.push(entry);
    else if (group) unit.push({ ...entry, group });
  }
  unit.sort(newestFirst);
  browser.sort(newestFirst);
  const overCap = [...unit.slice(MAX_FILES_PER_JOB), ...browser.slice(MAX_FILES_PER_JOB)].map(
    (entry) => entry.file,
  );
  const groups = new Map<string, UnitGroup>();
  for (const { file, group } of unit.slice(0, MAX_FILES_PER_JOB)) {
    if (group.kind !== "unit") continue;
    const key = [group.cwd, group.repeats, ...group.args].join("\0");
    const existing = groups.get(key);
    const relative = file.slice(group.cwd.length + 1);
    if (existing) existing.files.push(relative);
    else
      groups.set(key, {
        cwd: group.cwd,
        files: [relative],
        repeats: group.repeats,
        args: group.args,
      });
  }
  return {
    unit: [...groups.values()].map((group) => ({ ...group, files: group.files.toSorted() })),
    browser: browser
      .slice(0, MAX_FILES_PER_JOB)
      .map((entry) => entry.file.slice("apps/web/".length))
      .toSorted(),
    overCap: overCap.toSorted(),
  };
}

const git = (args: readonly string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();

/** Added and modified files between the merge base and HEAD. */
export function changedFiles(base: string): ChangedFile[] {
  if (!/^[0-9a-f]{7,40}$/.test(base)) throw new Error("--base must be a commit SHA");
  return git(["diff", "--diff-filter=AM", "--name-only", "--no-renames", `${base}...HEAD`])
    .split("\n")
    .filter(Boolean)
    .map((file) => ({
      file,
      time: Number(git(["log", "-1", "--format=%ct", "HEAD", "--", file])),
    }));
}

export function unitCommand(group: UnitGroup): string[] {
  return ["node", "node_modules/vitest/vitest.mjs", "run", ...group.args, ...group.files];
}

const write = (file: string | undefined, text: string) => {
  if (file) appendFileSync(file, text);
};

function reportOverCap(plan: BurnInPlan) {
  if (!plan.overCap.length) return;
  const text =
    `Burn-in runs at most ${MAX_FILES_PER_JOB} test files per job, newest first; ` +
    `not repeated: ${plan.overCap.join(", ")}`;
  console.log(annotation("notice", text, { title: "Burn-in cap" }));
  write(process.env.GITHUB_STEP_SUMMARY, `\n${text}\n`);
}

async function runUnit(plan: BurnInPlan): Promise<boolean> {
  const root = resolve(import.meta.dirname, "..");
  const deadline = Date.now() + UNIT_BUDGET_MINUTES * 60_000;
  let ok = true;
  for (const [index, group] of plan.unit.entries()) {
    const command = unitCommand(group);
    console.log(`\n## ${group.cwd}: ${group.files.join(" ")} x${group.repeats}`);
    const artifacts = process.env.F5_CI_ARTIFACT_DIR;
    const result = await repeat({
      times: group.repeats,
      failFast: false,
      command,
      cwd: resolve(root, group.cwd),
      env: {
        ...process.env,
        // Quarantined tests keep their extra attempts; everything else has none.
        F5_CI_QUARANTINE: "1",
        // Each group keeps its own iteration-N diagnostics.
        ...(artifacts ? { F5_CI_ARTIFACT_DIR: join(artifacts, `group-${index + 1}`) } : {}),
      },
      // Later groups keep a fair share of the time left.
      budgetMs: Math.max(0, deadline - Date.now()) / (plan.unit.length - index),
    });
    const summary = renderSummary(result, [`(cd ${group.cwd} &&`, ...command, ")"]);
    console.log(summary);
    write(process.env.GITHUB_STEP_SUMMARY, summary);
    if (result.skipped) {
      // A short budget turns burn-in into a single pass for slow files; say so on the PR.
      console.log(
        annotation(
          "notice",
          `${group.files.join(", ")}: ${result.runs.length} of ${group.repeats} repeats ran within the ${UNIT_BUDGET_MINUTES}-minute budget.`,
          { title: "Burn-in budget" },
        ),
      );
    }
    if (result.failed) ok = false;
  }
  return ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, flag, base] = process.argv.slice(2);
  if (!["plan", "unit"].includes(mode ?? "") || flag !== "--base" || !base)
    throw new Error("Usage: ci-burn-in.ts plan|unit --base <sha>");
  const plan = planBurnIn(changedFiles(base));
  if (mode === "plan") {
    const unitFiles = plan.unit.reduce((count, group) => count + group.files.length, 0);
    console.log(`Unit files: ${unitFiles}; browser files: ${plan.browser.length}`);
    write(
      process.env.GITHUB_OUTPUT,
      `unit_files=${unitFiles}\nbrowser_files=${plan.browser.join(" ")}\n` +
        `browser_repeats=${BROWSER_REPEATS}\nbrowser_budget_minutes=${BROWSER_BUDGET_MINUTES}\n`,
    );
    reportOverCap(plan);
  } else if (!(await runUnit(plan))) process.exitCode = 1;
}
