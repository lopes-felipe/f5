"use client";

import { ProviderUpdateDialog } from "./ProviderUpdateDialog";
import { isDefaultProviderBinary } from "@t3tools/shared/providerBinary";
import { CODEX_PROTOCOL_BASELINE_VERSION } from "@t3tools/shared/codexProtocolManifest";
import { useProfileState } from "../../profileState";
import { toastManager } from "../ui/toast";

import type { CustomModelSetting } from "@t3tools/contracts";
import {
  customModelSlug,
  normalizeCustomModels,
  readCustomModels,
} from "@t3tools/shared/customModels";
import { Link } from "@tanstack/react-router";

import { ChevronDownIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { Fragment, useEffect, useId, useMemo, useState } from "react";
import {
  ClaudeSettings,
  isProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type ProviderDriverKind,
  type ServerProvider,
  type ServerProviderModel,
  type ServerRunProviderUpdateResult,
} from "@t3tools/contracts";
import { normalizeModelSlug } from "@t3tools/shared/model";

import { cn } from "../../lib/utils";
import { AccentColorPicker } from "./AccentColorPicker";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { DraftInput, type DraftInputProps } from "../ui/draft-input";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  decodeDriverConfigField,
  hasStoredDriverSecret,
  isDriverConfigFieldVisible,
  readDriverConfigField,
} from "./providerConfigFields";
import { NativeSelect } from "../ui/select";
import type { DriverFieldDef, DriverOption } from "./providerDriverMeta";
import { ProviderModelsSection } from "./ProviderModelsSection";
import { ProviderInventorySection } from "./ProviderInventorySection";
import { CodexConfigurationSection } from "./CodexConfigurationSection";
import { providerRuntimeCapabilities } from "@t3tools/shared/providerRuntimeCapabilities";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  PROVIDER_STATUS_STYLES,
  formatProviderInstallChannel,
  getProviderUpdateResultMessage,
  hasProviderUpdateNotification,
  getProviderSummary,
  getProviderVersionLabel,
  type ProviderStatusKey,
} from "./providerStatus";

const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const CLAUDE_COMPACT_WINDOW_FIELD = {
  key: "autoCompactWindow",
  label: "Auto-compact window",
  schema: ClaudeSettings.fields.autoCompactWindow,
  format: "number",
  defaultValue: "0",
} satisfies DriverFieldDef;

function ProviderConfigDraftInput({
  value,
  onCommit,
  "aria-describedby": descriptionId,
  ...props
}: Omit<DraftInputProps, "onCommit"> & {
  readonly onCommit: (value: string) => string | undefined;
}) {
  const errorId = useId();
  const [rejected, setRejected] = useState<{
    value: string;
    message: string;
    savedValue: string;
  }>();
  if (rejected && rejected.savedValue !== value) {
    setRejected(undefined);
  }
  return (
    <>
      <DraftInput
        {...props}
        value={rejected?.value ?? value}
        aria-invalid={rejected ? true : undefined}
        aria-describedby={
          rejected ? [descriptionId, errorId].filter(Boolean).join(" ") : descriptionId
        }
        onCommit={(next) => {
          const message = onCommit(next);
          setRejected(
            message === undefined ? undefined : { value: next, message, savedValue: value },
          );
        }}
      />
      {rejected ? (
        <span id={errorId} role="alert" className="mt-1 block text-xs text-destructive">
          {rejected.message} It was not saved.
        </span>
      ) : null}
    </>
  );
}

const REDACTED_EMAIL_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

let environmentVariableDraftId = 0;
const nextEnvironmentVariableDraftId = () => `provider-env-${environmentVariableDraftId++}`;

type EnvironmentDraftRow = {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  readonly valueRedacted?: boolean;
};

function makeEnvironmentDraftRow(
  variable: ProviderInstanceEnvironmentVariable,
  index: number,
): EnvironmentDraftRow {
  return {
    id: `${index}:${variable.name}`,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted !== undefined ? { valueRedacted: variable.valueRedacted } : {}),
  };
}

function redactedEmailPlaceholder(email: string): string {
  let state = 0x811c9dc5;
  for (let index = 0; index < email.length; index += 1) {
    state ^= email.charCodeAt(index);
    state = Math.imul(state, 0x01000193);
  }

  const nextChar = () => {
    state = Math.imul(state ^ (state >>> 13), 0x85ebca6b);
    state = Math.imul(state ^ (state >>> 16), 0xc2b2ae35);
    return REDACTED_EMAIL_ALPHABET[Math.abs(state) % REDACTED_EMAIL_ALPHABET.length] ?? "x";
  };

  return Array.from(email, (char) => {
    if (char === "@" || char === "." || char === "-" || char === "_") return char;
    return nextChar();
  }).join("");
}

/**
 * Produce the next config blob after setting `key` to `value`. Empty
 * strings drop the key so server defaults stay in effect, mirroring the
 * save-time normalization in `AddProviderInstanceDialog`. Returns
 * `undefined` when the resulting blob has no keys, which matches
 * `ProviderInstanceConfig.config` being optional.
 *
 * Non-string values already stored in the blob are carried through
 * verbatim so fork-owned fields survive edits made through this UI.
 */
function nextConfigBlobWithString(
  config: unknown,
  key: string,
  value: string,
): Record<string, unknown> | undefined {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};
  const trimmed = value.trim();
  if (trimmed.length > 0) {
    base[key] = value;
  } else {
    delete base[key];
  }
  return Object.keys(base).length > 0 ? base : undefined;
}

/**
 * Set `key` to an arbitrary value on the opaque config blob. Unlike
 * `nextConfigBlobWithString`, does not drop empty-looking values — the
 * caller is responsible for deciding whether an empty array / empty
 * object should be stored explicitly (e.g. `customModels: []` is a
 * meaningful "user cleared their custom list" state distinct from
 * "driver default").
 */
function nextConfigBlobWithValue(
  config: unknown,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};
  base[key] = value;
  return base;
}

export function deriveProviderModelsForDisplay(input: {
  readonly liveModels: ReadonlyArray<ServerProviderModel> | undefined;
  readonly customModels: ReadonlyArray<CustomModelSetting>;
  readonly driverKind?: ProviderDriverKind | null;
}): ReadonlyArray<ServerProviderModel> {
  const normalizeSlug = (slug: string) =>
    input.driverKind ? normalizeModelSlug(slug, input.driverKind) : slug.trim() || null;
  const liveCustomModelsBySlug = new Map(
    (input.liveModels ?? [])
      .filter((model) => model.isCustom)
      .flatMap((model) => {
        const slug = normalizeSlug(model.slug);
        return slug ? [[slug, { ...model, slug }] as const] : [];
      }),
  );
  const serverModels = input.liveModels?.filter((model) => !model.isCustom) ?? [];
  const builtInModelSlugs = new Set(serverModels.map((model) => model.slug));
  const customModels = normalizeCustomModels(
    input.customModels,
    input.driverKind,
    builtInModelSlugs,
  ).map((candidate) => {
    const slug = customModelSlug(candidate);
    const live = liveCustomModelsBySlug.get(slug);
    return {
      slug,
      isCustom: true,
      name: typeof candidate === "string" ? (live?.name ?? slug) : candidate.name?.trim() || slug,
      capabilities:
        typeof candidate === "string"
          ? (live?.capabilities ?? null)
          : (candidate.capabilities ?? live?.capabilities ?? null),
    };
  });
  return [...serverModels, ...customModels];
}

function ProviderAuthEmail(props: {
  readonly email: string | undefined;
  readonly prefix?: string;
  readonly separator?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);
  const trimmed = props.email?.trim();
  const redacted = useMemo(() => (trimmed ? redactedEmailPlaceholder(trimmed) : ""), [trimmed]);
  if (!trimmed) return null;

  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {props.separator ? <span aria-hidden>·</span> : null}
      {props.prefix ? <span className="text-muted-foreground">{props.prefix}</span> : null}
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className={cn(
                "min-w-0 cursor-pointer rounded-sm font-mono text-2xs leading-none transition hover:text-foreground",
                revealed ? "text-muted-foreground" : "select-none text-muted-foreground blur-[2px]",
              )}
              onClick={() => setRevealed((value) => !value)}
              aria-label={revealed ? "Hide account email" : "Reveal account email"}
            >
              {revealed ? trimmed : redacted}
            </button>
          }
        />
        <TooltipPopup side="top">
          {revealed ? "Click to hide email" : "Click to reveal email"}
        </TooltipPopup>
      </Tooltip>
    </span>
  );
}

export function ProviderEnvironmentSection(props: {
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  readonly onChange: (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => void;
}) {
  const hintId = useId();
  const [rows, setRows] = useState<ReadonlyArray<EnvironmentDraftRow>>(() =>
    props.environment.map(makeEnvironmentDraftRow),
  );

  useEffect(() => {
    setRows(props.environment.map(makeEnvironmentDraftRow));
  }, [props.environment]);

  const publishRows = (nextRows: ReadonlyArray<EnvironmentDraftRow>) => {
    const published: ProviderInstanceEnvironmentVariable[] = [];
    for (const row of nextRows) {
      const name = row.name.trim();
      if (!ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) {
        if (
          name.length > 0 ||
          row.value.length > 0 ||
          row.sensitive !== true ||
          row.valueRedacted !== undefined
        ) {
          return;
        }
        continue;
      }
      const { id: _id, ...rest } = row;
      published.push({ ...rest, name });
    }
    props.onChange(published);
  };

  const updateVariable = (id: string, patch: Partial<Omit<EnvironmentDraftRow, "id">>) => {
    const nextRows = rows.map((row) =>
      row.id === id
        ? {
            ...row,
            ...patch,
            ...(patch.value !== undefined ? { valueRedacted: false } : {}),
          }
        : row,
    );
    setRows(nextRows);
    publishRows(nextRows);
  };

  const removeVariable = (id: string) => {
    const nextRows = rows.filter((row) => row.id !== id);
    setRows(nextRows);
    publishRows(nextRows);
  };

  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs font-medium text-foreground">Environment variables</span>
        <Button
          type="button"
          aria-label="Add environment variable"
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 px-2 text-xs"
          onClick={() =>
            setRows([
              ...rows,
              {
                id: nextEnvironmentVariableDraftId(),
                name: "",
                value: "",
                sensitive: true,
              },
            ])
          }
        >
          <PlusIcon className="size-3" />
          Add
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Add variables to pass API keys, base URLs, or other per-instance CLI settings.
        </p>
      ) : (
        <div className="grid gap-2">
          {rows.map((variable, index) => (
            <div
              key={variable.id}
              className="grid gap-2 rounded-md border border-border/70 bg-muted/20 p-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto_auto] sm:items-center"
            >
              <DraftInput
                value={variable.name}
                onCommit={(name) => updateVariable(variable.id, { name: name.trim() })}
                disabled={variable.valueRedacted === true}
                aria-describedby={variable.valueRedacted === true ? hintId : undefined}
                placeholder="VARIABLE_NAME"
                spellCheck={false}
                aria-label={`Environment variable name ${index + 1}`}
              />
              <DraftInput
                value={variable.valueRedacted ? "" : variable.value}
                onCommit={(value) => updateVariable(variable.id, { value })}
                type={variable.sensitive ? "password" : undefined}
                autoComplete="off"
                placeholder={
                  variable.valueRedacted ? "Stored secret - enter a new value to replace" : "Value"
                }
                spellCheck={false}
                aria-label={`Environment variable value ${index + 1}`}
              />
              <label className="inline-flex h-8 items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  className="size-3.5"
                  checked={variable.sensitive}
                  disabled={variable.valueRedacted === true}
                  aria-describedby={variable.valueRedacted === true ? hintId : undefined}
                  onChange={(event) => {
                    const sensitive = event.currentTarget.checked;
                    updateVariable(variable.id, {
                      sensitive,
                      ...(sensitive && variable.valueRedacted === undefined
                        ? {}
                        : { valueRedacted: sensitive ? variable.valueRedacted : false }),
                    });
                  }}
                />
                Sensitive
              </label>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="size-8 justify-self-start text-muted-foreground hover:text-destructive sm:justify-self-end"
                onClick={() => removeVariable(variable.id)}
                aria-label={`Remove environment variable ${variable.name || index + 1}`}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
      <span id={hintId} className="text-xs text-muted-foreground">
        Sensitive values are stored separately and are not returned to the app after saving.
        {rows.some((row) => row.valueRedacted === true)
          ? " Remove and re-add a saved variable to rename it or make it plain text."
          : null}
        {rows.some((row) => row.name === "F5_CLIPROXY_API_KEY" && row.valueRedacted)
          ? " Changing the CLIProxyAPI hub address clears the saved key unless you enter one."
          : null}
      </span>
    </div>
  );
}

interface ProviderInstanceCardProps {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driverOption: DriverOption | undefined;
  readonly liveProvider: ServerProvider | undefined;
  readonly isExpanded: boolean;
  readonly onExpandedChange: (open: boolean) => void;
  /** Open the inventory scrolled to its hooks (a link asked for this instance). */
  readonly focusHooks?: boolean | undefined;
  /** With `focusHooks`: the project whose hooks the inventory lists first. */
  readonly focusHooksProjectId?: string | undefined;
  readonly onUpdate: (nextInstance: ProviderInstanceConfig) => void;
  readonly dismissedProviderUpdateAdvisory?: string | undefined;
  readonly onDismissProviderUpdateAdvisory?: ((latestVersion: string) => void) | undefined;
  /**
   * Pass `undefined` to hide the delete button entirely. Built-in default
   * instance slots use `undefined` — they can't be deleted without losing
   * the slot, and their "reset to defaults" affordance lives on an outer
   * reset button instead. Explicit `| undefined` in the type accommodates
   * `exactOptionalPropertyTypes: true`, where an absent key and
   * `{ onDelete: undefined }` are treated as distinct shapes.
   */
  readonly onRunProviderUpdate?: (() => Promise<ServerRunProviderUpdateResult>) | undefined;
  readonly onCheckProviderUpdates?: (() => Promise<void>) | undefined;
  readonly providers?: readonly ServerProvider[] | undefined;
  readonly onDelete?: (() => void) | undefined;
  /**
   * Optional outer reset button rendered next to the driver icon. Built-in
   * default slots supply a reset-to-factory control here; custom instances
   * omit it.
   */
  readonly headerAction?: React.ReactNode | undefined;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
}

/**
 * A single configured provider-instance row in the Providers settings
 * section. Used for every row — both the built-in default instance for a
 * driver (rendered with `onDelete` omitted) and user-authored custom
 * instances (`onDelete` supplied). The only UI difference between the two
 * is whether the trash button is visible; every other field (display
 * name, config fields, models) behaves identically.
 *
 * Behavior notes:
 *   - `liveProvider` is matched by the caller via `instanceId`; when no
 *     match is available (e.g. the server hasn't probed yet, or the
 *     driver is not shipped by the current build) the card still renders
 *     with a neutral "checking" summary.
 *   - Unknown drivers (`driverOption === undefined`) get a read-only
 *     notice instead of editable fields, so fork instances round-trip
 *     without accidentally destroying their config.
 *   - The enabled Switch writes to the envelope's `instance.enabled`
 *     field; the server's registry consults this at `entry.enabled ?? true`
 *     before materializing the instance, and the probe also checks its
 *     driver-specific `config.enabled`. We treat the envelope flag as the
 *     single source of truth from the UI — built-in cards used to write
 *     the inner flag, but on the promotion-to-instance path every edit
 *     flows through the envelope.
 */
export function ProviderInstanceCard({
  instanceId,
  instance,
  driverOption,
  liveProvider,
  isExpanded,
  onExpandedChange,
  focusHooks = false,
  focusHooksProjectId,
  onUpdate,
  onDelete,
  onRunProviderUpdate,
  onCheckProviderUpdates,
  providers,
  dismissedProviderUpdateAdvisory,
  onDismissProviderUpdateAdvisory,
  headerAction,
  hiddenModels,
  favoriteModels,
  modelOrder,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onModelOrderChange,
}: ProviderInstanceCardProps) {
  const enabled = instance.enabled ?? true;
  const isolatedProfile = useProfileState((state) => state.active?.isDefault === false);
  // The server-reported status wins when present; otherwise fall back to
  // "disabled"/"warning" based on the local `enabled` flag so the dot
  // reflects the persisted intent even before the first probe completes.
  const statusKey: ProviderStatusKey =
    (liveProvider?.status as ProviderStatusKey | undefined) ?? (enabled ? "warning" : "disabled");
  const statusStyle = PROVIDER_STATUS_STYLES[statusKey];
  const rawSummary = getProviderSummary(liveProvider);
  const authEmail = liveProvider?.auth.email;
  const hasAuthenticatedEmail =
    liveProvider?.auth.status === "authenticated" && Boolean(authEmail?.trim());
  const authenticatedDetail = hasAuthenticatedEmail
    ? (liveProvider?.auth.label ?? liveProvider?.auth.type ?? null)
    : null;
  const summary = rawSummary;
  const versionLabel = getProviderVersionLabel(liveProvider?.version);
  const [updateOperation, setUpdateOperation] = useState<{
    running: boolean;
    message: string;
    output?: string;
    outputTruncated?: boolean;
  } | null>(null);
  const runProviderUpdate = () => {
    if (!onRunProviderUpdate || updateOperation?.running) return;
    const advisory = liveProvider?.versionAdvisory;
    setUpdateOperation({ running: true, message: `Updating ${displayName}…` });
    void onRunProviderUpdate()
      .then((result) => {
        if (result.outcome === "updated") {
          toastManager.add({
            type: "success",
            title: `${displayName} updated to v${result.currentVersion}`,
          });
          setUpdateOperation(null);
        } else
          setUpdateOperation({
            running: false,
            message: getProviderUpdateResultMessage(
              result,
              formatProviderInstallChannel(advisory?.installChannel),
              advisory?.latestVersion ?? null,
            ),
            output: result.output,
            outputTruncated: result.outputTruncated,
          });
      })
      .catch((error: unknown) =>
        setUpdateOperation({
          running: false,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
  };
  const FallbackIconComponent = driverOption?.icon;
  const displayName =
    instance.displayName?.trim() || driverOption?.label || String(instance.driver);
  const accentColor = normalizeProviderAccentColor(instance.accentColor);

  // Narrow `instance.driver` for callers that key on the closed
  // `ProviderDriverKind` union (e.g. `normalizeModelSlug`'s alias table). Custom
  // fork drivers pass through as `null` and those callers fall back to
  // verbatim behaviour.
  const driverKind: ProviderDriverKind | null = isProviderDriverKind(instance.driver)
    ? instance.driver
    : null;
  const bundledProvider = driverKind === "codex" || driverKind === "claudeAgent";
  const binaryPath =
    typeof instance.config === "object" &&
    instance.config !== null &&
    "binaryPath" in instance.config &&
    typeof instance.config.binaryPath === "string"
      ? instance.config.binaryPath.trim()
      : "";
  const customBinary =
    bundledProvider &&
    !isDefaultProviderBinary(binaryPath, driverKind === "codex" ? "codex" : "claude");
  const binaryUnavailable =
    liveProvider?.installed === false ||
    (driverKind === "claudeAgent" && isolatedProfile && customBinary);
  const binaryLabel = bundledProvider
    ? (customBinary
        ? "Custom · " + binaryPath
        : "Bundled · " + (driverKind === "codex" ? "Codex" : "Claude")) +
      (binaryUnavailable
        ? " (unavailable)"
        : versionLabel
          ? (customBinary ? " · " : " ") + versionLabel.replace(/^v/, "")
          : "")
    : versionLabel;

  const customModels = readCustomModels(instance.config);
  // Server-returned models may lag behind settings writes. Treat probe
  // models as the source for built-ins only; custom rows come directly
  // from the current instance config so add/remove reflects immediately.
  const modelsForDisplay = deriveProviderModelsForDisplay({
    liveModels: liveProvider?.models,
    customModels,
    driverKind,
  });
  const normalizedCustomModels = normalizeCustomModels(
    customModels,
    driverKind,
    new Set(modelsForDisplay.filter((model) => !model.isCustom).map((model) => model.slug)),
  );

  const updateDisplayName = (value: string) => {
    const trimmed = value.trim();
    const { displayName: _omit, ...rest } = instance;
    onUpdate(
      trimmed.length > 0
        ? ({ ...rest, displayName: trimmed } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateEnabled = (value: boolean) => {
    onUpdate({ ...instance, enabled: value });
  };

  const updateAccentColor = (value: string) => {
    const normalized = normalizeProviderAccentColor(value);
    const { accentColor: _omit, ...rest } = instance;
    onUpdate(
      normalized
        ? ({ ...rest, accentColor: normalized } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateConfigField = (field: DriverFieldDef, value: string) => {
    let nextConfig: Record<string, unknown> | undefined;
    try {
      const decoded = decodeDriverConfigField(field, value);
      nextConfig =
        decoded === undefined
          ? nextConfigBlobWithString(instance.config, field.key, "")
          : nextConfigBlobWithValue(instance.config, field.key, decoded);
    } catch (error) {
      return error instanceof Error ? error.message : "Invalid field value.";
    }
    // A secret field's presence flag: blank keeps nothing to send; a new value replaces the
    // stored secret, and an explicit clear deletes it on the server.
    if (field.redactedKey)
      nextConfig = nextConfigBlobWithValue(nextConfig, field.redactedKey, false);
    const { config: _omit, ...rest } = instance;
    onUpdate(nextConfig !== undefined ? { ...rest, config: nextConfig } : rest);
    return undefined;
  };

  const updateConfigFieldWithToast = (field: DriverFieldDef, value: string) => {
    const error = updateConfigField(field, value);
    if (error) {
      toastManager.add({
        type: "error",
        title: "Check provider configuration",
        description: error,
      });
    }
  };

  const updateCustomModels = (next: ReadonlyArray<CustomModelSetting>) => {
    const builtInModelSlugs = new Set(
      (liveProvider?.models ?? []).filter((model) => !model.isCustom).map((model) => model.slug),
    );
    const normalized = normalizeCustomModels(next, driverKind, builtInModelSlugs);
    const nextConfig = nextConfigBlobWithValue(instance.config, "customModels", normalized);
    const { config: _omit, ...rest } = instance;
    onUpdate({ ...rest, config: nextConfig } as ProviderInstanceConfig);
  };

  const updateEnvironment = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => {
    const cleaned = environment.filter((variable) => variable.name.trim().length > 0);
    const { environment: _omit, ...rest } = instance;
    onUpdate(
      cleaned.length > 0
        ? ({ ...rest, environment: cleaned } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  return (
    <div className="border-t border-border first:border-t-0">
      <div className="px-4 py-4 sm:px-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-h-5 items-center gap-1.5">
              {driverKind ? (
                <ProviderInstanceIcon
                  driverKind={driverKind}
                  displayName={displayName}
                  accentColor={accentColor}
                  showBadge={Boolean(accentColor)}
                  statusDotClassName={statusStyle.dot}
                  className="size-5"
                  iconClassName="size-4 text-foreground"
                />
              ) : FallbackIconComponent ? (
                <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
                  <FallbackIconComponent className="size-4 text-foreground" aria-hidden />
                  <span
                    className={cn(
                      "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
                      statusStyle.dot,
                    )}
                    aria-hidden
                  />
                </span>
              ) : (
                <span className={cn("size-2 shrink-0 rounded-full", statusStyle.dot)} />
              )}
              <h3 className="truncate text-sm font-medium text-foreground">{displayName}</h3>
              {String(instanceId) !== String(instance.driver) ? (
                // Hide the id chip on a default slot whose id === the
                // driver slug — it's redundant with the driver icon +
                // label. Custom instances (and any instance the user has
                // since renamed) keep the chip so their slug stays
                // visible for copy/paste + disambiguation.
                <code className="truncate rounded bg-muted/60 px-1 py-0.5 text-2xs text-muted-foreground">
                  {instanceId}
                </code>
              ) : null}
              {driverOption?.badgeLabel ? (
                <Badge variant="warning" size="sm" className="shrink-0">
                  {driverOption.badgeLabel}
                </Badge>
              ) : null}
              {binaryLabel ? (
                <code
                  className="min-w-0 truncate text-xs text-muted-foreground"
                  title={
                    bundledProvider
                      ? "Configured runtime; version comes from its latest successful health check."
                      : undefined
                  }
                >
                  {binaryLabel}
                </code>
              ) : null}
              {enabled &&
              liveProvider?.versionAdvisory &&
              liveProvider.versionAdvisory.status !== "unknown" ? (
                <ProviderUpdateDialog
                  advisory={liveProvider.versionAdvisory}
                  displayName={displayName}
                  providers={providers}
                  showBadge={hasProviderUpdateNotification(
                    liveProvider.versionAdvisory,
                    dismissedProviderUpdateAdvisory,
                  )}
                  onRun={onRunProviderUpdate ? runProviderUpdate : undefined}
                  onCheck={onCheckProviderUpdates}
                  onDismiss={onDismissProviderUpdateAdvisory}
                />
              ) : null}
              {headerAction ? (
                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
                  {headerAction}
                </span>
              ) : null}
              {onDelete ? (
                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          className="size-5 rounded-sm p-0 text-muted-foreground hover:text-destructive"
                          onClick={onDelete}
                          aria-label={`Delete provider instance ${instanceId}`}
                        >
                          <Trash2Icon className="size-3" />
                        </Button>
                      }
                    />
                    <TooltipPopup side="top">Delete instance</TooltipPopup>
                  </Tooltip>
                </span>
              ) : null}
            </div>
            <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
              {hasAuthenticatedEmail ? (
                <>
                  <span>Authenticated as</span>
                  <ProviderAuthEmail email={authEmail} />
                  {authenticatedDetail ? <span>· {authenticatedDetail}</span> : null}
                </>
              ) : (
                <>
                  <span>{summary.headline}</span>
                  <ProviderAuthEmail email={authEmail} separator prefix="Email" />
                </>
              )}
              {summary.detail ? <span>- {summary.detail}</span> : null}
            </p>
            {liveProvider?.healthDetails?.length ? (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                {liveProvider.healthDetails.map((detail) => (
                  <Fragment key={detail.label}>
                    <dt className="font-medium">{detail.label}</dt>
                    <dd className="min-w-0 break-words">
                      {detail.value}
                      {detail.at ? ` · ${new Date(detail.at).toLocaleString()}` : ""}
                    </dd>
                  </Fragment>
                ))}
              </dl>
            ) : null}
            {liveProvider?.versionAdvisory?.status === "check_failed" ? (
              <p className="text-xs text-muted-foreground">
                Update check failed
                {liveProvider.versionAdvisory.retryAt
                  ? ` · retry after ${new Date(liveProvider.versionAdvisory.retryAt).toLocaleString()}`
                  : ""}
              </p>
            ) : null}
            {updateOperation || liveProvider?.versionAdvisory?.activeUpdate ? (
              <div className="mt-2 grid min-w-0 gap-2 rounded-md border p-2 text-xs" role="status">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p>
                      {liveProvider?.versionAdvisory?.activeUpdate
                        ? `Updating ${displayName}…`
                        : (updateOperation?.message ?? `Updating ${displayName}…`)}
                    </p>
                    {liveProvider?.versionAdvisory?.activeUpdate &&
                    updateOperation &&
                    !updateOperation.running ? (
                      <p className="mt-1 text-muted-foreground">{updateOperation.message}</p>
                    ) : null}
                  </div>
                  {updateOperation && !updateOperation.running ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setUpdateOperation(null)}
                      aria-label="Dismiss update result"
                    >
                      Dismiss
                    </Button>
                  ) : null}
                </div>
                {updateOperation?.output ? (
                  <ScrollArea className="max-h-48 min-w-0">
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-2xs">
                      {updateOperation.outputTruncated ? "(earlier output truncated)\n" : ""}
                      {updateOperation.output}
                    </pre>
                  </ScrollArea>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => onExpandedChange(!isExpanded)}
              aria-label={`Toggle ${displayName} details`}
            >
              <ChevronDownIcon
                className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
              />
            </Button>
            <Switch
              checked={enabled}
              onCheckedChange={(checked) => updateEnabled(Boolean(checked))}
              aria-label={`Enable ${displayName}`}
            />
          </div>
        </div>
      </div>

      <Collapsible open={isExpanded} onOpenChange={onExpandedChange}>
        <CollapsibleContent>
          <div className="space-y-0">
            <div className="border-t border-border/60 px-4 py-3 sm:px-5">
              <label htmlFor={`provider-instance-${instanceId}-display-name`} className="block">
                <span className="text-xs font-medium text-foreground">Display name</span>
                <DraftInput
                  id={`provider-instance-${instanceId}-display-name`}
                  className="mt-1.5"
                  value={instance.displayName ?? ""}
                  onCommit={updateDisplayName}
                  placeholder={driverOption?.label ?? "Instance label"}
                  spellCheck={false}
                />
                <span className="mt-1 block text-xs text-muted-foreground">
                  Optional label shown in the provider list.
                </span>
              </label>
            </div>

            <div className="border-t border-border/60 px-4 py-3 sm:px-5">
              <AccentColorPicker
                ariaLabel={`Accent color for ${displayName}`}
                description="Used to distinguish this instance in picker rails and model lists."
                value={accentColor}
                onCommit={updateAccentColor}
              />
            </div>

            <div className="border-t border-border/60 px-4 py-3 sm:px-5">
              <ProviderEnvironmentSection
                environment={instance.environment ?? []}
                onChange={updateEnvironment}
              />
            </div>

            {driverKind === "antigravity" ? (
              <label className="flex items-center justify-between border-t border-border/60 px-4 py-3 sm:px-5">
                <span className="text-xs">Enable native /compact command</span>
                <Switch
                  checked={
                    typeof instance.config === "object" &&
                    instance.config !== null &&
                    "nativeCompaction" in instance.config &&
                    instance.config.nativeCompaction === true
                  }
                  onCheckedChange={(value) =>
                    onUpdate({
                      ...instance,
                      config: nextConfigBlobWithValue(instance.config, "nativeCompaction", value),
                    })
                  }
                />
              </label>
            ) : null}
            {driverKind === "antigravity" &&
            !(
              typeof instance.config === "object" &&
              instance.config !== null &&
              "authMethod" in instance.config &&
              instance.config.authMethod === "gemini-api-key"
            ) ? (
              <>
                <label className="flex items-center justify-between gap-3 border-t border-border/60 px-4 py-3 sm:px-5">
                  <span className="text-xs">
                    Read limits with the Antigravity CLI
                    <span className="block text-muted-foreground">
                      Runs Antigravity's own /usage and /credits commands, which Google's terms
                      allow. F5 never calls Google's quota APIs or uses your sign-in token directly.
                    </span>
                  </span>
                  <Switch
                    aria-label="Read limits with the Antigravity CLI"
                    // On by default: only an explicit false turns reads off.
                    checked={
                      !(
                        typeof instance.config === "object" &&
                        instance.config !== null &&
                        "readLimitsWithCli" in instance.config &&
                        instance.config.readLimitsWithCli === false
                      )
                    }
                    onCheckedChange={(value) =>
                      onUpdate({
                        ...instance,
                        config: nextConfigBlobWithValue(
                          instance.config,
                          "readLimitsWithCli",
                          value,
                        ),
                      })
                    }
                  />
                </label>
                <label className="flex items-center justify-between gap-3 border-t border-border/60 px-4 py-3 sm:px-5">
                  <span className="text-xs">
                    Use AI credits when quota runs out
                    <span className="block text-muted-foreground">
                      Lets Antigravity spend your Google AI credits after a 5-hour or weekly quota
                      runs out. Applies to sessions started after the change.
                    </span>
                  </span>
                  <Switch
                    aria-label="Use AI credits when quota runs out"
                    checked={
                      typeof instance.config === "object" &&
                      instance.config !== null &&
                      "useAiCredits" in instance.config &&
                      instance.config.useAiCredits === true
                    }
                    onCheckedChange={(value) =>
                      onUpdate({
                        ...instance,
                        config: nextConfigBlobWithValue(instance.config, "useAiCredits", value),
                      })
                    }
                  />
                </label>
              </>
            ) : null}
            {driverKind === "claudeAgent" && (
              <div className="space-y-3 border-t px-4 py-3">
                <label className="flex items-center justify-between gap-2 text-xs">
                  Prompt before compacting resumed sessions
                  <Switch
                    checked={
                      typeof instance.config === "object" &&
                      instance.config !== null &&
                      "resumeCompactionPrompt" in instance.config &&
                      instance.config.resumeCompactionPrompt === true
                    }
                    onCheckedChange={(value) =>
                      onUpdate({
                        ...instance,
                        config: nextConfigBlobWithValue(
                          instance.config,
                          "resumeCompactionPrompt",
                          value,
                        ),
                      })
                    }
                  />
                </label>
                {(
                  ["promptSuggestions", "enableFileCheckpointing", "nativeCompaction"] as const
                ).map((key) => (
                  <label key={key} className="flex items-center justify-between gap-2 text-xs">
                    {key === "promptSuggestions"
                      ? "Prompt suggestions (applies after current turn)"
                      : key === "enableFileCheckpointing"
                        ? "Keep native file checkpoints (uses profile disk space)"
                        : "Native conversation compaction (applies at next session start)"}
                    <Switch
                      checked={
                        key === "enableFileCheckpointing" || key === "nativeCompaction"
                          ? !(
                              typeof instance.config === "object" &&
                              instance.config !== null &&
                              key in instance.config &&
                              (instance.config as Record<string, unknown>)[key] === false
                            )
                          : typeof instance.config === "object" &&
                            instance.config !== null &&
                            key in instance.config &&
                            (instance.config as Record<string, unknown>)[key] === true
                      }
                      onCheckedChange={(value) =>
                        onUpdate({
                          ...instance,
                          config: nextConfigBlobWithValue(instance.config, key, value),
                        })
                      }
                    />
                  </label>
                ))}
                <label className="flex items-center justify-between gap-2 text-xs">
                  <span>
                    Confine file edits to the workspace (applies at next session start)
                    <span className="block text-muted-foreground">
                      Write, Edit and NotebookEdit refuse paths outside the working directories.
                      Removes worktree switching; does not limit Bash.
                    </span>
                  </span>
                  <Switch
                    checked={
                      typeof instance.config === "object" &&
                      instance.config !== null &&
                      "confineWritesToWorkspace" in instance.config &&
                      instance.config.confineWritesToWorkspace === true
                    }
                    onCheckedChange={(value) =>
                      onUpdate({
                        ...instance,
                        config: nextConfigBlobWithValue(
                          instance.config,
                          "confineWritesToWorkspace",
                          value,
                        ),
                      })
                    }
                  />
                </label>
                <div>
                  <label
                    htmlFor={`provider-instance-${instanceId}-autoCompactWindow`}
                    className="text-xs"
                  >
                    Auto-compact window (tokens; 0 uses the CLI default)
                  </label>
                  <ProviderConfigDraftInput
                    id={`provider-instance-${instanceId}-autoCompactWindow`}
                    className="mt-1"
                    inputMode="numeric"
                    value={
                      readDriverConfigField(instance.config, CLAUDE_COMPACT_WINDOW_FIELD) ||
                      CLAUDE_COMPACT_WINDOW_FIELD.defaultValue
                    }
                    onCommit={(next) => updateConfigField(CLAUDE_COMPACT_WINDOW_FIELD, next)}
                  />
                </div>
              </div>
            )}
            {driverOption?.fields
              .filter((field) =>
                isDriverConfigFieldVisible(instance.config, field, driverOption.fields),
              )
              .map((field) => {
                const inputId = `provider-instance-${instanceId}-${field.key}`;
                const showIsolatedNote =
                  field.key === "binaryPath" && driverKind === "claudeAgent" && isolatedProfile;
                const showCodexNote = field.key === "binaryPath" && driverKind === "codex";
                const descriptionId =
                  showIsolatedNote || field.description || showCodexNote
                    ? `${inputId}-description`
                    : undefined;
                return (
                  <div key={field.key} className="border-t border-border/60 px-4 py-3 sm:px-5">
                    <div>
                      <label htmlFor={inputId} className="text-xs font-medium text-foreground">
                        {field.label}
                      </label>
                      {field.type === "select" ? (
                        <NativeSelect
                          id={inputId}
                          aria-describedby={descriptionId}
                          className="mt-1.5 w-full"
                          value={readDriverConfigField(instance.config, field)}
                          onChange={(event) =>
                            updateConfigFieldWithToast(field, event.currentTarget.value)
                          }
                        >
                          {(field.options ?? []).map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </NativeSelect>
                      ) : (
                        <ProviderConfigDraftInput
                          id={inputId}
                          aria-describedby={descriptionId}
                          className="mt-1.5"
                          type={field.type === "password" ? "password" : undefined}
                          autoComplete={field.type === "password" ? "off" : undefined}
                          value={readDriverConfigField(instance.config, field)}
                          onCommit={(next) => {
                            // Leaving a stored secret's blank field untouched keeps the secret.
                            if (
                              !next &&
                              hasStoredDriverSecret(instance.config, field) &&
                              !readDriverConfigField(instance.config, field)
                            )
                              return;
                            return updateConfigField(field, next);
                          }}
                          placeholder={
                            hasStoredDriverSecret(instance.config, field)
                              ? "Stored - enter a new value to replace"
                              : field.placeholder
                          }
                          disabled={showIsolatedNote}
                          spellCheck={false}
                        />
                      )}
                      {hasStoredDriverSecret(instance.config, field) ? (
                        <Button
                          size="xs"
                          variant="outline"
                          className="mt-1.5"
                          onClick={() => updateConfigFieldWithToast(field, "")}
                        >
                          Remove stored key
                        </Button>
                      ) : null}
                      {descriptionId ? (
                        <div id={descriptionId}>
                          {showIsolatedNote ? (
                            <span className="mt-1 block text-xs text-muted-foreground">
                              Isolated profiles use the bundled Claude runtime to keep keychain
                              sign-ins separate.
                            </span>
                          ) : null}
                          {field.description ? (
                            <span className="mt-1 block text-xs text-muted-foreground">
                              {field.description}
                            </span>
                          ) : null}
                          {showCodexNote ? (
                            <span className="mt-1 block text-xs text-muted-foreground">
                              Default binary paths now use bundled Codex{" "}
                              {CODEX_PROTOCOL_BASELINE_VERSION}, which may be older than your PATH
                              install. Set an absolute path to keep a newer CLI or wrapper.
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}

            {customBinary ? (
              <div className="border-t px-4 py-3">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    onUpdate({
                      ...instance,
                      config: nextConfigBlobWithString(instance.config, "binaryPath", ""),
                    })
                  }
                >
                  Use bundled
                </Button>
              </div>
            ) : null}
            {(driverKind === "codex" ||
              driverKind === "claudeAgent" ||
              driverKind === "antigravity") && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2">
                <p className="min-w-0 text-xs text-muted-foreground">
                  {liveProvider?.auth.status === "authenticated"
                    ? `Signed in${authEmail?.trim() ? ` as ${authEmail.trim()}` : ""}.`
                    : liveProvider?.auth.status === "unauthenticated"
                      ? "Not signed in."
                      : "Sign-in status unknown."}{" "}
                  Sign in and out from Profiles &amp; Accounts.
                </p>
                <Button
                  size="xs"
                  variant="outline"
                  className="shrink-0"
                  render={
                    <Link
                      to="/settings"
                      search={{ category: "accounts", item: "accounts.providers" }}
                    />
                  }
                >
                  Manage in Accounts
                </Button>
              </div>
            )}
            {driverKind === "codex" && (
              <CodexConfigurationSection
                instanceId={instanceId}
                accountIdentity={(authEmail ?? "") + ":" + liveProvider?.auth.status}
                key={instanceId + ":" + (authEmail ?? "") + ":" + liveProvider?.auth.status}
                selectedProvider={
                  instance.config &&
                  typeof instance.config === "object" &&
                  "modelProvider" in instance.config &&
                  typeof instance.config.modelProvider === "string"
                    ? instance.config.modelProvider
                    : undefined
                }
                onSelectProvider={(id) => {
                  onUpdate({
                    ...instance,
                    config: nextConfigBlobWithString(instance.config, "modelProvider", id),
                  });
                }}
              />
            )}
            {providerRuntimeCapabilities(String(instance.driver)).instanceInventory && (
              <ProviderInventorySection
                instanceId={instanceId}
                focusHooks={focusHooks}
                focusProjectId={focusHooksProjectId}
              />
            )}
            {driverOption !== undefined ? (
              <ProviderModelsSection
                instanceId={instanceId}
                driverKind={driverKind}
                models={modelsForDisplay}
                customModels={normalizedCustomModels}
                hiddenModels={hiddenModels}
                favoriteModels={favoriteModels}
                modelOrder={modelOrder}
                onChange={updateCustomModels}
                onHiddenModelsChange={onHiddenModelsChange}
                onFavoriteModelsChange={onFavoriteModelsChange}
                onModelOrderChange={onModelOrderChange}
              />
            ) : (
              <div className="border-t border-border/60 px-4 py-3 sm:px-5">
                <p className="text-xs text-muted-foreground">
                  This instance uses a driver (
                  <code className="text-foreground">{String(instance.driver)}</code>) that is not
                  shipped with the current build. Configuration values are preserved but cannot be
                  edited from this surface.
                </p>
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
