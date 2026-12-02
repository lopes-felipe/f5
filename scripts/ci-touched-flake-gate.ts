// Fails a pull request whose own test files flaked: a test that passed only on a CI
// retry, in a file the PR adds or modifies. CI result runs it on pull requests after
// downloading the run's `reports-*` artifacts, one directory per artifact:
//
//   node scripts/ci-touched-flake-gate.ts <reports-dir>
//
// Each job counts at its latest attempt, so rerunning only CI result changes nothing.
// There is no override label: rerunning the job that flaked and passing without a
// retry clears the gate, and the ledger still files the earlier attempt's flake.
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import { readFlakyRecords, type FlakyRecord } from "./lib/ci-flaky-records.ts";

export const FILES_PER_PAGE = 100;

interface PullFile {
  filename: string;
  status: string;
}

/** Added, modified, renamed-to and copied files; removed files cannot flake. */
export async function listChangedFiles(
  fetchPage: (page: number) => Promise<PullFile[]>,
): Promise<string[]> {
  const files: string[] = [];
  for (let page = 1; ; page++) {
    const batch = await fetchPage(page);
    files.push(...batch.filter((file) => file.status !== "removed").map((file) => file.filename));
    if (batch.length < FILES_PER_PAGE) return files;
  }
}

/**
 * Artifact directories named `reports-<job>-<os>-<index>-<attempt>`, keeping only the
 * newest attempt of each job instance: a job a rerun skipped keeps its last report.
 */
export function latestReportDirs(names: readonly string[]): string[] {
  const latest = new Map<string, { name: string; attempt: number }>();
  for (const name of names) {
    const match = /^(reports-.+)-(\d+)$/.exec(name);
    if (!match) continue;
    const attempt = Number(match[2]);
    const current = latest.get(match[1]!);
    if (!current || attempt > current.attempt) latest.set(match[1]!, { name, attempt });
  }
  return [...latest.values()].map((entry) => entry.name).toSorted();
}

function readLatestRecords(root: string): FlakyRecord[] {
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return latestReportDirs(names).flatMap((name) => readFlakyRecords(join(root, name)));
}

/** Vitest records absolute paths; match them to the PR's repository-relative paths. */
export function touchedFlakes(
  records: readonly FlakyRecord[],
  changed: readonly string[],
): { record: FlakyRecord; file: string }[] {
  const matches: { record: FlakyRecord; file: string }[] = [];
  for (const record of records) {
    if (record.kind !== "test") continue;
    const path = record.file.replaceAll("\\", "/");
    const file = changed.find((candidate) => path === candidate || path.endsWith(`/${candidate}`));
    if (file) matches.push({ record, file });
  }
  return matches;
}

export function renderGate(matches: ReturnType<typeof touchedFlakes>): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const { record, file } of matches) {
    const key = `${file}\0${record.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(
      `::error file=${file},title=Flaky test in a changed file::"${record.name}" passed only on retry ` +
        `(${record.os}, ${record.job}). A pull request may not add or change a flaky test; ` +
        `see docs/ci.md#flaky-tests.`,
    );
  }
  return lines;
}

export async function runGate(options: {
  reports: string;
  repository: string;
  pullRequest: number;
  gh?: Gh;
  write?: (line: string) => void;
}): Promise<boolean> {
  const gh = options.gh ?? runGh;
  const write = options.write ?? ((line: string) => console.log(line));
  const records = readLatestRecords(options.reports);
  if (!records.some((record) => record.kind === "test")) {
    write("No test passed only on retry in the latest attempt of any job.");
    return true;
  }
  const changed = await listChangedFiles(
    async (page) =>
      JSON.parse(
        await gh([
          "api",
          `repos/${options.repository}/pulls/${options.pullRequest}/files?per_page=${FILES_PER_PAGE}&page=${page}`,
        ]),
      ) as PullFile[],
  );
  const lines = renderGate(touchedFlakes(records, changed));
  if (!lines.length) {
    write("Tests passed only on retry, but none in files this pull request changes.");
    return true;
  }
  for (const line of lines) write(line);
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const reports = process.argv[2];
  const repository = process.env.GITHUB_REPOSITORY;
  const pullRequest = Number(process.env.PR_NUMBER);
  if (!reports || !repository || !Number.isSafeInteger(pullRequest) || pullRequest < 1)
    throw new Error("Usage: PR_NUMBER=<n> ci-touched-flake-gate.ts <reports-dir>");
  if (!(await runGate({ reports, repository, pullRequest }))) process.exitCode = 1;
}
