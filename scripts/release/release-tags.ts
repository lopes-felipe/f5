/** What counts as a published release: shared by the publisher and its freshness check. */
export const PUBLIC_TAG = /^v\d+\.\d+\.\d+(?:-beta\.\d+)?$/;
export const BETA_TAG = /^v\d+\.\d+\.\d+-beta\.\d+$/;
export const STABLE_TAG = /^v\d+\.\d+\.\d+$/;

export interface ReleaseTag {
  readonly tag_name: string;
  readonly draft: boolean;
}

/** Source commits of every published beta or stable release; drafts never count. */
export function publicReleaseCommits(
  releases: readonly ReleaseTag[],
  tagCommit: (tag: string) => string,
): string[] {
  return releases
    .filter((release) => !release.draft && PUBLIC_TAG.test(release.tag_name))
    .map((release) => tagCommit(release.tag_name));
}

/** Published stable versions (without the `v`) mapped to their source commits. */
export function publishedStableCommits(
  releases: readonly ReleaseTag[],
  tagCommit: (tag: string) => string,
): Map<string, string> {
  return new Map(
    releases
      .filter((release) => !release.draft && STABLE_TAG.test(release.tag_name))
      .map((release) => [release.tag_name.slice(1), tagCommit(release.tag_name)]),
  );
}
