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

export type ReceiptKind = "uploaded" | "distributed";

/** Artifact name of a receipt; the workflow uploads artifacts with the same names. */
export function receiptName(kind: ReceiptKind, tag: string): string {
  return `testflight-${kind}-${tag}`;
}

export interface Receipt {
  runId: number;
  /** The iOS build number, which is the uploading run's `run_number`. */
  buildNumber: number;
}

export interface PlanDeps {
  releases: () => readonly PublishedRelease[];
  resolveRef: (ref: string) => string | null;
  /** True when `ancestor` is `descendant` or one of its ancestors. */
  isAncestor: (ancestor: string, descendant: string) => boolean;
  commitCount: (sha: string) => number;
  changedFiles: (from: string, to: string) => readonly string[];
  mobileVersion: (sha: string) => string;
  receipt: (kind: ReceiptKind, tag: string) => Receipt | null;
}

export interface PlanInput {
  mainRef: string;
  /** Run number of the current workflow run, used as the build number of a new upload. */
  runNumber: number;
  requestedTag?: string | undefined;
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

/** Published betas on main, newest first. Fails when two of them are not ordered by ancestry. */
export function orderedCandidates(deps: PlanDeps, mainSha: string): Candidate[] {
  const candidates: (Candidate & { count: number })[] = [];
  for (const release of deps.releases()) {
    if (release.draft || !release.prerelease || !BETA_TAG.test(release.tag)) continue;
    const sha = deps.resolveRef("refs/tags/" + release.tag);
    if (!sha || !deps.isAncestor(sha, mainSha)) continue;
    candidates.push({ tag: release.tag, sha, count: deps.commitCount(sha) });
  }
  candidates.sort((a, b) => b.count - a.count || betaNumber(b.tag) - betaNumber(a.tag));
  for (let index = 1; index < candidates.length; index++) {
    const newer = candidates[index - 1]!;
    const older = candidates[index]!;
    if (!deps.isAncestor(older.sha, newer.sha))
      throw new Error(
        `Published betas ${older.tag} and ${newer.tag} are not ordered on main; dispatch with an explicit tag`,
      );
  }
  return candidates.map(({ tag, sha }) => ({ tag, sha }));
}

export function planTestflightRelease(deps: PlanDeps, input: PlanInput): TestflightPlan {
  const mainSha = deps.resolveRef(input.mainRef);
  if (!mainSha) throw new Error(`Cannot resolve ${input.mainRef}`);
  const candidates = orderedCandidates(deps, mainSha);
  const requested = input.requestedTag?.trim() || undefined;
  const index = requested ? candidates.findIndex((c) => c.tag === requested) : 0;
  if (requested && index < 0) throw new Error(`${requested} is not a published F5 beta on main`);
  const selected = candidates[index];
  if (!selected) return { action: "none", reason: "No published F5 beta on main yet" };

  if (deps.receipt("distributed", selected.tag))
    return { action: "none", reason: `${selected.tag} is already distributed`, selected };

  const uploaded = deps.receipt("uploaded", selected.tag);
  if (uploaded)
    return {
      action: "distribute",
      reason: `${selected.tag} was uploaded as build ${uploaded.buildNumber} in run ${uploaded.runId} but not distributed yet`,
      selected,
      version: deps.mobileVersion(selected.sha),
      buildNumber: uploaded.buildNumber,
    };

  const build = (reason: string, baseline?: Candidate): TestflightPlan => ({
    action: "build",
    reason,
    selected,
    ...(baseline ? { baseline } : {}),
    version: deps.mobileVersion(selected.sha),
    buildNumber: input.runNumber,
  });
  // Bounded: without any receipt (first run, or receipts expired) a full scan would cost one
  // API call per published beta on every run. Building once re-establishes the baseline.
  const lookback = input.baselineLookback ?? DEFAULT_BASELINE_LOOKBACK;
  const baseline = candidates
    .slice(index + 1, index + 1 + lookback)
    .find((c) => deps.receipt("distributed", c.tag));
  if (!baseline) return build(`None of the ${lookback} previous betas has a distribution receipt`);

  const changed = deps.changedFiles(baseline.sha, selected.sha).filter(affectsMobileBinary);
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
    selected,
    baseline,
  };
}
