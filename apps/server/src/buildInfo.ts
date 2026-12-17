/**
 * What this F5 server was built from, so an agent can answer "is this instance running #846?"
 * without asking the user to check the About panel.
 */
import * as FS from "node:fs";
import * as Path from "node:path";
import { parseSourceControlPullRequestUrl } from "@t3tools/shared/sourceControl";
import { version as SERVER_VERSION } from "../package.json" with { type: "json" };

import { appendGitConfigPairs } from "./git/gitConfigEnvironment.ts";
import { readOnlyGitConfigPairs } from "./provider/readOnlyGitConfig.ts";
import { READ_ONLY_WORKFLOW_ENVIRONMENT } from "./provider/readOnlyWorkflowShell.ts";

const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;

export interface BuildInfo {
  readonly version: string;
  /** Prerelease versions (`0.1.16-beta.2`) ship on the beta channel. */
  readonly prerelease: boolean;
  /** Short commit the build came from; for a source checkout, its HEAD when the server started. */
  readonly commitSha: string | null;
  /** True when running from a source checkout rather than a packaged build. */
  readonly isDev: boolean;
  /** The checkout a dev server runs from; absent for packaged builds. */
  readonly sourceRoot?: string;
}

export type GitRunner = (
  cwd: string,
  args: ReadonlyArray<string>,
) => Promise<{ readonly code: number | null; readonly stdout: string }>;

export interface BuildInfoSources {
  /** Where to start looking for the packaged `package.json`; the server's own directory. */
  readonly startDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly version?: string;
  readonly runGit: GitRunner;
}

function normalizeCommit(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return COMMIT_PATTERN.test(trimmed) ? trimmed.slice(0, 12).toLowerCase() : null;
}

function ancestors(start: string, depth = 6): string[] {
  const dirs: string[] = [];
  let current = Path.resolve(start);
  for (let index = 0; index < depth; index++) {
    dirs.push(current);
    const parent = Path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

function readPackageJson(dir: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(FS.readFileSync(Path.join(dir, "package.json"), "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The packaged build's manifest: the staged app package.json that embeds `t3codeCommitHash`. Its
 * `version` is the artifact's own, which a beta build sets apart from the source version.
 */
function embeddedManifest(startDir: string): { commit: string; version: string | null } | null {
  for (const dir of ancestors(startDir)) {
    const parsed = readPackageJson(dir);
    const commit = normalizeCommit(parsed?.t3codeCommitHash);
    if (commit)
      return {
        commit,
        version: typeof parsed?.version === "string" && parsed.version ? parsed.version : null,
      };
  }
  return null;
}

/** The F5 monorepo checkout a dev server runs from; never an unrelated repository above it. */
function sourceCheckout(startDir: string): string | null {
  return (
    ancestors(startDir).find(
      (dir) =>
        FS.existsSync(Path.join(dir, ".git")) && readPackageJson(dir)?.name === "@t3tools/monorepo",
    ) ?? null
  );
}

export async function resolveBuildInfo(sources: BuildInfoSources): Promise<BuildInfo> {
  const fromEnv = normalizeCommit(sources.env.T3CODE_COMMIT_HASH);
  const manifest = fromEnv ? null : embeddedManifest(sources.startDir);
  const version = manifest?.version ?? sources.version ?? SERVER_VERSION;
  const base = { version, prerelease: version.includes("-") };
  const embedded = fromEnv ?? manifest?.commit;
  if (embedded) return { ...base, commitSha: embedded, isDev: false };
  // The standalone CLI is never a source checkout, whatever repository sits above it.
  const root = sources.env.F5_STANDALONE_DIR ? null : sourceCheckout(sources.startDir);
  if (!root) return { ...base, commitSha: null, isDev: false };
  const head = await sources
    .runGit(root, ["rev-parse", "--short=12", "HEAD"])
    .catch(() => ({ code: null, stdout: "" }));
  return {
    ...base,
    commitSha: head.code === 0 ? normalizeCommit(head.stdout) : null,
    isDev: true,
    sourceRoot: root,
  };
}

export type BuildInclusion =
  | { readonly includes: true; readonly via: string }
  | { readonly includes: false; readonly reason: string }
  | { readonly includes: null; readonly reason: string };

const REF_PATTERN = /^[\w./-]{1,200}$/;

/** The PR number in `#123`, `123` or a PR URL ending in `/123`. */
export function pullRequestNumber(value: string): number | null {
  const match =
    /^(?:#?(\d+)|.*\/(?:pull|pulls|merge_requests|pullrequest|pullrequests)\/(\d+)\/?)$/.exec(
      value.trim(),
    );
  const number = Number(match?.[1] ?? match?.[2]);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** `host/owner/repo` in lower case, from a remote URL in any of Git's forms. */
function remoteRepository(url: string): string | null {
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/i.exec(
    url.trim(),
  );
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

const failed = { code: null, stdout: "" } as const;

/**
 * Whether the build contains a commit or a merged PR, checked in a local repository. A PR counts
 * when a commit reachable from the build names it in its subject: a squash commit `… (#N)` or a
 * merge commit `Merge pull request #N …`. Anything F5 cannot confirm, such as missing objects, a
 * failed history walk or a shallow clone, is reported as unknown, never as a "no".
 */
export async function checkBuildInclusion(input: {
  readonly cwd: string;
  readonly buildSha: string;
  readonly target:
    | { readonly commit: string }
    | { readonly pr: number; readonly repository?: string | undefined };
  readonly runGit: GitRunner;
}): Promise<BuildInclusion> {
  const { cwd, buildSha } = input;
  const runGit: GitRunner = (dir, args) => input.runGit(dir, args).catch(() => failed);
  const known = await runGit(cwd, ["cat-file", "-e", `${buildSha}^{commit}`]);
  if (known.code !== 0)
    return {
      includes: null,
      reason: `Build commit ${buildSha} is not in this repository. If this thread works on F5's own repository, fetch it and ask again; otherwise this check does not apply here.`,
    };
  // Asked only before answering "no": a shallow clone hides history, so "no" becomes unknown.
  const shallow = async () =>
    (await runGit(cwd, ["rev-parse", "--is-shallow-repository"])).stdout.trim() === "true";
  const unknownInShallow = {
    includes: null,
    reason:
      "This repository is a shallow clone, so older history is missing. Deepen the fetch and ask again.",
  } as const;
  if ("commit" in input.target) {
    const commit = input.target.commit.trim();
    if (!REF_PATTERN.test(commit) || commit.startsWith("-"))
      return { includes: null, reason: "Pass a commit SHA or ref name." };
    const ancestor = await runGit(cwd, ["merge-base", "--is-ancestor", commit, buildSha]);
    if (ancestor.code === 0) return { includes: true, via: commit };
    if (ancestor.code === 1)
      return (await shallow())
        ? unknownInShallow
        : { includes: false, reason: `${commit} is not an ancestor of build ${buildSha}.` };
    return { includes: null, reason: `${commit} is not in this repository; fetch and retry.` };
  }
  const { pr: number, repository } = input.target;
  if (repository) {
    const remotes = await runGit(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"]);
    const local = remotes.stdout
      .split("\n")
      .map((line) => remoteRepository(line.slice(line.indexOf(" ") + 1)))
      .filter((value): value is string => value !== null);
    if (!local.includes(repository.toLowerCase()))
      return {
        includes: null,
        reason: `That PR is in ${repository}, but this repository's remotes point elsewhere.`,
      };
  }
  // --grep also matches message bodies, which can list other PRs: only the subject counts.
  const subject = new RegExp(`(?:\\(#${number}\\)$)|(?:^Merge pull request #${number} )`);
  const found = await runGit(cwd, [
    "log",
    buildSha,
    "--no-show-signature",
    "--format=%h%x09%s",
    "-n",
    "50",
    "-E",
    `--grep=(\\(#${number}\\)$)|(^Merge pull request #${number} )`,
  ]);
  if (found.code !== 0)
    return { includes: null, reason: "F5 could not read this repository's history." };
  const line = found.stdout
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => subject.test(entry.slice(entry.indexOf("\t") + 1)));
  if (line) return { includes: true, via: line.replace("\t", " ") };
  return (await shallow())
    ? unknownInShallow
    : {
        includes: false,
        reason: `No commit reachable from build ${buildSha} names #${number} in its subject; it is unmerged or merged after this build.`,
      };
}

/**
 * Runs Git for the build tool with the read-only hardening workflow stages get: no helper the
 * repository's own config defines (a GPG program, a diff driver, a filter) can run, signatures
 * are not verified, and nothing is fetched from a promisor remote or any other transport.
 */
export function readOnlyGitRunner(
  run: (
    cwd: string,
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
  ) => Promise<{ readonly code: number | null; readonly stdout: string }>,
  environment: NodeJS.ProcessEnv = process.env,
): GitRunner {
  return async (cwd, args) => {
    const env = appendGitConfigPairs(
      { ...environment, ...READ_ONLY_WORKFLOW_ENVIRONMENT, GIT_TERMINAL_PROMPT: "0" },
      [
        ...(await readOnlyGitConfigPairs(cwd, environment)),
        ["log.showSignature", "false"],
        // Git before 2.45 ignores GIT_NO_LAZY_FETCH; no transport means no fetch either way.
        ["protocol.allow", "never"],
      ],
    );
    return run(cwd, args, env);
  };
}

/**
 * The `build_info` thread tool. Build facts are resolved once per server; inclusion checks run in
 * the thread's repository on every call.
 */
export function makeBuildInfoTool(sources: BuildInfoSources) {
  // Resolved at server start: a dev checkout's HEAD can move later, while the process keeps
  // running the code it started with.
  const cached = resolveBuildInfo(sources);
  void cached.catch(() => undefined);
  return async (
    cwd: string | undefined,
    input: { readonly pr?: string | undefined; readonly commit?: string | undefined },
  ): Promise<BuildInfo & { readonly check?: BuildInclusion }> => {
    const build = await cached;
    if (input.pr === undefined && input.commit === undefined) return build;
    const pr = input.pr === undefined ? undefined : pullRequestNumber(input.pr);
    const prRef = input.pr === undefined ? null : parseSourceControlPullRequestUrl(input.pr);
    if (input.pr !== undefined && pr === null)
      return { ...build, check: { includes: null, reason: "Pass a PR number or URL." } };
    if (!build.commitSha)
      return { ...build, check: { includes: null, reason: "This build has no recorded commit." } };
    if (!cwd)
      return { ...build, check: { includes: null, reason: "This thread has no repository." } };
    const check = await checkBuildInclusion({
      cwd,
      buildSha: build.commitSha,
      target: pr
        ? { pr, ...(prRef ? { repository: `${prRef.host}/${prRef.repository}` } : {}) }
        : { commit: input.commit! },
      runGit: sources.runGit,
    });
    return { ...build, check };
  };
}
