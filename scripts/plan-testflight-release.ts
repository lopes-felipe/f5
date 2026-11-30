// @effect-diagnostics nodeBuiltinImport:off
// Plans one TestFlight reconcile run. Uses only git, the gh CLI and Node built-ins so the
// Ubuntu planner job needs no dependency install.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import {
  plannedName,
  planTestflightRelease,
  receiptName,
  type PlanDeps,
  type PublishedRelease,
  type Receipt,
  type ReceiptKind,
  type TestflightPlan,
} from "./lib/testflight-plan.ts";

const WORKFLOW_PATH = ".github/workflows/release-mobile-ios.yml";
const TRUSTED_EVENTS = new Set(["schedule", "workflow_dispatch"]);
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
const ghOnce = (args: readonly string[]) =>
  execFileSync("gh", ["api", ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
const failureText = (error: unknown) => {
  const failure = error as { stderr?: unknown; message?: unknown };
  return `${String(failure.stderr ?? "")} ${String(failure.message ?? "")}`;
};
/** Read-only GitHub API call, retried once on transient failures; other errors propagate. */
const ghApi = (args: readonly string[]) => {
  try {
    return ghOnce(args);
  } catch (error) {
    if (!/HTTP (?:429|5\d\d)|ECONNRESET|ETIMEDOUT|EAI_AGAIN|timeout/i.test(failureText(error)))
      throw error;
    console.warn("Transient GitHub API failure; retrying once.");
    return ghOnce(args);
  }
};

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
  head_branch?: string | null;
  head_repository?: { full_name?: string } | null;
}

const runs = new Map<number, RunRow | null>();
function trustedRun(id: number): RunRow | null {
  if (!runs.has(id)) {
    // A deleted run's receipt is ignored; any other lookup failure fails planning, because
    // dropping a valid receipt could upload a beta that already reached testers.
    let run: RunRow | null;
    try {
      run = JSON.parse(ghApi([`repos/${repository}/actions/runs/${id}`])) as RunRow;
    } catch (error) {
      if (!/HTTP 404/.test(failureText(error))) throw error;
      run = null;
    }
    // Pull request and branch runs can upload artifacts too; only main runs of this workflow count.
    const trusted =
      run &&
      run.path.split("@")[0] === WORKFLOW_PATH &&
      TRUSTED_EVENTS.has(run.event) &&
      run.head_branch === "main" &&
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
    if (run && (!newest || run.run_number > newest.runNumber))
      newest = { runId: run.id, runNumber: run.run_number };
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
  // NUL-separated so Git never quotes non-ASCII paths, which would break prefix matching.
  changedFiles: (from, to) =>
    git(["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean),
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

/**
 * On a full rerun, the tag an earlier attempt planned. The rerun keeps the run number, which
 * is the build number, so switching to a newer beta would relabel the earlier binary.
 */
function pinnedTag(): string | undefined {
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT ?? 1);
  const runId = process.env.GITHUB_RUN_ID;
  if (attempt <= 1 || !runId) return undefined;
  const prefix = plannedName("");
  const tags = ghApi([
    "--paginate",
    `repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`,
    "--jq",
    ".artifacts[].name",
  ])
    .split("\n")
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length));
  const unique = [...new Set(tags)];
  if (unique.length > 1)
    throw new Error(`Earlier attempts of this run planned several tags: ${unique.join(", ")}`);
  return unique[0];
}

const runNumber = Number(process.env.RUN_NUMBER ?? process.env.GITHUB_RUN_NUMBER);
if (!Number.isSafeInteger(runNumber) || runNumber < 1) throw new Error("Missing RUN_NUMBER");
const pinned = pinnedTag();
const requestedTag = process.env.REQUESTED_TAG?.trim() || undefined;
if (pinned && requestedTag && pinned !== requestedTag)
  throw new Error(`This run planned ${pinned} but was dispatched for ${requestedTag}`);
const plan = planTestflightRelease(deps, {
  mainRef: process.env.MAIN_REF || "origin/main",
  runNumber,
  requestedTag,
  pinnedTag: pinned,
  forceBuild: process.env.FORCE_BUILD === "true",
  manual:
    process.env.GITHUB_EVENT_NAME === "workflow_dispatch" ||
    Number(process.env.GITHUB_RUN_ATTEMPT ?? 1) > 1,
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
