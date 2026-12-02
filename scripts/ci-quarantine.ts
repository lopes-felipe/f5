// Validates `.github/ci-quarantine.json` in the static CI job:
//
//   node scripts/ci-quarantine.ts --check
//
// Schema errors, an expiry more than 14 days ahead, a missing file, or an issue that is
// not an open `ci-flaky` issue fail the check. Expired entries only warn: runtime
// already ignores them, so a passing date never turns main red.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import { checkQuarantine, type QuarantineEntry, utcDay } from "./lib/ci-quarantine.ts";
import { QUARANTINE_FILE } from "./lib/ci-test-reports.ts";

export const FLAKY_LABEL = "ci-flaky";

/** Issue problems for each distinct issue number, read through `gh`. */
export async function issueErrors(
  entries: readonly QuarantineEntry[],
  repository: string,
  gh: Gh = runGh,
): Promise<string[]> {
  const errors: string[] = [];
  for (const issue of new Set(entries.map((entry) => entry.issue))) {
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

export async function runCheck(options: {
  file?: string;
  root?: string;
  repository: string;
  today?: string;
  gh?: Gh;
  write?: (line: string) => void;
}): Promise<boolean> {
  const write = options.write ?? ((line: string) => console.log(line));
  const file = options.file ?? QUARANTINE_FILE;
  const root = options.root ?? resolve(import.meta.dirname, "..");
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    write(`::error file=.github/ci-quarantine.json::${(error as Error).message}`);
    return false;
  }
  const { errors, warnings } = checkQuarantine(value, options.today ?? utcDay(new Date()));
  if (!errors.length) {
    const entries = value as QuarantineEntry[];
    for (const entry of entries)
      if (!existsSync(resolve(root, entry.file)))
        errors.push(`${entry.file} does not exist; remove or fix the entry for #${entry.issue}.`);
    if (entries.length)
      errors.push(...(await issueErrors(entries, options.repository, options.gh)));
  }
  for (const warning of warnings)
    write(`::warning file=.github/ci-quarantine.json,title=CI quarantine::${warning}`);
  for (const error of errors)
    write(`::error file=.github/ci-quarantine.json,title=CI quarantine::${error}`);
  if (!errors.length)
    write(`CI quarantine: ${(value as unknown[]).length} entries, ${warnings.length} expired.`);
  return errors.length === 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv.includes("--check")) throw new Error("Usage: ci-quarantine.ts --check");
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) throw new Error("GITHUB_REPOSITORY is required");
  if (!(await runCheck({ repository }))) process.exitCode = 1;
}
