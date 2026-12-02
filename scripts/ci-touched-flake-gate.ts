// Fails a pull request whose own test files flaked: a test that passed only on a CI
// retry, in a file the PR adds or modifies. CI result runs it on pull requests:
//
//   node scripts/ci-touched-flake-gate.ts <download-dir>
//
// It lists the run's `reports-*` artifacts through the API and downloads each job's
// latest attempt, so rerunning only CI result changes nothing. If a job's latest
// reports have expired, it fails and asks for that job to be rerun. Quarantined tests
// are exempt: they are known flakes whose fix is tracked. There is no override label:
// rerunning the job that flaked and passing without a retry clears the gate, and the
// ledger still files the earlier attempt's flake.
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import { readFlakyRecords, type FlakyRecord, workspaceRelative } from "./lib/ci-flaky-records.ts";
import {
  activeQuarantine,
  isQuarantined,
  type QuarantineEntry,
  utcDay,
} from "./lib/ci-quarantine.ts";
import { readQuarantineFile } from "./lib/ci-test-reports.ts";
import { annotation } from "./lib/workflow-commands.ts";

export const FILES_PER_PAGE = 100;

interface PullFile {
  filename: string;
  status: string;
}

export interface RunArtifact {
  name: string;
  expired: boolean;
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
 * Artifacts named `reports-<job>-<os>-<index>-<attempt>`, keeping only the newest
 * attempt of each job instance: a job a rerun skipped keeps its last report.
 */
export function latestReports<T extends { name: string }>(artifacts: readonly T[]): T[] {
  const latest = new Map<string, { artifact: T; attempt: number }>();
  for (const artifact of artifacts) {
    const match = /^(reports-.+)-(\d+)$/.exec(artifact.name);
    if (!match) continue;
    const attempt = Number(match[2]);
    const current = latest.get(match[1]!);
    if (!current || attempt > current.attempt) latest.set(match[1]!, { artifact, attempt });
  }
  return [...latest.values()]
    .map((entry) => entry.artifact)
    .toSorted((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * Vitest records absolute paths below the runner's `<work>/<repo>/<repo>/` checkout;
 * compare their repository-relative part exactly with the PR's paths, so a file
 * elsewhere with the same tail neither trips nor escapes the gate.
 */
export function touchedFlakes(
  records: readonly FlakyRecord[],
  changed: readonly string[],
  repoName: string,
  quarantine: readonly QuarantineEntry[] = [],
): { record: FlakyRecord; file: string }[] {
  const touched = new Set(changed);
  const matches: { record: FlakyRecord; file: string }[] = [];
  for (const record of records) {
    if (record.kind !== "test") continue;
    const file = workspaceRelative(record.file, repoName);
    if (touched.has(file) && !isQuarantined(quarantine, file, record.name))
      matches.push({ record, file });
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
      annotation(
        "error",
        `"${record.name}" passed only on retry (${record.os}, ${record.job}). A pull request ` +
          "may not add or change a flaky test; see docs/ci.md#flaky-tests.",
        { file, title: "Flaky test in a changed file" },
      ),
    );
  }
  return lines;
}

export async function runGate(options: {
  root: string;
  repository: string;
  runId: string;
  pullRequest: number;
  quarantine?: readonly QuarantineEntry[];
  gh?: Gh;
  /** Downloads one artifact into `dir` (default: `gh run download`). */
  download?: (name: string, dir: string) => Promise<void>;
  write?: (line: string) => void;
}): Promise<boolean> {
  const gh = options.gh ?? runGh;
  const write = options.write ?? ((line: string) => console.log(line));
  const download =
    options.download ??
    (async (name: string, dir: string) => {
      await gh([
        "run",
        "download",
        options.runId,
        "--repo",
        options.repository,
        "--name",
        name,
        "--dir",
        dir,
      ]);
    });
  const pages = JSON.parse(
    await gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${options.repository}/actions/runs/${options.runId}/artifacts?per_page=100`,
    ]),
  ) as { artifacts: RunArtifact[] }[];
  const reports = latestReports(pages.flatMap((page) => page.artifacts));
  const expired = reports.filter((artifact) => artifact.expired);
  if (expired.length) {
    write(
      annotation(
        "error",
        `Test reports expired for ${expired.map((artifact) => artifact.name).join(", ")}. ` +
          "Rerun those jobs (or the whole workflow) so the flake gate can read them.",
        { title: "Flake gate" },
      ),
    );
    return false;
  }
  const records: FlakyRecord[] = [];
  for (const artifact of reports) {
    const dir = join(options.root, artifact.name);
    await download(artifact.name, dir);
    records.push(...readFlakyRecords(dir));
  }
  if (!records.some((record) => record.kind === "test")) {
    write(`No test passed only on retry in the latest attempt of ${reports.length} report(s).`);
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
  const lines = renderGate(
    touchedFlakes(records, changed, options.repository.split("/")[1] ?? "", options.quarantine),
  );
  if (!lines.length) {
    write("Tests passed only on retry, but none unquarantined in files this pull request changes.");
    return true;
  }
  for (const line of lines) write(line);
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.argv[2];
  const repository = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  const pullRequest = Number(process.env.PR_NUMBER);
  if (!root || !repository || !runId || !Number.isSafeInteger(pullRequest) || pullRequest < 1)
    throw new Error("Usage: PR_NUMBER=<n> ci-touched-flake-gate.ts <download-dir>");
  const quarantine = activeQuarantine(readQuarantineFile(), utcDay(new Date()));
  if (!(await runGate({ root, repository, runId, pullRequest, quarantine }))) process.exitCode = 1;
}
