// Validates `.github/ci-quarantine.json` in the static CI job:
//
//   node scripts/ci-quarantine.ts --check
//
// Schema errors and an expiry more than 14 days ahead always fail: only an edit to the
// file can cause them. Live checks (the test file exists, the issue is an open
// `ci-flaky` issue) cover unexpired entries only, and fail only on a pull request that
// changes the quarantine file. Elsewhere they warn: closing an issue or a GitHub API
// error must never turn main and every unrelated PR red. Expired entries only warn;
// runtime already ignores them.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import { activeQuarantine, checkQuarantine, utcDay } from "./lib/ci-quarantine.ts";
import { QUARANTINE_FILE } from "./lib/ci-test-reports.ts";
import { annotation } from "./lib/workflow-commands.ts";

export const FLAKY_LABEL = "ci-flaky";
const FILE = ".github/ci-quarantine.json";

/** Issue problems for each distinct issue number, read through `gh`. */
export async function issueErrors(
  issues: Iterable<number>,
  repository: string,
  gh: Gh = runGh,
): Promise<string[]> {
  const errors: string[] = [];
  for (const issue of new Set(issues)) {
    let data: { state?: string; labels?: { name: string }[]; pull_request?: unknown };
    try {
      data = JSON.parse(await gh(["api", `repos/${repository}/issues/${issue}`]));
    } catch (error) {
      errors.push(`#${issue} could not be read: ${(error as Error).message}`);
      continue;
    }
    if (data.pull_request) errors.push(`#${issue} is a pull request, not a ci-flaky issue.`);
    else if (data.state !== "open") errors.push(`#${issue} is closed; remove its entries.`);
    else if (!data.labels?.some((label) => label.name === FLAKY_LABEL))
      errors.push(`#${issue} is not labelled ${FLAKY_LABEL}.`);
  }
  return errors;
}

/**
 * Live checks fail only on a pull request that edits the quarantine file, where the
 * author can fix them. `changedFiles` lists the PR's files; it throws if git cannot.
 */
export function liveChecksStrict(env: NodeJS.ProcessEnv, changedFiles: () => string[]): boolean {
  if (env.GITHUB_EVENT_NAME !== "pull_request") return false;
  try {
    return changedFiles().includes(FILE);
  } catch {
    // Without a diff, fail the PR rather than let a bad entry merge unchecked.
    return true;
  }
}

export async function runCheck(options: {
  file?: string;
  root?: string;
  repository: string;
  today?: string;
  strict: boolean;
  gh?: Gh;
  write?: (line: string) => void;
}): Promise<boolean> {
  const write = options.write ?? ((line: string) => console.log(line));
  const file = options.file ?? QUARANTINE_FILE;
  const root = options.root ?? resolve(import.meta.dirname, "..");
  const today = options.today ?? utcDay(new Date());
  const props = { file: FILE, title: "CI quarantine" };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    write(annotation("error", (error as Error).message, props));
    return false;
  }
  const { errors, warnings } = checkQuarantine(value, today);
  if (!errors.length) {
    const active = activeQuarantine(value, today);
    const live = active
      .filter((entry) => !existsSync(resolve(root, entry.file)))
      .map((entry) => `${entry.file} does not exist; remove or fix the entry for #${entry.issue}.`);
    if (active.length)
      live.push(
        ...(await issueErrors(
          active.map((entry) => entry.issue),
          options.repository,
          options.gh,
        )),
      );
    (options.strict ? errors : warnings).push(...live);
  }
  for (const warning of warnings) write(annotation("warning", warning, props));
  for (const error of errors) write(annotation("error", error, props));
  if (!errors.length)
    write(`CI quarantine: ${(value as unknown[]).length} entries, ${warnings.length} warnings.`);
  return errors.length === 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv.includes("--check")) throw new Error("Usage: ci-quarantine.ts --check");
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) throw new Error("GITHUB_REPOSITORY is required");
  const base = process.env.GITHUB_BASE_REF;
  const strict = liveChecksStrict(process.env, () =>
    execFileSync("git", ["diff", "--name-only", `origin/${base}...HEAD`], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean),
  );
  if (!(await runCheck({ repository, strict }))) process.exitCode = 1;
}
