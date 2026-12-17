import {
  PullRequestKey,
  THREAD_PULL_REQUEST_SHELL_LIMIT,
  type ChangeRequest,
  type SourceControlProviderKind,
  type SourceControlPullRequestRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { changeRequestsCreatedBy } from "./createdChangeRequests";

const SOURCE_CONTROL_PROVIDER_KINDS = [
  "github",
  "gitlab",
  "azure-devops",
  "bitbucket",
  "forgejo",
  "unknown",
] as const satisfies ReadonlyArray<SourceControlProviderKind>;

/** Rendering rules for text authored on each forge. Exhaustive so new forges choose a rule. */
export const SOURCE_CONTROL_MARKDOWN = {
  github: { hardLineBreaks: true },
  gitlab: { hardLineBreaks: false },
  "azure-devops": { hardLineBreaks: true },
  bitbucket: { hardLineBreaks: false },
  forgejo: { hardLineBreaks: true },
  unknown: { hardLineBreaks: false },
} satisfies Record<SourceControlProviderKind, { hardLineBreaks: boolean }>;

export interface ParsedSourceControlRemote {
  readonly kind: SourceControlProviderKind;
  readonly host: string | null;
  readonly owner: string | null;
  readonly repository: string | null;
  readonly webUrl: string | null;
}

function stripGitSuffix(value: string): string {
  return value.replace(/\.git$/i, "").replace(/\/+$/g, "");
}

export function providerKindFromHost(host: string): SourceControlProviderKind {
  const normalized = host.toLowerCase();
  const labels = normalized.split(".").filter(Boolean);
  // `<tenant>.ghe.com` is GitHub Enterprise Cloud with data residency, one subdomain per enterprise.
  if (normalized === "github.com" || normalized.endsWith(".ghe.com")) return "github";
  if (normalized === "gitlab.com" || labels.includes("gitlab")) return "gitlab";
  if (normalized === "bitbucket.org") return "bitbucket";
  if (normalized === "codeberg.org" || labels.includes("forgejo") || labels.includes("gitea"))
    return "forgejo";
  if (
    normalized === "dev.azure.com" ||
    normalized.endsWith(".dev.azure.com") ||
    normalized === "ssh.dev.azure.com"
  ) {
    return "azure-devops";
  }
  return "unknown";
}

/** Parse only HTTPS PR URLs on the explicitly selected GitHub host. */
export function parseGitHubPullRequestUrl(
  value: string,
  host = "github.com",
): SourceControlPullRequestRef | null {
  try {
    const url = new URL(value.trim());
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([0-9]+)(?:\/.*)?$/.exec(
      url.pathname,
    );
    if (
      url.protocol !== "https:" ||
      url.hostname.toLowerCase() !== host.toLowerCase() ||
      url.port ||
      url.username ||
      url.password ||
      !match
    )
      return null;
    const number = Number(match[3]);
    return Number.isSafeInteger(number) && number > 0
      ? {
          provider: "github",
          host: url.hostname.toLowerCase(),
          repository: `${match[1]}/${match[2]}`,
          number,
        }
      : null;
  } catch {
    return null;
  }
}

export function formatSourceControlPullRequestKey(
  reference: SourceControlPullRequestRef,
): PullRequestKey {
  return PullRequestKey.makeUnsafe(
    `${reference.provider}:${reference.host}/${reference.repository}#${reference.number}`,
  );
}

/** Parse provider-qualified keys and legacy GitHub keys emitted before migration 069. */
export function parseSourceControlPullRequestKey(
  key: PullRequestKey | string,
): SourceControlPullRequestRef | null {
  const rawValue = String(key);
  const provider = SOURCE_CONTROL_PROVIDER_KINDS.find((candidate) =>
    rawValue.startsWith(`${candidate}:`),
  );
  const raw = provider ? rawValue.slice(provider.length + 1) : rawValue;
  const hashIndex = raw.lastIndexOf("#");
  if (hashIndex < 0) return null;
  const numberText = raw.slice(hashIndex + 1);
  if (!/^\d+$/.test(numberText)) return null;
  const number = Number(numberText);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const hostAndRepository = raw.slice(0, hashIndex);
  const firstSlash = hostAndRepository.indexOf("/");
  if (firstSlash <= 0 || firstSlash === hostAndRepository.length - 1) return null;
  return {
    provider: provider ?? "github",
    host: hostAndRepository.slice(0, firstSlash),
    repository: hostAndRepository.slice(firstSlash + 1),
    number,
  };
}

export function sourceControlPullRequestKeysEqual(
  left: PullRequestKey | string | null | undefined,
  right: PullRequestKey | string | null | undefined,
): boolean {
  if (left == null || right == null) return left === right;
  const leftRef = parseSourceControlPullRequestKey(left);
  const rightRef = parseSourceControlPullRequestKey(right);
  if (!leftRef || !rightRef) return String(left) === String(right);
  return (
    leftRef.provider === rightRef.provider &&
    leftRef.host.toLowerCase() === rightRef.host.toLowerCase() &&
    leftRef.repository.toLowerCase() === rightRef.repository.toLowerCase() &&
    leftRef.number === rightRef.number
  );
}

const PR_CREATE_PATTERN = /\b(?:gh\s+pr|glab\s+mr)\s+create\b/;
const GH_PR_TITLE_PATTERN = /(?:^|\s)(?:--title|-t)(?:\s+|=)(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/;

/** Fast candidate check; actual execution and output are validated by the detector. */
export function commandCreatesPullRequest(text: string | null | undefined): boolean {
  return text != null && PR_CREATE_PATTERN.test(text);
}

function parseGhPullRequestTitle(text: string): string | null {
  const match = GH_PR_TITLE_PATTERN.exec(text);
  if (!match) return null;
  const raw = match[1] !== undefined ? match[1].replace(/\\(.)/g, "$1") : (match[2] ?? "");
  // Shell expansions are not the title the PR got.
  if (/\$\(|`/.test(raw)) return null;
  const title = raw.replace(/\s+/g, " ").trim();
  return title.length > 0 && title.length <= 1000 ? title : null;
}

/**
 * The unambiguous PR URL a completed forge create command printed on its own line.
 * Providers put shell text in either command (Codex) or detail (Claude).
 */
export function detectCreatedPullRequest(input: {
  readonly command: string | null | undefined;
  readonly detail: string | null | undefined;
  readonly output: string;
  readonly allowedGitLabHosts?: ReadonlySet<string>;
}): ThreadPullRequestLink | null {
  const commandText = commandCreatesPullRequest(input.command)
    ? input.command!
    : commandCreatesPullRequest(input.detail)
      ? input.detail!
      : null;
  if (commandText === null) return null;
  const created = changeRequestsCreatedBy(
    commandText.replace(/^Bash:\s*/, ""),
    input.output,
    parseSourceControlPullRequestUrl,
    input.allowedGitLabHosts,
  );
  // F5 keeps one linked PR per thread; ambiguous multi-create output is left to explicit linking.
  if (created.length !== 1) return null;
  const { number, repository, provider, host, url } = created[0]!;
  return {
    provider,
    host,
    repository,
    number,
    title: parseGhPullRequestTitle(commandText) ?? `Pull request #${number}`,
    url,
  };
}

/** A link record for a known PR; the title falls back when it is missing or too long. */
export function toThreadPullRequestLink(
  reference: SourceControlPullRequestRef,
  input: { readonly url: string; readonly title?: string | null | undefined },
): ThreadPullRequestLink | null {
  const url = input.url.trim();
  if (!/^https?:\/\//.test(url) || url.length > 2048) return null;
  const title = input.title?.replace(/\s+/g, " ").trim() ?? "";
  return {
    provider: reference.provider,
    host: reference.host,
    repository: reference.repository,
    number: reference.number,
    title: title.length > 0 ? title.slice(0, 1000) : `Pull request #${reference.number}`,
    url,
  };
}

/** Whether `links` already holds the PR `reference` names. */
export function hasThreadPullRequestLink(
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
  reference: SourceControlPullRequestRef,
): boolean {
  const key = formatSourceControlPullRequestKey(reference);
  return (links ?? []).some((link) =>
    sourceControlPullRequestKeysEqual(formatSourceControlPullRequestKey(link), key),
  );
}

/**
 * A thread's PR links after one link or unlink: newest first, deduped by PR, capped at
 * `THREAD_PULL_REQUEST_SHELL_LIMIT`. Returns the same array when nothing changes.
 */
export function updateThreadPullRequestLinks(
  current: ReadonlyArray<ThreadPullRequestLink> | undefined,
  change: {
    readonly link?: ThreadPullRequestLink | undefined;
    readonly unlink?: SourceControlPullRequestRef | undefined;
  },
): ReadonlyArray<ThreadPullRequestLink> {
  const links = current ?? NO_THREAD_PULL_REQUEST_LINKS;
  const target = change.link ?? change.unlink;
  if (!target) return links;
  const key = formatSourceControlPullRequestKey(target);
  const rest = links.filter(
    (link) => !sourceControlPullRequestKeysEqual(formatSourceControlPullRequestKey(link), key),
  );
  if (change.link) return [change.link, ...rest].slice(0, THREAD_PULL_REQUEST_SHELL_LIMIT);
  return rest.length === links.length ? links : rest;
}

const NO_THREAD_PULL_REQUEST_LINKS: ReadonlyArray<ThreadPullRequestLink> = [];

function parsePathParts(pathname: string): Pick<ParsedSourceControlRemote, "owner" | "repository"> {
  const parts = stripGitSuffix(pathname)
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) {
    return { owner: null, repository: null };
  }
  return {
    owner: parts.slice(0, -1).join("/"),
    repository: parts.at(-1) ?? null,
  };
}

function parseAzurePathParts(
  pathname: string,
): Pick<ParsedSourceControlRemote, "owner" | "repository"> {
  const parts = stripGitSuffix(pathname)
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
  const gitIndex = parts.findIndex((part) => part.toLowerCase() === "_git");
  if (gitIndex >= 2 && parts[gitIndex + 1]) {
    return {
      owner: `${parts[0]}/${parts[1]}`,
      repository: parts[gitIndex + 1] ?? null,
    };
  }

  const sshParts = parts[0]?.toLowerCase() === "v3" ? parts.slice(1) : parts;
  if (sshParts.length >= 3) {
    const [organization, project, repository] = sshParts;
    return {
      owner: organization && project ? `${organization}/${project}` : null,
      repository: repository ?? null,
    };
  }

  return parsePathParts(pathname);
}

function webUrlFromParts(input: {
  readonly kind: SourceControlProviderKind;
  readonly host: string;
  readonly owner: string | null;
  readonly repository: string | null;
}): string | null {
  if (!input.owner || !input.repository) return null;
  if (input.kind === "azure-devops") {
    const host = input.host === "ssh.dev.azure.com" ? "dev.azure.com" : input.host;
    return `https://${host}/${input.owner}/_git/${input.repository}`;
  }
  return `https://${input.host}/${input.owner}/${input.repository}`;
}

function parseRemoteParts(input: {
  readonly host: string;
  readonly pathname: string;
}): Pick<ParsedSourceControlRemote, "kind" | "owner" | "repository" | "webUrl"> {
  const kind = providerKindFromHost(input.host);
  const { owner, repository } =
    kind === "azure-devops" ? parseAzurePathParts(input.pathname) : parsePathParts(input.pathname);
  return {
    kind,
    owner,
    repository,
    webUrl: webUrlFromParts({ kind, host: input.host, owner, repository }),
  };
}

export function isSshRemoteUrl(remoteUrl: string): boolean {
  const trimmed = remoteUrl.trim();
  return (
    /^[a-zA-Z0-9._-]+@[^:/\s]+:/.test(trimmed) ||
    trimmed.toLowerCase().startsWith("ssh://") ||
    userlessScpRemoteHost(trimmed) !== null
  );
}

export function userlessScpRemoteHost(remoteUrl: string): string | null {
  return /^([^@:/\\\s]{2,}):(?!:)\/?[^/\s]+(?:\/[^/\s]+)+\/?$/u.exec(remoteUrl.trim())?.[1] ?? null;
}

/**
 * A remote URL safe to show, log or trace. An http(s) remote loses its userinfo, query and
 * fragment, where tokens live (`https://x-access-token:…@host/repo.git`). Other URL schemes
 * lose only a password: the SSH user is not a secret, and scp-style remotes have no password.
 * For Git's explicit helper form, strip credentials from the URL after the transport prefix.
 * Unparseable input is returned unchanged.
 */
export function stripRemoteUrlCredentials(url: string): string {
  const trimmed = url.trim();
  const helper = /^[a-z][a-z0-9+.-]*::/i.exec(trimmed)?.[0] ?? "";
  const address = trimmed.slice(helper.length);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) return url;
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    return url;
  }
  const http = parsed.protocol === "http:" || parsed.protocol === "https:";
  if (!parsed.password && !(http && (parsed.username || /[?#]/.test(address)))) return url;
  parsed.password = "";
  if (http) {
    parsed.username = "";
    parsed.search = "";
    parsed.hash = "";
  }
  return helper + parsed.toString();
}

export function parseSourceControlRemoteUrl(
  url: string | null | undefined,
): ParsedSourceControlRemote {
  const raw = url?.trim();
  if (!raw) {
    return { kind: "unknown", host: null, owner: null, repository: null, webUrl: null };
  }
  // SSH config aliases are transport names, not API or browser hosts.
  const canonicalSshHost = (host: string) =>
    /^github\.com-[a-z0-9_-]+$/i.test(host) ? "github.com" : host;

  const userlessHost = userlessScpRemoteHost(raw);
  const sshMatch =
    /^[a-zA-Z0-9._-]+@([^:/\s]+):(.+)$/.exec(raw) ??
    (userlessHost ? [raw, userlessHost, raw.slice(userlessHost.length + 1)] : null);
  if (sshMatch) {
    const host = canonicalSshHost(sshMatch[1]!.trim());
    const parsed = parseRemoteParts({ host, pathname: sshMatch[2] ?? "" });
    return {
      kind: parsed.kind,
      host,
      owner: parsed.owner,
      repository: parsed.repository,
      webUrl: parsed.webUrl,
    };
  }

  const azureSshMatch = /^ssh:\/\/[^@]+@([^/]+)\/(?:v3\/)?(.+)$/.exec(raw);
  if (azureSshMatch) {
    const host = canonicalSshHost(azureSshMatch[1]!.trim().replace(/:\d+$/, ""));
    const parsed = parseRemoteParts({ host, pathname: azureSshMatch[2] ?? "" });
    return {
      kind: parsed.kind,
      host,
      owner: parsed.owner,
      repository: parsed.repository,
      webUrl: parsed.webUrl,
    };
  }

  try {
    const parsed = new URL(raw);
    const host = parsed.protocol === "ssh:" ? canonicalSshHost(parsed.hostname) : parsed.hostname;
    const remote = parseRemoteParts({ host, pathname: parsed.pathname });
    return {
      kind: remote.kind,
      host,
      owner: remote.owner,
      repository: remote.repository,
      webUrl: remote.webUrl,
    };
  } catch {
    return { kind: "unknown", host: null, owner: null, repository: null, webUrl: null };
  }
}

function isHttpWebUrl(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/** Resolve the canonical browser URL without assuming every provider uses GitHub paths. */
export function resolveChangeRequestWebUrl(
  changeRequest: Pick<ChangeRequest, "displayNumber" | "id" | "provider" | "url">,
): string | null {
  if (isHttpWebUrl(changeRequest.url)) return changeRequest.url;

  const baseUrl = changeRequest.provider.webUrl?.replace(/\/+$/g, "");
  if (!isHttpWebUrl(baseUrl)) return null;
  const identifier = encodeURIComponent(changeRequest.displayNumber || changeRequest.id);
  switch (changeRequest.provider.kind) {
    case "github":
    case "forgejo":
      return `${baseUrl}/pull/${identifier}`;
    case "gitlab":
      return `${baseUrl}/-/merge_requests/${identifier}`;
    case "bitbucket":
      return `${baseUrl}/pull-requests/${identifier}`;
    case "azure-devops":
      return `${baseUrl}/pullrequest/${identifier}`;
    case "unknown":
      return null;
  }
}

/** Hosts must be selected explicitly for self-hosted forges; credentials never infer a host. */
export function parseSourceControlPullRequestUrl(
  value: string,
  kind?: SourceControlProviderKind,
  host?: string,
): SourceControlPullRequestRef | null {
  try {
    const url = new URL(value.trim());
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      (host && url.hostname.toLowerCase() !== host.toLowerCase())
    )
      return null;
    const provider = kind ?? providerKindFromHost(url.hostname);
    const expression =
      provider === "gitlab"
        ? /^\/(.+)\/-\/merge_requests\/([0-9]+)(?:\/.*)?$/
        : provider === "bitbucket"
          ? /^\/(.+)\/pull-requests\/([0-9]+)(?:\/.*)?$/
          : provider === "azure-devops"
            ? /^\/(.+)\/pullrequest\/([0-9]+)(?:\/.*)?$/
            : provider === "forgejo"
              ? /^\/(.+)\/pulls?\/([0-9]+)(?:\/.*)?$/
              : provider === "github"
                ? /^\/(.+)\/pull\/([0-9]+)(?:\/.*)?$/
                : null;
    const match = expression?.exec(url.pathname);
    if (!match) return null;
    const number = Number(match[2]);
    if (!Number.isSafeInteger(number) || number < 1) return null;
    const repository = decodeURIComponent(match[1]!).replace("/_git/", "/");
    if (repository.split("/").some((part) => !part || part === "." || part === "..")) return null;
    return { provider, host: url.hostname.toLowerCase(), repository, number };
  } catch {
    return null;
  }
}
/** Private media endpoints that may receive a forge credential. */
export function isGitHubAttachmentUrl(url: URL, accountHost: string): boolean {
  const host = accountHost.toLowerCase();
  return (
    url.origin === "https://" + host &&
    !url.username &&
    !url.password &&
    !/%(?:2f|5c|25)/iu.test(url.pathname) &&
    (url.pathname.startsWith("/user-attachments/") ||
      (host !== "github.com" && url.pathname.startsWith("/uploads/")))
  );
}

const GITHUB_PUBLIC_MEDIA_ORIGINS = new Set([
  "https://avatars.githubusercontent.com",
  "https://github.githubassets.com",
  "https://private-user-images.githubusercontent.com",
  "https://raw.githubusercontent.com",
  "https://user-images.githubusercontent.com",
]);

export function isGitHubPublicMediaUrl(url: URL): boolean {
  return !url.username && !url.password && GITHUB_PUBLIC_MEDIA_ORIGINS.has(url.origin);
}
