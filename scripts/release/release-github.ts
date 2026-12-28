// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  lstatSync,
  unlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parse } from "yaml";
import * as yauzl from "yauzl";
import { releaseRetry } from "./release-observability.ts";
import { parseReleaseProfile } from "../lib/release-profile.ts";
import { acceptanceOnlyFiles } from "../lib/release-source.ts";
import { artifactEntries } from "./release-publication.ts";
import { SHA_PATTERN, type StableRequest } from "./release-candidate.ts";
import { resolveStableHistory, type ReleaseIntent } from "./release-intent.ts";
import {
  assertReleaseCiJobs,
  requiredReleaseCiJobs,
  selectReleaseCiRun,
  type CiRun,
  type CiJob,
  type CiWorkflow,
} from "../lib/release-qualification.ts";

export const repository = process.env.GITHUB_REPOSITORY ?? "lopes-felipe/f5";
if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid repository");
function transientReleaseNetworkFailure(error: unknown): boolean {
  let value = error,
    detail = "";
  for (let depth = 0; value && depth < 3; depth++) {
    if (typeof value !== "object") {
      detail += " " + String(value);
      break;
    }
    const failure = value as {
      stderr?: unknown;
      message?: unknown;
      code?: unknown;
      cause?: unknown;
    };
    detail +=
      " " +
      String(failure.stderr ?? "") +
      " " +
      String(failure.message ?? "") +
      " " +
      String(failure.code ?? "");
    value = failure.cause;
  }
  return /HTTP (?:429|50[0234])|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_SOCKET|timeout|connection reset|i\/o timeout|unexpected EOF/i.test(
    detail,
  );
}
export function gh(args: readonly string[]): string {
  // Reads can retry without creating duplicate tags, drafts, dispatches or uploads.
  const readOnly =
    args[0] === "api" &&
    !args.some(
      (a) =>
        ["-X", "--method", "-f", "-F", "--field", "--raw-field", "--input"].includes(a) ||
        /^(?:--method|--field|--raw-field|--input)=/.test(a),
    );
  for (let attempt = 0; ; attempt++) {
    try {
      return execFileSync("gh", [...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
      if (attempt || !readOnly || !transientReleaseNetworkFailure(error)) throw error;
      releaseRetry("api-read");
      console.warn("Transient release API read failure; retrying once.");
    }
  }
}
export function api<T>(path: string): T {
  return JSON.parse(gh(["api", "repos/" + repository + "/" + path])) as T;
}
export function optionalApi<T>(path: string): T | undefined {
  try {
    return api<T>(path);
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    if (/\(HTTP 404\)/.test(stderr)) return undefined;
    throw error;
  }
}
export function pages<T>(path: string): T[] {
  return (
    JSON.parse(gh(["api", "--paginate", "--slurp", "repos/" + repository + "/" + path])) as T[][]
  ).flat();
}
export function git(args: readonly string[]): string {
  return execFileSync("git", [...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}
export function releaseProfileAt(sha: string): "all" | "windows" {
  return parseReleaseProfile(JSON.parse(git(["show", sha + ":release-profile.json"])).desktop);
}
export function show(sha: string, path: string): string | undefined {
  try {
    return git(["show", sha + ":" + path]);
  } catch (error) {
    if (
      /fatal: path .* (?:does not exist in|exists on disk, but not in)/.test(
        String((error as { stderr?: unknown }).stderr ?? ""),
      )
    )
      return undefined;
    throw error;
  }
}
export function stableRequests(sha: string, proposed?: ReleaseIntent): StableRequest[] {
  if (!SHA_PATTERN.test(sha)) throw new Error("Invalid stable request history SHA");
  const commits = git([
    "log",
    "--first-parent",
    "--reverse",
    "--format=%H",
    sha,
    "--",
    "release-intent.json",
  ])
    .split("\n")
    .filter(Boolean);
  const snapshots = commits.map((sourceSha) => ({
    sourceSha,
    text: show(sourceSha, "release-intent.json"),
  }));
  if (proposed) snapshots.push({ sourceSha: sha, text: JSON.stringify(proposed) });
  return resolveStableHistory(snapshots);
}
/** Acceptance reports are evidence for an existing candidate, never a new beta source. */
export function acceptanceOnlyCommit(sha: string): boolean {
  const names = git([
    "diff-tree",
    "--root",
    "--no-commit-id",
    "--name-only",
    "-r",
    "--first-parent",
    sha,
  ])
    .split("\n")
    .filter(Boolean);
  return acceptanceOnlyFiles(names);
}
/** Hash the publisher and its runtime inputs, not unrelated changes at main's tip. */
export function publisherIdentity(): string {
  return createHash("sha256")
    .update(
      git([
        "ls-tree",
        "-r",
        "--full-tree",
        "HEAD",
        "--",
        "scripts",
        "packages",
        "package.json",
        "bun.lock",
        ".node-version",
        ".bun-version",
        ".github/actions/setup",
        ".github/workflows/release-publish.yml",
        "docs/computer-certification",
      ]),
    )
    .digest("hex")
    .slice(0, 24);
}
export interface RemoteArtifact {
  id: number;
  name: string;
  digest: string;
  expired: boolean;
}
export interface WorkflowRun extends CiRun {
  workflow_id: number;
  path: string;
  repository: { full_name: string };
  head_repository: { full_name: string };
  created_at: string;
  updated_at: string;
  run_started_at: string;
}
export function runs(workflow: string, since?: string): WorkflowRun[] {
  const response = JSON.parse(
    gh([
      "api",
      "--paginate",
      "--slurp",
      "repos/" +
        repository +
        "/actions/workflows/" +
        workflow +
        "/runs?branch=main&event=push&per_page=100" +
        (since ? "&created=%3E%3D" + encodeURIComponent(since) : ""),
    ]),
  ) as { workflow_runs: WorkflowRun[] }[];
  return response.flatMap((p) => p.workflow_runs);
}
export function trustedRun(run: WorkflowRun, workflow: string): boolean {
  return (
    run.event === "push" &&
    run.head_branch === "main" &&
    run.repository.full_name === repository &&
    run.head_repository.full_name === repository &&
    run.path === ".github/workflows/" + workflow &&
    SHA_PATTERN.test(run.head_sha)
  );
}
export function requireCi(sha: string, profile: "all" | "windows"): WorkflowRun {
  const response = api<{ workflow_runs: WorkflowRun[] }>(
    "actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=" + sha + "&per_page=100",
  );
  const run = selectReleaseCiRun(
    response.workflow_runs.filter((r) => trustedRun(r, "ci.yml")),
    sha,
  );
  const jobPages = JSON.parse(
    gh([
      "api",
      "--paginate",
      "--slurp",
      "repos/" + repository + "/actions/runs/" + run.id + "/jobs?filter=all&per_page=100",
    ]),
  ) as { jobs: CiJob[] }[];
  const workflowText = show(sha, ".github/workflows/ci.yml");
  if (!workflowText) throw new Error("Missing CI workflow at candidate SHA");
  assertReleaseCiJobs(
    jobPages.flatMap((p) => p.jobs),
    requiredReleaseCiJobs(parse(workflowText) as CiWorkflow, profile),
  );
  return response.workflow_runs.find((entry) => entry.id === run.id)!;
}
export async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
/**
 * Extracts a flat artifact ZIP in-process. Runner images do not reliably ship an
 * `unzip` binary (windows-2025 20261213 dropped it), so this must not shell out.
 * Every entry name is validated before any file is written, and files are
 * created exclusively so an entry can never replace another.
 */
export async function extractFlatZip(archive: string, destination: string): Promise<void> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(archive, { lazyEntries: true, autoClose: false }, (error, file) =>
      error ? reject(error) : resolve(file!),
    ),
  );
  try {
    // Bound the listing by the central directory count before reading entries.
    if (zip.entryCount < 1 || zip.entryCount > 100)
      throw new Error("Unsafe artifact archive entries");
    const entries: yauzl.Entry[] = [];
    await new Promise<void>((resolve, reject) => {
      zip.on("entry", (entry: yauzl.Entry) => {
        entries.push(entry);
        zip.readEntry();
      });
      zip.once("end", () => resolve());
      zip.once("error", reject);
      zip.readEntry();
    });
    artifactEntries(entries.map((entry) => entry.fileName));
    mkdirSync(destination);
    for (const entry of entries) {
      const stream = await new Promise<Readable>((resolve, reject) =>
        zip.openReadStream(entry, (error, opened) => (error ? reject(error) : resolve(opened!))),
      );
      await pipeline(stream, createWriteStream(join(destination, entry.fileName), { flags: "wx" }));
    }
  } finally {
    zip.close();
  }
}
/** API-provided redirect is fetched without credentials. ZIP entries must be unique flat files. */
export async function downloadArtifact(artifact: RemoteArtifact): Promise<string> {
  if (
    artifact.expired ||
    !Number.isSafeInteger(artifact.id) ||
    artifact.id < 1 ||
    !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)
  )
    throw new Error("Artifact expired or missing digest: " + artifact.name);
  for (let attempt = 0; ; attempt++) {
    const root = mkdtempSync(join(tmpdir(), "f5-release-artifact-"));
    let received = false;
    try {
      const response = await fetch(
        "https://api.github.com/repos/" + repository + "/actions/artifacts/" + artifact.id + "/zip",
        {
          headers: {
            Authorization: "Bearer " + (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? ""),
            Accept: "application/vnd.github+json",
          },
          redirect: "manual",
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (response.status !== 302)
        throw new Error("Artifact redirect failed: HTTP " + response.status);
      const url = new URL(response.headers.get("location") ?? "");
      if (url.protocol !== "https:" || url.username || url.password)
        throw new Error("Invalid artifact redirect");
      const archive = join(root, "artifact.zip");
      const download = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!download.ok || !download.body)
        throw new Error("Artifact transfer failed: HTTP " + download.status);
      await pipeline(Readable.fromWeb(download.body), createWriteStream(archive, { flags: "wx" }));
      received = true;
      if ("sha256:" + (await hashFile(archive)) !== artifact.digest)
        throw new Error("Artifact ZIP digest mismatch");
      const destination = join(root, "files");
      await extractFlatZip(archive, destination);
      if (readdirSync(destination).some((name) => !lstatSync(join(destination, name)).isFile()))
        throw new Error("Artifact contains a non-regular file");
      unlinkSync(archive);
      return destination;
    } catch (error) {
      // Only this attempt's private temporary files are discarded, never inputs
      // or published assets. Integrity/archive errors cannot enter the retry path.
      rmSync(root, { recursive: true, force: true });
      if (attempt || received || !transientReleaseNetworkFailure(error)) throw error;
      releaseRetry("artifact-download");
      console.warn("Transient artifact transfer failure; retrying once.");
    }
  }
}
export async function readArtifactJson<T>(artifact: RemoteArtifact, name: string): Promise<T> {
  const dir = await downloadArtifact(artifact);
  if (readdirSync(dir).length !== 1) throw new Error("Unexpected metadata artifact contents");
  return JSON.parse(readFileSync(join(dir, name), "utf8")) as T;
}
