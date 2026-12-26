// Decides which CI jobs a pull request can affect. Changed files map to the workspace packages
// that own or include them (scripts/lib/workspace-graph.ts) and to everything that depends on
// those packages; each job runs only when a package it reads is affected. Detection fails open:
// pushes, schedules, dispatches, unreadable file lists and root or CI changes run everything.
//
//   node scripts/ci-changes.ts --gate server     writes heavy=<bool> and every gate to
//                                                $GITHUB_OUTPUT (needs node, no install)
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import {
  readWorkspaceGraph,
  withDependents,
  workspacesForPath,
  type WorkspaceGraph,
} from "./lib/workspace-graph.ts";

export const GATES = [
  "code",
  "typecheck",
  "server",
  "server_suites",
  "web",
  "desktop",
  "windows",
  "windows_server",
  "macos",
  "ledger",
  "audits",
] as const;
export type Gate = (typeof GATES)[number];

export const PLATFORM_LABEL = "ci:platforms";

/** The files API lists at most 3,000 files, so a longer list cannot rule anything out. */
export const FILES_API_LIMIT = 3000;

/**
 * Server sources the browser suite reads (its fixture serves the real asset headers).
 * scripts/ci-change-scopes.test.ts keeps this list complete.
 */
export const SERVER_READ_BY_WEB = ["apps/server/src/assetHttp.ts"] as const;

/**
 * Declared dependencies that tests never follow. The server depends on the web package only to
 * bundle its build; scripts/ci-change-scopes.test.ts proves server sources do not import it.
 */
export const BUNDLE_ONLY_DEPENDENCIES: Readonly<Record<string, readonly string[]>> = {
  t3: ["@t3tools/web"],
};

const LEDGER_PATHS = [
  "upstream/**",
  "scripts/*upstream*",
  "packages/shared/src/{upstreamPorts,checkedInProjectFile}*",
  "packages/contracts/src/upstream*",
];

/** Packages the desktop job builds or tests. */
const DESKTOP_PACKAGES = ["@t3tools/desktop", "t3", "@t3tools/web", "@t3tools/marketing"];

/**
 * Manifests scripts/release-smoke.ts copies into its fixture beyond the server and desktop
 * packages, which already select the audits.
 */
export const RELEASE_SMOKE_MANIFESTS = ["apps/web/package.json", "apps/marketing/package.json"];

export interface PlatformPaths {
  windows: readonly string[];
  macos: readonly string[];
}

export interface ChangeFacts {
  event: string;
  /** Changed paths, or null when they could not be read. */
  files: readonly string[] | null;
  labels: readonly string[];
}

export interface ChangeVerdict {
  gates: Record<Gate, boolean>;
  /** Packages whose workspace tests must run, or null for every package. */
  testPackages: readonly string[] | null;
  /** Why everything runs, when it does. */
  everythingReason?: string;
}

/** Converts a glob (`**`, `*`, `?`, `{a,b}`) to an anchored regular expression. */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        source += "(?:.*/)?";
      } else {
        source += ".*";
      }
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (char === "{") source += "(?:";
    else if (char === "}") source += ")";
    else if (char === ",") source += "|";
    else source += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

const matchesAny = (path: string, globs: readonly string[]) =>
  globs.some((glob) => globToRegExp(glob).test(path));

export const isDocumentation = (path: string) => path.endsWith(".md") || path.startsWith("docs/");

/** The upstream port ledger: data only the ledger check reads. */
export const isLedger = (path: string) => path.startsWith("upstream/");

/** Paths that change how CI itself or every package behaves. */
export function changesEverything(graph: WorkspaceGraph, path: string): boolean {
  if (/^(\.github|scripts|patches)\//.test(path)) return true;
  if (isLedger(path)) return false;
  return workspacesForPath(graph, path).length === 0;
}

function graphForTests(graph: WorkspaceGraph): WorkspaceGraph {
  return {
    workspaces: graph.workspaces.map((workspace) => ({
      ...workspace,
      deps: workspace.deps.filter(
        (dep) => !BUNDLE_ONLY_DEPENDENCIES[workspace.name]?.includes(dep),
      ),
    })),
  };
}

const everything = (reason: string): ChangeVerdict => ({
  gates: Object.fromEntries(GATES.map((gate) => [gate, true])) as Record<Gate, boolean>,
  testPackages: null,
  everythingReason: reason,
});

export function classifyChanges(
  graph: WorkspaceGraph,
  platforms: PlatformPaths,
  facts: ChangeFacts,
): ChangeVerdict {
  if (facts.event !== "pull_request") return everything(`${facts.event} runs every job`);
  if (facts.files === null) return everything("the changed files could not be read");
  if (facts.files.length >= FILES_API_LIMIT) {
    return everything(`${facts.files.length} files reach the files API limit`);
  }
  const code = facts.files.filter((path) => !isDocumentation(path));
  const root = code.find((path) => changesEverything(graph, path));
  if (root) return everything(`${root} affects every job`);

  const testGraph = graphForTests(graph);
  const touched = new Set(code.flatMap((path) => workspacesForPath(testGraph, path)));
  if (code.some((path) => (SERVER_READ_BY_WEB as readonly string[]).includes(path))) {
    touched.add("@t3tools/web");
  }
  const affected = new Set(withDependents(testGraph, touched));
  const forced = facts.labels.includes(PLATFORM_LABEL);
  const server = affected.has("t3");
  const windows = forced || code.some((path) => matchesAny(path, platforms.windows));
  const macos = forced || code.some((path) => matchesAny(path, platforms.macos));

  // Documentation drift tests live in the scripts package, and so do tests that read other
  // workspaces' files directly, which the dependency graph cannot see (the change-scope and
  // dock tile checks, for example).
  const testPackages = new Set([...affected].filter((name) => name !== "t3"));
  if (facts.files.some(isDocumentation) || code.some((path) => /^(apps|packages)\//.test(path))) {
    testPackages.add("@t3tools/scripts");
  }

  return {
    gates: {
      code: code.length > 0,
      typecheck: touched.size > 0,
      server,
      // The test job's integration suites drive the server with a web test client.
      server_suites: server || affected.has("@t3tools/web"),
      web: affected.has("@t3tools/web"),
      desktop: DESKTOP_PACKAGES.some((name) => affected.has(name)),
      windows: code.length > 0 && windows,
      windows_server: server && windows,
      macos: code.length > 0 && macos,
      ledger: facts.files.some((path) => matchesAny(path, LEDGER_PATHS)),
      // Release smoke reads desktop packaging and workspace manifests; the other audits read
      // the server.
      audits:
        server ||
        affected.has("@t3tools/desktop") ||
        code.some((path) => RELEASE_SMOKE_MANIFESTS.includes(path)),
    },
    testPackages: [...testPackages].sort(),
  };
}

/** Turbo arguments that run the workspace test suites `classifyChanges` selected. */
export function workspaceTestFilters(testPackages: readonly string[] | null): string {
  if (testPackages === null) return "--filter=!t3";
  return testPackages.map((name) => `--filter=${name}`).join(" ");
}

export function readPlatformPaths(root: string): PlatformPaths {
  const parsed = JSON.parse(readFileSync(join(root, ".github/ci-platform-paths.json"), "utf8")) as {
    windows: string[];
    macos: string[];
  };
  return { windows: parsed.windows, macos: parsed.macos };
}

export async function readPullRequestFileNames(
  repository: string,
  number: number,
  gh: Gh = runGh,
): Promise<string[]> {
  const pages = JSON.parse(
    await gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${repository}/pulls/${number}/files?per_page=100`,
    ]),
  ) as { filename: string; previous_filename?: string }[][];
  return [
    ...new Set(
      pages
        .flat()
        .flatMap((file) => [file.filename, file.previous_filename])
        .filter((path): path is string => Boolean(path)),
    ),
  ];
}

export function outputLines(verdict: ChangeVerdict, gate: Gate): string[] {
  return [
    `heavy=${verdict.gates[gate]}`,
    ...GATES.map((name) => `${name}=${verdict.gates[name]}`),
    `workspace_tests=${verdict.testPackages === null || verdict.testPackages.length > 0}`,
    `test_filters=${workspaceTestFilters(verdict.testPackages)}`,
    `test_packages=${verdict.testPackages === null ? "*" : verdict.testPackages.join(" ")}`,
  ];
}

/** Labels from the event payload: a JSON array, or `null` outside pull requests. */
export function parseLabels(json: string | undefined): string[] {
  try {
    const parsed = JSON.parse(json || "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((label) => typeof label === "string") : [];
  } catch {
    return [];
  }
}

export interface LivePullRequest {
  labels: string[];
  /** Whether the PR still has the head and base this run's event recorded. */
  matchesEvent: boolean;
}

/**
 * The PR as it is now. Labels come from here so adding `ci:platforms` and rerunning the jobs
 * takes effect (a rerun replays the original event payload). A rerun also replays the
 * original merge commit, while the files API lists the PR's current diff, so a moved head or
 * a retargeted base means the file list does not describe what this run tests.
 */
export async function readLivePullRequest(
  repository: string,
  number: number,
  expected: { headSha: string; baseRef: string },
  gh: Gh = runGh,
): Promise<LivePullRequest> {
  const pull = JSON.parse(await gh(["api", `repos/${repository}/pulls/${number}`])) as {
    labels: { name: string }[];
    head: { sha: string };
    base: { ref: string };
  };
  return {
    labels: pull.labels.map((label) => label.name),
    matchesEvent: pull.head.sha === expected.headSha && pull.base.ref === expected.baseRef,
  };
}

async function readFacts(env: NodeJS.ProcessEnv): Promise<ChangeFacts> {
  const event = env.GITHUB_EVENT_NAME ?? "";
  let labels = parseLabels(env.PR_LABELS);
  if (event !== "pull_request") return { event, files: null, labels };
  const repository = env.GITHUB_REPOSITORY ?? "";
  const number = Number(env.PR_NUMBER);
  try {
    const live = await readLivePullRequest(repository, number, {
      headSha: env.PR_HEAD_SHA ?? "",
      baseRef: env.PR_BASE_REF ?? "",
    });
    labels = live.labels;
    if (!live.matchesEvent) {
      console.log("The pull request moved since this run's event; running every job.");
      return { event, files: null, labels };
    }
  } catch (error) {
    console.log(`::warning title=Change detection::${(error as Error).message}`);
    return { event, files: null, labels };
  }
  const changed = Number(env.PR_CHANGED_FILES);
  if (Number.isFinite(changed) && changed >= FILES_API_LIMIT) {
    return { event, files: Array.from({ length: changed }, (_, i) => `#${i}`), labels };
  }
  try {
    return { event, files: await readPullRequestFileNames(repository, number), labels };
  } catch (error) {
    console.log(`::warning title=Change detection::${(error as Error).message}`);
    return { event, files: null, labels };
  }
}

async function main(): Promise<void> {
  const gateIndex = process.argv.indexOf("--gate");
  const gate = (gateIndex >= 0 ? process.argv[gateIndex + 1] : "code") as Gate;
  if (!GATES.includes(gate))
    throw new Error(`Unknown gate "${gate}"; use one of ${GATES.join(", ")}`);
  const root = resolve(import.meta.dirname, "..");
  let verdict: ChangeVerdict;
  try {
    verdict = classifyChanges(
      readWorkspaceGraph(root),
      readPlatformPaths(root),
      await readFacts(process.env),
    );
  } catch (error) {
    console.log(`::warning title=Change detection failed open::${(error as Error).message}`);
    verdict = everything("change detection failed");
  }
  const lines = outputLines(verdict, gate);
  console.log(
    verdict.everythingReason
      ? `Running every job: ${verdict.everythingReason}.`
      : `Workspace tests: ${verdict.testPackages?.join(", ") || "none"}.`,
  );
  console.log(lines.join("\n"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
