import { customModelSlug, readCustomModels } from "@t3tools/shared/customModels";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_NEW_THREAD_TITLE,
  defaultInstanceIdForDriver,
  type DesktopBridge,
  ProviderDriverKind,
  type ProviderInstanceId,
  ProjectId,
  type ProjectScript,
  type ProviderInteractionMode,
  isKnownProviderKind,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
  type ThreadTurnStartBootstrap,
  type CompactRuntimeConfiguredActivityPayload,
  type OrchestrationThreadActivity,
  ProviderKind,
  type ModelSelection,
  type ProviderModelOptions,
} from "@t3tools/contracts";
import { normalizeModelSlug, resolveSelectableModel } from "@t3tools/shared/model";
import { describeFastModeDisabledReason, refusedFastModeReason } from "@t3tools/shared/runtimeInfo";
import { type ChatMessage } from "../types";
import { linkDerivedMessageList } from "../lib/streamingTextRevision";
import { CLAUDE_SUBAGENT_MODEL_INHERIT, getAppModelOptions } from "../appSettings";
import { type ComposerImageAttachment } from "../composerDraftStore";
import { Schema } from "effect";
import { sortModelsForProviderInstance } from "../modelOrdering";
import { getDefaultServerModel } from "../providerModels";
import { providerSelectionsToModelOptions } from "../providerModelOptions";
import type { ThreadModelOptionsSeedRecord } from "../threadModelOptionsSeeds";
import { areProviderModelOptionsEqual } from "@t3tools/shared/providerOptions";
import {
  filterTerminalContextsWithText,
  stripInlineTerminalContextPlaceholders,
  type TerminalContextDraft,
} from "../lib/terminalContext";
import { normalizeAttachedFilePaths, resolveAttachedFileReferencePath } from "../lib/attachedFiles";
import { setupProjectScript } from "~/projectScripts";
import type { ModelPickerModelOption } from "./chat/providerIconUtils";
import { resolveRuntimeModelReport } from "./chat/runtimePresentation";
import {
  getCustomModelOptionsByInstance,
  resolveFallbackModelOptions,
  type ModelCatalogSettings,
} from "../modelSelection";

export const LAST_INVOKED_SCRIPT_BY_PROJECT_KEY = "t3code:last-invoked-script-by-project";

export const LastInvokedScriptByProjectSchema = Schema.Record(ProjectId, Schema.String);

export const DISMISSED_PROVIDER_STATUS_KEY = "t3code:dismissed-provider-status-key";

export const DismissedProviderStatusSchema = Schema.NullOr(Schema.String);

export {
  resolveComposerNativeSlashCommands,
  buildSlashComposerMenuItems,
  buildComposerSkillReplacement,
  rewriteComposerRuntimeSkillInvocationForSend,
} from "@t3tools/shared/slashCommands";
/**
 * The queue intent for a send. A send that switches provider instances never
 * steers into the running turn of the old session: it is queued instead, so the
 * switch runs after that turn settles and re-checks the server's guards.
 */
export function resolveSubmissionIntent(input: {
  readonly bootstrap: boolean;
  readonly intent: "auto" | "queue-tail" | "queue-head" | "send-now" | "steer" | undefined;
  readonly running: boolean;
  readonly followUpBehavior: string;
  readonly switchesProvider: boolean;
}): "auto" | "queue-tail" | "queue-head" | "steer" {
  if (input.bootstrap) return "auto";
  if (input.intent === "send-now") return "queue-head";
  if (input.intent === "steer") return input.switchesProvider ? "queue-head" : "steer";
  if (
    (input.intent === undefined || input.intent === "auto") &&
    input.running &&
    input.followUpBehavior === "steer" &&
    !input.switchesProvider
  )
    return "steer";
  return input.intent ?? "auto";
}

/**
 * Whether `/review` runs as Codex's native review on the live session. Not when
 * another provider instance is selected: that send switches providers, and the
 * review must not run on the session being left.
 */
export function shouldRunNativeReviewShortcut(input: {
  readonly prompt: string;
  readonly sessionProvider: string;
  readonly sessionInstanceId: string | null;
  readonly selectedInstanceId: string;
  readonly nativeReviewSupported: boolean;
}): boolean {
  return (
    /^\/review(?:\s|$)/.test(input.prompt.trim()) &&
    input.sessionProvider === "codex" &&
    input.sessionInstanceId === input.selectedInstanceId &&
    input.nativeReviewSupported
  );
}

export function shouldRunNativeAsideShortcut(input: {
  readonly prompt: string;
  readonly sessionProvider: string;
  readonly sessionInstanceId: string | null;
  readonly selectedInstanceId: string;
  readonly nativeAsideSupported: boolean;
}): boolean {
  return (
    /^\/aside(?:\s|$)/u.test(input.prompt.trim()) &&
    input.sessionProvider === "codex" &&
    input.sessionInstanceId === input.selectedInstanceId &&
    input.nativeAsideSupported
  );
}

export function shouldRenderTimelineContent(input: {
  detailsLoaded: boolean;
  hasRenderableMessage: boolean;
}): boolean {
  return input.detailsLoaded || input.hasRenderableMessage;
}

export function revokeBlobPreviewUrl(previewUrl: string | undefined): void {
  if (!previewUrl || typeof URL === "undefined" || !previewUrl.startsWith("blob:")) {
    return;
  }
  URL.revokeObjectURL(previewUrl);
}

export function revokeUserMessagePreviewUrls(message: ChatMessage): void {
  if (message.role !== "user" || !message.attachments) {
    return;
  }
  for (const attachment of message.attachments) {
    if (attachment.type !== "image") {
      continue;
    }
    revokeBlobPreviewUrl(attachment.previewUrl);
  }
}

export function revokeComposerImagePreviewUrls(
  images: ReadonlyArray<ComposerImageAttachment>,
): void {
  for (const image of images) {
    revokeBlobPreviewUrl(image.previewUrl);
  }
}

export function collectUserMessageBlobPreviewUrls(message: ChatMessage): string[] {
  if (message.role !== "user" || !message.attachments) {
    return [];
  }
  const previewUrls: string[] = [];
  for (const attachment of message.attachments) {
    if (attachment.type !== "image") continue;
    if (!attachment.previewUrl || !attachment.previewUrl.startsWith("blob:")) continue;
    previewUrls.push(attachment.previewUrl);
  }
  return previewUrls;
}

/**
 * Indexes each user message for the timeline's revert triggers. Returns
 * `previous` when nothing changed: streaming deltas replace the message list
 * per token, and a new map would rebuild every timeline row's externals.
 */
export function buildRevertIndexByUserMessageId(
  messages: ReadonlyArray<Pick<ChatMessage, "id" | "role">>,
  previous: ReadonlyMap<ChatMessage["id"], number> | null = null,
): ReadonlyMap<ChatMessage["id"], number> {
  const next = new Map<ChatMessage["id"], number>();
  for (const message of messages) {
    if (message.role === "user") next.set(message.id, next.size);
  }
  if (previous === null || previous.size !== next.size) return next;
  for (const [id, index] of next) {
    if (previous.get(id) !== index) return next;
  }
  return previous;
}

const NO_PREVIEW_URLS: ReadonlyArray<string> = [];

/**
 * Server messages with blob preview handoffs applied and optimistic sends
 * appended. While the server list only streams text and the overlays are
 * unchanged, the result keeps the server list's structural identity and each
 * unchanged message object, so the timeline keeps reusing entries and rows.
 */
export function deriveTimelineMessages(input: {
  readonly serverMessages: ChatMessage[];
  readonly attachmentPreviewHandoffByMessageId: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly optimisticUserMessages: ReadonlyArray<ChatMessage>;
  readonly projectAttachmentPreviewHandoff: (
    message: ChatMessage,
    previewUrls: ReadonlyArray<string>,
  ) => ChatMessage;
}): ChatMessage[] {
  const { serverMessages, attachmentPreviewHandoffByMessageId: handoffs } = input;
  const withHandoff =
    Object.keys(handoffs).length === 0
      ? serverMessages
      : serverMessages.map((message) =>
          input.projectAttachmentPreviewHandoff(message, handoffs[message.id] ?? NO_PREVIEW_URLS),
        );
  let pendingMessages: ReadonlyArray<ChatMessage> = [];
  if (input.optimisticUserMessages.length > 0) {
    const serverIds = new Set(serverMessages.map((message) => message.id));
    pendingMessages = input.optimisticUserMessages.filter((message) => !serverIds.has(message.id));
  }
  const next = pendingMessages.length === 0 ? withHandoff : [...withHandoff, ...pendingMessages];
  return linkDerivedMessageList(serverMessages, next, [handoffs, ...pendingMessages]);
}

/**
 * `applyUserMessageAttachmentPreviewHandoff`, but a source message projected
 * with the same preview URLs returns the same object. Streaming re-runs the
 * projection per token, and a fresh copy would rebuild that message's row.
 */
export function createAttachmentPreviewHandoffProjector(): (
  message: ChatMessage,
  previewUrls: ReadonlyArray<string>,
) => ChatMessage {
  const projected = new WeakMap<
    ChatMessage,
    { readonly previewUrls: ReadonlyArray<string>; readonly message: ChatMessage }
  >();
  return (message, previewUrls) => {
    const cached = projected.get(message);
    if (
      cached &&
      cached.previewUrls.length === previewUrls.length &&
      cached.previewUrls.every((url, index) => url === previewUrls[index])
    ) {
      return cached.message;
    }
    const next = applyUserMessageAttachmentPreviewHandoff(message, previewUrls);
    projected.set(message, { previewUrls, message: next });
    return next;
  };
}

export function applyUserMessageAttachmentPreviewHandoff(
  message: ChatMessage,
  previewUrls: ReadonlyArray<string>,
): ChatMessage {
  if (message.role !== "user" || !message.attachments || previewUrls.length === 0) {
    return message;
  }

  let changed = false;
  let imageIndex = 0;
  const attachments = message.attachments.map((attachment) => {
    if (attachment.type !== "image") {
      return attachment;
    }
    const handoffPreviewUrl = previewUrls[imageIndex];
    imageIndex += 1;
    if (!handoffPreviewUrl || attachment.previewUrl === handoffPreviewUrl) {
      return attachment;
    }
    changed = true;
    const sourceUrl = attachment.sourceUrl ?? attachment.previewUrl;
    return {
      ...attachment,
      ...(sourceUrl ? { sourceUrl } : {}),
      previewUrl: handoffPreviewUrl,
    };
  });

  return changed ? { ...message, attachments } : message;
}

export type PendingTurnDispatchStatus =
  | "dispatching"
  | "awaiting-recovery"
  | "awaiting-user-action";

export interface PendingTurnDispatchRollback {
  replyTo?: import("@t3tools/contracts").AssistantResponseContext | null | undefined;
  prompt: string;
  mentions?: readonly import("../composer-editor-mentions").ComposerMention[];
  images: ComposerImageAttachment[];
  filePaths: string[];
  terminalContexts: TerminalContextDraft[];
  interactionMode: ProviderInteractionMode;
}

export interface PullRequestDialogState {
  initialReference: string | null;
  key: number;
}

export interface ProviderRuntimeInfoEntry {
  readonly label: string;
  readonly value: string;
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
        return;
      }
      reject(new Error("Could not read image data."));
    });
    reader.addEventListener("error", () => {
      reject(reader.error ?? new Error("Failed to read image."));
    });
    reader.readAsDataURL(file);
  });
}

export function readAttachedFileAbsolutePath(
  file: File,
  options: {
    isElectron: boolean;
    desktopBridge?: Pick<DesktopBridge, "getPathForFile"> | undefined;
  },
): string | undefined {
  const bridgedPath = options.desktopBridge?.getPathForFile?.(file);
  if (typeof bridgedPath === "string" && bridgedPath.length > 0) {
    return bridgedPath;
  }
  if (!options.isElectron) {
    return undefined;
  }
  const legacyPath = (file as File & { path?: string }).path;
  return typeof legacyPath === "string" && legacyPath.length > 0 ? legacyPath : undefined;
}

export const identityAbsolutePathNormalizer = (pathValue: string) => pathValue;

export function createCachedAbsolutePathComparisonNormalizer(
  normalizeAbsolutePathForComparison:
    | ((pathValue: string) => string | null | undefined)
    | undefined,
): (pathValue: string) => string | null | undefined {
  const cache = new Map<string, string | null | undefined>();
  return (pathValue: string) => {
    const cached = cache.get(pathValue);
    if (cached !== undefined || cache.has(pathValue)) {
      return cached;
    }
    const normalized = normalizeAbsolutePathForComparison?.(pathValue) ?? pathValue;
    cache.set(pathValue, normalized);
    return normalized;
  };
}

/**
 * User-facing warnings for path references that could not be attached. A missing
 * path means the platform could not expose one (no desktop bridge); an invalid path
 * was exposed but cannot be referenced. Shared by the composer and sidebar drops.
 */
export function attachedFileReferenceWarnings(result: {
  readonly missingPathCount: number;
  readonly invalidPathCount: number;
}): string[] {
  const warnings: string[] = [];
  if (result.missingPathCount > 0) {
    warnings.push("File attachments require the desktop app to resolve filesystem paths.");
  }
  if (result.invalidPathCount > 0) {
    warnings.push("Some file attachments could not be added.");
  }
  return warnings;
}

/**
 * Splits dropped or pasted files into those the platform can reference by path and
 * in-memory ones (clipboard screenshots, browser drops) that must be uploaded first.
 */
export function partitionAttachedFiles(
  files: ReadonlyArray<File>,
  options: {
    isElectron: boolean;
    desktopBridge?: Pick<DesktopBridge, "getPathForFile"> | undefined;
  },
): { withPath: File[]; pathless: File[] } {
  const withPath: File[] = [];
  const pathless: File[] = [];
  for (const file of files) {
    (readAttachedFileAbsolutePath(file, options) ? withPath : pathless).push(file);
  }
  return { withPath, pathless };
}

export function resolveAttachedFileReferencePaths(input: {
  files: ReadonlyArray<File>;
  isElectron: boolean;
  desktopBridge?: Pick<DesktopBridge, "getPathForFile"> | undefined;
  workspaceRoots: ReadonlyArray<string | null | undefined>;
  normalizeAbsolutePathForComparison?:
    | ((pathValue: string) => string | null | undefined)
    | undefined;
}): {
  filePaths: string[];
  missingPathCount: number;
  invalidPathCount: number;
} {
  let missingPathCount = 0;
  let invalidPathCount = 0;
  const filePaths: string[] = [];

  for (const file of input.files) {
    const absolutePath = readAttachedFileAbsolutePath(file, {
      isElectron: input.isElectron,
      desktopBridge: input.desktopBridge,
    });
    if (!absolutePath) {
      missingPathCount += 1;
      continue;
    }
    const referencePath = resolveAttachedFileReferencePath(absolutePath, input.workspaceRoots, {
      normalizeAbsolutePathForComparison: input.normalizeAbsolutePathForComparison,
    });
    if (!referencePath) {
      invalidPathCount += 1;
      continue;
    }
    filePaths.push(referencePath);
  }

  return {
    filePaths: normalizeAttachedFilePaths(filePaths),
    missingPathCount,
    invalidPathCount,
  };
}

export function buildFirstSendBootstrap(input: {
  repositoryPaths?: ReadonlyArray<string> | undefined;
  worktreeBranchName?: string | null;
  runSetupScript?: boolean | null;
  sharedFilesystemConfirmed?: boolean;
  isLocalDraftThread: boolean;
  projectId: ProjectId;
  projectCwd: string;
  projectModel: string | null | undefined;
  projectScripts: ProjectScript[];
  selectedModel: string | null | undefined;
  selectedModelSelection?: ModelSelection | undefined;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  thread: {
    branch: string | null;
    worktreePath: string | null;
    createdAt: string;
  };
  baseBranchForWorktree: string | null;
}): ThreadTurnStartBootstrap | undefined {
  const createThread = input.isLocalDraftThread
    ? {
        projectId: input.projectId,
        title: DEFAULT_NEW_THREAD_TITLE,
        model: input.selectedModel ?? input.projectModel ?? DEFAULT_MODEL_BY_PROVIDER.codex,
        ...(input.selectedModelSelection ? { modelSelection: input.selectedModelSelection } : {}),
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        branch: input.thread.branch,
        worktreePath: input.thread.worktreePath,
        ...(input.sharedFilesystemConfirmed ? { sharedFilesystemConfirmed: true } : {}),
        createdAt: input.thread.createdAt,
      }
    : undefined;
  const prepareWorktree = input.baseBranchForWorktree
    ? {
        projectCwd: input.projectCwd,
        baseBranch: input.baseBranchForWorktree,
        ...(input.repositoryPaths ? { repositoryPaths: input.repositoryPaths } : {}),
        // Without a chosen name the server names a placeholder from the first message.
        ...(input.worktreeBranchName
          ? { branch: input.worktreeBranchName, namingIntent: "explicit" as const }
          : {}),
        ...(input.runSetupScript !== null && input.runSetupScript !== undefined
          ? { runSetupScript: input.runSetupScript }
          : {}),
        requireWorktree: true,
      }
    : undefined;

  if (!createThread && !prepareWorktree) {
    return undefined;
  }

  const shouldRunSetupScript =
    prepareWorktree && (input.runSetupScript ?? Boolean(setupProjectScript(input.projectScripts)));

  return {
    ...(createThread ? { createThread } : {}),
    ...(prepareWorktree ? { prepareWorktree } : {}),
    ...(shouldRunSetupScript ? { runSetupScript: true } : {}),
  };
}

export function cloneComposerImageForRetry(
  image: ComposerImageAttachment,
): ComposerImageAttachment {
  if (typeof URL === "undefined" || !image.previewUrl.startsWith("blob:")) {
    return image;
  }
  try {
    return {
      ...image,
      previewUrl: URL.createObjectURL(image.file),
    };
  } catch {
    return image;
  }
}

/**
 * One value per provider kind. The explicit literal makes a new `ProviderKind` a compile
 * error here instead of a provider silently missing from driver-keyed model maps.
 */
export function mapProviderKinds<T>(fn: (provider: ProviderKind) => T): Record<ProviderKind, T> {
  return {
    codex: fn("codex"),
    claudeAgent: fn("claudeAgent"),
    cursor: fn("cursor"),
    opencode: fn("opencode"),
    grok: fn("grok"),
    antigravity: fn("antigravity"),
    muse: fn("muse"),
    acp: fn("acp"),
    pi: fn("pi"),
  };
}

type ModelPickerOptionWithCustomFlag = ModelPickerModelOption & {
  readonly isCustom?: boolean;
};

function readOptionalConfigStringArray(
  config: unknown,
  key: string,
): ReadonlyArray<string> | undefined {
  if (config === null || typeof config !== "object") {
    return undefined;
  }
  const value = (config as Record<string, unknown>)[key];
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((entry): entry is string => typeof entry === "string");
}

function getDefaultInstanceId(provider: ProviderKind) {
  return defaultInstanceIdForDriver(ProviderDriverKind.make(provider));
}

function getServerCustomModelsForProvider(
  serverSettings: Pick<ServerSettings, "providers" | "providerInstances"> | null | undefined,
  provider: ProviderKind,
): ReadonlyArray<string> {
  if (!serverSettings) {
    return [];
  }

  const defaultInstanceId = getDefaultInstanceId(provider);
  const instanceCustomModels = readOptionalConfigStringArray(
    serverSettings.providerInstances?.[defaultInstanceId]?.config,
    "customModels",
  );
  if (instanceCustomModels !== undefined) {
    return readCustomModels(serverSettings.providerInstances?.[defaultInstanceId]?.config).map(
      customModelSlug,
    );
  }

  return provider in serverSettings.providers
    ? serverSettings.providers[provider as keyof typeof serverSettings.providers].customModels.map(
        customModelSlug,
      )
    : [];
}

function getProviderCustomModelsForPicker(
  settings: {
    readonly customCodexModels: readonly string[];
    readonly customClaudeModels: readonly string[];
    readonly customGrokModels: readonly string[];
  },
  serverSettings: Pick<ServerSettings, "providers" | "providerInstances"> | null | undefined,
  provider: ProviderKind,
): ReadonlyArray<string> {
  const appCustomModels =
    provider === "codex"
      ? settings.customCodexModels
      : provider === "claudeAgent"
        ? settings.customClaudeModels
        : provider === "grok"
          ? settings.customGrokModels
          : [];
  const serverCustomModels = getServerCustomModelsForProvider(serverSettings, provider);
  return [...appCustomModels, ...serverCustomModels];
}

function getLiveProviderModels(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  provider: ProviderKind,
): ReadonlyArray<ServerProviderModel> {
  if (!providers || providers.length === 0) {
    return [];
  }
  const driver = ProviderDriverKind.make(provider);
  const defaultInstanceId = defaultInstanceIdForDriver(driver);
  return (
    providers.find((candidate) => candidate.instanceId === defaultInstanceId)?.models ??
    providers.find((candidate) => candidate.driver === driver)?.models ??
    []
  );
}

function toModelPickerOption(model: ServerProviderModel): ModelPickerOptionWithCustomFlag {
  return {
    ...(model.isUnlisted !== undefined ? { isUnlisted: model.isUnlisted } : {}),
    slug: model.slug,
    name: model.name,
    ...(model.shortName ? { shortName: model.shortName } : {}),
    ...(model.subProvider ? { subProvider: model.subProvider } : {}),
    ...(model.isCustom ? { isCustom: true } : {}),
  };
}

function getUnfilteredModelOptionsByProvider(
  settings: {
    customCodexModels: readonly string[];
    customClaudeModels: readonly string[];
    customGrokModels: readonly string[];
  },
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  serverSettings: Pick<ServerSettings, "providers" | "providerInstances"> | null | undefined,
  provider: ProviderKind,
): Array<ModelPickerOptionWithCustomFlag> {
  const liveModels = getLiveProviderModels(providers, provider);
  const liveModelsIncludeBuiltIns = liveModels.some((model) => !model.isCustom);
  const customModels = getProviderCustomModelsForPicker(settings, serverSettings, provider);
  const appOptions = getAppModelOptions(provider, customModels);
  const options: Array<ModelPickerOptionWithCustomFlag> = liveModelsIncludeBuiltIns
    ? liveModels.map(toModelPickerOption)
    : [...appOptions];

  const seen = new Set(options.map((option) => option.slug));
  for (const customOption of appOptions.filter((option) => option.isCustom)) {
    if (!seen.has(customOption.slug)) {
      seen.add(customOption.slug);
      options.push(customOption);
    }
  }
  return options;
}

export function getProviderDispatchModelsByProvider(
  settings: {
    customCodexModels: readonly string[];
    customClaudeModels: readonly string[];
    customGrokModels: readonly string[];
  },
  providers?: ReadonlyArray<ServerProvider> | null,
  serverSettings?: Pick<ServerSettings, "providers" | "providerInstances"> | null,
): Record<ProviderKind, ReadonlyArray<{ readonly slug: string }>> {
  return mapProviderKinds((provider) =>
    getUnfilteredModelOptionsByProvider(settings, providers, serverSettings, provider).map(
      ({ slug }) => ({ slug }),
    ),
  );
}

function applyPickerModelPreferences(
  provider: ProviderKind,
  models: ReadonlyArray<ModelPickerOptionWithCustomFlag>,
  settings: {
    readonly providerModelPreferences?: Readonly<
      Record<
        string,
        | {
            readonly hiddenModels: ReadonlyArray<string>;
            readonly modelOrder: ReadonlyArray<string>;
          }
        | undefined
      >
    >;
  },
): ReadonlyArray<ModelPickerModelOption> {
  const instanceId = getDefaultInstanceId(provider);
  const preferences = settings.providerModelPreferences?.[instanceId];
  const hiddenModels = new Set(preferences?.hiddenModels ?? []);
  return sortModelsForProviderInstance(
    models.filter((model) => model.isCustom || !hiddenModels.has(model.slug)),
    { modelOrder: preferences?.modelOrder ?? [] },
  ).map(({ isCustom: _isCustom, ...model }) => model);
}

export function getCustomModelOptionsByProvider(
  settings: {
    customCodexModels: readonly string[];
    customClaudeModels: readonly string[];
    customGrokModels: readonly string[];
    providerModelPreferences?: Readonly<
      Record<
        string,
        | {
            readonly hiddenModels: ReadonlyArray<string>;
            readonly modelOrder: ReadonlyArray<string>;
          }
        | undefined
      >
    >;
  },
  providers?: ReadonlyArray<ServerProvider> | null,
  serverSettings?: Pick<ServerSettings, "providers" | "providerInstances"> | null,
): Record<ProviderKind, ReadonlyArray<ModelPickerModelOption>> {
  return mapProviderKinds((provider) =>
    LEGACY_CATALOG_PROVIDERS.has(provider)
      ? applyPickerModelPreferences(
          provider,
          getUnfilteredModelOptionsByProvider(settings, providers, serverSettings, provider),
          settings,
        )
      : [],
  );
}

/**
 * Drivers whose default instance also lists the legacy driver-keyed catalog (app-level custom
 * models and the static fallback). The others list only what their instance reports, so a live
 * instance without models never offers a placeholder slug such as `acp-default`.
 */
const LEGACY_CATALOG_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "codex",
  "claudeAgent",
  "cursor",
  "opencode",
  "grok",
]);

/**
 * The model options every provider-instance picker shows (the composer and workflow slots):
 * each instance's own catalog, with the legacy driver-keyed options (app-level custom models
 * and the static fallback catalog) appended to that driver's default instance.
 */
export function getComposerModelOptionsByInstance(
  appSettings: Parameters<typeof getCustomModelOptionsByProvider>[0],
  catalogSettings: ModelCatalogSettings,
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  serverSettings?: Pick<ServerSettings, "providers" | "providerInstances"> | null,
): ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelPickerModelOption>> {
  const snapshots = providers ?? [];
  const legacyOptionsByProvider = getCustomModelOptionsByProvider(
    appSettings,
    snapshots,
    serverSettings,
  );
  const next = new Map(getCustomModelOptionsByInstance(catalogSettings, snapshots));
  for (const provider of snapshots) {
    if (provider.instanceId !== defaultInstanceIdForDriver(provider.driver)) continue;
    const legacyOptions: ReadonlyArray<ModelPickerModelOption> = isKnownProviderKind(
      provider.driver,
    )
      ? legacyOptionsByProvider[provider.driver as ProviderKind]
      : [];
    const instanceOptions = next.get(provider.instanceId) ?? [];
    const seen = new Set(instanceOptions.map((option) => option.slug));
    next.set(provider.instanceId, [
      ...instanceOptions,
      ...legacyOptions.filter((option) => !seen.has(option.slug)),
    ]);
  }
  return next;
}

export function resolveComposerPickerModel(input: {
  readonly provider: ProviderKind;
  readonly rawModel: string | null | undefined;
  readonly pickerOptions: ReadonlyArray<ModelPickerModelOption>;
  readonly providers?: ReadonlyArray<ServerProvider> | null;
}): string {
  const providerDriver = ProviderDriverKind.make(input.provider);
  const selectableModel = resolveSelectableModel(
    providerDriver,
    input.rawModel,
    input.pickerOptions,
  );
  if (selectableModel) return selectableModel;

  const serverDefault = getDefaultServerModel(input.providers ?? [], providerDriver);
  return (
    resolveSelectableModel(providerDriver, serverDefault, input.pickerOptions) ?? serverDefault
  );
}

/**
 * Reconciles the draft with the thread's persisted selection, so a thread
 * created elsewhere (upstream ports, scheduled tasks, another client) keeps its
 * effort instead of the composer dispatching the model default.
 *
 * Each selection is reconciled once: a later `null` draft is the user picking
 * the default, not a missing seed. A new selection replaces the draft only while
 * the draft still holds the previous seed; otherwise the user's choice wins.
 * Returns null when there is nothing to record.
 */
export function resolveThreadModelOptionsSeed(input: {
  readonly draftModelOptions: ProviderModelOptions | null;
  readonly selectedModel: string;
  readonly threadSelection: ModelSelection | null | undefined;
  readonly pickerOptions?: ReadonlyArray<{ slug: string; name: string }>;
  readonly selectedInstanceId: string;
  readonly selectedProvider: ProviderKind;
  readonly previous: ThreadModelOptionsSeedRecord | undefined;
}): {
  readonly seed: ProviderModelOptions | null;
  readonly record: ThreadModelOptionsSeedRecord;
} | null {
  const selection = input.threadSelection;
  if (!selection?.options?.length) return null;
  if (selection.instanceId !== input.selectedInstanceId) return null;
  if (
    selection.model !== input.selectedModel &&
    (input.selectedProvider !== "codex" ||
      resolveSelectableModel("codex", selection.model, input.pickerOptions ?? []) !==
        input.selectedModel)
  )
    return null;
  const key = JSON.stringify([selection.instanceId, selection.model, selection.options]);
  if (input.previous?.key === key) return null;
  const options = providerSelectionsToModelOptions(input.selectedProvider, selection.options);
  if (!options) return null;
  const draft = input.draftModelOptions;
  const follows = input.previous
    ? input.previous.options !== null && areProviderModelOptionsEqual(draft, input.previous.options)
    : draft === null;
  const inSync = follows || areProviderModelOptionsEqual(draft, options);
  return { seed: follows ? options : null, record: { key, options: inSync ? options : null } };
}

/** Seed inherited fallback options into the same draft the effort controls read.
 * The existing seed record distinguishes an untouched draft from a later default-effort reset.
 */
export function resolveComposerModelOptionsSeed(
  input: Parameters<typeof resolveThreadModelOptionsSeed>[0] & {
    readonly fallback: boolean;
    readonly requestedInstanceId: ProviderInstanceId | undefined;
    readonly selectedInstanceId: ProviderInstanceId;
    readonly projectSelection: ModelSelection | null | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: ModelCatalogSettings;
  },
): ReturnType<typeof resolveThreadModelOptionsSeed> {
  if (!input.fallback) return resolveThreadModelOptionsSeed(input);
  const selection = input.threadSelection?.options?.length
    ? input.threadSelection
    : input.projectSelection;
  // Inherit only from the instance the draft requested.
  if (!selection || selection.instanceId !== input.requestedInstanceId) return null;
  const options = resolveFallbackModelOptions({
    ...input,
    selectedDriver: ProviderDriverKind.make(input.selectedProvider),
    selection,
  });
  if (!options) return null;
  return resolveThreadModelOptionsSeed({
    ...input,
    threadSelection: {
      instanceId: input.selectedInstanceId,
      model: input.selectedModel,
      options,
    },
  });
}

export function resolveClaudeSubagentModel(
  rawModel: string | null | undefined,
  availableModels: ReadonlyArray<{ readonly slug: string }>,
): string {
  if (rawModel === CLAUDE_SUBAGENT_MODEL_INHERIT) {
    return CLAUDE_SUBAGENT_MODEL_INHERIT;
  }
  const normalizedModel = normalizeModelSlug(rawModel, "claudeAgent");
  return normalizedModel && availableModels.some((model) => model.slug === normalizedModel)
    ? normalizedModel
    : CLAUDE_SUBAGENT_MODEL_INHERIT;
}

function readRerouteString(payload: Record<string, unknown> | null, key: string): string | null {
  const value = payload?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function fastModeEntry(
  runtime: CompactRuntimeConfiguredActivityPayload | null,
): ProviderRuntimeInfoEntry | null {
  if (!runtime?.fastModeState) return null;
  const reason = refusedFastModeReason(runtime);
  return {
    label: "Fast mode",
    value: reason
      ? `${runtime.fastModeState} (${describeFastModeDisabledReason(reason)})`
      : runtime.fastModeState,
  };
}

export function deriveProviderRuntimeInfoEntries(input: {
  provider: ProviderKind | null;
  threadModel: string | null;
  configuredRuntime: CompactRuntimeConfiguredActivityPayload | null;
  rerouteActivity: Record<string, unknown> | null;
  activities?: readonly OrchestrationThreadActivity[];
  cliVersion: string | null;
  mcpSummary: string | null;
}): ProviderRuntimeInfoEntry[] {
  if (!input.provider) {
    return [];
  }

  if (input.provider === "claudeAgent") {
    return [
      input.configuredRuntime?.model
        ? { label: "Actual model", value: input.configuredRuntime.model }
        : null,
      input.configuredRuntime?.claudeCodeVersion
        ? { label: "Claude Code", value: input.configuredRuntime.claudeCodeVersion }
        : null,
      fastModeEntry(input.configuredRuntime),
      input.configuredRuntime?.effort
        ? { label: "Effort", value: input.configuredRuntime.effort }
        : null,
      input.configuredRuntime?.outputStyle
        ? { label: "Output", value: input.configuredRuntime.outputStyle }
        : null,
      input.configuredRuntime?.instructionContractVersion
        ? { label: "Contract", value: input.configuredRuntime.instructionContractVersion }
        : null,
      input.configuredRuntime?.instructionStrategy
        ? { label: "Instructions", value: input.configuredRuntime.instructionStrategy }
        : null,
      input.configuredRuntime?.sessionId
        ? { label: "Session", value: input.configuredRuntime.sessionId }
        : null,
      input.mcpSummary ? { label: "MCP", value: input.mcpSummary } : null,
      input.cliVersion ? { label: "CLI", value: input.cliVersion } : null,
    ].filter((entry): entry is ProviderRuntimeInfoEntry => entry !== null);
  }

  if (input.provider === "codex") {
    const { model: reportedModel, reroute } = resolveRuntimeModelReport(input);
    return [
      reportedModel
        ? { label: "Actual model", value: reportedModel }
        : input.threadModel
          ? { label: "Requested model", value: input.threadModel }
          : null,
      input.configuredRuntime?.instructionContractVersion
        ? { label: "Contract", value: input.configuredRuntime.instructionContractVersion }
        : null,
      input.configuredRuntime?.instructionStrategy
        ? { label: "Instructions", value: input.configuredRuntime.instructionStrategy }
        : null,
      readRerouteString(reroute, "fromModel")
        ? { label: "Rerouted from", value: readRerouteString(reroute, "fromModel")! }
        : null,
      readRerouteString(reroute, "reason")
        ? { label: "Reason", value: readRerouteString(reroute, "reason")! }
        : null,
      input.mcpSummary ? { label: "MCP", value: input.mcpSummary } : null,
      input.cliVersion ? { label: "CLI", value: input.cliVersion } : null,
    ].filter((entry): entry is ProviderRuntimeInfoEntry => entry !== null);
  }

  if (input.provider === "cursor") {
    return [
      input.configuredRuntime?.model
        ? { label: "Actual model", value: input.configuredRuntime.model }
        : input.threadModel
          ? { label: "Actual model", value: input.threadModel }
          : null,
      input.configuredRuntime?.reasoning
        ? { label: "Reasoning", value: input.configuredRuntime.reasoning }
        : null,
      input.configuredRuntime?.contextWindow
        ? { label: "Context", value: input.configuredRuntime.contextWindow }
        : null,
      fastModeEntry(input.configuredRuntime),
      input.configuredRuntime?.thinkingState
        ? { label: "Thinking", value: input.configuredRuntime.thinkingState }
        : null,
      input.configuredRuntime?.sessionId
        ? { label: "Session", value: input.configuredRuntime.sessionId }
        : null,
      input.mcpSummary ? { label: "MCP", value: input.mcpSummary } : null,
      input.cliVersion ? { label: "CLI", value: input.cliVersion } : null,
    ].filter((entry): entry is ProviderRuntimeInfoEntry => entry !== null);
  }

  return [];
}

export function deriveComposerSendState(options: {
  replyTo?: import("@t3tools/contracts").AssistantResponseContext | null | undefined;
  prompt: string;
  imageCount: number;
  filePathCount: number;
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
}): {
  trimmedPrompt: string;
  sendableTerminalContexts: TerminalContextDraft[];
  expiredTerminalContextCount: number;
  hasSendableContent: boolean;
} {
  const trimmedPrompt = stripInlineTerminalContextPlaceholders(options.prompt).trim();
  const sendableTerminalContexts = filterTerminalContextsWithText(options.terminalContexts);
  const expiredTerminalContextCount =
    options.terminalContexts.length - sendableTerminalContexts.length;
  return {
    trimmedPrompt,
    sendableTerminalContexts,
    expiredTerminalContextCount,
    hasSendableContent:
      Boolean(options.replyTo) ||
      trimmedPrompt.length > 0 ||
      options.imageCount > 0 ||
      options.filePathCount > 0 ||
      sendableTerminalContexts.length > 0,
  };
}

export function buildExpiredTerminalContextToastCopy(
  expiredTerminalContextCount: number,
  variant: "omitted" | "empty",
): { title: string; description: string } {
  const count = Math.max(1, Math.floor(expiredTerminalContextCount));
  const noun = count === 1 ? "Expired terminal context" : "Expired terminal contexts";
  if (variant === "empty") {
    return {
      title: `${noun} won't be sent`,
      description: "Remove it or re-add it to include terminal output.",
    };
  }
  return {
    title: `${noun} omitted from message`,
    description: "Re-add it if you want that terminal output included.",
  };
}

/** Imported histories have an instance id before they have a live session. */
export function providerKindForImportedThread(input: {
  instanceId: string | undefined;
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>;
  configured:
    | Readonly<Record<string, { readonly driver: ProviderDriverKind } | undefined>>
    | undefined;
}): ProviderKind | null {
  if (!input.instanceId) return null;
  const driver =
    input.providers.find((provider) => provider.instanceId === input.instanceId)?.driver ??
    input.configured?.[input.instanceId]?.driver;
  return Schema.is(ProviderKind)(driver) ? driver : null;
}
