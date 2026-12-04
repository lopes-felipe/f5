// Labels a pull request with its effective size (size:XS ... size:XXL). Runs from the default
// branch under pull_request_target and reads only API metadata, never the PR's code.
import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import { effectiveLines, SIZE_LABELS, sizeLabel, type SizedFile } from "./lib/pr-size.ts";

interface ApiFile {
  filename: string;
  additions: number;
  deletions: number;
}

/** Labels to add and remove so the PR carries exactly `wanted` among the size labels. */
export function labelChanges(
  current: readonly string[],
  wanted: string,
): { add: string[]; remove: string[] } {
  const sizeNames = new Set<string>(SIZE_LABELS.map((size) => size.name));
  return {
    add: current.includes(wanted) ? [] : [wanted],
    remove: current.filter((label) => sizeNames.has(label) && label !== wanted),
  };
}

export async function readPullRequestFiles(
  repository: string,
  number: number,
  gh: Gh = runGh,
): Promise<SizedFile[]> {
  const pages = JSON.parse(
    await gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${repository}/pulls/${number}/files?per_page=100`,
    ]),
  ) as ApiFile[][];
  return pages.flat().map((file) => ({
    path: file.filename,
    additions: file.additions,
    deletions: file.deletions,
  }));
}

export async function labelPullRequest(
  repository: string,
  number: number,
  gh: Gh = runGh,
): Promise<{ lines: number; label: string; add: string[]; remove: string[] }> {
  const lines = effectiveLines(await readPullRequestFiles(repository, number, gh));
  const label = sizeLabel(lines);
  const current = (
    JSON.parse(await gh(["api", `repos/${repository}/issues/${number}/labels`])) as {
      name: string;
    }[]
  ).map((entry) => entry.name);
  const { add, remove } = labelChanges(current, label);
  for (const name of remove) {
    await gh([
      "api",
      "-X",
      "DELETE",
      `repos/${repository}/issues/${number}/labels/${encodeURIComponent(name)}`,
    ]);
  }
  if (add.length > 0) {
    const size = SIZE_LABELS.find((entry) => entry.name === label)!;
    try {
      await gh([
        "api",
        `repos/${repository}/labels`,
        "-f",
        `name=${size.name}`,
        "-f",
        `color=${size.color}`,
        "-f",
        `description=${size.min}+ effective changed lines (tests, lockfiles and generated files excluded)`,
      ]);
    } catch (error) {
      // 422 means the label already exists.
      if (!/\b422\b|already_exists/.test(String(error))) throw error;
    }
    await gh(["api", `repos/${repository}/issues/${number}/labels`, "-f", `labels[]=${label}`]);
  }
  return { lines, label, add, remove };
}

async function main(): Promise<void> {
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  const number = Number(process.env.PR_NUMBER);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isInteger(number) || number <= 0) {
    throw new Error("GITHUB_REPOSITORY and PR_NUMBER must identify a pull request");
  }
  const result = await labelPullRequest(repository, number);
  console.log(`${result.lines} effective changed lines: ${result.label}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
