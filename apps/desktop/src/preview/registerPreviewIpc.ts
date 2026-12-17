import {
  type DesktopPreviewColorScheme,
  PreviewAutomationClickInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationPressInput,
  PreviewAutomationScrollInput,
  PreviewAutomationTypeInput,
  PreviewAutomationWaitForInput,
  type PreviewViewportSize,
} from "@t3tools/contracts";
import { Option, Schema } from "effect";
import type { AppIpcRegistrar } from "../ipcRegistry";

export const PREVIEW_IPC_CHANNELS = {
  getConfig: "desktop-preview:get-config",
  createTab: "desktop-preview:create-tab",
  closeTab: "desktop-preview:close-tab",
  registerWebview: "desktop-preview:register-webview",
  navigate: "desktop-preview:navigate",
  goBack: "desktop-preview:go-back",
  goForward: "desktop-preview:go-forward",
  refresh: "desktop-preview:refresh",
  hardReload: "desktop-preview:hard-reload",
  openDevTools: "desktop-preview:open-devtools",
  pickElement: "desktop-preview:pick-element",
  cancelPickElement: "desktop-preview:cancel-pick-element",
  automationStatus: "desktop-preview:automation-status",
  automationSnapshot: "desktop-preview:automation-snapshot",
  automationClick: "desktop-preview:automation-click",
  automationType: "desktop-preview:automation-type",
  automationPress: "desktop-preview:automation-press",
  automationScroll: "desktop-preview:automation-scroll",
  automationEvaluate: "desktop-preview:automation-evaluate",
  automationWaitFor: "desktop-preview:automation-wait-for",
  automationCancel: "desktop-preview:automation-cancel",
  setNavigationPolicy: "desktop-preview:set-navigation-policy",
  captureThumbnail: "desktop-preview:capture-thumbnail",
  setViewport: "desktop-preview:set-viewport",
  setColorScheme: "desktop-preview:set-color-scheme",
  captureScreenshot: "desktop-preview:capture-screenshot",
  setArtifactRetention: "desktop-preview:set-artifact-retention",
  recordingStart: "desktop-preview:recording-start",
  recordingAppend: "desktop-preview:recording-append",
  recordingStop: "desktop-preview:recording-stop",
  recordingDiscard: "desktop-preview:recording-discard",
} as const;

export interface PreviewIpcOperations {
  readonly getConfig: () => unknown;
  readonly createTab: (tabId: string, defaults?: { zoomFactor: number; muted: boolean }) => unknown;
  readonly closeTab: (tabId: string) => unknown;
  readonly registerWebview: (tabId: string, webContentsId: number) => unknown;
  /** `agent` marks the navigation as agent-driven for the allowlist's redirect handling. */
  readonly navigate: (tabId: string, url: string, agent: boolean) => unknown;
  readonly goBack: (tabId: string) => unknown;
  readonly goForward: (tabId: string) => unknown;
  readonly refresh: (tabId: string) => unknown;
  readonly hardReload: (tabId: string) => unknown;
  readonly openDevTools: (tabId: string) => unknown;
  readonly pickElement: (tabId: string) => unknown;
  readonly cancelPickElement: (tabId: string) => unknown;
  readonly automationStatus: (tabId: string) => unknown;
  readonly automationSnapshot: (tabId: string, save?: boolean) => unknown;
  readonly automationClick: (tabId: string, input: PreviewAutomationClickInput) => unknown;
  readonly automationType: (tabId: string, input: PreviewAutomationTypeInput) => unknown;
  readonly automationPress: (tabId: string, input: PreviewAutomationPressInput) => unknown;
  readonly automationScroll: (tabId: string, input: PreviewAutomationScrollInput) => unknown;
  readonly automationEvaluate: (tabId: string, input: PreviewAutomationEvaluateInput) => unknown;
  readonly automationWaitFor: (tabId: string, input: PreviewAutomationWaitForInput) => unknown;
  readonly automationCancel: (tabId: string) => unknown;
  readonly setNavigationPolicy: (tabId: string, externalHosts: ReadonlyArray<string>) => unknown;
  readonly captureThumbnail: (tabId: string) => unknown;
  readonly setViewport: (tabId: string, viewport: PreviewViewportSize | null) => unknown;
  readonly setColorScheme: (tabId: string, colorScheme: DesktopPreviewColorScheme) => unknown;
  readonly captureScreenshot: (tabId: string, agent: boolean) => unknown;
  readonly setArtifactRetention: (days: number | null) => unknown;
  readonly recordingStart: (tabId: string, agent: boolean) => unknown;
  readonly recordingAppend: (recordingId: string, chunk: Uint8Array) => unknown;
  readonly recordingStop: (recordingId: string) => unknown;
  readonly recordingDiscard: (recordingId: string) => unknown;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} is invalid.`);
  }
  return value;
}

function automationInput<S extends Schema.Decoder<unknown>>(schema: S, input: unknown): S["Type"] {
  const parsed = Schema.decodeUnknownOption(schema)(input);
  if (Option.isNone(parsed)) throw new Error("Invalid preview automation input.");
  return parsed.value;
}

function replaceHandler(
  handleAppIpc: AppIpcRegistrar,
  channel: string,
  operationsForSender: (senderWebContentsId: number) => PreviewIpcOperations,
  handler: (operations: PreviewIpcOperations, ...args: unknown[]) => unknown,
): void {
  handleAppIpc(channel, "Preview controls", ({ event }, ...args: unknown[]) =>
    handler(operationsForSender(event.sender.id), ...args),
  );
}

export function registerPreviewIpc(
  handleAppIpc: AppIpcRegistrar,
  operationsForSender: (senderWebContentsId: number) => PreviewIpcOperations,
): void {
  const channels = PREVIEW_IPC_CHANNELS;
  replaceHandler(handleAppIpc, channels.getConfig, operationsForSender, (operations) =>
    operations.getConfig(),
  );
  replaceHandler(
    handleAppIpc,
    channels.createTab,
    operationsForSender,
    (operations, tabId, defaults) => {
      if (defaults !== undefined) {
        if (
          !defaults ||
          typeof defaults !== "object" ||
          !("zoomFactor" in defaults) ||
          typeof defaults.zoomFactor !== "number" ||
          defaults.zoomFactor < 0.25 ||
          defaults.zoomFactor > 3 ||
          !Number.isFinite(defaults.zoomFactor) ||
          !("muted" in defaults) ||
          typeof defaults.muted !== "boolean"
        )
          throw new Error("Invalid preview defaults.");
        return operations.createTab(nonEmptyString(tabId, "Preview tab id"), {
          zoomFactor: defaults.zoomFactor,
          muted: defaults.muted,
        });
      }
      return operations.createTab(nonEmptyString(tabId, "Preview tab id"));
    },
  );
  replaceHandler(handleAppIpc, channels.closeTab, operationsForSender, (operations, tabId) =>
    operations.closeTab(nonEmptyString(tabId, "Preview tab id")),
  );
  replaceHandler(
    handleAppIpc,
    channels.registerWebview,
    operationsForSender,
    (operations, tabId, webContentsId) => {
      if (
        typeof webContentsId !== "number" ||
        !Number.isInteger(webContentsId) ||
        webContentsId <= 0
      ) {
        return false;
      }
      return operations.registerWebview(nonEmptyString(tabId, "Preview tab id"), webContentsId);
    },
  );
  replaceHandler(
    handleAppIpc,
    channels.navigate,
    operationsForSender,
    (operations, tabId, url, options) =>
      operations.navigate(
        nonEmptyString(tabId, "Preview tab id"),
        nonEmptyString(url, "Preview URL"),
        typeof options === "object" &&
          options !== null &&
          (options as { agent?: unknown }).agent === true,
      ),
  );
  for (const [channel, operationName] of [
    [channels.goBack, "goBack"],
    [channels.goForward, "goForward"],
    [channels.refresh, "refresh"],
    [channels.hardReload, "hardReload"],
    [channels.openDevTools, "openDevTools"],
    [channels.pickElement, "pickElement"],
    [channels.cancelPickElement, "cancelPickElement"],
    [channels.automationStatus, "automationStatus"],
    [channels.automationCancel, "automationCancel"],
    [channels.captureThumbnail, "captureThumbnail"],
  ] as const) {
    replaceHandler(handleAppIpc, channel, operationsForSender, (operations, tabId) =>
      operations[operationName](nonEmptyString(tabId, "Preview tab id")),
    );
  }
  for (const [channel, operation] of [
    [channels.captureScreenshot, "captureScreenshot"],
    [channels.recordingStart, "recordingStart"],
  ] as const) {
    replaceHandler(handleAppIpc, channel, operationsForSender, (operations, tabId, agent) => {
      if (agent !== undefined && typeof agent !== "boolean")
        throw new Error("Invalid preview recording or screenshot request.");
      return operations[operation](nonEmptyString(tabId, "Preview tab id"), agent === true);
    });
  }
  replaceHandler(
    handleAppIpc,
    channels.setNavigationPolicy,
    operationsForSender,
    (operations, tabId, externalHosts) => {
      if (
        !Array.isArray(externalHosts) ||
        externalHosts.length > 200 ||
        !externalHosts.every((host) => typeof host === "string" && host.length <= 260)
      ) {
        return false;
      }
      return operations.setNavigationPolicy(
        nonEmptyString(tabId, "Preview tab id"),
        externalHosts as string[],
      );
    },
  );
  replaceHandler(
    handleAppIpc,
    channels.setArtifactRetention,
    operationsForSender,
    (operations, days) => {
      if (days !== null && (typeof days !== "number" || !Number.isInteger(days))) {
        throw new Error("Preview artifact retention is invalid.");
      }
      return operations.setArtifactRetention(days);
    },
  );
  replaceHandler(
    handleAppIpc,
    channels.automationSnapshot,
    operationsForSender,
    (operations, tabId, save) => {
      if (save !== undefined && typeof save !== "boolean")
        throw new Error("Invalid snapshot save flag");
      return operations.automationSnapshot(nonEmptyString(tabId, "Preview tab id"), save === true);
    },
  );
  replaceHandler(
    handleAppIpc,
    channels.automationClick,
    operationsForSender,
    (operations, tabId, input) =>
      operations.automationClick(
        nonEmptyString(tabId, "Preview tab id"),
        automationInput(PreviewAutomationClickInput, input),
      ),
  );
  replaceHandler(
    handleAppIpc,
    channels.automationType,
    operationsForSender,
    (operations, tabId, input) =>
      operations.automationType(
        nonEmptyString(tabId, "Preview tab id"),
        automationInput(PreviewAutomationTypeInput, input),
      ),
  );
  replaceHandler(
    handleAppIpc,
    channels.automationPress,
    operationsForSender,
    (operations, tabId, input) =>
      operations.automationPress(
        nonEmptyString(tabId, "Preview tab id"),
        automationInput(PreviewAutomationPressInput, input),
      ),
  );
  replaceHandler(
    handleAppIpc,
    channels.automationScroll,
    operationsForSender,
    (operations, tabId, input) =>
      operations.automationScroll(
        nonEmptyString(tabId, "Preview tab id"),
        automationInput(PreviewAutomationScrollInput, input),
      ),
  );
  replaceHandler(
    handleAppIpc,
    channels.automationEvaluate,
    operationsForSender,
    (operations, tabId, input) =>
      operations.automationEvaluate(
        nonEmptyString(tabId, "Preview tab id"),
        automationInput(PreviewAutomationEvaluateInput, input),
      ),
  );
  replaceHandler(
    handleAppIpc,
    channels.automationWaitFor,
    operationsForSender,
    (operations, tabId, input) =>
      operations.automationWaitFor(
        nonEmptyString(tabId, "Preview tab id"),
        automationInput(PreviewAutomationWaitForInput, input),
      ),
  );
  replaceHandler(
    handleAppIpc,
    channels.setViewport,
    operationsForSender,
    (operations, tabId, viewport) => {
      if (viewport === null) {
        return operations.setViewport(nonEmptyString(tabId, "Preview tab id"), null);
      }
      if (!viewport || typeof viewport !== "object") return false;
      const candidate = viewport as Partial<PreviewViewportSize>;
      if (
        typeof candidate.width !== "number" ||
        typeof candidate.height !== "number" ||
        typeof candidate.revision !== "number"
      ) {
        return false;
      }
      return operations.setViewport(nonEmptyString(tabId, "Preview tab id"), {
        width: candidate.width,
        height: candidate.height,
        revision: candidate.revision,
      });
    },
  );
  replaceHandler(
    handleAppIpc,
    channels.setColorScheme,
    operationsForSender,
    (operations, tabId, colorScheme) => {
      if (colorScheme !== "system" && colorScheme !== "light" && colorScheme !== "dark") {
        return false;
      }
      return operations.setColorScheme(
        nonEmptyString(tabId, "Preview tab id"),
        colorScheme as DesktopPreviewColorScheme,
      );
    },
  );
  replaceHandler(
    handleAppIpc,
    channels.recordingAppend,
    operationsForSender,
    (operations, recordingId, chunk) => {
      const bytes: Uint8Array | null =
        chunk instanceof ArrayBuffer
          ? new Uint8Array(chunk)
          : ArrayBuffer.isView(chunk)
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice()
            : null;
      if (!bytes) throw new Error("Preview recording chunk is invalid.");
      return operations.recordingAppend(nonEmptyString(recordingId, "Preview recording id"), bytes);
    },
  );
  replaceHandler(
    handleAppIpc,
    channels.recordingStop,
    operationsForSender,
    (operations, recordingId) =>
      operations.recordingStop(nonEmptyString(recordingId, "Preview recording id")),
  );
  replaceHandler(
    handleAppIpc,
    channels.recordingDiscard,
    operationsForSender,
    (operations, recordingId) =>
      operations.recordingDiscard(nonEmptyString(recordingId, "Preview recording id")),
  );
}
