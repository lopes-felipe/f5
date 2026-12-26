// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// Minimal App Store Connect API client for TestFlight distribution. Node built-ins only, so
// the Ubuntu distribution job needs no dependency install.
import { createPrivateKey, sign } from "node:crypto";

export const ASC_BASE_URL = "https://api.appstoreconnect.apple.com";
export const WHAT_TO_TEST_LOCALE = "en-US";

export interface AscCredentials {
  keyId: string;
  issuerId: string;
  privateKey: string;
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** An ES256 JWT for the App Store Connect API; Apple accepts at most 20 minutes of lifetime. */
export function ascToken(credentials: AscCredentials, nowSeconds: number): string {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: credentials.keyId, typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      iss: credentials.issuerId,
      iat: nowSeconds,
      exp: nowSeconds + 15 * 60,
      aud: "appstoreconnect-v1",
    }),
  );
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: createPrivateKey(credentials.privateKey),
    dsaEncoding: "ieee-p1363",
  });
  return `${header}.${payload}.${base64url(signature)}`;
}

export class AscError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "AscError";
    this.status = status;
  }
}

export interface AscRuntime {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export const defaultRuntime: AscRuntime = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

export interface AscClient {
  request: <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>;
  runtime: AscRuntime;
}

const MAX_ATTEMPTS = 6;

function errorDetail(json: unknown): string {
  const errors = (json as { errors?: { title?: string; detail?: string; code?: string }[] })
    ?.errors;
  return errors?.length
    ? errors.map((e) => [e.code, e.detail ?? e.title].filter(Boolean).join(": ")).join("; ")
    : "";
}

function describeFailure(method: string, path: string, status: number, json: unknown): string {
  const detail = errorDetail(json);
  const suffix = detail ? `: ${detail}` : "";
  if (status === 401 || status === 403)
    return `App Store Connect API key lacks App Manager/Admin access (HTTP ${status} on ${method} ${path})${suffix}`;
  return `App Store Connect ${method} ${path} failed with HTTP ${status}${suffix}`;
}

export function createAscClient(
  credentials: AscCredentials,
  runtime: AscRuntime = defaultRuntime,
  baseUrl = ASC_BASE_URL,
): AscClient {
  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      let response: Response | undefined;
      let networkError: unknown;
      try {
        response = await runtime.fetch(baseUrl + path, {
          method,
          headers: {
            authorization: `Bearer ${ascToken(credentials, Math.floor(runtime.now() / 1000))}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (error) {
        networkError = error;
      }
      const retryable = !response || response.status === 429 || response.status >= 500;
      if (retryable && attempt < MAX_ATTEMPTS) {
        const retryAfter = Number(response?.headers.get("retry-after"));
        const delay =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter, 120) * 1000
            : Math.min(2 ** attempt, 30) * 1000;
        console.warn(
          `App Store Connect ${method} ${path} ${response ? `returned HTTP ${response.status}` : "failed"}; retrying in ${delay / 1000}s`,
        );
        await runtime.sleep(delay);
        continue;
      }
      if (!response)
        throw new Error(`App Store Connect ${method} ${path} failed: ${String(networkError)}`);
      const text = await response.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch (error) {
        // An HTML or plain-text error page must still surface as an AscError with its status.
        if (response.ok)
          throw new Error(`App Store Connect ${method} ${path} returned invalid JSON`, {
            cause: error,
          });
      }
      if (!response.ok)
        throw new AscError(response.status, describeFailure(method, path, response.status, json));
      return json as T;
    }
  };
  return { request, runtime };
}

interface Resource<A = Record<string, unknown>> {
  id: string;
  type: string;
  attributes?: A;
  relationships?: Record<string, { data?: { id: string; type: string } | null }>;
}
interface Document<D> {
  data: D;
}

export async function findAppId(client: AscClient, bundleId: string): Promise<string> {
  const response = await client.request<Document<Resource<{ bundleId?: string }>[]>>(
    "GET",
    `/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&fields[apps]=bundleId&limit=200`,
  );
  const app = response.data.find((candidate) => candidate.attributes?.bundleId === bundleId);
  if (!app) throw new Error(`No App Store Connect app has bundle ID ${bundleId}`);
  return app.id;
}

export interface BuildRef {
  appId: string;
  /** CFBundleShortVersionString, the marketing version. */
  version: string;
  /** CFBundleVersion, the build number. */
  buildNumber: number;
}

export interface BuildState {
  id: string;
  processingState: string;
  usesNonExemptEncryption: boolean | null;
}

export async function findBuild(client: AscClient, ref: BuildRef): Promise<BuildState | null> {
  const query = [
    `filter[app]=${encodeURIComponent(ref.appId)}`,
    `filter[version]=${ref.buildNumber}`,
    `filter[preReleaseVersion.version]=${encodeURIComponent(ref.version)}`,
    "fields[builds]=version,processingState,usesNonExemptEncryption",
    "limit=2",
  ].join("&");
  const response = await client.request<
    Document<
      Resource<{
        version?: string;
        processingState?: string;
        usesNonExemptEncryption?: boolean | null;
      }>[]
    >
  >("GET", `/v1/builds?${query}`);
  const build = response.data.find((b) => b.attributes?.version === String(ref.buildNumber));
  if (!build) return null;
  return {
    id: build.id,
    processingState: build.attributes?.processingState ?? "UNKNOWN",
    usesNonExemptEncryption: build.attributes?.usesNonExemptEncryption ?? null,
  };
}

/** Apple rejected the binary; its build number can never be uploaded again for this version. */
export const REJECTED_PROCESSING_STATES = new Set(["FAILED", "INVALID"]);
export const REJECTED_BUILD_HELP =
  "dispatch the workflow with this tag and force_build to upload a new build number";

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
}

/** Waits until Apple finishes processing the build, failing with a named reason otherwise. */
export async function waitForProcessedBuild(
  client: AscClient,
  ref: BuildRef,
  { timeoutMs = 30 * 60_000, intervalMs = 30_000 }: WaitOptions = {},
): Promise<BuildState> {
  const deadline = client.runtime.now() + timeoutMs;
  const label = `build ${ref.version} (${ref.buildNumber})`;
  for (;;) {
    const build = await findBuild(client, ref);
    if (build?.processingState === "VALID") {
      if (build.usesNonExemptEncryption !== false)
        throw new Error(
          `${label} reports usesNonExemptEncryption=${String(build.usesNonExemptEncryption)}; ITSAppUsesNonExemptEncryption must stay false`,
        );
      return build;
    }
    if (build && REJECTED_PROCESSING_STATES.has(build.processingState))
      throw new Error(
        `Apple processing of ${label} ended in ${build.processingState}; ${REJECTED_BUILD_HELP}`,
      );
    const remaining = deadline - client.runtime.now();
    if (remaining <= 0)
      throw new Error(
        build
          ? `${label} is still ${build.processingState} after ${timeoutMs / 60_000} minutes; rerun the distribute job`
          : `${label} did not appear in App Store Connect within ${timeoutMs / 60_000} minutes`,
      );
    await client.runtime.sleep(Math.min(intervalMs, remaining));
  }
}

/** Internal testers can install the build only in this state. */
export const ACTIVE_INTERNAL_STATE = "IN_BETA_TESTING";
const TERMINAL_INTERNAL_STATES = new Set([
  "PROCESSING_EXCEPTION",
  "MISSING_EXPORT_COMPLIANCE",
  "EXPIRED",
]);

/** Waits until the build is available to internal testers, failing on states that never get there. */
export async function waitForInternalTesting(
  client: AscClient,
  buildId: string,
  { timeoutMs = 10 * 60_000, intervalMs = 20_000 }: WaitOptions = {},
): Promise<string> {
  const deadline = client.runtime.now() + timeoutMs;
  for (;;) {
    const state = await internalBuildState(client, buildId);
    if (state === ACTIVE_INTERNAL_STATE) return state;
    if (state && TERMINAL_INTERNAL_STATES.has(state))
      throw new Error(`Build ${buildId} is in the group but not available to testers (${state})`);
    const remaining = deadline - client.runtime.now();
    if (remaining <= 0)
      throw new Error(
        `Build ${buildId} is in the group but still ${state ?? "without an internal state"} after ${timeoutMs / 60_000} minutes`,
      );
    await client.runtime.sleep(Math.min(intervalMs, remaining));
  }
}

export interface BetaGroup {
  id: string;
  name: string;
  hasAccessToAllBuilds: boolean;
}

export async function readInternalGroup(
  client: AscClient,
  groupId: string,
  appId: string,
): Promise<BetaGroup> {
  const wrongGroup = (why: string) =>
    new Error(`Beta group ${groupId} is not an internal F5 group (${why})`);
  let response: Document<
    Resource<{ name?: string; isInternalGroup?: boolean; hasAccessToAllBuilds?: boolean | null }>
  >;
  try {
    // Relationship data is only present when the related resource is included.
    response = await client.request(
      "GET",
      `/v1/betaGroups/${encodeURIComponent(groupId)}?include=app&fields[betaGroups]=name,isInternalGroup,hasAccessToAllBuilds,app&fields[apps]=bundleId`,
    );
  } catch (error) {
    if (error instanceof AscError && error.status === 404) throw wrongGroup("not found");
    throw error;
  }
  const group = response.data;
  if (group.attributes?.isInternalGroup !== true) throw wrongGroup("external group");
  const groupAppId = group.relationships?.app?.data?.id;
  if (groupAppId !== appId) throw wrongGroup(`belongs to app ${groupAppId ?? "unknown"}`);
  return {
    id: group.id,
    name: group.attributes?.name ?? group.id,
    hasAccessToAllBuilds: group.attributes?.hasAccessToAllBuilds === true,
  };
}

/** Reads group membership back from Apple, the proof that testers can install the build. */
export async function isBuildInGroup(
  client: AscClient,
  groupId: string,
  buildId: string,
): Promise<boolean> {
  try {
    const response = await client.request<Document<Resource[]>>(
      "GET",
      `/v1/builds?filter[betaGroups]=${encodeURIComponent(groupId)}&filter[id]=${encodeURIComponent(buildId)}&fields[builds]=version&limit=1`,
    );
    return response.data.some((build) => build.id === buildId);
  } catch (error) {
    if (!(error instanceof AscError && error.status === 400)) throw error;
  }
  // Fallback when the combined filter is rejected: page through the group's build IDs.
  let path: string | undefined =
    `/v1/betaGroups/${encodeURIComponent(groupId)}/relationships/builds?limit=200`;
  for (let page = 0; path && page < 50; page++) {
    const response: Document<Resource[]> & { links?: { next?: string } } = await client.request(
      "GET",
      path,
    );
    if (response.data.some((build) => build.id === buildId)) return true;
    path = response.links?.next?.replace(/^https:\/\/[^/]+/, "");
  }
  return false;
}

/** Adds the build to the group. A 409 usually means it is already a member; read-back decides. */
export async function assignBuild(
  client: AscClient,
  groupId: string,
  buildId: string,
): Promise<"assigned" | "conflict"> {
  try {
    await client.request(
      "POST",
      `/v1/betaGroups/${encodeURIComponent(groupId)}/relationships/builds`,
      {
        data: [{ type: "builds", id: buildId }],
      },
    );
    return "assigned";
  } catch (error) {
    if (error instanceof AscError && error.status === 409) return "conflict";
    throw error;
  }
}

export async function setWhatToTest(
  client: AscClient,
  buildId: string,
  whatsNew: string,
): Promise<void> {
  const existing = await client.request<Document<Resource<{ locale?: string }>[]>>(
    "GET",
    `/v1/builds/${encodeURIComponent(buildId)}/betaBuildLocalizations?limit=200`,
  );
  const localization = existing.data.find((l) => l.attributes?.locale === WHAT_TO_TEST_LOCALE);
  if (localization) {
    await client.request("PATCH", `/v1/betaBuildLocalizations/${localization.id}`, {
      data: { type: "betaBuildLocalizations", id: localization.id, attributes: { whatsNew } },
    });
    return;
  }
  await client.request("POST", "/v1/betaBuildLocalizations", {
    data: {
      type: "betaBuildLocalizations",
      attributes: { locale: WHAT_TO_TEST_LOCALE, whatsNew },
      relationships: { build: { data: { type: "builds", id: buildId } } },
    },
  });
}

export async function internalBuildState(
  client: AscClient,
  buildId: string,
): Promise<string | undefined> {
  const response = await client.request<Document<Resource<{ internalBuildState?: string }>>>(
    "GET",
    `/v1/builds/${encodeURIComponent(buildId)}/buildBetaDetail`,
  );
  return response.data.attributes?.internalBuildState;
}

export interface DistributeInput extends BuildRef {
  groupId: string;
  whatsNew: string;
}

export interface DistributeResult {
  build: BuildState;
  group: BetaGroup;
  assignment: "assigned" | "already-member" | "automatic";
  whatToTest: "set" | string;
  internalBuildState: string;
}

export async function distributeBuild(
  client: AscClient,
  input: DistributeInput,
  wait?: WaitOptions,
  testingWait?: WaitOptions,
): Promise<DistributeResult> {
  const group = await readInternalGroup(client, input.groupId, input.appId);
  const build = await waitForProcessedBuild(client, input, wait);

  let whatToTest: DistributeResult["whatToTest"] = "set";
  try {
    await setWhatToTest(client, build.id, input.whatsNew);
  } catch (error) {
    // Cosmetic: never block distribution on the tester note.
    whatToTest = `not set (${error instanceof Error ? error.message : String(error)})`;
    console.warn(`::warning::Could not set What to Test: ${whatToTest}`);
  }

  // A group that distributes every build automatically needs no write; others get one POST.
  let assignment: DistributeResult["assignment"];
  let member = await isBuildInGroup(client, group.id, build.id);
  if (member) {
    assignment = group.hasAccessToAllBuilds ? "automatic" : "already-member";
  } else {
    assignment =
      (await assignBuild(client, group.id, build.id)) === "assigned"
        ? "assigned"
        : "already-member";
    member = await isBuildInGroup(client, group.id, build.id);
  }
  if (!member)
    throw new Error(
      `Build ${build.id} is not in beta group ${group.name} (${group.id}) after assignment`,
    );
  // Membership alone does not prove testers can install it; the receipt waits for that.
  const state = await waitForInternalTesting(client, build.id, testingWait);
  return { build, group, assignment, whatToTest, internalBuildState: state };
}
