import { readMcpKeyValueRows } from "./mcpEditorValues";
import {
  isKnownProviderKind,
  McpServerWriteDefinition,
  type McpProjectServersConfig,
  type McpProjectConfigResult,
  type McpServerTransportType,
} from "@t3tools/contracts";
import { Schema } from "effect";
import type { McpCatalogDraft } from "@t3tools/shared/mcpCatalog";
import {
  mcpServerNameKey,
  normalizeServerName,
  readMcpServerNameProblem,
  trimToUndefined,
} from "@t3tools/shared/mcpValidation";

export type TransportType = McpServerTransportType;

export type ServerDraft = {
  readonly original?: { readonly name: string; readonly server: McpProjectServersConfig[string] };
  readonly name: string;
  readonly type: TransportType;
  readonly enabled: boolean;
  readonly command: string;
  readonly args: string;
  readonly argsFormat: "lines" | "json";
  readonly env: string;
  readonly cwd: string;
  readonly url: string;
  readonly headers: string;
  readonly bearerTokenEnvVar: string;
  readonly supportsParallelToolCalls: "default" | "enabled" | "disabled";
  readonly startupTimeoutSec: string;
  readonly toolTimeoutSec: string;
  readonly enabledTools: string;
  readonly disabledTools: string;
  readonly scopes: string;
  readonly oauthClientId: string;
  readonly oauthCallbackPort: string;
  readonly oauthCallbackUrl: string;
  readonly oauthResource: string;
  readonly allowPrivateNetwork: boolean | undefined;
  readonly description: string;
};

/**
 * Fields the form does not edit. They are kept from the saved server on every save,
 * including a transport change, so editing never drops them.
 */
const PRESERVED_FIELDS = [
  "disabledProviders",
  "connectionScope",
  "toolPolicy",
  "defaultToolPolicy",
] as const;

export function createEmptyDraft(type: TransportType = "stdio"): ServerDraft {
  return {
    name: "",
    type,
    enabled: true,
    command: "",
    args: "",
    argsFormat: "lines",
    env: "",
    cwd: "",
    url: "",
    headers: "",
    bearerTokenEnvVar: "",
    supportsParallelToolCalls: "default",
    startupTimeoutSec: "",
    toolTimeoutSec: "",
    enabledTools: "",
    disabledTools: "",
    scopes: "",
    oauthClientId: "",
    oauthCallbackPort: "",
    oauthCallbackUrl: "",
    oauthResource: "",
    allowPrivateNetwork: undefined,
    description: "",
  };
}

export function toWritableProjectServers(
  servers: McpProjectConfigResult["servers"] | McpProjectServersConfig,
): Record<string, McpProjectServersConfig[string]> {
  return { ...servers };
}

function formatStringArray(values: ReadonlyArray<string> | undefined): string {
  return values?.join("\n") ?? "";
}

function formatStringRecord(values: Record<string, string> | undefined): string {
  if (!values) {
    return "";
  }
  if (
    Object.values(values).some(
      (value) => value.includes("\n") || value !== value.trim() || value.includes("${f5-secret:"),
    )
  )
    return JSON.stringify(values);
  return Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

function parseStringArrayInput(value: string): string[] | undefined {
  const parsed = value
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return parsed.length > 0 ? parsed : undefined;
}

function parseStringRecordInput(value: string, label: string): Record<string, string> | undefined {
  if (value.trim().startsWith("[") || value.trim().startsWith("{")) {
    const rows = readMcpKeyValueRows(value);
    const result: Record<string, string> = Object.create(null);
    for (const row of rows) {
      if (typeof row.key !== "string" || !row.key.trim() || typeof row.value !== "string")
        throw new Error(`${label} requires keys and string values.`);
      if (row.secret) throw new Error(`Store the ${label.toLowerCase()} secret before saving.`);
      const key = row.key.trim();
      if (Object.hasOwn(result, key)) throw new Error(`${label} contains a duplicate key: ${key}.`);
      result[key] = row.value;
    }
    return result;
  }
  const lines = value
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (lines.length === 0) {
    return undefined;
  }

  const parsed = Object.create(null) as Record<string, string>;
  for (const line of lines) {
    const separatorIndex = line.indexOf("=");
    if (separatorIndex <= 0) {
      throw new Error(`${label} entries must use KEY=value format.`);
    }
    const key = line.slice(0, separatorIndex).trim();
    const entryValue = line.slice(separatorIndex + 1);
    if (!key) {
      throw new Error(`${label} entries must include a non-empty key.`);
    }
    if (Object.hasOwn(parsed, key)) throw new Error(`${label} contains a duplicate key: ${key}.`);
    parsed[key] = entryValue;
  }
  return Object.keys(parsed).length > 0 ? { ...parsed } : undefined;
}

function parseOptionalIntegerInput(value: string, label: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return Number.parseInt(trimmed, 10);
}

function parseOptionalHttpUrlInput(value: string, label: string): string | undefined {
  const trimmed = trimToUndefined(value);
  if (!trimmed) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid HTTP or HTTPS URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http:// or https://.`);
  }
  return trimmed;
}

export function hasAdvancedFields(server: McpProjectServersConfig[string]): boolean {
  return Boolean(
    server.bearerTokenEnvVar ||
    server.supportsParallelToolCalls !== undefined ||
    server.startupTimeoutSec !== undefined ||
    server.toolTimeoutSec !== undefined ||
    server.enabledTools?.length ||
    server.disabledTools?.length ||
    server.scopes?.length ||
    server.oauthClientId ||
    server.oauthCallbackPort !== undefined ||
    server.oauthCallbackUrl ||
    server.oauthResource,
  );
}

export function draftFromServer(
  name: string,
  server: McpProjectServersConfig[string],
): ServerDraft {
  return {
    original: { name, server },
    name,
    type: server.type,
    enabled: server.enabled !== false,
    command: server.type === "stdio" ? server.command : "",
    args: server.type === "stdio" && server.args !== undefined ? JSON.stringify(server.args) : "",
    argsFormat: server.type === "stdio" && server.args !== undefined ? "json" : "lines",
    env: server.type === "stdio" ? formatStringRecord(server.env) : "",
    cwd: server.type === "stdio" ? (server.cwd ?? "") : "",
    url: server.type !== "stdio" ? server.url : "",
    headers: server.type !== "stdio" ? formatStringRecord(server.headers) : "",
    bearerTokenEnvVar: server.bearerTokenEnvVar ?? "",
    supportsParallelToolCalls:
      server.supportsParallelToolCalls === undefined
        ? "default"
        : server.supportsParallelToolCalls
          ? "enabled"
          : "disabled",
    startupTimeoutSec:
      server.startupTimeoutSec !== undefined ? String(server.startupTimeoutSec) : "",
    toolTimeoutSec: server.toolTimeoutSec !== undefined ? String(server.toolTimeoutSec) : "",
    enabledTools: formatStringArray(server.enabledTools),
    disabledTools: formatStringArray(server.disabledTools),
    scopes: formatStringArray(server.scopes),
    oauthClientId: server.oauthClientId ?? "",
    oauthCallbackPort:
      server.oauthCallbackPort !== undefined ? String(server.oauthCallbackPort) : "",
    oauthCallbackUrl: server.oauthCallbackUrl ?? "",
    oauthResource: server.oauthResource ?? "",
    allowPrivateNetwork: server.type === "stdio" ? undefined : server.allowPrivateNetwork,
    description: server.description ?? "",
  };
}

/**
 * A new draft from a catalog entry. Secret values become secret rows, so the form
 * asks for a stored secret before it can save.
 */
export function draftFromCatalog(choice: McpCatalogDraft): ServerDraft {
  const { original: _original, ...draft } = draftFromServer(choice.name, choice.server);
  const secrets = new Set(choice.secretKeys);
  const rows = (values: Record<string, string> | undefined) =>
    values && Object.keys(values).some((key) => secrets.has(key))
      ? JSON.stringify(
          Object.entries(values).map(([key, value]) =>
            secrets.has(key) ? { key, value, secret: true } : { key, value },
          ),
        )
      : undefined;
  const server = choice.server;
  const env = server.type === "stdio" ? rows(server.env) : undefined;
  const headers = server.type !== "stdio" ? rows(server.headers) : undefined;
  return {
    ...draft,
    // Lines keep `<placeholder>` arguments readable for editing. An argument holding a line
    // break (`\r` or `\n`, as the line parser splits on `\r?\n`) keeps the JSON format.
    ...(server.type === "stdio" && server.args && server.args.every((arg) => !/[\r\n]/u.test(arg))
      ? { args: server.args.join("\n"), argsFormat: "lines" as const }
      : {}),
    ...(env !== undefined ? { env } : {}),
    ...(headers !== undefined ? { headers } : {}),
  };
}

/** `name`, or `name-2`, `name-3`… when the scope already has it (names compare case-insensitively). */
export function uniqueMcpServerName(name: string, servers: McpProjectServersConfig): string {
  const taken = new Set(Object.keys(servers).map(mcpServerNameKey));
  if (!taken.has(mcpServerNameKey(name))) return name;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${name.slice(0, 120)}-${suffix}`;
    if (!taken.has(mcpServerNameKey(candidate))) return candidate;
  }
}

/**
 * Moves a draft onto a newer saved version of its server. Fields the user has not
 * changed take the new saved values; edited fields keep the user's text. A switch
 * flipped elsewhere (enabled, a tool, a provider) is then not reverted by saving the form.
 *
 * `baseline` is what "not changed" is measured against: the draft that was submitted,
 * when a save of this form completes. Without it, the saved entry the draft was opened
 * on. Measuring against the submitted draft keeps typing made while the save ran, even
 * typing that returns a field to its old value.
 */
export function rebaseDraft(
  draft: ServerDraft,
  name: string,
  server: McpProjectServersConfig[string],
  baseline?: ServerDraft,
): ServerDraft {
  if (!draft.original) return draft;
  const before = baseline ?? draftFromServer(draft.original.name, draft.original.server);
  const after = draftFromServer(name, server);
  const next: Record<string, unknown> = { ...draft, original: after.original };
  // The argument text is read in its format, so the two move together or not at all.
  const argsUnchanged = draft.args === before.args && draft.argsFormat === before.argsFormat;
  for (const key of Object.keys(after) as Array<keyof ServerDraft>) {
    if (key === "original") continue;
    const unchanged =
      key === "args" || key === "argsFormat" ? argsUnchanged : draft[key] === before[key];
    if (unchanged) next[key] = after[key];
  }
  return next as ServerDraft;
}

/**
 * `current` is the saved entry the draft replaces, when it still exists: fields the
 * form does not edit come from it, so a change saved elsewhere since the draft was
 * opened is not reverted.
 */
export function decodeDraftServer(
  draft: ServerDraft,
  current?: McpProjectServersConfig[string],
): {
  readonly name: string;
  readonly server: McpProjectServersConfig[string];
} {
  const name = normalizeServerName(draft.name);
  if (!name) {
    throw new Error("Server name is required and must be 128 characters or fewer.");
  }
  // Stored legacy names keep working; new and renamed servers follow the charset rule.
  const nameProblem = name === draft.original?.name ? undefined : readMcpServerNameProblem(name);
  if (nameProblem) throw new Error(nameProblem);

  const startupTimeoutSec = parseOptionalIntegerInput(draft.startupTimeoutSec, "Startup timeout");
  const toolTimeoutSec = parseOptionalIntegerInput(draft.toolTimeoutSec, "Tool timeout");
  const enabledTools = parseStringArrayInput(draft.enabledTools);
  const disabledTools = parseStringArrayInput(draft.disabledTools);
  const scopes = parseStringArrayInput(draft.scopes);
  const bearerTokenEnvVar = trimToUndefined(draft.bearerTokenEnvVar);
  const oauthClientId = trimToUndefined(draft.oauthClientId);
  const oauthCallbackPort = parseOptionalIntegerInput(
    draft.oauthCallbackPort,
    "OAuth callback port",
  );
  const oauthCallbackUrl = parseOptionalHttpUrlInput(draft.oauthCallbackUrl, "OAuth callback URL");
  const oauthResource = trimToUndefined(draft.oauthResource);
  if (oauthCallbackPort !== undefined && (oauthCallbackPort < 1 || oauthCallbackPort > 65535)) {
    throw new Error("OAuth callback port must be between 1 and 65535.");
  }

  const advanced = {
    enabled: draft.enabled,
    ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
    ...(oauthClientId ? { oauthClientId } : {}),
    ...(oauthCallbackPort !== undefined ? { oauthCallbackPort } : {}),
    ...(oauthCallbackUrl ? { oauthCallbackUrl } : {}),
    ...(draft.supportsParallelToolCalls !== "default"
      ? { supportsParallelToolCalls: draft.supportsParallelToolCalls === "enabled" }
      : {}),
    ...(startupTimeoutSec !== undefined ? { startupTimeoutSec } : {}),
    ...(toolTimeoutSec !== undefined ? { toolTimeoutSec } : {}),
    ...(enabledTools ? { enabledTools } : {}),
    ...(disabledTools ? { disabledTools } : {}),
    ...(scopes ? { scopes } : {}),
    ...(oauthResource ? { oauthResource } : {}),
    ...(trimToUndefined(draft.description)
      ? { description: trimToUndefined(draft.description) }
      : {}),
  };

  const candidate =
    draft.type === "stdio"
      ? {
          type: "stdio" as const,
          command: draft.command,
          ...(draft.args !== ""
            ? {
                args:
                  draft.argsFormat === "json"
                    ? (JSON.parse(draft.args) as unknown)
                    : draft.args.split(/\r?\n/u),
              }
            : {}),
          ...(parseStringRecordInput(draft.env, "Environment")
            ? { env: parseStringRecordInput(draft.env, "Environment") }
            : {}),
          ...(trimToUndefined(draft.cwd) ? { cwd: trimToUndefined(draft.cwd) } : {}),
          ...advanced,
        }
      : {
          type: draft.type,
          url: draft.url,
          ...(draft.allowPrivateNetwork !== undefined
            ? { allowPrivateNetwork: draft.allowPrivateNetwork }
            : {}),
          ...(parseStringRecordInput(draft.headers, "Headers")
            ? { headers: parseStringRecordInput(draft.headers, "Headers") }
            : {}),
          ...advanced,
        };

  const writable = { ...candidate } as Record<string, unknown>;
  if (draft.original && draft.type === draft.original.server.type) {
    const originalDraft = draftFromServer(draft.original.name, draft.original.server);
    for (const key of Object.keys({ ...draft.original.server, ...candidate })) {
      if (
        key in draft &&
        draft[key as keyof ServerDraft] === originalDraft[key as keyof ServerDraft] &&
        (key !== "args" || draft.argsFormat === originalDraft.argsFormat)
      ) {
        const value = (draft.original.server as unknown as Record<string, unknown>)[key];
        if (value === undefined) delete writable[key];
        else writable[key] = value;
      }
    }
  }
  const base = current ?? draft.original?.server;
  for (const field of PRESERVED_FIELDS) {
    const value =
      field === "disabledProviders"
        ? // Provider names this version does not know cannot be written back.
          base?.disabledProviders?.filter(isKnownProviderKind)
        : base?.[field];
    if (value !== undefined && (!Array.isArray(value) || value.length > 0)) writable[field] = value;
  }
  return { name, server: Schema.decodeUnknownSync(McpServerWriteDefinition)(writable) };
}
