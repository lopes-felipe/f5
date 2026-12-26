/**
 * Antigravity account and sign-in support shared by the runtime, text generation, account jobs
 * and the limits reader. Module name matches upstream T3 Code so future ports stay cheap.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import {
  ANTIGRAVITY_AUTH_METHODS,
  ANTIGRAVITY_EXPOSED_AUTH_METHODS,
  type AntigravityAuthMethod,
  type AntigravitySettings,
} from "@t3tools/contracts";

export interface AntigravityAuthConfig {
  readonly authMethod: AntigravityAuthMethod;
  /** Only read for `gemini-api-key`; never comes from instance variables or the host. */
  readonly apiKey: string;
}

export const ANTIGRAVITY_PERSONAL_AUTH: AntigravityAuthConfig = {
  authMethod: "oauth-personal",
  apiKey: "",
};

export function antigravityAuthConfig(
  settings: Pick<AntigravitySettings, "authMethod" | "apiKey">,
): AntigravityAuthConfig {
  return { authMethod: settings.authMethod, apiKey: settings.apiKey.trim() };
}

export function isAntigravityAuthMethodExposed(method: AntigravityAuthMethod): boolean {
  return (ANTIGRAVITY_EXPOSED_AUTH_METHODS as ReadonlyArray<string>).includes(method);
}

export function antigravityAuthLabel(method: AntigravityAuthMethod): string {
  return ANTIGRAVITY_AUTH_METHODS.find((entry) => entry.value === method)?.label ?? method;
}

export function antigravityAuthUsesBrowser(method: AntigravityAuthMethod): boolean {
  return method === "oauth-personal" || method === "oauth-business";
}

/**
 * Host variables that would let the harness pick a credential, project or home other than the
 * instance's own. Compared case-insensitively because Windows environment keys are.
 */
const STRIPPED_VARIABLES = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "GEMINI_HOME",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "ANTIGRAVITY_HARNESS_PATH",
  "BROWSER",
  "ELECTRON_RUN_AS_NODE",
]);
const isStripped = (key: string) => {
  const upper = key.toUpperCase();
  return STRIPPED_VARIABLES.has(upper) || upper.startsWith("AGY_ACP_");
};

/**
 * The environment for every `agy` process of an instance. Credentials and project selectors are
 * stripped from the inherited environment first; only what the selected method consumes is then
 * re-added.
 */
export function antigravityLaunchEnvironment(input: {
  readonly base: NodeJS.ProcessEnv;
  readonly home: string;
  readonly harness: string | undefined;
  readonly browserCommand: string;
  readonly auth: AntigravityAuthConfig;
}): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(input.base).filter(([key]) => !isStripped(key)),
  );
  const ssh = Object.entries(inherited).find(
    ([key, value]) => key.toUpperCase() === "SSH_CONNECTION" && value,
  )?.[1];
  return {
    ...inherited,
    ...(input.auth.authMethod === "gemini-api-key" && input.auth.apiKey
      ? { GEMINI_API_KEY: input.auth.apiKey }
      : {}),
    GEMINI_HOME: input.home,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    ...(input.harness ? { ANTIGRAVITY_HARNESS_PATH: input.harness } : {}),
    // Native CLI selects file storage explicitly. Older releases also use the SSH hint.
    ...(input.auth.authMethod === "oauth-personal"
      ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", SSH_CONNECTION: ssh || "127.0.0.1 0 127.0.0.1 0" }
      : {}),
    // agy only honors the literal "true"; "1" leaves self-update (and its update lookups) on.
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: input.browserCommand,
    PYTHONUNBUFFERED: "1",
  };
}

/**
 * `settings.json` names the selected method and whether AI credits may cover an exhausted quota
 * (`useG1Credits`, the key the CLI's `/config` reports). It never holds a credential. It is
 * rewritten on every spawn, so the explicit boolean keeps F5's setting authoritative.
 */
export function antigravityProfileSettings(
  auth: AntigravityAuthConfig,
  options: { readonly useAiCredits?: boolean } = {},
): string {
  return JSON.stringify({
    auth: { type: auth.authMethod },
    useG1Credits: options.useAiCredits === true,
  });
}

/** Removes the API key from native logs, diagnostics and account output. */
export function redactAntigravityKey(text: string, apiKey: string | undefined): string {
  const key = apiKey?.trim();
  return key && key.length >= 8 ? text.replaceAll(key, "[API key redacted]") : text;
}

export function antigravityKeyFingerprint(apiKey: string): string {
  return createHash("sha256").update("f5-antigravity-key\0").update(apiKey.trim()).digest("hex");
}

// ── Published sign-in identity (stale adapter fence) ────────────────────────

/** The method and key an adapter runs with, without the key itself. */
export function antigravityAuthIdentity(auth: AntigravityAuthConfig): string {
  return JSON.stringify([
    auth.authMethod,
    auth.authMethod === "gemini-api-key" && auth.apiKey
      ? antigravityKeyFingerprint(auth.apiKey)
      : "",
  ]);
}

/** Sign-in config from an untyped provider-instance config (settings transactions). */
export function antigravityAuthConfigFromRaw(config: unknown): AntigravityAuthConfig {
  const fields =
    config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};
  const authMethod =
    ANTIGRAVITY_AUTH_METHODS.find((entry) => entry.value === fields.authMethod)?.value ??
    "oauth-personal";
  return { authMethod, apiKey: typeof fields.apiKey === "string" ? fields.apiKey.trim() : "" };
}

export function antigravityProfilesDirectory(stateDir: string): string {
  return path.join(stateDir, "providers", "antigravity", "accounts");
}

export function antigravityProfileKey(instanceId: string): string {
  return createHash("sha256").update(instanceId).digest("hex");
}

export function antigravityProfileDirectory(stateDir: string, instanceId: string): string {
  return path.join(antigravityProfilesDirectory(stateDir), antigravityProfileKey(instanceId));
}

// Settings record the identity they publish while holding the account guard. An instance
// built from older settings keeps running until the registry replaces it, but refuses new work.
const publishedIdentities = new Map<string, string>();
const identityKey = (stateDir: string, instanceId: string) =>
  JSON.stringify([stateDir, instanceId]);

/** Record the identity settings are about to publish; the returned function undoes it. */
export function publishAntigravityAuthIdentity(
  stateDir: string,
  instanceId: string,
  auth: AntigravityAuthConfig,
): () => void {
  const key = identityKey(stateDir, instanceId);
  const previous = publishedIdentities.get(key);
  clearAntigravityRuntimeAuth(antigravityProfileDirectory(stateDir, instanceId));
  publishedIdentities.set(key, antigravityAuthIdentity(auth));
  return () => {
    if (previous === undefined) publishedIdentities.delete(key);
    else publishedIdentities.set(key, previous);
  };
}

/**
 * An instance removed from settings: adapters still built for it refuse new work. Creating the
 * ID again publishes its new identity over this one. The returned function undoes it.
 */
export function retireAntigravityAuthIdentity(stateDir: string, instanceId: string): () => void {
  const key = identityKey(stateDir, instanceId);
  const previous = publishedIdentities.get(key);
  clearAntigravityRuntimeAuth(antigravityProfileDirectory(stateDir, instanceId));
  publishedIdentities.set(key, RETIRED_IDENTITY);
  return () => {
    if (previous === undefined) publishedIdentities.delete(key);
    else publishedIdentities.set(key, previous);
  };
}
const RETIRED_IDENTITY = "\0retired";

/** False once settings published a different method or key than this adapter was built with. */
export function isAntigravityAuthCurrent(
  stateDir: string,
  instanceId: string,
  auth: AntigravityAuthConfig,
): boolean {
  const published = publishedIdentities.get(identityKey(stateDir, instanceId));
  return published === undefined || published === antigravityAuthIdentity(auth);
}

export const ANTIGRAVITY_STALE_AUTH_MESSAGE =
  "Antigravity sign-in settings just changed. Retry in a moment.";

// ── Auth state and account revision ─────────────────────────────────────────

/** One stored catalog model. */
export interface AntigravityStoredCatalogModel {
  readonly value: string;
  readonly name: string;
  /**
   * The model's thinking levels. `null`: read, and the model has no thinking control
   * (Orchestrator). Absent: never read.
   */
  readonly thinking?: {
    readonly levels: ReadonlyArray<{ readonly value: string; readonly name: string }>;
    readonly defaultLevel?: string;
  } | null;
}

/** Upper bound on stored catalog models, so a damaged file can't grow the state without limit. */
export const ANTIGRAVITY_STORED_CATALOG_MAX_MODELS = 200;
/** Upper bound on stored thinking levels per model. */
export const ANTIGRAVITY_STORED_CATALOG_MAX_LEVELS = 32;

/**
 * The stored form of a choice list: non-blank values, first occurrence wins, at most `limit`.
 * Writers normalize with the same rule decoding applies, so a save reads back unchanged.
 */
export function normalizeAntigravityStoredChoices<T extends { readonly value: string }>(
  choices: ReadonlyArray<T>,
  limit: number,
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const choice of choices) {
    if (result.length >= limit) break;
    if (!choice.value.trim() || seen.has(choice.value)) continue;
    seen.add(choice.value);
    result.push(choice);
  }
  return result;
}

export interface AntigravityAuthState {
  readonly version: 1;
  /** Advances whenever the account behind the instance may have changed. Never decreases. */
  readonly revision: number;
  readonly method?: AntigravityAuthMethod;
  readonly keyFingerprint?: string;
  /** The key (or sign-in) was accepted by a connect for `method`. */
  readonly verified: boolean;
  /** OAuth only: the account fingerprint seen at the last check. */
  readonly accountFingerprint?: string;
  /** A usable credential no longer identifies the last known account. */
  readonly unidentifiedCredential?: true;
  /** Profile-local continuity fence. Never a shared account identity. */
  readonly credentialContinuity?: string;
  /** Set by a successful connect; the driver runs one model discovery and clears it. */
  readonly discoveryRequested?: boolean;
  /**
   * The discovered catalog and its identity, so a restart, rebuild or re-enable restores it only
   * for the same account revision and runtime version, and remembers whether Auto was offered.
   * Kept here rather than in the provider status cache, whose configuration fingerprint changes
   * whenever settings do and says nothing about the native catalog.
   */
  readonly catalog?: {
    readonly revision: number;
    readonly version: string | null;
    readonly autoAdvertised: boolean;
    /** The sign-in method Auto was advertised under. */
    readonly method?: AntigravityAuthMethod;
    /** Native model choices in account order. Absent in files written before it was stored. */
    readonly models?: ReadonlyArray<AntigravityStoredCatalogModel>;
  };
  /**
   * A runtime version whose `/usage` command spent a model turn, or whose first report F5 could
   * not recognise. F5 never runs it again on that version until limit reads are turned off and on;
   * a different runtime version is asked again.
   */
  readonly usageCommandRefused?: {
    readonly version: string;
    readonly reason: "cli-spends-turn" | "cli-unrecognized";
  };
  /** A runtime version whose `/usage` command answered with a recognised report. */
  readonly usageCommandVerifiedVersion?: string;
  /**
   * A runtime version whose `/credits` command spent a model turn or ran past its timeout. F5
   * stops reading the balance on that version until limit reads are turned off and on.
   */
  readonly creditsCommandRefused?: string;
  /** A runtime version whose `/credits` command reported a balance. */
  readonly creditsCommandVerifiedVersion?: string;
}

const EMPTY_STATE: AntigravityAuthState = { version: 1, revision: 0, verified: false };
export const ANTIGRAVITY_AUTH_STATE_FILE = "f5-auth-state.json";
const statePath = (profileDirectory: string) =>
  path.join(profileDirectory, ANTIGRAVITY_AUTH_STATE_FILE);
/**
 * Where a Google sign-in is stored, newest format first. The 1.5.x CLI writes
 * `antigravity-oauth-token` (F5 forces file storage, so it never uses the OS keyring); earlier
 * agents wrote `acp_token.json`. Explicit sign-out cleans up both.
 */
export const ANTIGRAVITY_OAUTH_TOKEN_FILES = ["antigravity-oauth-token", "acp_token.json"] as const;
export const antigravityOAuthTokenPaths = (profileDirectory: string) =>
  ANTIGRAVITY_OAUTH_TOKEN_FILES.map((file) => path.join(profileDirectory, "antigravity-acp", file));

/** F5 launches the native CLI. Its store is distinct from the retired ACP server's. */
export async function observeAntigravityCredential(profileDirectory: string) {
  const store = path.join(profileDirectory, "antigravity-acp");
  const file = path.join(store, ANTIGRAVITY_OAUTH_TOKEN_FILES[0]);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || !stat.size || stat.size > 1024 * 1024) return undefined;
    return parseAntigravityOAuthToken(await fs.readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new AntigravityCredentialReadError();
  }
  // Windows can report ENOENT for a child of a regular file.
  const stat = await fs.stat(store).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw new AntigravityCredentialReadError();
  });
  if (stat && !stat.isDirectory()) throw new AntigravityCredentialReadError();
  return undefined;
}

function decodeCatalog(value: unknown): Pick<AntigravityAuthState, "catalog"> {
  if (value === null || typeof value !== "object") return {};
  const fields = value as Record<string, unknown>;
  if (typeof fields.revision !== "number" || !Number.isSafeInteger(fields.revision)) return {};
  const method = ANTIGRAVITY_AUTH_METHODS.find((entry) => entry.value === fields.method)?.value;
  const models = decodeCatalogModels(fields.models);
  return {
    catalog: {
      revision: fields.revision,
      version: typeof fields.version === "string" ? fields.version : null,
      autoAdvertised: fields.autoAdvertised === true,
      ...(method ? { method } : {}),
      ...(models ? { models } : {}),
    },
  };
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function decodeChoice(value: unknown): { value: string; name: string } | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const fields = value as Record<string, unknown>;
  if (!isNonEmptyString(fields.value)) return undefined;
  return { value: fields.value, name: typeof fields.name === "string" ? fields.name : "" };
}

function decodeThinking(value: unknown): AntigravityStoredCatalogModel["thinking"] | undefined {
  if (value === null) return null;
  if (typeof value !== "object" || !Array.isArray((value as { levels?: unknown }).levels))
    return undefined;
  const fields = value as { levels: unknown[]; defaultLevel?: unknown };
  const levels = normalizeAntigravityStoredChoices(
    fields.levels.flatMap((level) => decodeChoice(level) ?? []),
    ANTIGRAVITY_STORED_CATALOG_MAX_LEVELS,
  );
  // Levels that all failed to decode are "not read", never "read with no levels".
  if (levels.length === 0) return undefined;
  return {
    levels,
    ...(isNonEmptyString(fields.defaultLevel) ? { defaultLevel: fields.defaultLevel } : {}),
  };
}

/** Lenient: malformed and duplicate entries are dropped; a missing or empty list stores nothing. */
function decodeCatalogModels(value: unknown): AntigravityStoredCatalogModel[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const models = normalizeAntigravityStoredChoices(
    value.flatMap((entry): AntigravityStoredCatalogModel[] => {
      const choice = decodeChoice(entry);
      if (!choice) return [];
      const thinking =
        "thinking" in (entry as object)
          ? decodeThinking((entry as { thinking: unknown }).thinking)
          : undefined;
      return [{ ...choice, ...(thinking !== undefined ? { thinking } : {}) }];
    }),
    ANTIGRAVITY_STORED_CATALOG_MAX_MODELS,
  );
  return models.length > 0 ? models : undefined;
}

function decodeUsageRefusal(value: unknown): Pick<AntigravityAuthState, "usageCommandRefused"> {
  if (value === null || typeof value !== "object") return {};
  const { version, reason } = value as Record<string, unknown>;
  if (typeof version !== "string" || version.length === 0) return {};
  if (reason !== "cli-spends-turn" && reason !== "cli-unrecognized") return {};
  return { usageCommandRefused: { version, reason } };
}

export class AntigravityAuthStateUnreadableError extends Error {
  constructor(cause: unknown) {
    super(
      "Antigravity account state could not be read. Check permissions or restore a valid f5-auth-state.json in the instance profile folder.",
      {
        cause,
      },
    );
  }
}

function decodeState(text: string): AntigravityAuthState {
  return decodeStateOrUndefined(text, { strict: false }) ?? EMPTY_STATE;
}

const isRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * `strict` (reads for a write) refuses a state whose revision is missing or not a non-negative
 * integer, so a damaged file can't restart the revision at zero.
 */
function decodeStateOrUndefined(
  text: string,
  options: { readonly strict: boolean },
): AntigravityAuthState | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const fields = value as Record<string, unknown>;
    if (options.strict && !isRevision(fields.revision)) return undefined;
    const method = ANTIGRAVITY_AUTH_METHODS.find((entry) => entry.value === fields.method)?.value;
    return {
      version: 1,
      revision: isRevision(fields.revision) ? fields.revision : 0,
      ...(method ? { method } : {}),
      ...(typeof fields.keyFingerprint === "string"
        ? { keyFingerprint: fields.keyFingerprint }
        : {}),
      verified: fields.verified === true,
      ...(fields.unidentifiedCredential === true ? { unidentifiedCredential: true as const } : {}),
      ...(typeof fields.credentialContinuity === "string"
        ? { credentialContinuity: fields.credentialContinuity }
        : {}),
      ...(typeof fields.accountFingerprint === "string"
        ? { accountFingerprint: fields.accountFingerprint }
        : {}),
      ...(fields.discoveryRequested === true ? { discoveryRequested: true } : {}),
      ...decodeCatalog(fields.catalog),
      ...decodeUsageRefusal(fields.usageCommandRefused),
      ...(typeof fields.usageCommandVerifiedVersion === "string" &&
      fields.usageCommandVerifiedVersion.length > 0
        ? { usageCommandVerifiedVersion: fields.usageCommandVerifiedVersion }
        : {}),
      ...(typeof fields.creditsCommandRefused === "string" &&
      fields.creditsCommandRefused.length > 0
        ? { creditsCommandRefused: fields.creditsCommandRefused }
        : {}),
      ...(typeof fields.creditsCommandVerifiedVersion === "string" &&
      fields.creditsCommandVerifiedVersion.length > 0
        ? { creditsCommandVerifiedVersion: fields.creditsCommandVerifiedVersion }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/** Status reads fall back to an unready state; they never write. */
export async function readAntigravityAuthState(
  profileDirectory: string,
): Promise<AntigravityAuthState> {
  try {
    return decodeState(await fs.readFile(statePath(profileDirectory), "utf8"));
  } catch {
    return EMPTY_STATE;
  }
}

/**
 * Reads for a write. Only a missing file is a new profile: an unreadable or invalid file stops
 * the write, so a revision is never reset to zero and reused.
 */
async function readAntigravityAuthStateForUpdate(
  profileDirectory: string,
): Promise<AntigravityAuthState> {
  let text: string;
  try {
    text = await fs.readFile(statePath(profileDirectory), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return EMPTY_STATE;
    throw new AntigravityAuthStateUnreadableError(error);
  }
  const state = decodeStateOrUndefined(text, { strict: true });
  if (!state) throw new AntigravityAuthStateUnreadableError(undefined);
  return state;
}

// One writer per profile in this process; account jobs and drivers share it.
const stateWrites = new Map<string, Promise<unknown>>();

export function updateAntigravityAuthState(
  profileDirectory: string,
  update: (state: AntigravityAuthState) => AntigravityAuthState | Promise<AntigravityAuthState>,
): Promise<AntigravityAuthState> {
  const previous = stateWrites.get(profileDirectory) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const current = await readAntigravityAuthStateForUpdate(profileDirectory);
      const updated = await update(current);
      // The revision is monotonic even if an updater forgets to carry it.
      const result = { ...updated, revision: Math.max(updated.revision, current.revision) };
      if (JSON.stringify(result) === JSON.stringify(current)) return current;
      await fs.mkdir(profileDirectory, { recursive: true, mode: 0o700 });
      const file = statePath(profileDirectory);
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify(result), { mode: 0o600, flag: "wx" });
        await fs.rename(temporary, file);
      } finally {
        await fs.rm(temporary, { force: true });
      }
      return result;
    });
  stateWrites.set(profileDirectory, next);
  // Handled on both branches: the caller observes `next`'s failure, and this chain never rejects.
  const cleanup = () => {
    if (stateWrites.get(profileDirectory) === next) stateWrites.delete(profileDirectory);
  };
  next.then(cleanup, cleanup);
  return next;
}

/** Advance the revision: connect, disconnect, key or method change, or a failed transition. */
export function advanceAntigravityRevision(
  profileDirectory: string,
  /** Fields to set; an `undefined` value removes that field. */
  patch: (state: AntigravityAuthState) => {
    readonly [K in Exclude<keyof AntigravityAuthState, "version">]?:
      | AntigravityAuthState[K]
      | undefined;
  } = () => ({}),
): Promise<AntigravityAuthState> {
  return updateAntigravityAuthState(profileDirectory, (state) => {
    const merged: Record<string, unknown> = { ...state, ...patch(state) };
    for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
    return { ...(merged as unknown as AntigravityAuthState), revision: state.revision + 1 };
  });
}

/** Account identities in the state file carry this prefix; older ones are adopted, not compared. */
const ACCOUNT_IDENTITY_PREFIX = "v2:";

const identityHash = (clientId: string, subject: string) =>
  ACCOUNT_IDENTITY_PREFIX + createHash("sha256").update(`${clientId}\0${subject}`).digest("hex");

/** The client recorded for the 1.5.x CLI's token file, which stores no OAuth client of its own. */
const CLI_TOKEN_CLIENT = "antigravity-cli";

function parseAntigravityOAuthToken(text: string) {
  try {
    const fields = JSON.parse(text);
    const nonblank = (value: unknown) =>
      typeof value === "string" && value.trim() ? value.trim() : undefined;
    const access = nonblank(fields?.token?.access_token);
    const refresh = nonblank(fields?.token?.refresh_token);
    if (!access && !refresh) return undefined;
    const subject = nonblank(fields.id_token_email);
    return {
      format: "antigravity-oauth-token" as const,
      identity: subject ? identityHash(CLI_TOKEN_CLIENT, subject) : undefined,
      continuity: subject
        ? undefined
        : identityHash(refresh ? CLI_TOKEN_CLIENT : "access-only", refresh ?? access!),
      material: createHash("sha256")
        .update(JSON.stringify([access, refresh, subject]))
        .digest("hex"),
    };
  } catch {
    return undefined;
  }
}

/**
 * Record the configured method and key, advancing the revision when either changed since the
 * last reconciliation or the OAuth account changed on disk. The first reconciliation after an
 * upgrade only records the method, so existing threads keep resuming at revision zero.
 */
export function reconcileAntigravityAuthState(
  profileDirectory: string,
  auth: AntigravityAuthConfig,
): Promise<AntigravityAuthState> {
  return updateAntigravityAuthState(profileDirectory, async (state) => {
    const credential =
      auth.authMethod === "oauth-personal"
        ? await observeAntigravityCredential(profileDirectory)
        : undefined;
    return reconciledAntigravityState(state, auth, credential);
  });
}

export type AntigravityCredential = Awaited<ReturnType<typeof observeAntigravityCredential>>;
export function reconciledAntigravityState(
  state: AntigravityAuthState,
  auth: AntigravityAuthConfig,
  credential: AntigravityCredential,
): AntigravityAuthState {
  const accountFingerprint = credential?.identity;
  const keyFingerprint =
    auth.authMethod === "gemini-api-key" && auth.apiKey
      ? antigravityKeyFingerprint(auth.apiKey)
      : undefined;
  const oauth = auth.authMethod === "oauth-personal";
  if (state.method === undefined)
    return {
      ...state,
      method: auth.authMethod,
      ...(keyFingerprint ? { keyFingerprint } : {}),
      ...(oauth && accountFingerprint ? { accountFingerprint } : {}),
      ...(oauth && credential && !accountFingerprint
        ? { unidentifiedCredential: true as const, credentialContinuity: credential.continuity! }
        : {}),
    };
  const methodChanged = state.method !== auth.authMethod;
  const keyChanged =
    auth.authMethod === "gemini-api-key" && state.keyFingerprint !== keyFingerprint;
  // An identity recorded before the current format is adopted once, without a new revision.
  const accountChanged =
    oauth &&
    credential !== undefined &&
    (state.unidentifiedCredential === true
      ? accountFingerprint !== undefined || state.credentialContinuity !== credential.continuity
      : state.accountFingerprint?.startsWith(ACCOUNT_IDENTITY_PREFIX) === true &&
        state.accountFingerprint !== (accountFingerprint ?? credential.continuity));
  const {
    keyFingerprint: _key,
    accountFingerprint: _account,
    unidentifiedCredential: _unidentified,
    credentialContinuity: _continuity,
    ...rest
  } = state;
  // A momentarily unreadable token keeps the last known account, so a different account
  // appearing later is still detected. Only an explicit transition clears it.
  const knownAccount = oauth
    ? (accountFingerprint ??
      (!methodChanged && state.accountFingerprint !== credential?.continuity
        ? state.accountFingerprint
        : undefined))
    : undefined;
  const next: AntigravityAuthState = {
    ...rest,
    ...(oauth &&
    !accountFingerprint &&
    (credential || (!methodChanged && state.unidentifiedCredential))
      ? { unidentifiedCredential: true }
      : {}),
    ...(oauth &&
    !accountFingerprint &&
    (credential?.continuity || (!methodChanged && state.credentialContinuity))
      ? { credentialContinuity: credential?.continuity ?? state.credentialContinuity! }
      : {}),
    method: auth.authMethod,
    ...(keyFingerprint ? { keyFingerprint } : {}),
    ...(knownAccount ? { accountFingerprint: knownAccount } : {}),
  };
  if (methodChanged || keyChanged || accountChanged)
    return { ...next, revision: state.revision + 1, verified: false };
  return next;
}

/**
 * A secret-free key for the account behind a profile: the stored sign-in's identity (a hash of
 * its OAuth client and subject) when the token names one, else the
 * profile and its account revision. Usage history and quota signals are bound to it, so a sign-in
 * to another account on the same instance never inherits the previous account's data. Only a real
 * account identity is shared across profiles; the revision fallback names its profile, since two
 * unidentified sign-ins at the same revision are not the same account.
 */
export async function antigravityAccountKey(
  profileDirectory: string,
  observation?: { credential: AntigravityCredential; revision: number },
): Promise<string> {
  const identity = (
    observation ? observation.credential : await observeAntigravityCredential(profileDirectory)
  )?.identity;
  if (identity) return identity;
  const revision =
    observation?.revision ?? (await readAntigravityAuthState(profileDirectory)).revision;
  // The profile directory is named by a hash of the instance id, so it carries no secret.
  return `profile:${path.basename(profileDirectory)}:revision:${revision}`;
}

export async function hasAntigravityOAuthToken(profileDirectory: string): Promise<boolean> {
  return (await observeAntigravityCredential(profileDirectory)) !== undefined;
}

export class AntigravityCredentialReadError extends Error {
  constructor() {
    super("Antigravity could not read the instance credential file.");
  }
}

export class AntigravityAccountChangedError extends Error {
  constructor(message = "Antigravity account changed during startup. Retry the message.") {
    super(message);
  }
}

export class AntigravityReconnectRequired extends Error {
  constructor(displayName?: string | undefined, firstSignIn = false) {
    super(
      `${firstSignIn ? "Sign in to" : "Reconnect"} ${displayName || "Antigravity"} in Settings → Providers.`,
    );
  }
}

// The profile path includes both the state root and instance. Object identity fences
// late completions after reconnect, settings replacement, or a newer attempt.
type RuntimeRefusal = { material: string; revision: number };
interface RuntimeAuthAttempt {
  revision: number;
  issued: number;
  completed: number;
  material?: string;
  refusal: RuntimeRefusal | undefined;
}
const runtimeAuth = new Map<string, RuntimeAuthAttempt>();
export function clearAntigravityRuntimeAuth(profile: string) {
  runtimeAuth.delete(profile);
}

export function beginAntigravityAuthAttempt(profile: string) {
  const attempt: RuntimeAuthAttempt = runtimeAuth.get(profile) ?? {
    revision: -1,
    issued: 0,
    completed: 0,
    refusal: undefined,
  };
  runtimeAuth.set(profile, attempt);
  return (material: string, revision: number) => {
    if (runtimeAuth.get(profile) !== attempt || revision < attempt.revision) return undefined;
    const id = ++attempt.issued;
    if (attempt.material !== material || attempt.revision !== revision) {
      attempt.completed = id - 1;
      attempt.refusal = undefined;
    }
    attempt.material = material;
    attempt.revision = revision;
    return (refused: boolean) => {
      if (runtimeAuth.get(profile) !== attempt || id <= attempt.completed) return false;
      attempt.completed = id;
      const changed = !!attempt.refusal !== refused;
      attempt.refusal = refused ? { material, revision } : undefined;
      return changed;
    };
  };
}

export interface AntigravityReadiness {
  readonly credential?: NonNullable<AntigravityCredential>;
  readonly reconnect?: true;
  readonly firstSignIn?: true;
  readonly readFailed?: true;
  readonly ready: boolean;
  /** Snapshot `auth.type` and `auth.label`. */
  readonly authType: AntigravityAuthMethod;
  readonly authLabel: string;
  /** Account-panel action label when not ready. */
  readonly action: "Sign in" | "Connect" | undefined;
  readonly message: string | undefined;
}

export async function antigravityReadiness(
  input: {
    readonly profileDirectory: string;
    readonly auth: AntigravityAuthConfig;
    readonly displayName?: string | undefined;
    readonly retryAuthentication?: boolean;
    /** The stored key reference could not be read from the secret store. */
    readonly keyUnavailable?: boolean;
  },
  currentState?: AntigravityAuthState,
): Promise<AntigravityReadiness> {
  const { auth } = input;
  const base = { authType: auth.authMethod, authLabel: antigravityAuthLabel(auth.authMethod) };
  if (!isAntigravityAuthMethodExposed(auth.authMethod))
    return {
      ...base,
      ready: false,
      action: undefined,
      message: `${base.authLabel} sign-in is not available in F5 yet. Choose Google account or Gemini API key.`,
    };
  let state: AntigravityAuthState;
  try {
    state = currentState ?? (await readAntigravityAuthStateForUpdate(input.profileDirectory));
  } catch {
    return {
      ...base,
      ready: false,
      action: undefined,
      readFailed: true,
      message: new AntigravityAuthStateUnreadableError(undefined).message,
    };
  }
  if (auth.authMethod === "oauth-personal") {
    const prior = runtimeAuth.get(input.profileDirectory);
    const generation = prior?.issued;
    let credential;
    try {
      credential = await observeAntigravityCredential(input.profileDirectory);
    } catch {
      return {
        ...base,
        ready: false,
        action: undefined,
        readFailed: true,
        message: new AntigravityCredentialReadError().message,
      };
    }
    const attempt = runtimeAuth.get(input.profileDirectory);
    if (
      attempt === prior &&
      attempt?.issued === generation &&
      attempt?.material &&
      credential &&
      state.revision >= attempt.revision &&
      attempt.material !== credential.material
    ) {
      attempt.completed = attempt.issued;
      attempt.refusal = undefined;
      delete attempt.material;
    }
    const refusal = attempt?.refusal;
    const refused =
      refusal && refusal.material === credential?.material && refusal.revision === state.revision;
    const ready = !!credential && (!refused || !!input.retryAuthentication);
    const firstSignIn =
      !credential &&
      !state.verified &&
      !state.accountFingerprint &&
      !state.unidentifiedCredential &&
      state.revision === 0;
    return {
      ...base,
      ...(credential ? { credential } : {}),
      ...(firstSignIn ? { firstSignIn: true as const } : {}),
      ...(!ready ? { reconnect: true as const } : {}),
      ready,
      action: ready ? undefined : "Sign in",
      message: ready
        ? undefined
        : new AntigravityReconnectRequired(input.displayName, firstSignIn).message,
    };
  }
  // gemini-api-key. A leftover OAuth token never makes the key method look ready.
  if (input.keyUnavailable)
    return {
      ...base,
      ready: false,
      action: undefined,
      message: "The stored Gemini API key is unavailable. Re-enter it in Settings.",
    };
  if (!auth.apiKey)
    return {
      ...base,
      ready: false,
      action: undefined,
      message: "Enter a Gemini API key in the Antigravity provider settings.",
    };
  const ready =
    state.verified &&
    state.method === "gemini-api-key" &&
    state.keyFingerprint === antigravityKeyFingerprint(auth.apiKey);
  return {
    ...base,
    ready,
    action: ready ? undefined : "Connect",
    message: ready ? undefined : "Connect to verify this key.",
  };
}
