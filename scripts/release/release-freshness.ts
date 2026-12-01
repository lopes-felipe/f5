/** Tags of published betas and stables; drafts and other tags never count. */
const PUBLIC_TAG = /^v\d+\.\d+\.\d+(?:-beta\.\d+)?$/;

export interface ReleaseTag {
  readonly tag_name: string;
  readonly draft: boolean;
}

/** Source commits of every published beta or stable release. */
export function publicReleaseCommits(
  releases: readonly ReleaseTag[],
  tagCommit: (tag: string) => string,
): string[] {
  return releases
    .filter((release) => !release.draft && PUBLIC_TAG.test(release.tag_name))
    .map((release) => tagCommit(release.tag_name));
}

export interface StalledPublication {
  /** Oldest beta-eligible main commit that no published release contains. */
  readonly oldestSha: string;
  /** When that commit landed on main, in milliseconds since the epoch. */
  readonly since: number;
}

export interface FreshnessInput {
  /** First-parent main history, oldest first. */
  readonly history: readonly string[];
  readonly publicCommits: readonly string[];
  readonly acceptanceOnly: (sha: string) => boolean;
  /** When a commit landed on main, in milliseconds since the epoch. */
  readonly commitTime: (sha: string) => number;
  readonly now: number;
  readonly thresholdMinutes: number;
}

/**
 * Publication has stalled when the oldest main commit that should reach a beta has
 * waited longer than the threshold. Waiting builds, starved runners and held betas
 * all look the same from here, which is the point: the publisher stays green in
 * each of those states, so only elapsed time reveals that nothing is shipping.
 */
export function findStalledPublication(input: FreshnessInput): StalledPublication | null {
  const published = new Set(input.publicCommits);
  let boundary = -1;
  input.history.forEach((sha, index) => {
    if (published.has(sha)) boundary = index;
  });
  const oldestSha = input.history.slice(boundary + 1).find((sha) => !input.acceptanceOnly(sha));
  if (!oldestSha) return null;
  const since = input.commitTime(oldestSha);
  if (input.now - since <= input.thresholdMinutes * 60_000) return null;
  return { oldestSha, since };
}

/** Reads a positive whole number of minutes, defaulting when unset or blank. */
export function parseStallMinutes(value: string | undefined, fallback = 180): number {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value.trim()) || Number(value) < 1)
    throw new Error("RELEASE_STALL_MINUTES must be a positive whole number of minutes: " + value);
  return Number(value);
}
