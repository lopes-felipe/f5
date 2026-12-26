// Decides what one TestFlight reconcile run does: nothing, finish distributing an uploaded
// build, or build the newest published beta. All I/O is injected so tests can use real git
// history with fake GitHub releases and receipts.

export const BETA_TAG = /^v\d+\.\d+\.\d+-beta\.(\d+)$/;

/** Paths whose changes can alter the iPhone binary or how it is built and uploaded. */
const MOBILE_BINARY_DIRECTORIES = [
  "apps/mobile/",
  "packages/contracts/",
  "packages/shared/",
  "patches/",
  ".github/actions/setup/",
] as const;
const MOBILE_BINARY_FILES = [
  "assets/icon.png",
  "bun.lock",
  "package.json",
  ".github/workflows/release-mobile-ios.yml",
  "scripts/plan-testflight-release.ts",
  "scripts/testflight-distribute.ts",
  "scripts/lib/testflight-plan.ts",
  "scripts/lib/app-store-connect.ts",
] as const;

export function affectsMobileBinary(path: string): boolean {
  return (
    MOBILE_BINARY_FILES.includes(path as (typeof MOBILE_BINARY_FILES)[number]) ||
    MOBILE_BINARY_DIRECTORIES.some((directory) => path.startsWith(directory))
  );
}

export interface PublishedRelease {
  tag: string;
  draft: boolean;
  prerelease: boolean;
}

/**
 * Per-tag receipts. `uploaded` and `distributed` record progress; `failed` records a run whose
 * upload or distribution failed, so unattended runs back off instead of retrying every tick.
 */
export type ReceiptKind = "uploaded" | "distributed" | "failed";

/** Artifact name of a receipt; the workflow uploads artifacts with the same names. */
export function receiptName(kind: ReceiptKind, tag: string): string {
  return `testflight-${kind}-${tag}`;
}

/** Per-run artifact naming the tag an attempt planned, so a full rerun keeps that tag. */
export function plannedName(tag: string): string {
  return `testflight-planned-${tag}`;
}

export interface Receipt {
  runId: number;
  /** The writing run's `run_number`; for an upload it is also the iOS build number. */
  runNumber: number;
}

export interface PlanDeps {
  releases: () => readonly PublishedRelease[];
  resolveRef: (ref: string) => string | null;
  /** True when `ancestor` is `descendant` or one of its ancestors. */
  isAncestor: (ancestor: string, descendant: string) => boolean;
  commitCount: (sha: string) => number;
  changedFiles: (from: string, to: string) => readonly string[];
  mobileVersion: (sha: string) => string;
  /** The newest trusted receipt of this kind for the tag. */
  receipt: (kind: ReceiptKind, tag: string) => Receipt | null;
}

export interface PlanInput {
  mainRef: string;
  /** Run number of the current workflow run, used as the build number of a new upload. */
  runNumber: number;
  requestedTag?: string | undefined;
  /** Tag an earlier attempt of this run planned. A full rerun must not switch betas. */
  pinnedTag?: string | undefined;
  /** Build with this run's number even when the tag was already uploaded or distributed. */
  forceBuild?: boolean;
  /** A person started this attempt (dispatch or rerun), so failure backoff does not apply. */
  manual?: boolean;
  /** How many older betas to search for a distribution receipt (one API call each). */
  baselineLookback?: number;
}

export const DEFAULT_BASELINE_LOOKBACK = 60;

export interface Candidate {
  tag: string;
  sha: string;
}

export type TestflightPlan =
  | { action: "none"; reason: string; selected?: Candidate; baseline?: Candidate }
  | {
      action: "distribute" | "build";
      reason: string;
      selected: Candidate;
      baseline?: Candidate;
      version: string;
      buildNumber: number;
    };

const betaNumber = (tag: string) => Number(BETA_TAG.exec(tag)?.[1] ?? -1);

/** Published betas on main, newest first by first-parent distance; ordering is not checked. */
export function publishedBetas(deps: PlanDeps, mainSha: string): Candidate[] {
  const candidates: (Candidate & { count: number })[] = [];
  for (const release of deps.releases()) {
    if (release.draft || !release.prerelease || !BETA_TAG.test(release.tag)) continue;
    const sha = deps.resolveRef("refs/tags/" + release.tag);
    if (!sha || !deps.isAncestor(sha, mainSha)) continue;
    candidates.push({ tag: release.tag, sha, count: deps.commitCount(sha) });
  }
  candidates.sort((a, b) => b.count - a.count || betaNumber(b.tag) - betaNumber(a.tag));
  return candidates.map(({ tag, sha }) => ({ tag, sha }));
}

/** Fails when automatic selection cannot tell which beta is newest. */
function assertOrdered(deps: PlanDeps, candidates: readonly Candidate[]): void {
  for (let index = 1; index < candidates.length; index++) {
    const newer = candidates[index - 1]!;
    const older = candidates[index]!;
    if (!deps.isAncestor(older.sha, newer.sha))
      throw new Error(
        `Published betas ${older.tag} and ${newer.tag} are not ordered on main; dispatch with an explicit tag`,
      );
  }
}

export function planTestflightRelease(deps: PlanDeps, input: PlanInput): TestflightPlan {
  const mainSha = deps.resolveRef(input.mainRef);
  if (!mainSha) throw new Error(`Cannot resolve ${input.mainRef}`);
  const all = publishedBetas(deps, mainSha);
  const requested = input.requestedTag?.trim() || undefined;
  const pinned = input.pinnedTag;
  const explicit = pinned ?? requested;

  let selected: Candidate | undefined;
  let older: Candidate[];
  if (explicit) {
    selected = all.find((c) => c.tag === explicit);
    if (!selected)
      throw new Error(
        pinned
          ? `${pinned}, planned by an earlier attempt of this run, is no longer a published F5 beta on main`
          : `${explicit} is not a published F5 beta on main`,
      );
    // An explicit tag needs no total order; only its own ancestors can be its baseline.
    const sha = selected.sha;
    older = all.filter((c) => c.tag !== explicit && deps.isAncestor(c.sha, sha));
  } else {
    assertOrdered(deps, all);
    [selected, ...older] = all;
  }
  if (!selected) return { action: "none", reason: "No published F5 beta on main yet" };
  const target = selected;

  const build = (reason: string, baseline?: Candidate): TestflightPlan => ({
    action: "build",
    reason,
    selected: target,
    ...(baseline ? { baseline } : {}),
    version: deps.mobileVersion(target.sha),
    buildNumber: input.runNumber,
  });

  if (input.forceBuild) return build(`Forced build of ${target.tag}`);

  if (deps.receipt("distributed", target.tag))
    return { action: "none", reason: `${target.tag} is already distributed`, selected: target };

  const uploaded = deps.receipt("uploaded", target.tag);
  const failed = deps.receipt("failed", target.tag);
  if (failed && !input.manual && !pinned && failed.runNumber >= (uploaded?.runNumber ?? 0))
    return {
      action: "none",
      reason: `${target.tag} failed in run ${failed.runId}; a newer beta or a manual dispatch retries it`,
      selected: target,
    };

  if (uploaded)
    return {
      action: "distribute",
      reason: `${target.tag} was uploaded as build ${uploaded.runNumber} in run ${uploaded.runId} but not distributed yet`,
      selected: target,
      version: deps.mobileVersion(target.sha),
      buildNumber: uploaded.runNumber,
    };

  if (pinned) return build(`An earlier attempt of this run planned ${pinned}`);

  // Bounded: without any receipt (first run, or receipts expired) a full scan would cost one
  // API call per published beta on every run. Building once re-establishes the baseline.
  const lookback = input.baselineLookback ?? DEFAULT_BASELINE_LOOKBACK;
  const baseline = older.slice(0, lookback).find((c) => deps.receipt("distributed", c.tag));
  if (!baseline) return build(`None of the ${lookback} previous betas has a distribution receipt`);

  const changed = deps.changedFiles(baseline.sha, target.sha).filter(affectsMobileBinary);
  if (changed.length) {
    const sample = changed.slice(0, 5).join(", ") + (changed.length > 5 ? ", …" : "");
    return build(
      `${changed.length} mobile file(s) changed since ${baseline.tag}: ${sample}`,
      baseline,
    );
  }
  if (requested)
    return build(
      `Manual dispatch for ${requested}; no mobile changes since ${baseline.tag}`,
      baseline,
    );
  return {
    action: "none",
    reason: `No mobile changes since ${baseline.tag}`,
    selected: target,
    baseline,
  };
}
