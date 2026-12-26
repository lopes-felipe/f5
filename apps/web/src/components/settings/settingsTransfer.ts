import {
  isSettingsTransferKeyAllowed,
  SETTINGS_TRANSFER_FORMAT,
  SETTINGS_TRANSFER_SERVER_KEYS,
  SETTINGS_TRANSFER_VERSION,
  ServerSettings,
  SettingsTransferPayload,
} from "@t3tools/contracts";
import { Exit, Schema } from "effect";

import { AppSettingsSchema } from "../../appSettings";
import { DEFAULT_UNIFIED_WEB_SETTINGS } from "../../hooks/settingsSelection";
import type { UnifiedWebSettings } from "../../hooks/useSettings";
import { isSettingValueModified } from "./settingBinding";
import { SETTINGS_CATEGORY_LABELS, SETTINGS_ITEM_DESCRIPTORS } from "./settingsCategories";

/** Largest file Import reads. */
export const SETTINGS_TRANSFER_MAX_BYTES = 1024 * 1024;

/** Kept outside the registry's bindings but part of how F5 looks and behaves for you. */
const EXTRA_TRANSFER_KEYS = ["themeId", "customThemes", "snoozePresets", "favorites"] as const;

type SettingKey = keyof UnifiedWebSettings;

const CLIENT_FIELDS: Readonly<Record<string, Schema.Top>> = AppSettingsSchema.fields;
const SERVER_FIELDS: Readonly<Record<string, Schema.Top>> = ServerSettings.fields;

function isClientKey(key: string): boolean {
  return Object.hasOwn(CLIENT_FIELDS, key);
}

const SERVER_TRANSFER_KEY_SET: ReadonlySet<string> = new Set(SETTINGS_TRANSFER_SERVER_KEYS);

/** Client keys by schema; server keys only from the shared allowlist the server also enforces. */
function isKnownKey(key: string): boolean {
  return (
    isClientKey(key) || (Object.hasOwn(SERVER_FIELDS, key) && SERVER_TRANSFER_KEY_SET.has(key))
  );
}

/**
 * Every setting a transfer may carry: each setting a Settings row writes, plus the theme,
 * snooze presets and favorites, minus secrets, machine paths and per-project data.
 */
export const SETTINGS_TRANSFER_KEYS: ReadonlyArray<SettingKey> = [
  ...new Set<string>([
    ...SETTINGS_ITEM_DESCRIPTORS.flatMap((descriptor) =>
      descriptor.binding ? [descriptor.binding.key as string] : [],
    ),
    ...EXTRA_TRANSFER_KEYS,
  ]),
].filter((key) => isKnownKey(key) && isSettingsTransferKeyAllowed(key)) as SettingKey[];

const TRANSFER_KEY_SET: ReadonlySet<string> = new Set(SETTINGS_TRANSFER_KEYS);

/** The settings page and row name for a key, from the descriptor that binds it. */
function describeKey(key: string): { readonly group: string; readonly label: string } {
  const descriptor = SETTINGS_ITEM_DESCRIPTORS.find(
    (candidate) => candidate.binding?.key === key && !candidate.destination,
  );
  return descriptor
    ? { group: SETTINGS_CATEGORY_LABELS[descriptor.category], label: descriptor.label }
    : { group: "Other", label: key };
}

/** Only values that differ from the defaults, split by where each setting is stored. */
export function buildSettingsExport(
  settings: Readonly<Partial<UnifiedWebSettings>>,
  meta: { readonly appVersion: string; readonly now: Date },
): SettingsTransferPayload {
  const client: Record<string, unknown> = {};
  const server: Record<string, unknown> = {};
  for (const key of SETTINGS_TRANSFER_KEYS) {
    const value = settings[key];
    if (!isSettingValueModified(value, DEFAULT_UNIFIED_WEB_SETTINGS[key])) continue;
    (isClientKey(key) ? client : server)[key] = value;
  }
  return {
    format: SETTINGS_TRANSFER_FORMAT,
    version: SETTINGS_TRANSFER_VERSION,
    exportedAt: meta.now.toISOString(),
    appVersion: meta.appVersion,
    client,
    server,
  };
}

/** `f5-settings-<profile>-<yyyy-mm-dd>.json`, with the profile name made file-safe. */
export function settingsExportFilename(profileName: string | null, now: Date): string {
  const date = now.toISOString().slice(0, 10);
  const profile = (profileName ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return profile ? `f5-settings-${profile}-${date}.json` : `f5-settings-${date}.json`;
}

export type ParsedSettingsTransfer =
  | { readonly ok: true; readonly payload: SettingsTransferPayload }
  | { readonly ok: false; readonly error: string };

export function parseSettingsTransfer(text: string): ParsedSettingsTransfer {
  if (text.length > SETTINGS_TRANSFER_MAX_BYTES) {
    return { ok: false, error: "This file is larger than 1 MB, so it is not an F5 settings file." };
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { ok: false, error: "This file is not valid JSON." };
  }
  const header = document as { format?: unknown; version?: unknown } | null;
  if (typeof header !== "object" || header === null || header.format !== SETTINGS_TRANSFER_FORMAT) {
    return { ok: false, error: "This is not an F5 settings export." };
  }
  if (typeof header.version === "number" && header.version > SETTINGS_TRANSFER_VERSION) {
    return { ok: false, error: "Exported by a newer F5; update to import." };
  }
  const decoded = Schema.decodeUnknownExit(SettingsTransferPayload)(document);
  return Exit.isSuccess(decoded)
    ? { ok: true, payload: decoded.value }
    : { ok: false, error: "This settings export is damaged." };
}

export interface SettingsImportChange {
  readonly key: SettingKey;
  readonly group: string;
  readonly label: string;
  readonly current: unknown;
  readonly next: unknown;
}

export interface SettingsImportSkip {
  /** Where the key came from, so a key skipped in both halves gets distinct rows. */
  readonly scope: "client" | "server";
  readonly key: string;
  readonly reason: string;
}

export interface SettingsImportPlan {
  /** Grouped by settings page, in first-seen order; values equal to the current ones are left out. */
  readonly groups: ReadonlyArray<{
    readonly group: string;
    readonly changes: ReadonlyArray<SettingsImportChange>;
  }>;
  readonly skipped: ReadonlyArray<SettingsImportSkip>;
}

const MISSING_PROVIDER_REASON = "Uses a provider this profile doesn't have";

function referencedInstanceId(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const instanceId = (value as { instanceId?: unknown }).instanceId;
  return typeof instanceId === "string" ? instanceId : null;
}

/**
 * Settings that point at a provider instance or text generator by id. Instances are not
 * transferred, so a value naming one this profile lacks would break what reads it: model
 * selections are skipped, and favorites keep only the entries this profile can use.
 */
function adaptToAvailableInstances(
  key: string,
  value: unknown,
  available: ReadonlySet<string> | undefined,
): { readonly value: unknown } | { readonly skip: string } {
  if (!available) return { value };
  if (key.endsWith("ModelSelection")) {
    const instanceId = referencedInstanceId(value);
    return instanceId !== null && !available.has(instanceId)
      ? { skip: MISSING_PROVIDER_REASON }
      : { value };
  }
  if (key === "favorites" && Array.isArray(value)) {
    const usable = value.filter((favorite: { readonly provider?: unknown }) =>
      typeof favorite?.provider === "string" ? available.has(favorite.provider) : true,
    );
    if (usable.length === 0 && value.length > 0) return { skip: MISSING_PROVIDER_REASON };
    return { value: usable };
  }
  return { value };
}

export interface PlanSettingsImportOptions {
  /**
   * Provider instance and text generator ids this profile has. When given, values that
   * reference other ids are skipped or trimmed; when unknown, values are kept as they are.
   */
  readonly availableInstanceIds?: ReadonlySet<string> | undefined;
}

/** Decodes each value with its setting's schema and compares it with the current one. */
export function planSettingsImport(
  values: {
    readonly client?: Readonly<Record<string, unknown>>;
    readonly server: Readonly<Record<string, unknown>>;
  },
  current: Readonly<Partial<UnifiedWebSettings>>,
  options: PlanSettingsImportOptions = {},
): SettingsImportPlan {
  const groups = new Map<string, SettingsImportChange[]>();
  const skipped: SettingsImportSkip[] = [];
  const entries = [
    ...Object.entries(values.client ?? {}).map(([key, value]) => ({ key, value, client: true })),
    ...Object.entries(values.server).map(([key, value]) => ({ key, value, client: false })),
  ];
  for (const { key, value, client } of entries) {
    if (!TRANSFER_KEY_SET.has(key) || isClientKey(key) !== client) {
      skipped.push({
        scope: client ? "client" : "server",
        key,
        reason: "Not something F5 transfers",
      });
      continue;
    }
    const field = (client ? CLIENT_FIELDS : SERVER_FIELDS)[key]!;
    const decoded = Schema.decodeUnknownExit(field as Schema.Codec<unknown>)(value);
    if (Exit.isFailure(decoded)) {
      skipped.push({
        scope: client ? "client" : "server",
        key,
        reason: "Not a valid value for this version of F5",
      });
      continue;
    }
    const adapted = adaptToAvailableInstances(key, decoded.value, options.availableInstanceIds);
    if ("skip" in adapted) {
      skipped.push({ scope: client ? "client" : "server", key, reason: adapted.skip });
      continue;
    }
    const settingKey = key as SettingKey;
    if (!isSettingValueModified(adapted.value, current[settingKey])) continue;
    const { group, label } = describeKey(key);
    const list = groups.get(group) ?? [];
    list.push({ key: settingKey, group, label, current: current[settingKey], next: adapted.value });
    groups.set(group, list);
  }
  return {
    groups: [...groups].map(([group, changes]) => ({ group, changes })),
    skipped,
  };
}

/** One settings patch for the chosen changes, and the patch that undoes it. */
export function settingsImportPatches(changes: ReadonlyArray<SettingsImportChange>): {
  readonly apply: Partial<UnifiedWebSettings>;
  readonly undo: Partial<UnifiedWebSettings>;
} {
  return {
    apply: Object.fromEntries(changes.map((change) => [change.key, change.next])),
    undo: Object.fromEntries(changes.map((change) => [change.key, change.current])),
  };
}

/**
 * The undo for an applied import, limited to settings that still hold the imported value:
 * a setting changed since (by hand, another import or another window) is left alone.
 */
export function guardedSettingsUndoPatch(
  changes: ReadonlyArray<SettingsImportChange>,
  current: Readonly<Partial<UnifiedWebSettings>>,
): Partial<UnifiedWebSettings> {
  return Object.fromEntries(
    changes
      .filter((change) => !isSettingValueModified(current[change.key], change.next))
      .map((change) => [change.key, change.current]),
  );
}

/** A short, readable value for the preview: On/Off, text, numbers, or a summary. */
export function formatSettingsTransferValue(value: unknown): string {
  if (value === true) return "On";
  if (value === false) return "Off";
  if (value === null || value === undefined || value === "") return "Default";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? "" : "s"}`;
  const text = JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}
