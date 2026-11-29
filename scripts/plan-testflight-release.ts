// @effect-diagnostics nodeBuiltinImport:off
// Plans one TestFlight reconcile run. Uses only git, the gh CLI and Node built-ins so the
// Ubuntu planner job needs no dependency install.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import {
  planTestflightRelease,
  receiptName,
  type PlanDeps,
  type PublishedRelease,
  type Receipt,
  type ReceiptKind,
  type TestflightPlan,
} from "./lib/testflight-plan.ts";

const WORKFLOW_PATH = ".github/workflows/release-mobile-ios.yml";
const TRUSTED_EVENTS = new Set(["release", "schedule", "workflow_dispatch"]);
const repository = process.env.GITHUB_REPOSITORY ?? "lopes-felipe/f5";
if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid repository");

const git = (args: readonly string[]) =>
  execFileSync("git", [...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
const gitSucceeds = (args: readonly string[]) => {
  try {
    execFileSync("git", [...args], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const ghApi = (args: readonly string[]) =>
  execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

interface ArtifactRow {
  name: string;
  expired: boolean;
  workflow_run?: { id?: number } | null;
}
interface RunRow {
  id: number;
  run_number: number;
  path: string;
  event: string;
  head_repository?: { full_name?: string } | null;
}

const runs = new Map<number, RunRow | null>();
function trustedRun(id: number): RunRow | null {
  if (!runs.has(id)) {
    let run: RunRow | null = null;
    try {
      run = JSON.parse(ghApi([`repos/${repository}/actions/runs/${id}`])) as RunRow;
    } catch {
      run = null;
    }
    // Pull request runs can upload artifacts too; only this workflow's own runs count.
    const trusted =
      run &&
      run.path.split("@")[0] === WORKFLOW_PATH &&
      TRUSTED_EVENTS.has(run.event) &&
      run.head_repository?.full_name === repository;
    runs.set(id, trusted ? run : null);
  }
  return runs.get(id) ?? null;
}

function receipt(kind: ReceiptKind, tag: string): Receipt | null {
  const name = receiptName(kind, tag);
  const response = JSON.parse(
    ghApi([`repos/${repository}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`]),
  ) as { artifacts: ArtifactRow[] };
  let newest: Receipt | null = null;
  for (const artifact of response.artifacts) {
    const runId = artifact.workflow_run?.id;
    if (artifact.name !== name || artifact.expired || !runId) continue;
    const run = trustedRun(runId);
    if (run && (!newest || run.run_number > newest.buildNumber))
      newest = { runId: run.id, buildNumber: run.run_number };
  }
  return newest;
}

const deps: PlanDeps = {
  releases: () =>
    ghApi([
      "--paginate",
      `repos/${repository}/releases?per_page=100`,
      "--jq",
      ".[] | {tag: .tag_name, draft, prerelease}",
    ])
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as PublishedRelease),
  resolveRef: (ref) => {
    try {
      return git(["rev-parse", "--verify", "--quiet", ref + "^{commit}"]) || null;
    } catch {
      return null;
    }
  },
  isAncestor: (ancestor, descendant) =>
    gitSucceeds(["merge-base", "--is-ancestor", ancestor, descendant]),
  commitCount: (sha) => Number(git(["rev-list", "--count", sha])),
  changedFiles: (from, to) =>
    git(["diff", "--name-only", "--no-renames", from, to]).split("\n").filter(Boolean),
  mobileVersion: (sha) => {
    const version = (
      JSON.parse(git(["show", `${sha}:apps/mobile/package.json`])) as {
        version?: unknown;
      }
    ).version;
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version))
      throw new Error(`apps/mobile/package.json at ${sha} has no valid version`);
    return version;
  },
  receipt,
};

function summarize(plan: TestflightPlan): string {
  const rows = [
    ["Action", `**${plan.action}**`],
    ["Reason", plan.reason],
    ...(plan.selected
      ? [["Host beta", `${plan.selected.tag} (\`${plan.selected.sha.slice(0, 12)}\`)`]]
      : []),
    ...(plan.baseline
      ? [["Last distributed", `${plan.baseline.tag} (\`${plan.baseline.sha.slice(0, 12)}\`)`]]
      : []),
    ...(plan.action === "none" ? [] : [["iOS version", `${plan.version} (${plan.buildNumber})`]]),
  ];
  return [
    "## TestFlight plan",
    "",
    "| | |",
    "|---|---|",
    ...rows.map(([key, value]) => `| ${key} | ${String(value).replaceAll("|", "\\|")} |`),
    "",
  ].join("\n");
}

const runNumber = Number(process.env.RUN_NUMBER ?? process.env.GITHUB_RUN_NUMBER);
if (!Number.isSafeInteger(runNumber) || runNumber < 1) throw new Error("Missing RUN_NUMBER");
const plan = planTestflightRelease(deps, {
  mainRef: process.env.MAIN_REF || "origin/main",
  runNumber,
  requestedTag: process.env.REQUESTED_TAG,
});
console.log(`TestFlight plan: ${plan.action} — ${plan.reason}`);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summarize(plan));
if (process.env.GITHUB_OUTPUT)
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    [
      `action=${plan.action}`,
      `tag=${plan.selected?.tag ?? ""}`,
      `sha=${plan.selected?.sha ?? ""}`,
      `version=${plan.action === "none" ? "" : plan.version}`,
      `build_number=${plan.action === "none" ? "" : plan.buildNumber}`,
      "",
    ].join("\n"),
  );
