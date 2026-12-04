/**
 * What this F5 server was built from, so an agent can answer "is this instance running #846?"
 * without asking the user to check the About panel.
 */
import * as FS from "node:fs";
import * as Path from "node:path";
import { version as SERVER_VERSION } from "../package.json" with { type: "json" };

const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;

export interface BuildInfo {
  readonly version: string;
  /** Prerelease versions (`0.1.16-beta.2`) ship on the beta channel. */
  readonly prerelease: boolean;
  /** Short commit the build came from; for a source checkout, its HEAD when first asked. */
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

/** The packaged build's embedded commit (`t3codeCommitHash` in the staged app package.json). */
function embeddedCommit(startDir: string): string | null {
  for (const dir of ancestors(startDir)) {
    try {
      const parsed = JSON.parse(FS.readFileSync(Path.join(dir, "package.json"), "utf8")) as {
        t3codeCommitHash?: unknown;
      };
      const commit = normalizeCommit(parsed.t3codeCommitHash);
      if (commit) return commit;
    } catch {
      // No package.json here, or not one of ours.
    }
  }
  return null;
}

function sourceCheckout(startDir: string): string | null {
  return ancestors(startDir).find((dir) => FS.existsSync(Path.join(dir, ".git"))) ?? null;
}

export async function resolveBuildInfo(sources: BuildInfoSources): Promise<BuildInfo> {
  const version = sources.version ?? SERVER_VERSION;
  const base = { version, prerelease: version.includes("-") };
  const fromEnv = normalizeCommit(sources.env.T3CODE_COMMIT_HASH);
  const embedded = fromEnv ?? embeddedCommit(sources.startDir);
  if (embedded) return { ...base, commitSha: embedded, isDev: false };
  const root = sourceCheckout(sources.startDir);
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

/**
 * Whether the build contains a commit or a merged PR, checked in a local repository. A PR counts
 * when a commit reachable from the build names it: a squash commit `… (#N)` or a merge commit
 * `Merge pull request #N …`. Missing objects mean the repository needs a fetch, not a "no".
 */
export async function checkBuildInclusion(input: {
  readonly cwd: string;
  readonly buildSha: string;
  readonly target: { readonly commit: string } | { readonly pr: number };
  readonly runGit: GitRunner;
}): Promise<BuildInclusion> {
  const { cwd, buildSha, runGit } = input;
  const known = await runGit(cwd, ["cat-file", "-e", `${buildSha}^{commit}`]);
  if (known.code !== 0)
    return {
      includes: null,
      reason: `Build commit ${buildSha} is not in this repository; fetch the remote and retry.`,
    };
  if ("commit" in input.target) {
    const commit = input.target.commit.trim();
    if (!REF_PATTERN.test(commit) || commit.startsWith("-"))
      return { includes: null, reason: "Pass a commit SHA or ref name." };
    const ancestor = await runGit(cwd, ["merge-base", "--is-ancestor", commit, buildSha]);
    if (ancestor.code === 0) return { includes: true, via: commit };
    if (ancestor.code === 1)
      return { includes: false, reason: `${commit} is not an ancestor of build ${buildSha}.` };
    return { includes: null, reason: `${commit} is not in this repository; fetch and retry.` };
  }
  const number = input.target.pr;
  const found = await runGit(cwd, [
    "log",
    buildSha,
    "--format=%h %s",
    "-n",
    "1",
    "-E",
    `--grep=(\\(#${number}\\)$)|(^Merge pull request #${number} )`,
  ]);
  const line = found.code === 0 ? found.stdout.trim().split("\n")[0]?.trim() : undefined;
  return line
    ? { includes: true, via: line }
    : {
        includes: false,
        reason: `No commit reachable from build ${buildSha} references #${number}; it is unmerged or merged after this build.`,
      };
}

/**
 * The `build_info` thread tool. Build facts are resolved once per server; inclusion checks run in
 * the thread's repository on every call.
 */
export function makeBuildInfoTool(sources: BuildInfoSources) {
  let cached: Promise<BuildInfo> | undefined;
  return async (
    cwd: string | undefined,
    input: { readonly pr?: string | undefined; readonly commit?: string | undefined },
  ): Promise<BuildInfo & { readonly check?: BuildInclusion }> => {
    cached ??= resolveBuildInfo(sources);
    const build = await cached;
    if (input.pr === undefined && input.commit === undefined) return build;
    const pr = input.pr === undefined ? undefined : pullRequestNumber(input.pr);
    if (input.pr !== undefined && pr === null)
      return { ...build, check: { includes: null, reason: "Pass a PR number or URL." } };
    if (!build.commitSha)
      return { ...build, check: { includes: null, reason: "This build has no recorded commit." } };
    if (!cwd)
      return { ...build, check: { includes: null, reason: "This thread has no repository." } };
    const check = await checkBuildInclusion({
      cwd,
      buildSha: build.commitSha,
      target: pr ? { pr } : { commit: input.commit! },
      runGit: sources.runGit,
    });
    return { ...build, check };
  };
}
