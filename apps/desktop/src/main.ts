import "./stdioErrors";
import { createDesktopProcessMetrics } from "./desktopProcessMetrics";
import { systemLocale } from "./systemLocale";
import { installKeepAwake } from "./keepAwake/install";
import { registerHtmlPreviewIpc } from "./htmlPreview";
import { registerActiveHtmlFilePreview } from "./activeHtmlFilePreview";
import {
  appZoomMenu,
  selectAppZoomWindow,
  zoomAppContents,
  type AppZoomDirection,
} from "./appZoom";
import {
  desktopCloseWindowItem,
  desktopRuntimeName,
  desktopWindowMenu,
  selectAppMenuWindow,
  selectReloadContents,
} from "./windowMenu";
import {
  BackendOutputTail,
  STARTUP_FAILURE_RESTART_ATTEMPTS,
  STARTUP_RECOVERY_RELEASES_URL,
  resolveStartupRecoveryOffer,
  startupRecoveryAction,
  startupRecoveryHtml,
  type BackendStartupFailure,
} from "./startupRecovery";
import {
  createEmbeddedFrameNavigationGuard,
  installAppFramePermissionPolicy,
  isAppRendererUrl,
} from "./appFramePolicy";
import { createDesktopCliInstaller } from "./cliCommand";
import { compileCachePreloadArgs } from "./compileCachePreload";
import { offerApplicationsMove, createBootstrapGate } from "./startupInstallation";
import { createUpdatePoller } from "./updatePoller";
import { getUpdateErrorMessage } from "./updateErrors";
import { recoverUpdateSession, restoreUpdateWindows } from "./updateRecovery";
import { createUpdaterInstallerAdapter } from "./updateInstallerAdapter";
import { createUpdateInstaller } from "./updateInstall";
import { assertUpdateCaller } from "./updateIpc";
import {
  APP_ICON_ARGUMENT,
  APP_ICON_CHANGED_CHANNEL,
  createAppIconController,
  createDockChoicePublisher,
  readAppIconState,
  readDockStartedAt,
  registerAppIconIpc,
  writeAppIconState,
  type AppIconController,
} from "./appIcon";
import { APP_BUNDLE_ID } from "@t3tools/shared/appIdentity";
import { revealSenderWindow } from "./revealWindow";
import { createUpdateController } from "./updateController";
import { hasCachedUpdate } from "./updateCache";
import { isDebPackage } from "./linuxPackage";
import { initializeUpdatePreferences, writeUpdatePreferences } from "./updateChannel";
import { consumeUpdateInstallMarker, writeUpdateInstallMarker } from "./updateInstallMarker";
import { migrateUserData } from "./userDataMigration";
import {
  hostBackendLauncher,
  requireProfileBackendLauncher,
  resolveProfileBackendLauncher,
  HOST_BACKEND_STOP_GRACE_MS,
  type BackendLaunch,
  type ProfileBackendLauncher,
} from "./profileBackendLauncher";
import {
  resolveVmLaunchAssets,
  vmBackendLauncher,
  VmSlotReservations,
} from "./vm/vmBackendLauncher";
import { VM_REFUSED_EXIT_CODE, VM_STOP_FAILED_EXIT_CODE } from "./vm/vmSupervisor";
import { isLinuxVmProfile, profileExecutionEnvironment } from "@t3tools/shared/profileExecution";
import { computerHostMetadata } from "@t3tools/shared/computerExecution";
import {
  assertFileActionCaller,
  MAC_REVEAL_TIMEOUT_MS,
  macRevealFailureMessage,
  macRevealLaunch,
  registerDesktopFileActions,
} from "./fileActions";
import { createAppIpcRegistrar } from "./ipcRegistry";
import { profilePreviewPartition } from "./profileRuntime";
import { CaptureShortcut } from "./snapShot/CaptureShortcut";
import { captureBoundedPage } from "./preview/capture";
import { withPreviewWake } from "./preview/previewWake";
import { capturePreviewSnapshotPage } from "./preview/snapshotScript";
import { PreviewPicker } from "./preview/PreviewPicker";
import { previewLocationPromptOptions } from "./preview/locationPrompt";
import {
  PreviewAutomationControl,
  PreviewDiagnostics,
  assertSnapshotResponseSize,
  boundSnapshotPageData,
  chunkTypedText,
  encodeBoundedPreviewImage,
  taggedAutomationError,
  type PreviewAutomationCheckpoint,
} from "./preview/automationControl";
import { pathToFileURL } from "node:url";
import { installGuestControls } from "./preview/guestControls";
import { BrowserProfiles, browserProfileAllowsAgents } from "./preview/BrowserProfiles";
import { BrowserImport } from "./browserImport/BrowserImport";
import {
  createDeferredNavigationStopper,
  gatePreviewRequests,
} from "./preview/previewNavigationGuard";
import { registerPreviewWindowOpen } from "./preview/previewWindowOpen";
import { installAgentDownloadHandler } from "./preview/agentDownloads";
import { installPreviewPermissionPolicy } from "./preview/previewPermissions";
import { createPreviewPasskeys, signedWebAuthnEntitlements } from "./preview/Passkeys";
import { PASSKEY_BRIDGE_ARGUMENT } from "./preview/GuestProtocol";
import { captureMacWindow } from "./snapShot/MacSnapShot";
import { profileStateDir } from "@t3tools/shared/profilePaths";
import { closeWindowsForQuit } from "./quitPreflight";
import { classifyQuitRequest, makeQuitStallTracker, type QuitRequestDecision } from "./quitStall";
import { startShutdownSpan, waitForShutdownCleanup, withShutdownSpan } from "./shutdownTrace";
import { resolveLinuxDisableFeaturesSwitch } from "./linuxColorManager";
import { createDesktopTheme } from "./desktopTheme";
import { installDesktopAttention } from "./desktopAttention";
import {
  computerBackgroundGate,
  computerCertificationStatus,
  chromeControlCertified,
  verifyCodexChromeAdoption,
} from "./computer/certification";
import {
  COMPUTER_BACKGROUND_CAPABILITY,
  COMPUTER_SHARED_APP_CAPABILITY,
  type ComputerBackgroundStatus,
} from "@t3tools/contracts";
import { ComputerHelperClient } from "./computer/ComputerHelperClient";
import { ComputerLeaseAuthority } from "./computer/ComputerLeaseAuthority";
import { ComputerController } from "./computer/ComputerController";
import { computerScreenshotThumbnail } from "./computer/computerThumbnail";
import { ComputerOverlay } from "./computer/ComputerOverlay";
import { ComputerConsentAuthority } from "./computer/ComputerConsentAuthority";
import { ComputerConsentStore } from "./computer/ComputerConsentStore";
import { ComputerGrantAuthority } from "./computer/ComputerGrantAuthority";
import {
  IntegrationConsentStore,
  fileConsentIo,
  keychainConsentKey,
} from "./computer/IntegrationConsentStore";
import { ComputerHostChannel } from "./computer/ComputerHostChannel";
import { BrowserOpenAuthority } from "./browser/BrowserOpenAuthority";
import {
  createInAppBrowserOpenPrompt,
  createNativeBrowserOpenPrompt,
} from "./browser/BrowserOpenPrompt";
import { registerBrowserOpenIpc } from "./browser/registerBrowserOpenIpc";
import { appMainFrameProfile } from "./appRendererCaller";
import { getSafeExternalUrl, getSafeShellExternalUrl } from "./browser/externalUrl";
import { ChromeProcessSupervisor } from "./computer/ChromeProcessSupervisor";
import { isIntegrationCertified } from "@t3tools/shared/providerIntegrationCertification";
import { registerComputerIpc } from "./computer/registerComputerIpc";
import { applyComputerPause } from "./computer/computerPause";
import { capturePermissions, openComputerPermissionSettings } from "./computer/permissions";
import { clickPreviewGuest, hasPendingPreviewInput } from "./preview/guestFocus";
import type { ProfileRecord } from "@t3tools/contracts";
import { desktopDefaultProfile, readDesktopProfiles } from "./profileRegistryRead";
import {
  PromptLinkInbox,
  promptLinkInArgv,
  promptLinkSchemeFor,
  entryScriptInArgv,
  protocolClientRegistration,
} from "./promptLinkInbox";
import {
  profilePartition,
  profileWindowArguments,
  singleProfileOpen,
  ensureProfileConnection,
  ensureProfileBackend,
  isProfileBackendRunning,
  waitForProfileBackend,
  BACKEND_HEALTHY_RESET_MS,
  monitorBackendHealth,
  planBackendRestart,
  MAX_ACTIVE_PROFILE_BACKENDS,
} from "./profileRuntime";
import { profilesRootDir } from "@t3tools/shared/profilePaths";
import { composeNativeWindowTitle } from "./windowTitle";
import * as ChildProcess from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { releasePreviewCaptures } from "./preview/capture";
import {
  fitsConnectedDisplay,
  persistMainWindowPlacement,
  readMainWindowPlacement,
  showMainWindowWhenReady,
} from "./mainWindowBounds";

import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  globalShortcut,
  systemPreferences,
  Menu,
  nativeImage,
  nativeTheme,
  protocol,
  Notification,
  safeStorage,
  screen,
  shell,
  session as electronSession,
  webContents as electronWebContents,
} from "electron";
import type { MenuItemConstructorOptions } from "electron";
import * as Effect from "effect/Effect";
import type {
  DesktopPreviewRecordingFrame,
  DesktopPreviewTabState,
  DesktopTheme,
  DesktopUpdateActionResult,
  DesktopUpdateState,
  PreviewAutomationClickInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationPressInput,
  PreviewAutomationScrollInput,
  PreviewAutomationSnapshot,
  PreviewAutomationActionGeometry,
  PreviewAutomationStatus,
  PreviewAutomationTypeInput,
  PreviewAutomationWaitForInput,
  PreviewAnnotationPayload,
  PreviewAnnotationRect,
} from "@t3tools/contracts";
import { autoUpdater } from "electron-updater";

import type { ContextMenuItem } from "@t3tools/contracts";
import { NetService } from "@t3tools/shared/Net";
import { RotatingFileSink } from "@t3tools/shared/logging";
import {
  isLoopbackPreviewHost,
  normalizePreviewUrl,
  validatePreviewHostPatterns,
} from "@t3tools/shared/preview";
import { killProcessTreeAsync } from "@t3tools/shared/processTree";
import { buildDesktopBackendEnv, resolveDesktopStateDirConfig } from "./backendEnv";
import {
  authorizeDesktopBackendRequestHeaders,
  DESKTOP_BACKEND_REQUEST_FILTER,
  getDesktopBackendWebSocketUrl,
  getDesktopBackendHttpOrigin,
} from "./backendRequestAuth";
import { showDesktopConfirmDialog } from "./confirmDialog";
import { syncShellEnvironment } from "./syncShellEnvironment";
import { getAutoUpdateDisabledReason, shouldBroadcastDownloadProgress } from "./updateState";
import { readDesktopImageActionBytes, saveDesktopImageDownload } from "./imageActions";
import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadProgress,
  reduceDesktopUpdateStateOnInstallFailure,
  claimRecentInstall,
} from "./updateMachine";
import { normalizeDesktopUpdateReleaseNotes } from "./updateReleaseNotes";
import { f5GitHubFeedOptions } from "./updateGitHubProvider";
import { isArm64HostRunningIntelBuild, resolveDesktopRuntimeInfo } from "./runtimeArch";
import { formatErrorMessage, loadPreviewURL } from "./previewNavigationErrors";
import { PreviewRuntime, type PreviewTabEntry } from "./preview/PreviewRuntime";
import { fetchPreviewFaviconDataUrl } from "./preview/previewFavicon";
import { registerPreviewIpc } from "./preview/registerPreviewIpc";
import { MainRendererCrashRecovery, mainRendererCrashScreenUrl } from "./rendererCrashRecovery";
import { normalizeThreadIdForDesktopWindow, rendererUrlForThread } from "./rendererWindowUrl";
import {
  DESKTOP_NOTIFICATION_ACTIVATIONS_AVAILABLE_CHANNEL,
  DESKTOP_NOTIFICATION_SHOW_CHANNEL,
  DESKTOP_NOTIFICATION_TAKE_ACTIVATIONS_CHANNEL,
  DesktopNotificationRegistry,
  parseDesktopNotificationInput,
} from "./desktopNotifications";
import { resolveContextMenuPopupPosition } from "./contextMenuPosition";
import { buildContextMenuTemplate } from "./contextMenuTemplate";
import { createWindowWithOptionalControl } from "./optionalAppControl";
import {
  takeAppActivations,
  completeAppActivation,
  type AppActivationEntry,
} from "./appActivationQueue";
import { startDesktopAppControl, type DesktopAppRequest } from "@t3tools/shared/desktopAppControl";
import {
  PICK_FOLDER_CHANNEL,
  CONFIRM_CHANNEL,
  SET_THEME_CHANNEL,
  CONTEXT_MENU_CHANNEL,
  READ_CLIPBOARD_TEXT_CHANNEL,
  COPY_IMAGE_CHANNEL,
  DOWNLOAD_IMAGE_CHANNEL,
  OPEN_EXTERNAL_CHANNEL,
  OPEN_THREAD_WINDOW_CHANNEL,
  MAX_DESKTOP_WINDOWS,
  OPEN_THREAD_WINDOW_MIN_INTERVAL_MS,
  MENU_ACTION_CHANNEL,
  TRACKPAD_SCROLL_CHANNEL,
  UPDATE_STATE_CHANNEL,
  UPDATE_GET_STATE_CHANNEL,
  UPDATE_DOWNLOAD_CHANNEL,
  UPDATE_INSTALL_CHANNEL,
  UPDATE_CHECK_CHANNEL,
  UPDATE_SET_CHANNEL_CHANNEL,
  UPDATE_CLAIM_RECENT_INSTALL_CHANNEL,
  PREVIEW_RECORDING_FRAME_CHANNEL,
  PREVIEW_STATE_CHANNEL,
  PREVIEW_TAB_SCOPE_SEPARATOR,
  PREVIEW_WEBVIEW_PREFERENCES,
  PREVIEW_DEFAULT_ZOOM_FACTOR,
  PREVIEW_CAPTURE_MAX_EDGE_PX,
  PREVIEW_CAPTURE_MAX_PIXELS,
  PREVIEW_AUTOMATION_MAX_EVALUATION_BYTES,
  PREVIEW_AUTOMATION_EVALUATE_DEFAULT_TIMEOUT_MS,
  PREVIEW_AUTOMATION_WAIT_INTERVAL_MS,
  PREVIEW_AUTOMATION_PRINTABLE_KEY_PATTERN,
  PREVIEW_AUTOMATION_SUPPORTED_PUNCTUATION_KEYS,
  PREVIEW_AUTOMATION_SUPPORTED_NAMED_KEYS,
} from "./main/desktopConstants";

const shellEnvironmentStartedAt = performance.now();
let shellEnvironmentPrepared = false;
/** Resolves with the capture's duration; the log sink opens later, so bootstrap logs it. */
const shellEnvironmentReady = syncShellEnvironment().then((prepared) => {
  shellEnvironmentPrepared = prepared;
  return performance.now() - shellEnvironmentStartedAt;
});
/** Main windows awaiting their first composer-ready marker, by renderer id. */
const windowCreatedAtByWebContentsId = new Map<number, number>();
const lastOpenThreadWindowAtByRenderer = new Map<number, number>();
const lastPreviewStateEmissionByTabId = new Map<
  string,
  {
    readonly ownerWebContentsId: number;
    readonly stateKey: string;
    readonly faviconDataUrl: string | null;
  }
>();
const STATE_DIR_CONFIG = resolveDesktopStateDirConfig(process.env);
const STATE_DIR = STATE_DIR_CONFIG.stateDir;
const DESKTOP_SCHEME = "t3";
const ROOT_DIR = Path.resolve(__dirname, "../../..");
const isDevelopment = Boolean(process.env.VITE_DEV_SERVER_URL);
const APP_DISPLAY_NAME = isDevelopment ? "F5 (Dev)" : "F5";
const APP_USER_MODEL_ID = APP_BUNDLE_ID;
const USER_DATA_DIR_NAME = isDevelopment ? "f5-dev" : "f5";
const LEGACY_USER_DATA_DIR_NAMES = isDevelopment
  ? ["T3 Code (Dev)", "t3code-dev"]
  : ["T3 Code (Alpha)", "t3code"];
const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,40}$/i;
const COMMIT_HASH_DISPLAY_LENGTH = 12;
const LOG_DIR = Path.join(STATE_DIR, "logs");
const LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
const LOG_FILE_MAX_FILES = 10;
const APP_RUN_ID = Crypto.randomBytes(6).toString("hex");
const AUTO_UPDATE_STARTUP_DELAY_MS = 15_000;
const AUTO_UPDATE_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;

type DesktopUpdateErrorContext = DesktopUpdateState["errorContext"];

let mainWindow: BrowserWindow | null = null;
let keepAwake: Awaited<ReturnType<typeof installKeepAwake>> | undefined;
interface BackendRuntime {
  profile: ProfileRecord;
  backendProcess: ChildProcess.ChildProcess | null;
  backendPort: number;
  backendAuthToken: string;
  backendWsUrl: string;
  restartAttempt: number;
  restartTimer: ReturnType<typeof setTimeout> | null;
  /** Cancels the current process generation's sustained-health monitor. */
  cancelHealthMonitor: (() => void) | null;
  stopped: boolean;
  outputTail: BackendOutputTail;
  startupReady: boolean;
  /**
   * The profile's port reaches this incarnation. Readiness checks carry the auth token, so
   * none is sent before it: a VM's port stays free until its forward is up.
   */
  backendReachable: boolean;
  /** When this incarnation's startup last reported progress (epoch ms, 0 for never). */
  startupProgressAt: number;
  recoveryWindow: BrowserWindow | null;
  startupFailure: BackendStartupFailure | null;
}
const makeBackendRuntime = (profile: ProfileRecord): BackendRuntime => ({
  profile,
  backendProcess: null,
  backendPort: 0,
  backendAuthToken: "",
  backendWsUrl: "",
  restartAttempt: 0,
  restartTimer: null,
  cancelHealthMonitor: null,
  stopped: false,
  outputTail: new BackendOutputTail(),
  startupReady: false,
  backendReachable: false,
  startupProgressAt: 0,
  recoveryWindow: null,
  startupFailure: null,
});
const defaultBackend = makeBackendRuntime(desktopDefaultProfile(STATE_DIR));
const lastStartupErrorPath = (profileId: string) =>
  Path.join(profilesRootDir(STATE_DIR), `last-startup-error-${profileId}.json`);
/**
 * Host profiles always have a launcher. Linux VM profiles get one only behind the hidden
 * experiment flag, on Apple silicon, with Lima, the backend archive and a pinned image;
 * otherwise they are refused, never rerouted to the host.
 */
const vmLaunchAssets = resolveVmLaunchAssets({
  env: process.env,
  platform: process.platform,
  arch: process.arch,
  resourcesPath: process.resourcesPath ?? "",
  packaged: app.isPackaged,
  appVersion: app.getVersion(),
});
if (!vmLaunchAssets.ok && process.env.F5_EXPERIMENTAL_LINUX_VM === "1")
  console.warn(`[desktop] Linux VM profiles unavailable: ${vmLaunchAssets.reason}`);
const backendLaunchers: Partial<Record<"host" | "linux-vm", ProfileBackendLauncher>> = {
  host: hostBackendLauncher({ platform: process.platform, executable: process.execPath }),
  ...(vmLaunchAssets.ok
    ? {
        "linux-vm": vmBackendLauncher({
          platform: process.platform,
          executable: process.execPath,
          supervisorEntry: Path.join(__dirname, "vmSupervisorEntry.js"),
          stateDir: STATE_DIR,
          assets: vmLaunchAssets.assets,
          startupErrorPath: lastStartupErrorPath,
        }),
      }
    : {}),
};
const backends = new Map<string, BackendRuntime>([[defaultBackend.profile.id, defaultBackend]]);
const vmSlots = new VmSlotReservations();
/**
 * VM profiles whose supervisor ended while Lima may still run their VM (a failed shutdown,
 * or a supervisor killed after its grace). They keep their VM slot until a later supervisor
 * of the same profile exits after a confirmed shutdown.
 */
const strandedVms = new Set<string>();
const profileByWebContentsId = new Map<number, string>();
function profileWindows(profileId: string): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter(
    (window) =>
      !window.isDestroyed() && profileByWebContentsId.get(window.webContents.id) === profileId,
  );
}
const desktopNotifications = new DesktopNotificationRegistry({
  create: ({ icon, requireInteraction, ...input }) =>
    new Notification({
      ...input,
      ...(requireInteraction && process.platform === "win32" ? { timeoutType: "never" } : {}),
      // macOS always shows the app icon; Windows and Linux show the status glyph.
      ...(icon && process.platform !== "darwin"
        ? { icon: nativeImage.createFromDataURL(icon) }
        : {}),
    }),
  // Resolved at click time; `openProfile` is declared further down.
  openProfile: (profileId) => openProfile(profileId),
  // `openProfile` focuses the profile's first window or creates one, so after it resolves the
  // focused window of the profile is the one it brought forward.
  selectWindow: (profileId) => {
    const windows = profileWindows(profileId);
    const focused = BrowserWindow.getFocusedWindow();
    const chosen = windows.find((window) => window === focused) ?? windows[0];
    return chosen ? chosen.webContents.id : null;
  },
  announce: (profileId, webContentsId) => {
    for (const window of profileWindows(profileId))
      if (webContentsId === null || window.webContents.id === webContentsId)
        window.webContents.send(DESKTOP_NOTIFICATION_ACTIVATIONS_AVAILABLE_CHANNEL);
  },
  log: (message) => writeDesktopLogHeader(sanitizeLogValue(message)),
});
const browserOpenWindows = {
  window: (profileId: string) =>
    BrowserWindow.getAllWindows().find(
      (window) =>
        !window.isDestroyed() && profileByWebContentsId.get(window.webContents.id) === profileId,
    ),
  profileName: (profileId: string) => backends.get(profileId)?.profile.name ?? profileId,
};
const browserOpenPrompt = createInAppBrowserOpenPrompt({
  ...browserOpenWindows,
  // The card must not pull F5 in front of the app the user is typing in.
  openProfile: (profileId) => openProfile(profileId, { activate: false }),
  attention: (profileId, host) => {
    const bounce = app.dock?.bounce("informational");
    // Held until the request settles, so the click handler survives garbage collection.
    let notice: Notification | undefined;
    if (Notification.isSupported()) {
      notice = new Notification({
        title: `Open ${host} in browser?`,
        body: `Requested by a terminal or agent in ${browserOpenWindows.profileName(profileId)}.`,
      });
      notice.on("click", () => {
        void openProfile(profileId);
      });
      notice.show();
    }
    return () => {
      if (bounce !== undefined) app.dock?.cancelBounce(bounce);
      notice?.close();
    };
  },
  native: createNativeBrowserOpenPrompt({
    ...browserOpenWindows,
    openProfile: (profileId) => openProfile(profileId),
    show: (owner, options) => dialog.showMessageBox(owner, options),
  }),
});
const browserOpenAuthority = new BrowserOpenAuthority({
  prompt: browserOpenPrompt.prompt,
  waitingChanged: browserOpenPrompt.waitingChanged,
  open: (url) => shell.openExternal(url, { activate: true }),
  copy: (url) => clipboard.writeText(url),
});
const appRendererWebContentsIds = new Set<number>();
const authenticatedSessions = new Set<Electron.Session>();
const registeredDesktopSessions = new Set<Electron.Session>();
function runtimeForRenderer(id: number): BackendRuntime {
  const profileId = profileByWebContentsId.get(id);
  const runtime = profileId ? backends.get(profileId) : undefined;
  if (!runtime) throw new Error("Renderer does not own a profile.");
  return runtime;
}
/** Consent answers come only from an F5 app main frame on the app origin. */
function authorizeAppMainFrame(event: Electron.IpcMainInvokeEvent, purpose: string): string {
  return appMainFrameProfile(event, {
    registered: (id) => appRendererWebContentsIds.has(id),
    // A profile counts only while its backend runtime exists, as in `runtimeForRenderer`.
    profile: (id) => {
      const profileId = profileByWebContentsId.get(id);
      return profileId && backends.has(profileId) ? profileId : undefined;
    },
    expectedOrigin: appRendererOrigin(),
    purpose,
  });
}
function appRendererOrigin(): string {
  return isDevelopment ? new URL(mainRendererUrl()).origin : `${DESKTOP_SCHEME}://app`;
}
let computerSystem:
  | {
      helper: ComputerHelperClient;
      controller: ComputerController;
      channel: ComputerHostChannel;
      overlay: ComputerOverlay;
      supervisor: ChromeProcessSupervisor;
    }
  | undefined;
function initializeComputerSystem(): void {
  const root = app.isPackaged
    ? Path.join(process.resourcesPath, "native")
    : Path.resolve(
        __dirname,
        "../dist-native",
        `${process.platform === "darwin" ? "mac" : "win"}-${process.arch}`,
      );
  const helper = new ComputerHelperClient(
    root,
    Path.join(root, process.platform === "win32" ? "f5-computer-helper.exe" : "f5-computer-helper"),
  );
  const lease = new ComputerLeaseAuthority(Date.now, {
    shareApps: () => helper.capabilities().includes(COMPUTER_SHARED_APP_CAPABILITY),
    profileName: (profileId) => backends.get(profileId)?.profile.name,
  });
  const overlay = new ComputerOverlay();
  const nativeStatus = () => {
    const gate = computerCertificationStatus(
      process.platform,
      app.isPackaged,
      process.env.F5_COMPUTER_CONTROL_DEV,
    );
    if (!gate.available) return gate;
    const native = helper.status();
    if (process.platform === "darwin") {
      const permissions = capturePermissions();
      const missing: Array<"screen-recording" | "accessibility"> = [];
      if (!permissions.screen) missing.push("screen-recording");
      if (!permissions.accessibility) missing.push("accessibility");
      if (native.available && missing.length)
        return {
          available: false as const,
          reason: "missing-permissions" as const,
          missing,
          detail: "Helper permissions are not attributed to F5.",
        };
      if (!native.available && native.reason === "missing-permissions" && !missing.length)
        return { ...native, detail: "Helper permissions are not attributed to F5." };
    }
    return native;
  };
  const status = () => ({ ...nativeStatus(), ...computerHostMetadata(process.platform) });
  // Desktop + helper half of background availability; each backend adds its own capability.
  const backgroundStatus = (): ComputerBackgroundStatus => {
    const gate = computerBackgroundGate(
      process.platform,
      app.isPackaged,
      process.env.F5_COMPUTER_BACKGROUND_DEV,
    );
    if (!gate.available) return gate;
    const current = status();
    if (!current.available)
      return {
        available: false,
        reason: current.reason === "monitor-unhealthy" ? "monitor-unhealthy" : "permissions",
      };
    if (!helper.capabilities().includes(COMPUTER_BACKGROUND_CAPABILITY))
      return { available: false, reason: "peer-capability" };
    return { available: true };
  };
  // Settings show why background control is unavailable on this desktop.
  const rendererStatus = () => {
    const current = status();
    return current.available ? { ...current, background: backgroundStatus() } : current;
  };
  const controller = new ComputerController(lease, helper, overlay, {
    f5Pids: () => [process.pid, ...app.getAppMetrics().map((metric) => metric.pid)],
    f5BundlePath:
      process.platform === "darwin"
        ? Path.resolve(Path.dirname(process.execPath), "../..")
        : Path.dirname(process.execPath),
    platform: process.platform === "win32" ? "win32" : "darwin",
    activity: (profileId, activity) =>
      computerSystem?.channel.send(profileId, { type: "activity", activity }),
    thumbnail: computerScreenshotThumbnail,
    paused: (holder, cause) => {
      computerSystem?.channel.cancelSessionAccess(
        holder.profileId,
        holder.threadId,
        holder.sessionGeneration,
      );
      computerSystem?.channel.send(holder.profileId, {
        type: "pauseChanged",
        threadId: holder.threadId,
        paused: true,
      });
      if (cause === "kill-switch")
        computerSystem?.channel.send(holder.profileId, {
          type: "killSwitch",
          threadId: holder.threadId,
          sessionGeneration: holder.sessionGeneration,
          turnId: holder.turnId,
        });
    },
    backgroundAvailable: () => backgroundStatus().available,
    cooperationEnabled: (profileId) =>
      computerSystem?.channel.cooperationCapable(profileId) ?? false,
    targetYielded: (holder, appId) => {
      if (computerSystem?.channel.cooperationCapable(holder.profileId))
        computerSystem.channel.send(holder.profileId, {
          type: "targetYielded",
          threadId: holder.threadId,
          sessionGeneration: holder.sessionGeneration,
          ...(appId ? { appId } : {}),
        });
    },
    foregroundContinued: (previous, next) =>
      computerSystem?.channel.execution.continueTakeover(
        previous,
        next,
        computerSystem.channel.incarnation(previous.profileId),
      ),
    executionState: (profileId, update) =>
      computerSystem?.channel.sendExecutionState(profileId, update),
    log: (message) => writeDesktopLogHeader(sanitizeLogValue(message)),
    takeoverValid: (holder) =>
      computerSystem?.channel.execution.validTakeover(
        holder,
        computerSystem.channel.incarnation(holder.profileId),
      ) ?? false,
    holderStopped: (holder) =>
      computerSystem?.channel.execution.revokeTakeovers(
        (receipt) => receipt.profileId === holder.profileId && receipt.threadId === holder.threadId,
      ),
  });
  const killChord =
    process.platform === "darwin" ? "Control+Command+Escape" : "Control+Alt+Shift+F12";
  // One owner-aware registration covers native holders, the Chrome lease and a pending
  // takeover. Returns false when the chord could not be registered.
  let killChordRegistered = false;
  // "Always allow" for a profile's Codex Chrome sessions, owned by main and signed with a
  // key only the keychain releases to F5.
  const consentKey = keychainConsentKey(
    Path.join(app.getPath("userData"), "computer", "integration-consent.key"),
    {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain),
      decrypt: (encrypted) => safeStorage.decryptString(encrypted),
    },
  );
  const integrationConsents = new IntegrationConsentStore(
    fileConsentIo(Path.join(app.getPath("userData"), "computer", "integration-consent.json")),
    consentKey,
  );
  const computerConsents = new ComputerConsentStore(
    fileConsentIo(Path.join(app.getPath("userData"), "computer", "remembered-consent.json")),
    consentKey,
  );
  const computerGrants = new ComputerGrantAuthority(
    process.platform === "win32" ? "win32" : "darwin",
    computerConsents,
  );
  // Provider-integration children are registered here so main can stop them and observe
  // their exit without the (possibly frozen) profile server.
  const supervisor = new ChromeProcessSupervisor({
    statePath: Path.join(app.getPath("userData"), "computer", "chrome-recovery.json"),
    registered: () => {
      // The emergency shortcut must cover every live integration process.
      if (!syncKillChord()) throw new Error("The computer-control kill shortcut is unavailable.");
    },
    exited: (registration) => {
      computerSystem?.channel.processExited(registration);
      syncKillChord();
    },
    recoveryChanged: () => computerSystem?.channel.publishChrome(),
  });
  const syncKillChord = (): boolean => {
    const chromeHolder = computerSystem?.channel.chrome.current() ?? null;
    const needed =
      lease.holders().length > 0 ||
      lease.pendingTakeover() !== null ||
      chromeHolder !== null ||
      supervisor.registrations().length > 0;
    if (!needed) {
      if (killChordRegistered) globalShortcut.unregister(killChord);
      killChordRegistered = false;
      return true;
    }
    if (killChordRegistered) return true;
    try {
      killChordRegistered = globalShortcut.register(killChord, () => {
        controller.stop("kill-switch");
        // Invalidate synchronously and stop every registered integration group here;
        // the server is told afterwards, but nothing depends on it answering.
        const chrome = computerSystem?.channel.chrome.interrupt("emergency") ?? [];
        // Idle integrations (Codex holds the lease only per call) are stopped too; their
        // generations stay invalidated in main until the user resumes the thread.
        const stopped = supervisor.stop(() => true, "emergency");
        const threads = new Map<
          string,
          { profileId: string; threadId: string; generation: string }
        >();
        for (const entry of [
          ...chrome.map((holder) => ({
            profileId: holder.profileId,
            threadId: holder.threadId,
            generation: holder.sessionGeneration,
          })),
          ...stopped.map((registration) => ({
            profileId: registration.profileId,
            threadId: registration.threadId,
            generation: registration.sessionGeneration,
          })),
        ])
          threads.set(`${entry.profileId}\0${entry.threadId}\0${entry.generation}`, entry);
        for (const { profileId, threadId, generation } of threads.values()) {
          computerSystem?.channel.send(profileId, { type: "pauseChanged", threadId, paused: true });
          computerSystem?.channel.send(profileId, {
            type: "chromeInterrupted",
            threadId,
            sessionGeneration: generation,
          });
        }
      });
    } catch {
      killChordRegistered = false;
    }
    return killChordRegistered;
  };
  const channel = new ComputerHostChannel(
    controller,
    status,
    (profileId, request) => {
      if (!Notification.isSupported()) return;
      // Held by the registry so the click survives garbage collection; the latest request
      // replaces an older one still on screen.
      desktopNotifications.show(profileId, {
        id: `computer-access:${Date.now()}`,
        tag: "computer-access",
        target: { kind: "none" },
        title: "Computer access requested",
        body:
          request.kind === "chrome-setup"
            ? "An agent wants to change a browser's native messaging setup."
            : request.kind === "chrome-session"
              ? "An agent wants to use a provider browser or computer integration."
              : request.kind === "session-actions"
                ? "An agent wants permission to control approved apps."
                : request.kind === "foreground-takeover"
                  ? `An agent wants the foreground in ${request.takeover?.appName ?? "an app"}.`
                  : `An agent wants to use ${request.apps.map((app) => app.name).join(", ")}.`,
      });
    },
    {
      certified: (provider) => chromeControlCertified(provider),
      builtinCertified: () =>
        isIntegrationCertified("codex-computer", process.platform, process.arch),
      supervisor,
      verifyAdoption: (parentPid, runtimePid) => verifyCodexChromeAdoption(parentPid, runtimePid),
      alwaysAllowed: (profileId, integration) =>
        integrationConsents.allowed(profileId, integration),
      changed: () => {
        if (!syncKillChord()) throw new Error("The computer-control kill shortcut is unavailable.");
      },
      log: (message) => writeDesktopLogHeader(sanitizeLogValue(message)),
    },
    computerGrants,
    {
      consents: computerConsents,
      profileName: (profileId) => backends.get(profileId)?.profile.name,
      grantForgetFailed: (_profileId, message) =>
        dialog.showErrorBox("Could not forget this app", message),
      ...(process.platform === "darwin"
        ? {
            openExternalUrl: (
              profileId: string,
              url: string,
              options?: { preapproved?: boolean },
            ) => browserOpenAuthority.request(profileId, url, options),
            cancelBrowserOpen: (profileId: string) => browserOpenAuthority.cancelProfile(profileId),
          }
        : {}),
      notificationAvailable: () => Notification.isSupported(),
      notification: (profileId, payload) => {
        if (!Notification.isSupported()) return false;
        // The renderer navigates in place when it takes the activation; no full reload.
        return desktopNotifications.show(profileId, {
          id: payload.id,
          tag: payload.id,
          title: payload.title,
          body: payload.body,
          target: payload.threadId
            ? { kind: "thread", threadId: payload.threadId }
            : { kind: "scheduled", taskId: payload.taskId },
        });
      },
      background: backgroundStatus,
      advertiseBackground: computerBackgroundGate(
        process.platform,
        app.isPackaged,
        process.env.F5_COMPUTER_BACKGROUND_DEV,
      ).available,
    },
  );
  computerSystem = { helper, controller, channel, overlay, supervisor };
  lease.subscribe(() => {
    channel.publishLeases();
    if (syncKillChord()) return;
    // Without the emergency shortcut neither native control nor a takeover may proceed.
    // Registration only fails on the first need, so a lone reservation is all there is to undo;
    // other threads' observations keep running.
    lease.cancelTakeover();
    if (lease.holders().length > 0) controller.stop("paused");
  });
  let lastComputerStatus = "";
  helper.onEvent((message) => {
    if (message.type !== "status" && message.type !== "hello") return;
    const currentStatus = status();
    const serialized = JSON.stringify([currentStatus, backgroundStatus()]);
    if (serialized === lastComputerStatus) return;
    lastComputerStatus = serialized;
    // Helper unavailability stops every native holder and any pending takeover.
    if (!currentStatus.available && (lease.holders().length > 0 || lease.pendingTakeover()))
      controller.stop();
    channel.broadcastStatus();
    for (const id of appRendererWebContentsIds)
      electronWebContents.fromId(id)?.send("desktop-computer:status-changed", rendererStatus());
  });
  const consent = new ComputerConsentAuthority({
    remembered: true,
    cooperative: (profileId) => channel.cooperationCapable(profileId),
    platform: process.platform === "win32" ? "win32" : "darwin",
    request: (profileId, answer) => channel.accessRequest(profileId, answer),
    answer: (profileId, answer, policies) => channel.answerAccess(profileId, answer, policies),
    show: (profileId, options) => {
      const parent = BrowserWindow.getAllWindows().find(
        (window) =>
          appRendererWebContentsIds.has(window.webContents.id) &&
          profileByWebContentsId.get(window.webContents.id) === profileId,
      );
      return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
    },
    alwaysAllow: (profileId, integration) => {
      integrationConsents.allow(profileId, integration);
      channel.answerPendingAlwaysAllowed(profileId);
    },
  });
  registerComputerIpc(ipcMain, {
    computerConsents: {
      list: (profileId) => channel.rememberedConsents(profileId),
      revoke: (profileId, record) => channel.revokeRemembered(profileId, record),
    },
    integrationConsents: {
      list: (profileId) => integrationConsents.list(profileId),
      revoke: (profileId, integration) => integrationConsents.revoke(profileId, integration),
    },
    authorize: (event) => authorizeAppMainFrame(event, "Computer controls"),
    status: rendererStatus,
    retry: () => {
      if (
        computerCertificationStatus(
          process.platform,
          app.isPackaged,
          process.env.F5_COMPUTER_CONTROL_DEV,
        ).available
      )
        helper.retry();
    },
    answer: (profile, answer) => consent.review(profile, answer),
    pause: (profileId, threadId, paused) =>
      applyComputerPause({ controller, channel, consent, supervisor }, profileId, threadId, paused),
    // A waiting thread's Stop pauses only the holder it waits for, even in another profile.
    // Pausing only removes agent power; resuming stays with the holder's own profile.
    stopHolder: async (profileId, token) => {
      const target = channel.resolveBlocker(profileId, token);
      if (!target) return false;
      writeDesktopLogHeader(
        sanitizeLogValue(
          `computer: profile=${profileId} stopped the holder profile=${target.profileId} thread=${target.threadId}`,
        ),
      );
      await applyComputerPause(
        { controller, channel, consent, supervisor },
        target.profileId,
        target.threadId,
        true,
      );
      return true;
    },
  });
  if (
    computerCertificationStatus(
      process.platform,
      app.isPackaged,
      process.env.F5_COMPUTER_CONTROL_DEV,
    ).available
  )
    helper.start();
}
let isQuitting = false;
const quitStall = makeQuitStallTracker();
/** Set while the update installer closes windows and cleans up for its own quit. */
let updateInstallOwnsQuit = false;
function beginQuitting(): void {
  isQuitting = true;
  quitStall.begin();
}

let aboutCommitHashCache: string | null | undefined;
let desktopLogSink: RotatingFileSink | null = null;
let backendLogSink: RotatingFileSink | null = null;
let restoreStdIoCapture: (() => void) | null = null;

let destructiveMenuIconCache: Electron.NativeImage | null | undefined;
const previewRuntime = new PreviewRuntime({
  stateDirectory: STATE_DIR,
  defaultZoomFactor: PREVIEW_DEFAULT_ZOOM_FACTOR,
  getWebContents: (tabId) => getPreviewWebContents(tabId),
  emitRecordingFrame: emitPreviewRecordingFrame,
  onTabStateChanged: (tabId) => emitPreviewState(tabId),
});
const previewLinkTargets = new Map<number, "system" | "preview">();
const browserSelection = new Map<number, string>();
let lastCaptureOwner: number | undefined;
const browserStores = new Map<string, { profiles: BrowserProfiles; imports: BrowserImport }>();
function browserStore(ownerId: number) {
  const runtime = runtimeForRenderer(ownerId);
  let store = browserStores.get(runtime.profile.id);
  if (!store) {
    const profiles = new BrowserProfiles(
      profileStateDir(STATE_DIR, runtime.profile),
      runtime.profile.id,
      async (partition) => {
        const session = electronSession.fromPartition(partition);
        await session.clearStorageData();
        await session.clearCache();
        await session.cookies.flushStore();
      },
      profilePreviewPartition(runtime.profile),
      (partition) =>
        [...previewTabs.values()].some((tab) => tab.partition === partition) ||
        electronWebContents
          .getAllWebContents()
          .some(
            (contents) =>
              !contents.isDestroyed() &&
              contents.session === electronSession.fromPartition(partition) &&
              ["webview", "window"].includes(contents.getType()),
          ),
    );
    store = {
      profiles,
      imports: new BrowserImport(profiles, (partition) => electronSession.fromPartition(partition)),
    };
    browserStores.set(runtime.profile.id, store);
  }
  if (!browserSelection.has(ownerId)) {
    void store.profiles
      .config()
      .then((value) => {
        if (!browserSelection.has(ownerId)) browserSelection.set(ownerId, value.id);
      })
      .catch(() => undefined);
  }
  return store;
}
const previewTabs = previewRuntime.tabs;
const previewAutomationControl = new PreviewAutomationControl();
const previewDiagnostics = new PreviewDiagnostics();
interface PreviewRecordingOwnership {
  readonly agent: boolean;
  readonly ownerWebContentsId: number;
  readonly scopedTabId: string;
}
const previewRecordingOwnerById = new Map<string, PreviewRecordingOwnership>();

function scopedPreviewTabId(ownerWebContentsId: number, tabId: string): string {
  return `${ownerWebContentsId}${PREVIEW_TAB_SCOPE_SEPARATOR}${tabId}`;
}

function clientPreviewTabId(scopedTabId: string): string {
  const separatorIndex = scopedTabId.indexOf(PREVIEW_TAB_SCOPE_SEPARATOR);
  return separatorIndex === -1 ? scopedTabId : scopedTabId.slice(separatorIndex + 1);
}

function forgetPreviewRecordingOwners(
  predicate: (ownership: PreviewRecordingOwnership) => boolean,
): void {
  for (const [recordingId, ownership] of previewRecordingOwnerById) {
    if (predicate(ownership)) previewRecordingOwnerById.delete(recordingId);
  }
}

async function resetRendererOwnedPreviewResources(ownerWebContentsId: number): Promise<void> {
  await previewRuntime.resetRendererOwnedResources(ownerWebContentsId);
  forgetPreviewRecordingOwners((ownership) => ownership.ownerWebContentsId === ownerWebContentsId);
}

const desktopRuntimeInfo = resolveDesktopRuntimeInfo({
  platform: process.platform,
  processArch: process.arch,
  runningUnderArm64Translation: app.runningUnderARM64Translation === true,
});
const initialUpdateState = (): DesktopUpdateState =>
  createInitialDesktopUpdateState(app.getVersion(), desktopRuntimeInfo);

function logTimestamp(): string {
  return new Date().toISOString();
}

function logScope(scope: string): string {
  return `${scope} run=${APP_RUN_ID}`;
}

function sanitizeLogValue(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function writeDesktopLogHeader(message: string): void {
  if (!desktopLogSink) return;
  desktopLogSink.write(`[${logTimestamp()}] [${logScope("desktop")}] ${message}\n`);
}

function writeBackendSessionBoundary(phase: "START" | "END", details: string): void {
  if (!backendLogSink) return;
  const normalizedDetails = sanitizeLogValue(details);
  backendLogSink.write(
    `[${logTimestamp()}] ---- APP SESSION ${phase} run=${APP_RUN_ID} ${normalizedDetails} ----\n`,
  );
}

function getSafePreviewUrl(
  rawUrl: unknown,
  externalHosts: ReadonlyArray<string> = [],
): string | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return null;
  }

  try {
    return normalizePreviewUrl(rawUrl, { externalHosts });
  } catch {
    return null;
  }
}

function previewTabExternalHosts(tabId: string): ReadonlyArray<string> {
  return lookupPreviewTabEntry(tabId)?.externalHosts ?? [];
}

function hostOfUrl(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * A click or agent navigation can start its page load after the action returns; loads
 * that start in this window keep agent provenance until they settle, however slow.
 */
const AGENT_NAVIGATION_GRACE_MS = 10_000;
const locationPromptsByGuest = new WeakMap<Electron.WebContents, AbortController>();

function markAgentNavigation(tabId: string): void {
  const entry = lookupPreviewTabEntry(tabId);
  if (entry) {
    entry.agentNavigationUntil = Date.now() + AGENT_NAVIGATION_GRACE_MS;
    entry.agentNetworkRestricted = true;
  }
  const guest = getPreviewWebContents(tabId);
  if (guest) locationPromptsByGuest.get(guest)?.abort();
}

/** Agent-driven navigations are blocked with `external-blocked`, never handed to the system browser. */
function isAgentPreviewNavigation(tabId: string): boolean {
  if (previewAutomationControl.isActive(tabId)) return true;
  const entry = lookupPreviewTabEntry(tabId);
  return (
    entry?.agentNetworkRestricted === true ||
    entry?.agentNavigationActive === true ||
    (entry?.agentNavigationUntil ?? 0) > Date.now()
  );
}

function recordBlockedAgentNavigation(tabId: string, url: string): void {
  const entry = lookupPreviewTabEntry(tabId);
  if (entry) entry.blockedHost = hostOfUrl(url) ?? url;
}

/** Fails an automation action when the tab is showing a page outside the allowed sites. */
function requireAllowedPreviewPage(tabId: string, guest: Electron.WebContents): void {
  requireAgentBrowserProfile(tabId);
  const entry = lookupPreviewTabEntry(tabId);
  const blockedHost = entry?.blockedHost;
  if (entry && blockedHost) {
    entry.blockedHost = null;
    throw taggedAutomationError(
      "PreviewAutomationNavigationBlockedError",
      `Navigation to ${blockedHost} was blocked because it is not in the allowed sites list.`,
    );
  }
  const url = guest.getURL();
  if (!url || url === "about:blank") return;
  if (!getSafePreviewUrl(url, previewTabExternalHosts(tabId))) {
    throw taggedAutomationError(
      "PreviewAutomationNavigationBlockedError",
      `The preview is showing ${hostOfUrl(url) ?? "a page"}, which is not in the allowed sites list.`,
    );
  }
}

function requireAgentBrowserProfile(tabId: string): void {
  if (lookupPreviewTabEntry(tabId)?.browserProfileAllowsAgents !== true)
    throw new Error("Enable agent access for this browser profile in Settings before using it.");
}

function getSafeTheme(rawTheme: unknown): DesktopTheme | null {
  if (rawTheme === "light" || rawTheme === "dark" || rawTheme === "system") {
    return rawTheme;
  }

  return null;
}

function lookupPreviewTabEntry(tabId: unknown): PreviewTabEntry | null {
  return previewRuntime.lookupTab(tabId);
}

function ensurePreviewTabEntry(tabId: unknown): PreviewTabEntry | null {
  return previewRuntime.ensureTab(tabId);
}

function getPreviewWebContents(tabId: unknown): Electron.WebContents | null {
  const entry = lookupPreviewTabEntry(tabId);
  if (!entry?.webContentsId) {
    return null;
  }
  const guest = electronWebContents.fromId(entry.webContentsId);
  if (!guest || guest.isDestroyed() || !isPreviewGuestWebContents(guest)) {
    return null;
  }
  return guest;
}

function previewStateFromWebContents(
  tabId: string,
  guest: Electron.WebContents | null,
): DesktopPreviewTabState {
  const entry = lookupPreviewTabEntry(tabId);
  const url = guest && !guest.isDestroyed() ? guest.getURL() : "";
  const title = guest && !guest.isDestroyed() ? guest.getTitle() : "";
  const isLoading = guest && !guest.isDestroyed() ? guest.isLoadingMainFrame() : false;
  return {
    tabId: clientPreviewTabId(tabId),
    webContentsId: guest && !guest.isDestroyed() ? guest.id : null,
    navStatus:
      url.length === 0 || url === "about:blank"
        ? { kind: "Idle" }
        : isLoading
          ? { kind: "Loading", url, title }
          : { kind: "Success", url, title },
    canGoBack: guest && !guest.isDestroyed() ? guest.canGoBack() : false,
    canGoForward: guest && !guest.isDestroyed() ? guest.canGoForward() : false,
    muted: entry?.muted ?? false,
    zoomFactor: entry?.zoomFactor ?? PREVIEW_DEFAULT_ZOOM_FACTOR,
    colorScheme: entry?.colorScheme ?? "system",
    faviconDataUrl: entry?.faviconDataUrl ?? null,
    ...(entry?.viewport ? { viewport: entry.viewport } : {}),
    updatedAt: new Date().toISOString(),
  };
}

function setPreviewMuted(tabId: string, muted: boolean): void {
  const entry = previewTabs.get(tabId);
  if (!entry) return;
  entry.muted = muted;
  getPreviewWebContents(tabId)?.setAudioMuted(muted);
  emitPreviewState(tabId);
}
function setPreviewZoom(tabId: string, factor: number): void {
  const entry = previewTabs.get(tabId);
  if (!entry) return;
  entry.zoomFactor = factor;
  getPreviewWebContents(tabId)?.setZoomFactor(factor);
  emitPreviewState(tabId);
}
function isPreviewGuestWebContents(guest: Electron.WebContents): boolean {
  if (guest.isDestroyed() || guest.getType() !== "webview") {
    return false;
  }
  const hostWebContents = guest.hostWebContents;
  if (!hostWebContents || hostWebContents.isDestroyed()) return false;
  const profileId = profileByWebContentsId.get(hostWebContents.id);
  const runtime = profileId ? backends.get(profileId) : undefined;
  if (
    !runtime ||
    ![...previewRuntime.tabs.values()].some(
      (entry) =>
        entry.ownerWebContentsId === hostWebContents.id &&
        entry.partition &&
        guest.session === electronSession.fromPartition(entry.partition),
    )
  )
    return false;
  const owner = BrowserWindow.fromWebContents(hostWebContents);
  return owner !== null && !owner.isDestroyed();
}

function previewOwnerWebContents(tabId: string): Electron.WebContents | null {
  const entry = lookupPreviewTabEntry(tabId);
  if (entry?.ownerWebContentsId) {
    const owner = electronWebContents.fromId(entry.ownerWebContentsId);
    if (owner && !owner.isDestroyed()) return owner;
  }
  const guest = getPreviewWebContents(tabId);
  const host = guest?.hostWebContents ?? null;
  return host && !host.isDestroyed() ? host : null;
}

function emitPreviewRecordingFrame(frame: DesktopPreviewRecordingFrame): void {
  previewOwnerWebContents(frame.tabId)?.send(PREVIEW_RECORDING_FRAME_CHANNEL, {
    ...frame,
    tabId: clientPreviewTabId(frame.tabId),
  });
}

function emitPreviewState(tabId: string): void {
  const guest = getPreviewWebContents(tabId);
  const state = previewStateFromWebContents(tabId, guest);
  const owner = previewOwnerWebContents(tabId);
  if (!owner) return;
  const { faviconDataUrl = null, updatedAt, ...stableState } = state;
  const stateKey = JSON.stringify(stableState);
  const previous = lastPreviewStateEmissionByTabId.get(tabId);
  const ownerChanged = previous?.ownerWebContentsId !== owner.id;
  const faviconChanged = ownerChanged || previous?.faviconDataUrl !== faviconDataUrl;
  if (!ownerChanged && previous?.stateKey === stateKey && !faviconChanged) return;

  const emittedState: DesktopPreviewTabState = faviconChanged
    ? state
    : { ...stableState, updatedAt };
  owner.send(PREVIEW_STATE_CHANNEL, clientPreviewTabId(tabId), emittedState);
  lastPreviewStateEmissionByTabId.set(tabId, {
    ownerWebContentsId: owner.id,
    stateKey,
    faviconDataUrl,
  });
}

function registerPreviewWebContents(tabId: string, webContentsId: number): boolean {
  const guest = electronWebContents.fromId(webContentsId);
  if (!guest || guest.isDestroyed() || !isPreviewGuestWebContents(guest)) {
    return false;
  }
  const entry = ensurePreviewTabEntry(tabId);
  if (!entry) {
    return false;
  }
  if (entry.ownerWebContentsId !== guest.hostWebContents?.id) {
    return false;
  }
  if (entry.webContentsId === webContentsId) {
    emitPreviewState(tabId);
    return true;
  }
  for (const removeListener of entry.removeListeners) {
    removeListener();
  }
  entry.removeListeners = [];
  entry.ownerWebContentsId = guest.hostWebContents?.id ?? null;
  entry.webContentsId = webContentsId;
  entry.removeListeners.push(previewPasskeys.attachGuest(guest));
  previewPasskeys.installSessionHandlers(guest.session);
  installAgentDownloadHandler(guest.session, {
    // Each profile keeps its own downloads; sessions can outlive the guest that installed this.
    directoryFor: (sourceId) => {
      const hostId = electronWebContents.fromId(sourceId)?.hostWebContents?.id;
      const profileId = hostId === undefined ? undefined : profileByWebContentsId.get(hostId);
      const runtime = profileId ? backends.get(profileId) : undefined;
      return runtime
        ? Path.join(profileStateDir(STATE_DIR, runtime.profile), "preview-downloads")
        : undefined;
    },
    isAgentDriven: (sourceId) =>
      [...previewTabs.entries()].some(
        ([candidateTabId, candidate]) =>
          candidate.webContentsId === sourceId && isAgentPreviewNavigation(candidateTabId),
      ),
  });
  // Preserve the new-tab zoom default rather than inheriting an unrelated guest zoom.

  const owner = guest.hostWebContents ? BrowserWindow.fromWebContents(guest.hostWebContents) : null;
  if (owner) {
    const popups = registerPreviewWindowOpen(
      guest,
      owner,
      (url) => {
        const id = owner.webContents.id;
        if (previewLinkTargets.get(id) === "preview")
          owner.webContents.send("desktop-preview:open-link", url);
        else void shell.openExternal(url);
      },
      (delta) => {
        const currentEntry = lookupPreviewTabEntry(tabId);
        if (currentEntry)
          currentEntry.popupCount = Math.max(0, (currentEntry.popupCount ?? 0) + delta);
      },
      {
        isAgentNavigation: () => isAgentPreviewNavigation(tabId),
        isAllowedUrl: (url) => getSafePreviewUrl(url, previewTabExternalHosts(tabId)) !== null,
        onBlocked: (url) => recordBlockedAgentNavigation(tabId, url),
        get passkeys() {
          return previewPasskeys.bridgeEnabled
            ? {
                preload: Path.join(__dirname, "preview", "guestPreload.js"),
                additionalArguments: [PASSKEY_BRIDGE_ARGUMENT],
                onCreated: (child: BrowserWindow) => {
                  const detach = previewPasskeys.attachGuest(child.webContents);
                  previewPasskeys.installSessionHandlers(child.webContents.session);
                  child.once("closed", detach);
                },
              }
            : undefined;
        },
      },
    );
    entry.enforcePopupPolicy = popups.enforcePolicy;
  }
  guest.setZoomMode("isolated");
  guest.setZoomFactor(entry.zoomFactor);
  guest.setAudioMuted(entry.muted ?? false);
  installGuestControls(guest);
  guest.on("context-menu", (_event, params) => {
    const items: MenuItemConstructorOptions[] = [
      { role: "cut", enabled: params.editFlags.canCut },
      { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste },
      { role: "selectAll" },
      { type: "separator" },
      {
        label: "Back",
        enabled: guest.navigationHistory.canGoBack(),
        click: () => guest.navigationHistory.goBack(),
      },
      {
        label: "Forward",
        enabled: guest.navigationHistory.canGoForward(),
        click: () => guest.navigationHistory.goForward(),
      },
      { label: "Reload", click: () => guest.reload() },
      {
        label: "Zoom in",
        click: () => setPreviewZoom(tabId, Math.min(3, guest.getZoomFactor() + 0.1)),
      },
      {
        label: "Zoom out",
        click: () => setPreviewZoom(tabId, Math.max(0.25, guest.getZoomFactor() - 0.1)),
      },
      { label: "Reset zoom", click: () => setPreviewZoom(tabId, 1) },
      {
        label: "Mute",
        type: "checkbox",
        checked: guest.isAudioMuted(),
        click: (item) => setPreviewMuted(tabId, item.checked),
      },
    ];
    Menu.buildFromTemplate(items).popup(owner ? { window: owner } : {});
  });

  const onState = () => emitPreviewState(tabId);
  const onStopLoading = () => {
    const currentEntry = lookupPreviewTabEntry(tabId);
    if (currentEntry?.agentNavigationActive) {
      currentEntry.agentNavigationActive = false;
      // Script redirects right after an agent load are still the agent's.
      markAgentNavigation(tabId);
    }
    emitPreviewState(tabId);
  };
  const onNavigationStart = () => {
    const currentEntry = lookupPreviewTabEntry(tabId);
    if (currentEntry?.webContentsId === webContentsId) {
      currentEntry.faviconAbortController?.abort();
      currentEntry.faviconAbortController = null;
      currentEntry.faviconDataUrl = null;
      currentEntry.faviconRequestGeneration += 1;
    }
    emitPreviewState(tabId);
  };
  const onFaviconUpdated = (_event: Electron.Event, faviconUrls: string[]) => {
    const currentEntry = lookupPreviewTabEntry(tabId);
    if (!currentEntry || currentEntry.webContentsId !== webContentsId) return;
    const pageUrl = guest.getURL();
    const generation = currentEntry.faviconRequestGeneration + 1;
    currentEntry.faviconAbortController?.abort();
    const faviconAbortController = new AbortController();
    currentEntry.faviconAbortController = faviconAbortController;
    currentEntry.faviconRequestGeneration = generation;
    void fetchPreviewFaviconDataUrl({
      pageUrl,
      candidateUrls: faviconUrls,
      fetchImplementation: (url, init) => guest.session.fetch(url, init),
      signal: faviconAbortController.signal,
    })
      .then((faviconDataUrl) => {
        const latestEntry = lookupPreviewTabEntry(tabId);
        if (
          !latestEntry ||
          latestEntry.webContentsId !== webContentsId ||
          latestEntry.faviconRequestGeneration !== generation ||
          guest.isDestroyed() ||
          guest.getURL() !== pageUrl
        ) {
          return;
        }
        latestEntry.faviconDataUrl = faviconDataUrl;
        emitPreviewState(tabId);
      })
      .catch(() => undefined)
      .finally(() => {
        const latestEntry = lookupPreviewTabEntry(tabId);
        if (latestEntry?.faviconAbortController === faviconAbortController) {
          latestEntry.faviconAbortController = null;
        }
      });
  };
  const blockDisallowedNavigation = (url: string): boolean => {
    if (getSafePreviewUrl(url, previewTabExternalHosts(tabId))) return false;
    if (isAgentPreviewNavigation(tabId)) {
      // Agent-driven navigation never escapes to the system browser.
      recordBlockedAgentNavigation(tabId, url);
      return true;
    }
    const externalUrl = getSafeExternalUrl(url);
    if (externalUrl) {
      void shell.openExternal(externalUrl);
    }
    return true;
  };
  const onWillNavigate = (event: Electron.Event, url: string) => {
    if (blockDisallowedNavigation(url)) event.preventDefault();
  };
  const onWillRedirect = (details: Electron.Event<Electron.WebContentsWillRedirectEventParams>) => {
    if (!details.isMainFrame) return;
    if (blockDisallowedNavigation(details.url)) details.preventDefault();
  };
  // F5 itself loads about:blank to leave pages the allowlist no longer permits.
  const isRefusedPreviewUrl = (url: string): boolean =>
    url !== "about:blank" && !getSafePreviewUrl(url, previewTabExternalHosts(tabId));
  const navigationStopper = createDeferredNavigationStopper(guest);
  const removeRequestGate = gatePreviewRequests(guest, (url, type) => {
    if (type !== "mainFrame" && !lookupPreviewTabEntry(tabId)?.agentNetworkRestricted) return false;
    return isRefusedPreviewUrl(url.replace(/^ws(s?):/u, "http$1:"));
  });
  const onDidStartNavigation = (
    details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    // A load that starts agent-driven stays so through every redirect until it settles.
    const currentEntry = lookupPreviewTabEntry(tabId);
    if (currentEntry?.webContentsId === webContentsId) currentEntry.documentGeneration += 1;
    navigationStopper.navigationStarted();
    if (currentEntry && isAgentPreviewNavigation(tabId)) currentEntry.agentNavigationActive = true;
    // Backstop for navigations that bypass will-navigate (history, reload, renderer-initiated).
    if (!isRefusedPreviewUrl(details.url)) return;
    if (isAgentPreviewNavigation(tabId)) recordBlockedAgentNavigation(tabId, details.url);
    navigationStopper.stopCurrentNavigation();
  };
  const onConsoleMessage = (
    details: Electron.Event<Electron.WebContentsConsoleMessageEventParams>,
  ) => {
    previewDiagnostics.recordConsole(tabId, {
      level: details.level,
      text: details.message,
      ...(details.sourceId ? { source: `${details.sourceId}:${details.lineNumber}` } : {}),
    });
  };
  const onDidNavigate = (_event: Electron.Event, url: string, httpResponseCode: number) => {
    previewDiagnostics.recordNetwork(tabId, {
      url,
      method: "GET",
      status: httpResponseCode > 0 ? httpResponseCode : null,
      failed: httpResponseCode >= 400,
    });
    emitPreviewState(tabId);
  };
  const onDidFailLoad = (
    _event: Electron.Event,
    errorCode: number,
    errorDescription: string,
    validatedURL: string,
  ) => {
    // -3 is ERR_ABORTED, which every superseded navigation reports.
    if (errorCode === -3) return;
    previewDiagnostics.recordNetwork(tabId, {
      url: validatedURL,
      method: "GET",
      status: null,
      failed: true,
      errorText: errorDescription,
    });
  };
  const onDestroyed = () => {
    const current = previewTabs.get(tabId);
    if (current?.webContentsId === webContentsId) {
      current.faviconAbortController?.abort();
      current.faviconAbortController = null;
      current.webContentsId = null;
      void previewRuntime.discardRecordingsForTab(tabId);
      forgetPreviewRecordingOwners((ownership) => ownership.scopedTabId === tabId);
      emitPreviewState(tabId);
    }
  };

  guest.on("did-start-loading", onNavigationStart);
  guest.on("did-stop-loading", onStopLoading);
  guest.on("did-navigate", onDidNavigate);
  guest.on("did-navigate-in-page", onState);
  guest.on("page-title-updated", onState);
  guest.on("page-favicon-updated", onFaviconUpdated);
  guest.on("will-navigate", onWillNavigate);
  guest.on("will-redirect", onWillRedirect);
  guest.on("did-start-navigation", onDidStartNavigation);
  guest.on("console-message", onConsoleMessage);
  guest.on("did-fail-load", onDidFailLoad);
  guest.on("destroyed", onDestroyed);
  entry.removeListeners.push(
    () => guest.off("did-start-loading", onNavigationStart),
    () => guest.off("did-stop-loading", onStopLoading),
    () => guest.off("did-navigate", onDidNavigate),
    () => guest.off("did-navigate-in-page", onState),
    () => guest.off("page-title-updated", onState),
    () => guest.off("page-favicon-updated", onFaviconUpdated),
    () => guest.off("will-navigate", onWillNavigate),
    () => guest.off("will-redirect", onWillRedirect),
    () => guest.off("did-start-navigation", onDidStartNavigation),
    removeRequestGate,
    () => guest.off("console-message", onConsoleMessage),
    () => guest.off("did-fail-load", onDidFailLoad),
    () => guest.off("destroyed", onDestroyed),
  );
  emitPreviewState(tabId);
  return true;
}

function closePreviewTab(tabId: string): void {
  const entry = previewTabs.get(tabId);
  if (!entry) {
    return;
  }
  for (const removeListener of entry.removeListeners) {
    removeListener();
  }
  entry.faviconAbortController?.abort();
  entry.faviconAbortController = null;
  const guest = getPreviewWebContents(tabId);
  void previewRuntime.discardRecordingsForTab(tabId);
  if (guest) releasePreviewCaptures(guest);
  forgetPreviewRecordingOwners((ownership) => ownership.scopedTabId === tabId);
  if (guest && !guest.isDestroyed()) {
    guest.close();
  }
  const owner = previewOwnerWebContents(tabId);
  previewTabs.delete(tabId);
  previewAutomationControl.forget(tabId);
  previewDiagnostics.forget(tabId);
  lastPreviewStateEmissionByTabId.delete(tabId);
  owner?.send(
    PREVIEW_STATE_CHANNEL,
    clientPreviewTabId(tabId),
    previewStateFromWebContents(tabId, null),
  );
}

function normalizePickRect(value: unknown): PreviewAnnotationRect | null {
  if (!value || typeof value !== "object") return null;
  const rect = value as Record<string, unknown>;
  const x = rect.x;
  const y = rect.y;
  const width = rect.width;
  const height = rect.height;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return {
    x: Math.max(0, Math.floor(x)),
    y: Math.max(0, Math.floor(y)),
    width: Math.max(1, Math.ceil(width)),
    height: Math.max(1, Math.ceil(height)),
  };
}

interface PreviewPickViewport {
  readonly width: number;
  readonly height: number;
}

function normalizePickViewport(value: unknown): PreviewPickViewport | null {
  if (!value || typeof value !== "object") return null;
  const viewport = value as Record<string, unknown>;
  const width = viewport.width;
  const height = viewport.height;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return {
    width: Math.max(1, Math.floor(width)),
    height: Math.max(1, Math.floor(height)),
  };
}

function clampPreviewCaptureRect(
  rect: PreviewAnnotationRect,
  viewport: PreviewPickViewport,
): PreviewAnnotationRect | null {
  const left = Math.max(0, Math.min(viewport.width, Math.floor(rect.x)));
  const top = Math.max(0, Math.min(viewport.height, Math.floor(rect.y)));
  const right = Math.max(left, Math.min(viewport.width, Math.ceil(rect.x + rect.width)));
  const bottom = Math.max(top, Math.min(viewport.height, Math.ceil(rect.y + rect.height)));
  let width = right - left;
  let height = bottom - top;
  if (width <= 0 || height <= 0) {
    return null;
  }
  if (width > PREVIEW_CAPTURE_MAX_EDGE_PX) {
    width = PREVIEW_CAPTURE_MAX_EDGE_PX;
  }
  if (height > PREVIEW_CAPTURE_MAX_EDGE_PX) {
    height = PREVIEW_CAPTURE_MAX_EDGE_PX;
  }
  const pixels = width * height;
  if (pixels > PREVIEW_CAPTURE_MAX_PIXELS) {
    const scale = Math.sqrt(PREVIEW_CAPTURE_MAX_PIXELS / pixels);
    width = Math.max(1, Math.floor(width * scale));
    height = Math.max(1, Math.floor(height * scale));
  }
  return { x: left, y: top, width, height };
}

async function capturePreviewAnnotationScreenshot(
  guest: Electron.WebContents,
  rect: PreviewAnnotationRect,
): Promise<PreviewAnnotationPayload["screenshot"]> {
  const image = await captureBoundedPage(guest, rect);
  const size = image.getSize();
  return {
    dataUrl: image.toDataURL(),
    width: size.width,
    height: size.height,
    cropRect: rect,
  };
}

function isPickedElementResult(value: unknown): value is {
  readonly pageUrl: string;
  readonly pageTitle: string | null;
  readonly rect: PreviewAnnotationRect;
  readonly viewport: PreviewPickViewport;
  readonly element: PreviewAnnotationPayload["elements"][number]["element"];
} {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.pageUrl !== "string") return false;
  if (typeof candidate.pageTitle !== "string" && candidate.pageTitle !== null) return false;
  if (normalizePickRect(candidate.rect) === null) return false;
  if (normalizePickViewport(candidate.viewport) === null) return false;
  const element = candidate.element;
  if (!element || typeof element !== "object") return false;
  const elementRecord = element as Record<string, unknown>;
  return (
    typeof elementRecord.pageUrl === "string" &&
    (typeof elementRecord.pageTitle === "string" || elementRecord.pageTitle === null) &&
    typeof elementRecord.tagName === "string" &&
    (typeof elementRecord.selector === "string" || elementRecord.selector === null) &&
    typeof elementRecord.htmlPreview === "string" &&
    typeof elementRecord.textPreview === "string" &&
    typeof elementRecord.pickedAt === "string"
  );
}

const previewPicker = new PreviewPicker();

async function pickPreviewElement(tabId: string): Promise<PreviewAnnotationPayload | null> {
  const guest = getPreviewWebContents(tabId);
  if (!guest) {
    throw new Error("Preview webview is not attached.");
  }
  const rawResult = await previewPicker.pick(
    guest,
    previewAutomationControl.isActive(tabId) || hasPendingPreviewInput(guest),
  );
  if (!isPickedElementResult(rawResult)) {
    return null;
  }
  const rect = normalizePickRect(rawResult.rect);
  const viewport = normalizePickViewport(rawResult.viewport);
  if (!rect || !viewport) {
    return null;
  }
  const captureRect = clampPreviewCaptureRect(rect, viewport);
  let screenshot: PreviewAnnotationPayload["screenshot"] = null;
  if (captureRect) {
    try {
      screenshot = await capturePreviewAnnotationScreenshot(guest, captureRect);
    } catch {
      screenshot = null;
    }
  }
  const createdAt = new Date().toISOString();
  return {
    id: `preview-annotation-${Crypto.randomUUID()}`,
    pageUrl: rawResult.pageUrl,
    pageTitle: rawResult.pageTitle,
    comment: "",
    elements: [
      {
        id: `element-${Crypto.randomUUID()}`,
        element: rawResult.element,
        rect,
      },
    ],
    screenshot,
    createdAt,
  };
}

function requirePreviewWebContents(tabId: unknown): Electron.WebContents {
  const guest = getPreviewWebContents(tabId);
  if (!guest) {
    throw new Error("Preview webview is not attached.");
  }
  return guest;
}

/**
 * Reports the renderer's tab id, never the window-scoped one: the broker sends result
 * tab ids back as later targets, and a scoped id would be scoped again and miss.
 */
function previewAutomationStatus(tabId: string): PreviewAutomationStatus {
  const guest = getPreviewWebContents(tabId);
  const entry = lookupPreviewTabEntry(tabId);
  if (!guest || !entry?.browserProfileAllowsAgents) {
    return {
      available: false,
      visible: false,
      tabId: entry ? clientPreviewTabId(tabId) : null,
      url: null,
      title: null,
      loading: false,
    };
  }
  const popupOpen = (entry?.popupCount ?? 0) > 0;
  return {
    available: true,
    visible: true,
    tabId: clientPreviewTabId(tabId),
    url: guest.getURL() || null,
    title: guest.getTitle() || null,
    loading: guest.isLoading(),
    ...(popupOpen ? { popupOpen } : {}),
    ...(entry?.blockedHost ? { reason: "external-blocked" as const } : {}),
  };
}

/**
 * Runs one agent action on a tab: serialized behind earlier actions, recorded in the action
 * timeline, interruptible by the user, and re-checked against the allowed sites list.
 */
async function runPreviewAutomationAction<T>(
  tabId: string,
  action: string,
  run: (guest: Electron.WebContents, checkpoint: PreviewAutomationCheckpoint) => Promise<T>,
): Promise<T> {
  const complete = previewDiagnostics.startAction(tabId, action);
  try {
    const result = await previewAutomationControl.run(tabId, async (checkpoint) => {
      const guest = requirePreviewWebContents(tabId);
      previewPicker.assertAutomationAllowed(guest);
      requireAllowedPreviewPage(tabId, guest);
      markAgentNavigation(tabId);
      try {
        const value = await withPreviewWake(guest, () => run(guest, checkpoint));
        requireAllowedPreviewPage(tabId, guest);
        return value;
      } finally {
        // The page load a click triggers may start after the action returns.
        if (!checkpoint.signal?.aborted) markAgentNavigation(tabId);
      }
    });
    complete("succeeded");
    return result;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    complete(
      message.includes("PreviewAutomationControlInterruptedError") ? "interrupted" : "failed",
      message,
    );
    throw cause;
  }
}

function cancelPreviewAutomation(tabId: string): void {
  previewAutomationControl.cancel(tabId);
  // The user took over: their own navigations are theirs again.
  const entry = lookupPreviewTabEntry(tabId);
  if (!entry) return;
  entry.documentGeneration += 1;
  entry.agentNavigationUntil = 0;
  entry.agentNetworkRestricted = false;
  if (entry.agentNavigationActive) {
    entry.agentNavigationActive = false;
    // A slow agent load must not replace the page the user now controls.
    getPreviewWebContents(tabId)?.stop();
  }
}

/** A small JPEG of the visible page for the live agent card; never sent to providers. */
async function capturePreviewThumbnail(tabId: string): Promise<string | null> {
  if (!lookupPreviewTabEntry(tabId)?.browserProfileAllowsAgents) return null;
  const guest = getPreviewWebContents(tabId);
  if (!guest) return null;
  const image = await withPreviewWake(guest, () =>
    captureBoundedPage(guest, undefined, 3_000),
  ).catch(() => null);
  if (!image) return null;
  const size = image.getSize();
  const thumbnail = size.width > 480 ? image.resize({ width: 480 }) : image;
  return `data:image/jpeg;base64,${thumbnail.toJPEG(60).toString("base64")}`;
}

function setPreviewNavigationPolicy(tabId: string, externalHosts: unknown): boolean {
  const entry = ensurePreviewTabEntry(tabId);
  if (!entry || !Array.isArray(externalHosts)) return false;
  const hosts = externalHosts.filter((host): host is string => typeof host === "string");
  // Malformed patterns never widen reach; the whole update is rejected instead.
  if (hosts.length !== externalHosts.length || validatePreviewHostPatterns(hosts).length > 0)
    return false;
  entry.externalHosts = hosts;
  entry.enforcePopupPolicy?.();
  const guest = getPreviewWebContents(tabId);
  const url = guest?.getURL();
  if (guest && url && url !== "about:blank" && !getSafePreviewUrl(url, hosts)) {
    // The allowlist shrank under an open external page: leave it immediately.
    guest.stop();
    void guest.loadURL("about:blank").catch(() => undefined);
  }
  return true;
}

function automationSelectorResolverScript(input: {
  readonly selector?: string | undefined;
  readonly locator?: string | undefined;
}): string {
  return String.raw`
const targetFromSelectorOrLocator = () => {
  const selector = ${JSON.stringify(input.selector ?? null)};
  const locator = ${JSON.stringify(input.locator ?? null)};
  const visible = (element) => {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
  };
  if (selector) return document.querySelector(selector);
  if (!locator) return document.activeElement;
  if (locator.startsWith("text=")) {
    const text = locator.slice("text=".length).replace(/^["']|["']$/g, "");
    return Array.from(document.querySelectorAll("body *")).find((element) => visible(element) && (element.innerText || element.textContent || "").includes(text)) || null;
  }
  const roleMatch = /^role=([a-zA-Z0-9_-]+)(?:\[name=(["'])(.*?)\2\])?$/.exec(locator);
  if (roleMatch) {
    const role = roleMatch[1].toLowerCase();
    const expectedName = roleMatch[3] || "";
    const implicitSelector = role === "button"
      ? "button,input[type='button'],input[type='submit'],input[type='reset']"
      : role === "link"
        ? "a[href]"
        : role === "textbox"
          ? "input:not([type]),input[type='text'],input[type='search'],input[type='email'],input[type='url'],textarea,[contenteditable='true']"
          : "";
    const explicitRoleSelector = "[role=" + JSON.stringify(role) + "]";
    const candidates = Array.from(document.querySelectorAll([explicitRoleSelector, implicitSelector].filter(Boolean).join(",")));
    return candidates.find((element) => {
      if (!visible(element)) return false;
      if (!expectedName) return true;
      const name = element.getAttribute("aria-label") || element.getAttribute("name") || element.innerText || element.textContent || element.value || "";
      return String(name).includes(expectedName);
    }) || null;
  }
  try {
    return document.querySelector(locator);
  } catch {
    return null;
  }
};
`;
}

async function executePreviewJavaScript<T>(
  guest: Electron.WebContents,
  script: string,
): Promise<T> {
  return (await guest.executeJavaScript(script, true)) as T;
}

function waitPreviewAutomationPoll(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, PREVIEW_AUTOMATION_WAIT_INTERVAL_MS));
}

async function previewAutomationSnapshot(
  tabId: string,
  save = false,
): Promise<PreviewAutomationSnapshot> {
  const guest = requirePreviewWebContents(tabId);
  requireAllowedPreviewPage(tabId, guest);
  return withPreviewWake(guest, async () => {
    const scriptedPage = await capturePreviewSnapshotPage(guest, previewDiagnostics.read(tabId));
    const popupOpen = (lookupPreviewTabEntry(tabId)?.popupCount ?? 0) > 0;
    const page = boundSnapshotPageData({
      ...scriptedPage,
      ...(popupOpen ? { popupOpen } : {}),
    });
    const viewport = normalizePickViewport(
      await executePreviewJavaScript<unknown>(
        guest,
        "(() => ({ width: window.innerWidth, height: window.innerHeight }))()",
      ),
    );
    const rect = viewport
      ? clampPreviewCaptureRect(
          { x: 0, y: 0, width: viewport.width, height: viewport.height },
          viewport,
        )
      : null;
    const image = await captureBoundedPage(guest, rect ?? undefined);
    requireAllowedPreviewPage(tabId, guest);
    const size = image.getSize();
    const encoded = encodeBoundedPreviewImage(image);
    return assertSnapshotResponseSize({
      ...page,
      ...(save
        ? {
            savedScreenshot: await previewRuntime.saveScreenshot(
              image.toPNG(),
              size.width,
              size.height,
            ),
          }
        : {}),
      screenshot: {
        mimeType: encoded.mimeType,
        data: encoded.bytes.toString("base64"),
        width: encoded.width,
        height: encoded.height,
      },
    });
  });
}

async function resolveAutomationClickPoint(
  guest: Electron.WebContents,
  input: PreviewAutomationClickInput,
  checkpoint: PreviewAutomationCheckpoint,
): Promise<{ x: number; y: number }> {
  if (typeof input.x === "number" && typeof input.y === "number") {
    return { x: input.x, y: input.y };
  }
  const timeoutMs = input.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    checkpoint.check();
    const result = await executePreviewJavaScript<
      { ok: true; x: number; y: number } | { ok: false; message: string }
    >(
      guest,
      `(() => {
        ${automationSelectorResolverScript(input)}
        const element = targetFromSelectorOrLocator();
        if (!element) return { ok: false, message: "No element matched the requested preview target." };
        element.scrollIntoView({ block: "center", inline: "center" });
        const rect = element.getBoundingClientRect();
        return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`,
    );
    if (result.ok) {
      return { x: result.x, y: result.y };
    }
    if (Date.now() >= deadline) {
      throw new Error(result.message);
    }
    await waitPreviewAutomationPoll();
  }
}

async function previewAutomationClick(
  tabId: string,
  input: PreviewAutomationClickInput,
): Promise<PreviewAutomationActionGeometry> {
  return runPreviewAutomationAction(tabId, "click", async (guest, checkpoint) => {
    const point = await resolveAutomationClickPoint(guest, input, checkpoint);
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    await clickPreviewGuest(guest, x, y, checkpoint);
    return { point: { x, y } };
  });
}

async function previewAutomationType(
  tabId: string,
  input: PreviewAutomationTypeInput,
): Promise<PreviewAutomationActionGeometry> {
  return runPreviewAutomationAction(tabId, "type", (guest, checkpoint) =>
    typeIntoPreview(guest, input, checkpoint),
  );
}

async function typeIntoPreview(
  guest: Electron.WebContents,
  input: PreviewAutomationTypeInput,
  checkpoint: PreviewAutomationCheckpoint,
): Promise<PreviewAutomationActionGeometry> {
  const timeoutMs = input.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  let rect: { x: number; y: number; width: number; height: number } | null = null;
  while (true) {
    checkpoint.check();
    rect = await executePreviewJavaScript<{
      x: number;
      y: number;
      width: number;
      height: number;
    } | null>(
      guest,
      `(() => {
        ${automationSelectorResolverScript(input)}
        const element = targetFromSelectorOrLocator();
        if (!element) return null;
        window.__f5PreviewAutomationTypeTarget = element;
        element.focus();
        if (${input.clear === true ? "true" : "false"}) {
          if ("value" in element) element.value = "";
          else if (element.isContentEditable) element.textContent = "";
          element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
        }
        const bounds = element.getBoundingClientRect?.();
        return bounds
          ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
          : { x: 0, y: 0, width: 0, height: 0 };
      })()`,
    );
    if (rect) {
      break;
    }
    if (Date.now() >= deadline) {
      throw new Error("No element matched the requested preview target.");
    }
    await waitPreviewAutomationPoll();
  }
  // Chunked so a take-over stops typing between chunks instead of after the whole string.
  for (const chunk of chunkTypedText(input.text)) {
    checkpoint.check();
    await guest.insertText(chunk);
  }
  await executePreviewJavaScript(
    guest,
    `(() => {
      const storedTarget = window.__f5PreviewAutomationTypeTarget;
      delete window.__f5PreviewAutomationTypeTarget;
      const element = storedTarget?.isConnected ? storedTarget : document.activeElement;
      element?.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ${JSON.stringify(input.text)} }));
      element?.dispatchEvent(new Event("change", { bubbles: true }));
    })()`,
  );
  return { rect };
}

function electronModifiers(
  modifiers: PreviewAutomationPressInput["modifiers"],
): NonNullable<Electron.InputEvent["modifiers"]> {
  return (modifiers ?? []).map((modifier) => {
    switch (modifier) {
      case "Alt":
        return "alt";
      case "Control":
        return "control";
      case "Meta":
        return "meta";
      case "Shift":
        return "shift";
      default: {
        const exhaustive: never = modifier;
        throw new Error(`Unsupported preview automation modifier: ${String(exhaustive)}`);
      }
    }
  });
}

function previewAutomationKeyCode(key: string): string {
  const normalized = key.trim();
  if (
    PREVIEW_AUTOMATION_PRINTABLE_KEY_PATTERN.test(normalized) ||
    PREVIEW_AUTOMATION_SUPPORTED_PUNCTUATION_KEYS.has(normalized) ||
    PREVIEW_AUTOMATION_SUPPORTED_NAMED_KEYS.has(normalized)
  ) {
    return normalized;
  }
  throw new Error(`Unsupported preview automation key: ${key}`);
}

async function previewAutomationPress(
  tabId: string,
  input: PreviewAutomationPressInput,
): Promise<void> {
  const modifiers = electronModifiers(input.modifiers);
  const keyCode = previewAutomationKeyCode(input.key);
  await runPreviewAutomationAction(tabId, "press", async (guest, checkpoint) => {
    checkpoint.check();
    guest.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    guest.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  });
}

async function previewAutomationScroll(
  tabId: string,
  input: PreviewAutomationScrollInput,
): Promise<void> {
  await runPreviewAutomationAction(tabId, "scroll", async (guest, checkpoint) => {
    checkpoint.check();
    const result = await executePreviewJavaScript<boolean>(
      guest,
      `(() => {
        ${automationSelectorResolverScript(input)}
        const target = ${input.selector || input.locator ? "targetFromSelectorOrLocator()" : "window"};
        if (!target) return false;
        target.scrollBy(${JSON.stringify({ left: input.deltaX ?? 0, top: input.deltaY ?? 0, behavior: "instant" })});
        return true;
      })()`,
    );
    if (!result) {
      throw new Error("No element matched the requested preview target.");
    }
  });
}

async function previewAutomationEvaluate(
  tabId: string,
  input: PreviewAutomationEvaluateInput,
): Promise<unknown> {
  return runPreviewAutomationAction(tabId, "evaluate", (guest, checkpoint) =>
    evaluateInPreview(guest, input, checkpoint),
  );
}

async function evaluateInPreview(
  guest: Electron.WebContents,
  input: PreviewAutomationEvaluateInput,
  checkpoint: PreviewAutomationCheckpoint,
): Promise<unknown> {
  // Arbitrary script runs only against the user's own loopback apps, never allowed external sites.
  const host = hostOfUrl(guest.getURL());
  if (!host || !isLoopbackPreviewHost(host)) {
    throw taggedAutomationError(
      "PreviewAutomationNavigationBlockedError",
      "preview_evaluate is only available on local development servers.",
    );
  }
  checkpoint.check();
  const timeoutMs = Math.max(
    100,
    Math.min(60_000, input.timeoutMs ?? PREVIEW_AUTOMATION_EVALUATE_DEFAULT_TIMEOUT_MS),
  );
  const result = await executePreviewJavaScript(
    guest,
    `(() => {
      const expression = ${JSON.stringify(input.expression)};
      const awaitPromise = ${input.awaitPromise === false ? "false" : "true"};
      const timeoutMs = ${JSON.stringify(timeoutMs)};
      let timeoutId;
      const timeout = new Promise((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error("Preview evaluation timed out after " + timeoutMs + "ms.")),
          timeoutMs
        );
      });
      const evaluate = async () => {
        const value = (0, eval)(expression);
        return awaitPromise ? await value : value;
      };
      return Promise.race([evaluate(), timeout]).finally(() => clearTimeout(timeoutId));
    })()`,
  );
  const serialized = JSON.stringify(result);
  if (
    serialized &&
    Buffer.byteLength(serialized, "utf8") > PREVIEW_AUTOMATION_MAX_EVALUATION_BYTES
  ) {
    throw taggedAutomationError(
      "PreviewAutomationResultTooLargeError",
      `Evaluation result exceeds ${PREVIEW_AUTOMATION_MAX_EVALUATION_BYTES} bytes.`,
    );
  }
  return result;
}

async function previewAutomationWaitFor(
  tabId: string,
  input: PreviewAutomationWaitForInput,
): Promise<void> {
  const checkScript = `(() => {
    ${automationSelectorResolverScript(input)}
    const selectorMatched = ${input.selector || input.locator ? "targetFromSelectorOrLocator() !== null" : "true"};
    const textMatched = ${input.text ? `(document.body?.innerText || "").includes(${JSON.stringify(input.text)})` : "true"};
    const urlMatched = ${input.urlIncludes ? `location.href.includes(${JSON.stringify(input.urlIncludes)})` : "true"};
    return selectorMatched && textMatched && urlMatched;
  })()`;
  // Waits observe, so they stay out of the action queue: a click that satisfies the wait
  // must not queue behind it. Take over still stops the poll loop at its next checkpoint.
  const checkpoint = previewAutomationControl.checkpoint(tabId);
  const deadline = Date.now() + (input.timeoutMs ?? 15_000);
  const guest = requirePreviewWebContents(tabId);
  const check = () => {
    checkpoint.check();
    if (getPreviewWebContents(tabId) !== guest)
      throw new Error("Preview tab changed while waiting.");
    previewPicker.assertAutomationAllowed(guest);
    requireAllowedPreviewPage(tabId, guest);
    return lookupPreviewTabEntry(tabId)?.documentGeneration;
  };
  check();
  await withPreviewWake(guest, async () => {
    while (Date.now() < deadline) {
      const generation = check();
      let matched;
      try {
        matched = await executePreviewJavaScript<boolean>(guest, checkScript);
      } catch (error) {
        if (check() === generation) throw error;
      }
      if (check() === generation && matched) return;
      await waitPreviewAutomationPoll();
    }
    throw new Error(`Preview wait timed out after ${input.timeoutMs ?? 15_000}ms.`);
  });
}

function writeDesktopStreamChunk(
  streamName: "stdout" | "stderr",
  chunk: unknown,
  encoding: BufferEncoding | undefined,
): void {
  if (!desktopLogSink) return;
  const buffer = Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(String(chunk), typeof chunk === "string" ? encoding : undefined);
  desktopLogSink.write(`[${logTimestamp()}] [${logScope(streamName)}] `);
  desktopLogSink.write(buffer);
  if (buffer.length === 0 || buffer[buffer.length - 1] !== 0x0a) {
    desktopLogSink.write("\n");
  }
}

function installStdIoCapture(): void {
  if (desktopLogSink === null || restoreStdIoCapture !== null) {
    return;
  }

  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);

  const patchWrite =
    (streamName: "stdout" | "stderr", originalWrite: typeof process.stdout.write) =>
    (
      chunk: string | Uint8Array,
      encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void,
    ): boolean => {
      const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
      writeDesktopStreamChunk(streamName, chunk, encoding);
      if (typeof encodingOrCallback === "function") {
        return originalWrite(chunk, encodingOrCallback);
      }
      if (callback !== undefined) {
        return originalWrite(chunk, encoding, callback);
      }
      if (encoding !== undefined) {
        return originalWrite(chunk, encoding);
      }
      return originalWrite(chunk);
    };

  process.stdout.write = patchWrite("stdout", originalStdoutWrite);
  process.stderr.write = patchWrite("stderr", originalStderrWrite);

  restoreStdIoCapture = () => {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    restoreStdIoCapture = null;
  };
}

function initializeDesktopLogging(): void {
  try {
    desktopLogSink = new RotatingFileSink({
      filePath: Path.join(LOG_DIR, "desktop-main.log"),
      maxBytes: LOG_FILE_MAX_BYTES,
      maxFiles: LOG_FILE_MAX_FILES,
    });
    backendLogSink = new RotatingFileSink({
      filePath: Path.join(LOG_DIR, "server-child.log"),
      maxBytes: LOG_FILE_MAX_BYTES,
      maxFiles: LOG_FILE_MAX_FILES,
    });
    installStdIoCapture();
    writeDesktopLogHeader(`runtime log capture enabled logDir=${LOG_DIR}`);
  } catch (error) {
    // Logging setup should never block app startup.
    console.error("[desktop] failed to initialize desktop logging", error);
  }
}

function captureBackendOutput(
  child: ChildProcess.ChildProcess,
  runtime: BackendRuntime,
  stdoutIsLog: boolean,
): void {
  const tail = runtime.outputTail;
  const writeChunk = (stream: "stdout" | "stderr") => (chunk: unknown) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    tail.append(stream, buffer);
    backendLogSink?.write(Buffer.concat([Buffer.from(`[${runtime.profile.slug}] `), buffer]));
    if (!app.isPackaged) process[stream].write(buffer);
  };
  // A guest backend's stdout is its frame channel, never log output.
  if (stdoutIsLog) child.stdout?.on("data", writeChunk("stdout"));
  child.stderr?.on("data", writeChunk("stderr"));
}

initializeDesktopLogging();
process.on("uncaughtExceptionMonitor", (error) => {
  writeDesktopLogHeader(`uncaught exception: ${error.stack ?? error.message}`);
});
app.on("child-process-gone", (_event, details) => {
  writeDesktopLogHeader(
    `child process gone type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`,
  );
});

function getDestructiveMenuIcon(): Electron.NativeImage | undefined {
  if (process.platform !== "darwin") return undefined;
  if (destructiveMenuIconCache !== undefined) {
    return destructiveMenuIconCache ?? undefined;
  }
  try {
    const icon = nativeImage.createFromNamedImage("trash").resize({
      width: 14,
      height: 14,
    });
    if (icon.isEmpty()) {
      destructiveMenuIconCache = null;
      return undefined;
    }
    icon.setTemplateImage(true);
    destructiveMenuIconCache = icon;
    return icon;
  } catch {
    destructiveMenuIconCache = null;
    return undefined;
  }
}
let updaterConfigured = false;
let updateState: DesktopUpdateState = initialUpdateState();

function resolveUpdaterErrorContext(): DesktopUpdateErrorContext {
  if (updateState.status === "downloading") return "download";
  if (updateState.status === "checking") return "check";
  return updateState.errorContext;
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: DESKTOP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      codeCache: true,
    },
  },
]);

function resolveAppRoot(): string {
  if (!app.isPackaged) {
    return ROOT_DIR;
  }
  return app.getAppPath();
}

function normalizeCommitHash(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!COMMIT_HASH_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed.slice(0, COMMIT_HASH_DISPLAY_LENGTH).toLowerCase();
}

function resolveEmbeddedCommitHash(): string | null {
  const packageJsonPath = Path.join(resolveAppRoot(), "package.json");
  if (!FS.existsSync(packageJsonPath)) {
    return null;
  }

  try {
    const raw = FS.readFileSync(packageJsonPath, "utf8");
    const parsed = JSON.parse(raw) as { t3codeCommitHash?: unknown };
    return normalizeCommitHash(parsed.t3codeCommitHash);
  } catch {
    return null;
  }
}

function resolveAboutCommitHash(): string | null {
  if (aboutCommitHashCache !== undefined) {
    return aboutCommitHashCache;
  }

  const envCommitHash = normalizeCommitHash(process.env.T3CODE_COMMIT_HASH);
  if (envCommitHash) {
    aboutCommitHashCache = envCommitHash;
    return aboutCommitHashCache;
  }

  // Only packaged builds are required to expose commit metadata.
  if (!app.isPackaged) {
    aboutCommitHashCache = null;
    return aboutCommitHashCache;
  }

  aboutCommitHashCache = resolveEmbeddedCommitHash();

  return aboutCommitHashCache;
}

function resolveBackendEntry(): string {
  return Path.join(resolveAppRoot(), "apps/server/dist/index.mjs");
}

function resolveBackendCwd(): string {
  if (!app.isPackaged) {
    return resolveAppRoot();
  }
  return OS.homedir();
}

function resolveDesktopStaticDir(): string | null {
  const appRoot = resolveAppRoot();
  const candidates = [
    Path.join(appRoot, "apps/server/dist/client"),
    Path.join(appRoot, "apps/web/dist"),
  ];

  for (const candidate of candidates) {
    if (FS.existsSync(Path.join(candidate, "index.html"))) {
      return candidate;
    }
  }

  return null;
}

function resolveDesktopStaticPath(staticRoot: string, requestUrl: string): string {
  const url = new URL(requestUrl);
  const rawPath = decodeURIComponent(url.pathname);
  const normalizedPath = Path.posix.normalize(rawPath).replace(/^\/+/, "");
  if (normalizedPath.includes("..")) {
    return Path.join(staticRoot, "index.html");
  }

  const requestedPath = normalizedPath.length > 0 ? normalizedPath : "index.html";
  const resolvedPath = Path.join(staticRoot, requestedPath);

  if (Path.extname(resolvedPath)) {
    return resolvedPath;
  }

  const nestedIndex = Path.join(resolvedPath, "index.html");
  if (FS.existsSync(nestedIndex)) {
    return nestedIndex;
  }

  return Path.join(staticRoot, "index.html");
}

function isStaticAssetRequest(requestUrl: string): boolean {
  try {
    const url = new URL(requestUrl);
    return Path.extname(url.pathname).length > 0;
  } catch {
    return false;
  }
}

function handleFatalStartupError(stage: string, error: unknown): void {
  const message = formatErrorMessage(error);
  const detail =
    error instanceof Error && typeof error.stack === "string" ? `\n${error.stack}` : "";
  writeDesktopLogHeader(`fatal startup error stage=${stage} message=${message}`);
  console.error(`[desktop] fatal startup error (${stage})`, error);
  if (!isQuitting) {
    // The stall clock starts at before-quit, not while this dialog blocks.
    isQuitting = true;
    dialog.showErrorBox("F5 failed to start", `Stage: ${stage}\n${message}${detail}`);
  }
  for (const runtime of backends.values()) stopBackend(runtime);
  restoreStdIoCapture?.();
  app.quit();
}

function registerDesktopProtocol(profileSession = electronSession.defaultSession): void {
  if (isDevelopment || registeredDesktopSessions.has(profileSession)) return;

  const staticRoot = resolveDesktopStaticDir();
  if (!staticRoot) {
    throw new Error(
      "Desktop static bundle missing. Build apps/server (with bundled client) first.",
    );
  }

  const staticRootResolved = Path.resolve(staticRoot);
  const staticRootPrefix = `${staticRootResolved}${Path.sep}`;
  const fallbackIndex = Path.join(staticRootResolved, "index.html");

  profileSession.protocol.registerFileProtocol(DESKTOP_SCHEME, (request, callback) => {
    try {
      const candidate = resolveDesktopStaticPath(staticRootResolved, request.url);
      const resolvedCandidate = Path.resolve(candidate);
      const isInRoot =
        resolvedCandidate === fallbackIndex || resolvedCandidate.startsWith(staticRootPrefix);
      const isAssetRequest = isStaticAssetRequest(request.url);

      if (!isInRoot || !FS.existsSync(resolvedCandidate)) {
        if (isAssetRequest) {
          callback({ error: -6 });
          return;
        }
        callback({ path: fallbackIndex });
        return;
      }

      callback({ path: resolvedCandidate });
    } catch {
      callback({ path: fallbackIndex });
    }
  });

  registeredDesktopSessions.add(profileSession);
}

function zoomMainWindow(direction: AppZoomDirection): void {
  const window = selectAppZoomWindow(
    BrowserWindow.getFocusedWindow(),
    mainWindow,
    BrowserWindow.getAllWindows(),
    (candidate) => !candidate.isDestroyed() && profileByWebContentsId.has(candidate.webContents.id),
    (candidate) =>
      !candidate.isDestroyed() &&
      [...backends.values()].some((runtime) => runtime.recoveryWindow === candidate),
  );
  if (!window || window.webContents.isDestroyed()) return;
  zoomAppContents(window.webContents, direction);
  // Isolated origin zoom still receives the embedder's zoom through webview.
  // Restore only this window's guests, retaining each tab's chosen factor.
  for (const [tabId, entry] of previewTabs) {
    if (entry.ownerWebContentsId !== window.webContents.id) continue;
    const guest = getPreviewWebContents(tabId);
    if (guest && !guest.isDestroyed()) guest.setZoomFactor(entry.zoomFactor);
  }
}

function reloadFocusedContents(ignoreCache: boolean): void {
  const focused = electronWebContents.getFocusedWebContents();
  const target = selectReloadContents(
    focused,
    BrowserWindow.getFocusedWindow()?.webContents,
    isPreviewGuestWebContents,
  );
  if (!target || target.isDestroyed()) return;
  if (ignoreCache) target.reloadIgnoringCache();
  else target.reload();
}

function dispatchMenuAction(action: string): void {
  const existingWindow = selectAppMenuWindow(
    BrowserWindow.getFocusedWindow(),
    mainWindow,
    BrowserWindow.getAllWindows(),
    (window) => !window.isDestroyed() && profileByWebContentsId.has(window.webContents.id),
  );
  const targetWindow = existingWindow ?? createWindow();
  if (!existingWindow) {
    mainWindow = targetWindow;
  }

  const send = () => {
    if (targetWindow.isDestroyed()) return;
    targetWindow.webContents.send(MENU_ACTION_CHANNEL, action);
    if (!targetWindow.isVisible()) {
      targetWindow.show();
    }
    targetWindow.focus();
  };

  if (targetWindow.webContents.isLoadingMainFrame()) {
    targetWindow.webContents.once("did-finish-load", send);
    return;
  }

  send();
}

function handleCheckForUpdatesMenuClick(): void {
  const disabledReason = updateState.enabled ? null : updateState.message;
  if (disabledReason) {
    console.info("[desktop-updater] Manual update check requested, but updates are disabled.");
    void dialog.showMessageBox({
      type: "info",
      title: "Updates unavailable",
      message: "Automatic updates are not available right now.",
      detail: disabledReason,
      buttons: ["OK"],
    });
    return;
  }

  if (!BrowserWindow.getAllWindows().length) {
    mainWindow = createWindow();
  }
  void checkForUpdatesFromMenu();
}

async function checkForUpdatesFromMenu(): Promise<void> {
  await checkForUpdates("menu");

  if (updateState.status === "available" && updateState.availableVersion) {
    const choice = await dialog.showMessageBox({
      type: "info",
      title: "Update available",
      message: `F5 ${updateState.availableVersion} is available.`,
      detail: `You have ${updateState.currentVersion}. The download runs in the background and you can keep working.`,
      buttons: ["Download", "Later"],
      defaultId: 0,
      cancelId: 1,
    });
    if (choice.response === 0) void downloadAvailableUpdate();
  } else if (updateState.status === "up-to-date") {
    void dialog.showMessageBox({
      type: "info",
      title: "You're up to date!",
      message: `F5 ${updateState.currentVersion} is currently the newest version available.`,
      buttons: ["OK"],
    });
  } else if (updateState.status === "error") {
    void dialog.showMessageBox({
      type: "warning",
      title: "Update check failed",
      message: "Could not check for updates.",
      detail: updateState.message ?? "An unknown error occurred. Please try again later.",
      buttons: ["OK"],
    });
  }
}

function configureApplicationMenu(): void {
  const template: MenuItemConstructorOptions[] = [];
  try {
    template.push({
      label: "Profiles",
      submenu: readDesktopProfiles(STATE_DIR)
        .filter((profile) => profile.status === "ready")
        .map((profile) => ({
          label: profile.name,
          submenu: [
            {
              label: "Open",
              click: () => {
                void openProfile(profile.id).catch((error) =>
                  dialog.showErrorBox("Cannot open profile", String(error)),
                );
              },
            },
            {
              label: "Stop",
              click: () => {
                const runtime = backends.get(profile.id);
                if (runtime)
                  void stopBackendAndWaitForExit(5000, runtime).catch((error) =>
                    dialog.showErrorBox("Cannot stop profile", String(error)),
                  );
              },
            },
          ],
        })),
    });
  } catch {
    /* The default backend will create or diagnose the registry. */
  }

  if (process.platform === "darwin") {
    template.push({
      label: APP_DISPLAY_NAME,
      submenu: [
        { role: "about", label: `About ${APP_DISPLAY_NAME}` },
        {
          label: "Check for Updates...",
          click: () => handleCheckForUpdatesMenuClick(),
        },
        { type: "separator" },
        {
          label: "Settings...",
          accelerator: "CmdOrCtrl+,",
          click: () => dispatchMenuAction("open-settings"),
        },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide", label: `Hide ${APP_DISPLAY_NAME}` },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        {
          label: "Quit F5",
          accelerator: "CmdOrCtrl+Q",
          registerAccelerator: false,
          click: () => app.quit(),
        },
      ],
    });
  }

  template.push(
    {
      label: "File",
      submenu: [
        ...(process.platform !== "darwin"
          ? [
              {
                label: "Quit F5",
                accelerator: "CmdOrCtrl+Q",
                registerAccelerator: false,
                click: () => app.quit(),
              },
            ]
          : []),
        ...(process.platform === "darwin"
          ? []
          : [
              {
                label: "Settings...",
                accelerator: "CmdOrCtrl+,",
                click: () => dispatchMenuAction("open-settings"),
              },
              { type: "separator" as const },
            ]),
        ...(process.platform === "darwin" ? [desktopCloseWindowItem()] : []),
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Reload", accelerator: "CmdOrCtrl+R", click: () => reloadFocusedContents(false) },
        {
          label: "Force Reload",
          accelerator: "CmdOrCtrl+Shift+R",
          click: () => reloadFocusedContents(true),
        },
        { role: "toggleDevTools" },
        { type: "separator" },
        ...appZoomMenu(zoomMainWindow),
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    desktopWindowMenu(process.platform),
    {
      role: "help",
      submenu: [
        {
          label: "Check for Updates...",
          click: () => handleCheckForUpdatesMenuClick(),
        },
      ],
    },
  );

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function resolveResourcePath(fileName: string): string | null {
  const candidates = [
    Path.join(__dirname, "../resources", fileName),
    Path.join(__dirname, "../prod-resources", fileName),
    Path.join(process.resourcesPath, "resources", fileName),
    Path.join(process.resourcesPath, fileName),
  ];

  for (const candidate of candidates) {
    if (FS.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function resolveIconPath(ext: "ico" | "icns" | "png"): string | null {
  return resolveResourcePath(`icon.${ext}`);
}

function runFile(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    ChildProcess.execFile(file, [...args], { timeout: 5_000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
}

let appIconController: AppIconController | null = null;
/** The app icon people chose in Settings; one choice for every profile. */
function appIcon(): AppIconController {
  if (appIconController) return appIconController;
  const statePath = Path.join(app.getPath("userData"), "app-icon.json");
  appIconController = createAppIconController({
    platform: process.platform,
    isPackaged: app.isPackaged,
    readState: () => readAppIconState(statePath),
    writeState: (state) => writeAppIconState(statePath, state),
    iconPath: (id, file) => resolveResourcePath(`app-icons/${id}/${file}`),
    setDockIcon: (path) => app.dock?.setIcon(path),
    // An empty image clears the override, so the Dock draws the bundle's icon again.
    restoreDockIcon: () => app.dock?.setIcon(nativeImage.createEmpty()),
    publishDockChoice: createDockChoicePublisher(systemPreferences, APP_BUNDLE_ID),
    setWindowIcons: (path) => {
      for (const window of BrowserWindow.getAllWindows())
        if (!window.isDestroyed()) window.setIcon(path);
    },
    broadcast: (id) => {
      for (const window of BrowserWindow.getAllWindows())
        if (!window.isDestroyed() && appRendererWebContentsIds.has(window.webContents.id))
          window.webContents.send(APP_ICON_CHANGED_CHANNEL, id);
    },
    restartDock: async () => void (await runFile("/usr/bin/killall", ["Dock"])),
    later: (run, delayMs) => void setTimeout(run, delayMs),
    log: (message) => console.warn(`[desktop] ${message}`),
  });
  return appIconController;
}

/** When the in-app updater began installing this version; see configureAutoUpdater. */
let updateInstallStartedAt: number | null = null;

/**
 * When this version was installed. The in-app updater's marker is written just before it
 * installs. Otherwise the built-in icon file's status change time stands in: copying or
 * extracting the app creates it anew, and LaunchServices only touches the bundle itself.
 */
function bundleInstalledAt(): number | null {
  if (updateInstallStartedAt !== null) return updateInstallStartedAt;
  try {
    return FS.statSync(Path.join(process.resourcesPath, "icon.icns")).ctimeMs;
  } catch {
    return null;
  }
}

/** After an update changed the built-in icon, a Dock that was already running keeps the old one. */
function detectStaleDockIcon(existingInstallation: boolean): void {
  if (process.platform !== "darwin" || !app.isPackaged) return;
  let bundleIconHash: string | null = null;
  try {
    bundleIconHash = Crypto.createHash("sha256")
      .update(FS.readFileSync(Path.join(process.resourcesPath, "icon.icns")))
      .digest("hex");
  } catch (error) {
    console.warn("[desktop] Could not read the built-in app icon", error);
  }
  void appIcon()
    .detectStaleDock({
      bundleIconHash,
      installedAt: bundleInstalledAt(),
      updatedFrom: updateState.recentlyInstalled?.fromVersion ?? null,
      existingInstallation,
      now: Date.now(),
      readDockStartedAt: () => readDockStartedAt(runFile, Date.now(), process.getuid?.() ?? 0),
    })
    .catch((error) => console.warn("[desktop] Could not check the Dock icon", error));
}

/** Copy legacy Chromium data once, keeping the t3 renderer origin and backend state intact. */
function resolveUserDataPath(): string {
  const appDataBase =
    process.platform === "win32"
      ? process.env.APPDATA || Path.join(OS.homedir(), "AppData", "Roaming")
      : process.platform === "darwin"
        ? Path.join(OS.homedir(), "Library", "Application Support")
        : process.env.XDG_CONFIG_HOME || Path.join(OS.homedir(), ".config");

  const result = migrateUserData({
    appDataBase,
    targetName: USER_DATA_DIR_NAME,
    legacyNames: LEGACY_USER_DATA_DIR_NAMES,
    skipImport: process.env.F5_SKIP_USERDATA_IMPORT === "1",
    platform: process.platform,
    hostname: OS.hostname(),
  });
  if (result.kind === "blocked") {
    dialog.showErrorBox(result.title, result.message);
    app.exit(1);
    throw new Error(result.message);
  }
  return result.path;
}

function configureAppIdentity(): void {
  app.setName(desktopRuntimeName(isDevelopment));
  const commitHash = resolveAboutCommitHash();
  app.setAboutPanelOptions({
    applicationName: APP_DISPLAY_NAME,
    applicationVersion: app.getVersion(),
    version: commitHash ?? "unknown",
  });

  if (process.platform === "win32") {
    app.setAppUserModelId(APP_USER_MODEL_ID);
  }

  appIcon().applyAtLaunch();
}

const updatePoller = createUpdatePoller(
  checkForUpdates,
  AUTO_UPDATE_STARTUP_DELAY_MS,
  AUTO_UPDATE_POLL_INTERVAL_MS,
);
function clearUpdatePollTimer(): void {
  updatePoller.stop();
}

function emitUpdateState(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    window.webContents.send(UPDATE_STATE_CHANNEL, updateState);
  }
}

function setUpdateState(patch: Partial<DesktopUpdateState>): void {
  updateState = { ...updateState, ...patch };
  emitUpdateState();
  for (const runtime of backends.values()) renderStartupRecovery(runtime);
}

let updateController: ReturnType<typeof createUpdateController> | null = null;
async function checkForUpdates(reason: string): Promise<void> {
  if (!isQuitting) await updateController?.requestCheck(reason);
}
async function downloadAvailableUpdate() {
  return updateController?.download() ?? { accepted: false, completed: false };
}

let runningBeforeInstall: BackendRuntime[] = [];
let windowsBeforeInstall: {
  window: BrowserWindow;
  runtime: BackendRuntime;
  threadId: string | null;
  bounds: Electron.Rectangle;
}[] = [];
let installCleanupStarted = false;
function restoreInstallWindows(): void {
  restoreUpdateWindows(windowsBeforeInstall, (threadId, runtime) => {
    const restored = createWindow(threadId, runtime);
    mainWindow ??= restored;
    return restored;
  });
}
const updaterInstallerAdapter = createUpdaterInstallerAdapter(autoUpdater, process.platform);
const updateInstaller = createUpdateInstaller({
  stage: () => updaterInstallerAdapter.stage(),
  onStageStart: () => {
    writeDesktopLogHeader("update install confirmed");
    setUpdateState({ status: "preparing", installPhase: "staging", message: null });
  },
  onCancel: () => setUpdateState({ status: "downloaded", installPhase: null }),
  resetAttempt: () => updaterInstallerAdapter.resetAttempt(),
  watchdogEnabled: updaterInstallerAdapter.watchdogEnabled,
  canInstall: () => !isQuitting && updaterConfigured && updateState.status === "downloaded",
  confirm: async () => {
    runningBeforeInstall = [];
    windowsBeforeInstall = [];
    installCleanupStarted = false;
    const choice = await dialog.showMessageBox({
      type: "warning",
      message: "Restart F5 to install the update?",
      detail: "All windows will close and running agent work will be interrupted.",
      buttons: ["Restart to update", "Cancel"],
      defaultId: 0,
      cancelId: 1,
    });
    return choice.response === 0;
  },
  prepare: async () => {
    runningBeforeInstall = [...backends.values()].filter((runtime) => !runtime.stopped);
    windowsBeforeInstall = BrowserWindow.getAllWindows()
      .filter((window) => profileByWebContentsId.has(window.webContents.id))
      .map((window) => {
        let threadId: string | null = null;
        try {
          threadId = normalizeThreadIdForDesktopWindow(
            decodeURIComponent(new URL(window.webContents.getURL()).hash.slice(2)),
          );
        } catch {
          /* A window may still be loading. */
        }
        return {
          window,
          runtime: runtimeForRenderer(window.webContents.id),
          threadId,
          bounds: window.getBounds(),
        };
      });
    setUpdateState({ installPhase: "stopping" });
    // The installer owns this quit: repeats must not cut its cleanup short.
    isQuitting = true;
    updateInstallOwnsQuit = true;
    if (
      !(await withShutdownSpan(writeDesktopLogHeader, "desktop.app.closeWindows", () =>
        closeWindowsForQuit(BrowserWindow.getAllWindows()),
      ))
    ) {
      cancelQuit();
      restoreInstallWindows();
      return false;
    }
    writeDesktopLogHeader("update install: windows closed");
    installCleanupStarted = true;
    await cleanupBeforeExit();
    writeDesktopLogHeader("update install: cleanup complete");
    shutdownComplete = true;
    restoreStdIoCapture?.();
    return true;
  },
  // A marker left by a failed install is dropped at startup because the
  // running version will not match, so recovery does not need to clear it.
  onPrepared: () => {
    const toVersion = updateState.downloadedVersion;
    if (!toVersion) return;
    try {
      writeUpdateInstallMarker(updateInstallMarkerPath(), {
        fromVersion: updateState.currentVersion,
        toVersion,
        releaseNotes: updateState.releaseNotes ?? null,
      });
    } catch (error) {
      console.warn("[desktop-updater] Could not record the pending update", error);
    }
  },
  install: async () => {
    writeDesktopLogHeader("update install: launching installer");
    await updaterInstallerAdapter.install();
    writeDesktopLogHeader("update install: installer launched");
  },
  recover: async (message) => {
    writeDesktopLogHeader(`update install recovery: ${message}`);
    cancelQuit();
    try {
      const errors = await recoverUpdateSession<BackendRuntime>({
        cleanupStarted: installCleanupStarted,
        initializePreview: () => previewRuntime.initialize(),
        initializeComputer: initializeComputerSystem,
        initializeKeepAwake,
        runningBeforeInstall,
        startBackend,
        restoreWindows: restoreInstallWindows,
        resumeUpdates: () => {
          if (updaterConfigured) updatePoller.start();
        },
      });
      for (const error of errors) console.error("[desktop-updater] Session recovery failed", error);
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
    } catch (error) {
      console.error("[desktop-updater] Recovery failed", error);
    } finally {
      installStdIoCapture();
      setUpdateState(
        reduceDesktopUpdateStateOnInstallFailure(
          updateState,
          getUpdateErrorMessage(message, "install"),
        ),
      );
    }
  },
});
async function installDownloadedUpdate() {
  return updateInstaller.request();
}

function updateInstallMarkerPath(): string {
  return Path.join(app.getPath("userData"), "update-pending.json");
}

/** Written on the first launch, so its presence means F5 has run here before. */
function updatePreferencesPath(): string {
  return Path.join(app.getPath("userData"), "update-preferences.json");
}

/**
 * Swap the stock GitHub provider for one that skips feed entries whose update files are
 * not published (a draft's bare tag), so one stray tag can't break every beta check.
 */
function installF5GitHubFeed(): void {
  try {
    const options = f5GitHubFeedOptions(
      FS.readFileSync(Path.join(process.resourcesPath, "app-update.yml"), "utf8"),
    );
    if (options) autoUpdater.setFeedURL(options);
  } catch (error) {
    console.warn("[desktop-updater] Keeping the stock update feed provider:", error);
  }
}

async function configureAutoUpdater(): Promise<void> {
  const preferencesPath = updatePreferencesPath();
  const channel = initializeUpdatePreferences(preferencesPath, app.getVersion());
  try {
    updateInstallStartedAt = FS.statSync(updateInstallMarkerPath()).mtimeMs;
  } catch {
    updateInstallStartedAt = null;
  }
  const recentlyInstalled = consumeUpdateInstallMarker(updateInstallMarkerPath(), app.getVersion());
  if (!recentlyInstalled) updateInstallStartedAt = null;
  const disabledReason = getAutoUpdateDisabledReason({
    isDevelopment,
    isPackaged: app.isPackaged,
    platform: process.platform,
    appImage: process.env.APPIMAGE,
    isDebPackage: app.isPackaged && (await isDebPackage(process.platform, process.resourcesPath)),
    disabledByEnv: process.env.T3CODE_DISABLE_AUTO_UPDATE === "1",
    hasUpdateFeed: FS.existsSync(Path.join(process.resourcesPath, "app-update.yml")),
    runningFromReadOnlyLocation:
      process.platform === "darwin" &&
      (process.execPath.startsWith("/Volumes/") || process.execPath.includes("/AppTranslocation/")),
  });
  const enabled = disabledReason === null;
  if (enabled) installF5GitHubFeed();
  setUpdateState({
    ...createInitialDesktopUpdateState(app.getVersion(), desktopRuntimeInfo),
    enabled,
    status: enabled ? "idle" : "disabled",
    channel,
    message: disabledReason,
    recentlyInstalled,
  });
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  let lastLoggedDownloadMilestone = -1;
  updateController = createUpdateController({
    isQuitting: () => isQuitting,
    getState: () => updateState,
    emit: (state) => setUpdateState(state),
    writePreferences: (value) => writeUpdatePreferences(preferencesPath, value),
    port: {
      applySettings: (settings) => {
        autoUpdater.channel = settings.channel;
        autoUpdater.allowPrerelease = settings.allowPrerelease;
        autoUpdater.allowDowngrade = false;
      },
      check: async () => {
        const result = await autoUpdater.checkForUpdates();
        return result?.isUpdateAvailable
          ? {
              version: result.updateInfo.version,
              cachedDownload: await hasCachedUpdate(
                autoUpdater,
                result.updateInfo.files,
                desktopRuntimeInfo,
                process.platform,
                process.resourcesPath,
              ),
              releaseNotes: normalizeDesktopUpdateReleaseNotes(result.updateInfo.releaseNotes),
            }
          : null;
      },
      download: () => {
        lastLoggedDownloadMilestone = -1;
        return autoUpdater.downloadUpdate();
      },
    },
  });
  updateController.applyChannel(channel);
  if (!enabled) return;
  updaterConfigured = true;
  autoUpdater.fullChangelog = true;
  autoUpdater.disableDifferentialDownload = isArm64HostRunningIntelBuild(desktopRuntimeInfo);

  if (isArm64HostRunningIntelBuild(desktopRuntimeInfo)) {
    console.info(
      "[desktop-updater] Apple Silicon host detected while running Intel build; updates will switch to arm64 packages.",
    );
  }

  autoUpdater.on("checking-for-update", () => {
    console.info("[desktop-updater] Looking for updates...");
  });
  autoUpdater.on("error", (error) => {
    const message = getUpdateErrorMessage(error, resolveUpdaterErrorContext() ?? "check");
    if (updateInstaller.pending) {
      void updateInstaller.onError(message);
      return;
    }
    if (updateState.status !== "checking" && updateState.status !== "downloading") {
      setUpdateState({
        status: "error",
        message,
        checkedAt: new Date().toISOString(),
        downloadPercent: null,
        errorContext: resolveUpdaterErrorContext(),
        canRetry: updateState.availableVersion !== null || updateState.downloadedVersion !== null,
      });
    }
    console.error(`[desktop-updater] Updater error: ${message}`);
  });
  autoUpdater.on("download-progress", (progress) => {
    const percent = Math.floor(progress.percent);
    if (
      shouldBroadcastDownloadProgress(updateState, progress.percent) ||
      updateState.message !== null
    ) {
      setUpdateState(reduceDesktopUpdateStateOnDownloadProgress(updateState, progress));
    }
    const milestone = percent - (percent % 10);
    if (milestone > lastLoggedDownloadMilestone) {
      lastLoggedDownloadMilestone = milestone;
      console.info(`[desktop-updater] Download progress: ${percent}%`);
    }
  });
  autoUpdater.on("update-downloaded", (info) => {
    setUpdateState(
      reduceDesktopUpdateStateOnDownloadComplete(
        updateState,
        info.version,
        normalizeDesktopUpdateReleaseNotes(info.releaseNotes) ?? updateState.releaseNotes ?? null,
      ),
    );
    console.info(`[desktop-updater] Update downloaded: ${info.version}`);
  });

  updatePoller.start(true);
}
/**
 * One master key per host profile for the secrets its backend encrypts at rest, stored
 * wrapped by the OS keychain beside the profile's state. A VM guest keeps its own key file.
 */
const secretStoreKeys = new Map<string, () => Buffer | undefined>();
function secretStoreKeyHex(runtime: BackendRuntime): string | undefined {
  if (profileExecutionEnvironment(runtime.profile) !== "host") return undefined;
  let read = secretStoreKeys.get(runtime.profile.id);
  if (!read) {
    read = keychainConsentKey(
      Path.join(profileStateDir(STATE_DIR, runtime.profile), "secret-store.key"),
      {
        available: () => safeStorage.isEncryptionAvailable(),
        encrypt: (plain) => safeStorage.encryptString(plain),
        decrypt: (encrypted) => safeStorage.decryptString(encrypted),
      },
    );
    secretStoreKeys.set(runtime.profile.id, read);
  }
  return read()?.toString("hex");
}

function backendEnv(runtime: BackendRuntime = defaultBackend): NodeJS.ProcessEnv {
  const env = buildDesktopBackendEnv(process.env, {
    backendPort: runtime.backendPort,
    profileSlug: runtime.profile.slug,
    stateDir: STATE_DIR,
    stateDirSource: STATE_DIR_CONFIG.source,
    authToken: runtime.backendAuthToken,
    shellEnvironmentPrepared,
    secretStoreKey: secretStoreKeyHex(runtime),
  });
  if (app.isPackaged) {
    delete env.F5_REMOTE_RUNTIME_PINS;
    const pins = Path.join(app.getAppPath(), "remote-runtime-pins.json");
    if (FS.existsSync(pins)) env.F5_REMOTE_RUNTIME_PINS = FS.readFileSync(pins, "utf8");
  }
  return env;
}

function configureBackendRequestAuthentication(runtime: BackendRuntime = defaultBackend): void {
  const partition = profilePartition(runtime.profile);
  const profileSession = partition
    ? electronSession.fromPartition(partition)
    : electronSession.defaultSession;
  if (authenticatedSessions.has(profileSession)) return;
  authenticatedSessions.add(profileSession);
  profileSession.webRequest.onBeforeSendHeaders(
    { urls: [DESKTOP_BACKEND_REQUEST_FILTER] },
    (details, callback) => {
      callback({
        requestHeaders: authorizeDesktopBackendRequestHeaders({
          url: details.url,
          backendPort: runtime.backendPort,
          authToken: runtime.backendAuthToken,
          requestHeaders: details.requestHeaders,
          ...(details.webContents && details.frame
            ? {
                initiator: {
                  registeredRenderer:
                    appRendererWebContentsIds.has(details.webContents.id) &&
                    profileByWebContentsId.get(details.webContents.id) === runtime.profile.id,
                  mainFrame: details.frame === details.webContents.mainFrame,
                  frameOrigin: details.frame.origin,
                  appOrigin: isDevelopment
                    ? new URL(mainRendererUrl()).origin
                    : `${DESKTOP_SCHEME}://app`,
                },
              }
            : {}),
        }),
      });
    },
  );
}

let lastStartedVersion: string | null | undefined;
let failedRecoveryInstallVersion: string | null = null;
const recoveryHtmlByRuntime = new WeakMap<BackendRuntime, string>();
function startupRecoveryOffer() {
  if (lastStartedVersion === undefined) {
    try {
      lastStartedVersion =
        FS.readFileSync(Path.join(STATE_DIR, "desktop-last-started-version"), "utf8").trim() ||
        null;
    } catch {
      lastStartedVersion = null;
    }
  }
  if (updateState.errorContext === "install")
    failedRecoveryInstallVersion = updateState.downloadedVersion;
  return resolveStartupRecoveryOffer(updateState, lastStartedVersion, failedRecoveryInstallVersion);
}

function renderStartupRecovery(runtime: BackendRuntime): void {
  const window = runtime.recoveryWindow;
  if (!window || window.isDestroyed() || !runtime.startupFailure || isQuitting) return;
  const html = startupRecoveryHtml({
    version: app.getVersion(),
    profile: runtime.profile.name,
    failure: runtime.startupFailure,
    offer: startupRecoveryOffer(),
    logDir: LOG_DIR,
  });
  if (recoveryHtmlByRuntime.get(runtime) === html) return;
  recoveryHtmlByRuntime.set(runtime, html);
  void window.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html)).catch((error) => {
    recoveryHtmlByRuntime.delete(runtime);
    console.error("[desktop] Could not render startup recovery", error);
  });
}

function showStartupRecovery(runtime: BackendRuntime, reason: string): void {
  if (isQuitting) return;
  // Keep the diagnostic from the run that first failed; restart output is reset per run.
  runtime.startupFailure ??= { reason, output: runtime.outputTail.value };
  if (!runtime.recoveryWindow || runtime.recoveryWindow.isDestroyed()) {
    const window = new BrowserWindow({
      width: 760,
      height: 600,
      show: false,
      title: "F5 could not start",
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        zoomMode: "isolated",
      },
    });
    runtime.recoveryWindow = window;
    recoveryHtmlByRuntime.delete(runtime);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    let actionPending = false;
    window.webContents.on("will-navigate", (event, url) => {
      event.preventDefault();
      if (actionPending) return;
      const action = startupRecoveryAction(url);
      actionPending = true;
      void (async () => {
        const offer = startupRecoveryOffer();
        if (action === "quit") app.quit();
        else if (action === "retry") {
          await stopBackendAndWaitForExit(5_000, runtime);
          await openProfile(runtime.profile.id);
        } else if (action === "copy")
          clipboard.writeText(
            "F5 " +
              app.getVersion() +
              "\n" +
              runtime.profile.name +
              "\n" +
              runtime.startupFailure?.reason +
              "\n" +
              runtime.startupFailure?.output +
              "\nLogs: " +
              LOG_DIR,
          );
        else if (action === "download")
          await shell.openExternal(
            STARTUP_RECOVERY_RELEASES_URL +
              (offer.kind === "download" && offer.version
                ? "/tag/v" + encodeURIComponent(offer.version)
                : ""),
          );
        else if (action === "update" && offer.kind === "update") {
          if (updateState.status !== "downloaded") await downloadAvailableUpdate();
          if (updateState.status === "downloaded") await installDownloadedUpdate();
        }
      })()
        .catch((error) => console.error("[desktop] Startup recovery action failed", error))
        .finally(() => {
          actionPending = false;
          renderStartupRecovery(runtime);
        });
    });
    window.once("ready-to-show", () => window.show());
    window.on("closed", () => {
      if (runtime.recoveryWindow === window) runtime.recoveryWindow = null;
    });
    void checkForUpdates("startup-recovery");
  } else runtime.recoveryWindow.show();
  renderStartupRecovery(runtime);
}

function scheduleBackendRestart(reason: string, runtime: BackendRuntime = defaultBackend): void {
  if (isQuitting || runtime.stopped || runtime.restartTimer) return;
  const plan = planBackendRestart(runtime);
  if (plan.kind === "stop") {
    runtime.stopped = true;
    showStartupRecovery(runtime, reason);
    return;
  }
  if (!runtime.startupReady && runtime.restartAttempt >= STARTUP_FAILURE_RESTART_ATTEMPTS)
    showStartupRecovery(runtime, "The server could not start (" + reason + ").");

  const delayMs = plan.delayMs;
  console.error(`[desktop] backend exited unexpectedly (${reason}); restarting in ${delayMs}ms`);

  runtime.restartTimer = setTimeout(() => {
    runtime.restartTimer = null;
    startBackend(runtime);
  }, delayMs);
}

function startBackend(runtime: BackendRuntime = defaultBackend): void {
  if (isQuitting || runtime.stopped || runtime.backendProcess) return;

  const backendEntry = resolveBackendEntry();
  if (!FS.existsSync(backendEntry)) {
    scheduleBackendRestart(`missing server entry at ${backendEntry}`, runtime);
    return;
  }

  // No fallback: a profile whose environment has no launcher never starts elsewhere. Opening
  // refuses such a profile earlier; this also covers restarts and the startup Default.
  const resolved = resolveProfileBackendLauncher(runtime.profile, backendLaunchers);
  if (!resolved.ok) {
    runtime.stopped = true;
    showStartupRecovery(runtime, resolved.message);
    return;
  }

  const backendIncarnation = Crypto.randomUUID();
  runtime.outputTail = new BackendOutputTail();
  runtime.startupReady = false;
  runtime.startupProgressAt = 0;
  // Progress arrives asynchronously, so `launched` is set by then; a superseded
  // incarnation's progress is ignored.
  let launched: ChildProcess.ChildProcess | null = null;
  let launch: BackendLaunch;
  try {
    launch = resolved.launcher.launch({
      entry: backendEntry,
      nodeArgs: app.isPackaged ? compileCachePreloadArgs(__dirname) : [],
      cwd: resolveBackendCwd(),
      env: backendEnv(runtime),
      incarnation: backendIncarnation,
      profileId: runtime.profile.id,
      profileStateDir: profileStateDir(STATE_DIR, runtime.profile),
      port: runtime.backendPort,
      authToken: runtime.backendAuthToken,
      onStartupProgress: () => {
        if (launched !== null && runtime.backendProcess === launched)
          runtime.startupProgressAt = Date.now();
      },
    });
  } catch (error) {
    runtime.stopped = true;
    showStartupRecovery(runtime, error instanceof Error ? error.message : String(error));
    return;
  }
  const child = launch.process;
  launched = child;
  runtime.backendProcess = child;
  runtime.backendReachable = launch.reachable === undefined;
  void launch.reachable?.then(
    () => {
      if (runtime.backendProcess === child) runtime.backendReachable = true;
    },
    () => undefined,
  );
  computerSystem?.channel.registerChannel(runtime.profile.id, backendIncarnation, launch.channel);
  stopHealthMonitor(runtime);
  runtime.cancelHealthMonitor = monitorBackendHealth({
    isCurrent: () =>
      !isQuitting &&
      !runtime.stopped &&
      runtime.backendProcess === child &&
      isProfileBackendRunning(runtime),
    checkReady: () => checkBackendReady(runtime),
    onReady: () => {
      runtime.startupReady = true;
      runtime.startupFailure = null;
      if (
        runtime.recoveryWindow &&
        !BrowserWindow.getAllWindows().some(
          (window) => profileByWebContentsId.get(window.webContents.id) === runtime.profile.id,
        )
      ) {
        const restored = createWindow(null, runtime);
        mainWindow ??= restored;
      }
      runtime.recoveryWindow?.close();
      runtime.recoveryWindow = null;
    },
    startupTimeoutMs: resolved.launcher.readinessTimeoutMs,
    lastStartupProgressAt: () => runtime.startupProgressAt,
    onStartupTimeout: () =>
      showStartupRecovery(runtime, "The server started but did not become ready in time."),
    onSustainedHealth: () => {
      if (runtime === defaultBackend) {
        try {
          FS.writeFileSync(Path.join(STATE_DIR, "desktop-last-started-version"), app.getVersion());
          lastStartedVersion = app.getVersion();
        } catch (error) {
          console.warn("[desktop] Could not save last started version", error);
        }
      }
      if (runtime.restartAttempt > 0) {
        console.info(
          `[desktop] backend healthy for ${BACKEND_HEALTHY_RESET_MS}ms; resetting restart budget`,
        );
      }
      runtime.restartAttempt = 0;
    },
  });
  let backendSessionClosed = false;
  const closeBackendSession = (details: string) => {
    if (backendSessionClosed) return;
    backendSessionClosed = true;
    writeBackendSessionBoundary("END", details);
  };
  writeBackendSessionBoundary(
    "START",
    `pid=${child.pid ?? "unknown"} port=${runtime.backendPort} cwd=${resolveBackendCwd()}`,
  );
  captureBackendOutput(child, runtime, launch.stdoutIsLog);

  child.on("error", (error) => {
    if (runtime.backendProcess === child) {
      runtime.backendProcess = null;
      stopHealthMonitor(runtime);
    }
    closeBackendSession(`pid=${child.pid ?? "unknown"} error=${error.message}`);
    scheduleBackendRestart(error.message, runtime);
  });

  child.on("exit", (code, signal) => {
    if (isQuitting) {
      const drained = startShutdownSpan(
        writeDesktopLogHeader,
        "desktop.backendProcess.drainOutput",
        "pid=" + (child.pid ?? "unknown"),
      );
      child.once("close", () => drained());
    }
    const current = runtime.backendProcess === child;
    if (runtime.backendProcess === child) {
      runtime.backendProcess = null;
      stopHealthMonitor(runtime);
    }
    closeBackendSession(
      `pid=${child.pid ?? "unknown"} code=${code ?? "null"} signal=${signal ?? "null"}`,
    );
    if (isLinuxVmProfile(runtime.profile)) noteVmSupervisorExit(runtime.profile.id, code, signal);
    if (!current || isQuitting || runtime.stopped) return;
    if (code === 78) {
      runtime.stopped = true;
      let message = "Profile startup failed. Check its registry, lock, and configured port.";
      try {
        message = JSON.parse(
          FS.readFileSync(lastStartupErrorPath(runtime.profile.id), "utf8"),
        ).message;
      } catch {
        /* Startup may have failed before the diagnostic could be written. */
      }
      showStartupRecovery(runtime, message);
      return;
    }
    const reason = `code=${code ?? "null"} signal=${signal ?? "null"}`;
    scheduleBackendRestart(reason, runtime);
  });
}

/**
 * A VM supervisor shuts its VM down, confirmed by Lima, before every ordinary exit. It
 * reports a VM it couldn't shut down with VM_STOP_FAILED_EXIT_CODE, or with
 * `vmStillRunning` on a refusal; one killed by a signal never got to confirm anything.
 */
function noteVmSupervisorExit(
  profileId: string,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  if (signal !== null || code === VM_STOP_FAILED_EXIT_CODE) {
    strandedVms.add(profileId);
    return;
  }
  if (code === VM_REFUSED_EXIT_CODE) {
    // A refusal can also come from a supervisor that never touched the VM (its lock was
    // held), so only an explicit report changes what main knows.
    try {
      const report = JSON.parse(FS.readFileSync(lastStartupErrorPath(profileId), "utf8")) as {
        vmStillRunning?: unknown;
      };
      if (report.vmStillRunning === true) strandedVms.add(profileId);
    } catch {
      /* No report: nothing new is known. */
    }
    return;
  }
  strandedVms.delete(profileId);
}

/** Counts until the supervisor has exited, not merely been signalled to stop. */
function vmSupervisorAlive(runtime: BackendRuntime): boolean {
  const child = runtime.backendProcess;
  return !!child && child.exitCode === null && child.signalCode === null;
}

function stopHealthMonitor(runtime: BackendRuntime): void {
  runtime.cancelHealthMonitor?.();
  runtime.cancelHealthMonitor = null;
}

async function checkBackendReady(runtime: BackendRuntime): Promise<boolean> {
  if (!runtime.backendReachable) return false;
  try {
    const response = await fetch(
      `${getDesktopBackendHttpOrigin(runtime.backendPort)}/api/bootstrap`,
      {
        headers: { Authorization: `Bearer ${runtime.backendAuthToken}` },
        signal: AbortSignal.timeout(1000),
        redirect: "error",
      },
    );
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

function stopBackend(runtime: BackendRuntime = defaultBackend): void {
  runtime.stopped = true;
  stopHealthMonitor(runtime);
  if (runtime.restartTimer) {
    clearTimeout(runtime.restartTimer);
    runtime.restartTimer = null;
  }

  const child = runtime.backendProcess;
  if (!child) return;

  if (child.exitCode === null && child.signalCode === null) {
    void killProcessTreeAsync(child, { isGroupLeader: false, graceful: true });
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        void killProcessTreeAsync(child, { isGroupLeader: false, graceful: false });
      }
    }, backendStopGraceMs(runtime)).unref();
  }
}

/** A VM supervisor shuts its VM down before exiting; host backends get the usual 2 s. */
function backendStopGraceMs(runtime: BackendRuntime): number {
  const resolved = resolveProfileBackendLauncher(runtime.profile, backendLaunchers);
  return resolved.ok ? resolved.launcher.stopGraceMs : HOST_BACKEND_STOP_GRACE_MS;
}

async function stopBackendAndWaitForExit(
  timeoutMs = 5_000,
  runtime: BackendRuntime = defaultBackend,
): Promise<void> {
  runtime.stopped = true;
  stopHealthMonitor(runtime);
  if (runtime.restartTimer) {
    clearTimeout(runtime.restartTimer);
    runtime.restartTimer = null;
  }

  const child = runtime.backendProcess;
  if (!child) return;
  const backendChild = child;
  if (backendChild.exitCode !== null || backendChild.signalCode !== null) {
    runtime.backendProcess = null;
    return;
  }
  const graceMs = backendStopGraceMs(runtime);
  // Never give up on a backend before its own grace period, plus time for the forced kill.
  const waitMs = Math.max(timeoutMs, graceMs + 3_000);
  const endWait = isQuitting
    ? startShutdownSpan(
        writeDesktopLogHeader,
        "desktop.backendProcess.awaitExit",
        "pid=" + (backendChild.pid ?? "unknown"),
      )
    : undefined;

  await new Promise<void>((resolve) => {
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    let exitTimeoutTimer: ReturnType<typeof setTimeout> | null = null;

    function settle(): void {
      if (settled) return;
      settled = true;
      backendChild.off("exit", onExit);
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
      }
      if (exitTimeoutTimer) {
        clearTimeout(exitTimeoutTimer);
      }
      resolve();
    }

    function onExit(): void {
      settle();
    }

    backendChild.once("exit", onExit);
    // Asynchronous: a blocking taskkill once froze the main thread during update installs.
    void killProcessTreeAsync(backendChild, { isGroupLeader: false, graceful: true }).then(
      (result) => {
        if (!result.terminated || result.usedFallback)
          writeDesktopLogHeader(
            `backend stop: process tree kill pid=${backendChild.pid} ${JSON.stringify(result)}`,
          );
      },
    );

    forceKillTimer = setTimeout(() => {
      if (backendChild.exitCode === null && backendChild.signalCode === null) {
        void killProcessTreeAsync(backendChild, { isGroupLeader: false, graceful: false });
      }
    }, graceMs);
    forceKillTimer.unref();

    exitTimeoutTimer = setTimeout(() => {
      settle();
    }, waitMs);
    exitTimeoutTimer.unref();
  });
  const exited = backendChild.exitCode !== null || backendChild.signalCode !== null;
  endWait?.(exited ? "ok" : "timeout");
  if (!exited)
    throw new Error(
      `The ${runtime.profile.name} backend has not exited yet. Try Stop again before reopening or removing it.`,
    );
  if (runtime.backendProcess === backendChild) runtime.backendProcess = null;
}

const bootstrapGate = createBootstrapGate();
let lastOpenedProfileId = defaultBackend.profile.id;

async function ensureBackendRunning(runtime: BackendRuntime): Promise<void> {
  // Held from the synchronous cap check until the profile counts as running (or fails).
  const vmSlot: { release?: () => void } = {};
  try {
    await ensureProfileBackendWithSlot(runtime, (release) => {
      vmSlot.release = release;
    });
  } finally {
    vmSlot.release?.();
  }
}

async function ensureProfileBackendWithSlot(
  runtime: BackendRuntime,
  holdVmSlot: (release: () => void) => void,
): Promise<void> {
  await ensureProfileBackend(runtime, {
    stop: () => stopBackendAndWaitForExit(5000, runtime),
    prepare: async () => {
      if (isQuitting) throw new Error("F5 is shutting down.");
      // Before any port, auth or cap bookkeeping: a refused profile fails once, with its reason.
      requireProfileBackendLauncher(runtime.profile, backendLaunchers);
      const otherBackends = [...backends.values()].filter(
        (entry) => entry !== runtime && (!entry.stopped || isProfileBackendRunning(entry)),
      );
      if (otherBackends.length >= MAX_ACTIVE_PROFILE_BACKENDS)
        throw new Error("Six profiles are already running. Stop one before opening another.");
      if (isLinuxVmProfile(runtime.profile))
        holdVmSlot(
          vmSlots.reserve(runtime.profile.id, [
            // A stopping VM counts until its supervisor exits; a crashed one awaiting its
            // restart counts too, since the restart boots it again without a new check.
            ...[...backends.values()]
              .filter(
                (entry) =>
                  entry !== runtime &&
                  isLinuxVmProfile(entry.profile) &&
                  (!entry.stopped || vmSupervisorAlive(entry)),
              )
              .map((entry) => entry.profile.id),
            ...strandedVms,
          ]),
        );
      await ensureProfileConnection(
        runtime,
        () =>
          Effect.runPromise(
            Effect.service(NetService).pipe(
              Effect.flatMap((net) => net.reserveLoopbackPort()),
              Effect.provide(NetService.layer),
            ),
          ),
        () => Crypto.randomBytes(24).toString("hex"),
        getDesktopBackendWebSocketUrl,
      );
      await shellEnvironmentReady;
      if (isQuitting) throw new Error("F5 is shutting down.");
      configureBackendRequestAuthentication(runtime);
    },
    start: () => {
      writeDesktopLogHeader(`starting profile backend profile=${runtime.profile.id}`);
      startBackend(runtime);
    },
    ready: () =>
      waitForProfileBackend(
        () => !isQuitting && !runtime.stopped && isProfileBackendRunning(runtime),
        () => checkBackendReady(runtime),
        requireProfileBackendLauncher(runtime.profile, backendLaunchers).readinessTimeoutMs,
        () => runtime.startupProgressAt,
      ),
  });
}

interface ProfileOpenOptions {
  /** False shows the profile window without focusing it or activating F5. */
  activate?: boolean;
}
const openProfile = singleProfileOpen(async (id: string, options?: ProfileOpenOptions) => {
  try {
    await bootstrapGate.wait();
    if (isQuitting) return false;
    return await openProfileOnce(id, options);
  } catch (cause) {
    const runtime = backends.get(id);
    if (runtime && !runtime.backendProcess && !runtime.restartTimer) runtime.stopped = true;
    throw cause;
  }
});
async function openProfileOnce(
  profileId: string,
  options: ProfileOpenOptions = {},
): Promise<boolean> {
  const profile = readDesktopProfiles(STATE_DIR).find(
    (record) => record.id === profileId && record.status === "ready",
  );
  if (!profile) throw new Error("Profile is unknown or not ready.");
  const runtime = backends.get(profileId) ?? makeBackendRuntime(profile);
  backends.set(profileId, runtime);
  await ensureBackendRunning(runtime);
  if (isQuitting) return false;
  const existingWindow = BrowserWindow.getAllWindows().find(
    (window) => profileByWebContentsId.get(window.webContents.id) === profileId,
  );
  if (existingWindow && !existingWindow.isDestroyed()) {
    if (options.activate === false) {
      // A minimized window stays minimized: restoring it would take focus.
      if (!existingWindow.isVisible() && !existingWindow.isMinimized())
        existingWindow.showInactive();
    } else {
      if (existingWindow.isMinimized()) existingWindow.restore();
      existingWindow.show();
      existingWindow.focus();
    }
  } else createWindow(null, runtime, { activate: options.activate !== false });
  lastOpenedProfileId = profile.id;
  writeDesktopLogHeader(`profile open ready profile=${profile.id}`);
  return true;
}

const PROMPT_LINK_SCHEME_FOR_BUILD = promptLinkSchemeFor(isDevelopment);
const PROMPT_LINKS_AVAILABLE_CHANNEL = "desktop:prompt-links-available";
const promptLinks = new PromptLinkInbox(PROMPT_LINK_SCHEME_FOR_BUILD);
const appActivations = new Map<string, AppActivationEntry>();

function activateProject(request: DesktopAppRequest): Promise<void> {
  if (appActivations.has(request.id))
    return Promise.reject(new Error("Duplicate desktop request."));
  if (appActivations.size >= 32)
    return Promise.reject(new Error("Too many pending desktop requests."));
  const profileId = reopenTargetProfileId();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        complete(
          "Desktop activation is taking longer than expected and may still complete. Retry to reuse the project.",
        ),
      15_000,
    );
    const complete = (error?: string) => {
      clearTimeout(timer);
      appActivations.delete(request.id);
      if (error) reject(new Error(error));
      else resolve();
    };
    appActivations.set(request.id, { request, profileId, senderId: -1, complete });
    void openProfile(profileId)
      .then((opened) => {
        const entry = appActivations.get(request.id);
        if (!entry) return;
        if (!opened) {
          complete("The desktop app is quitting.");
          return;
        }
        const focused = BrowserWindow.getFocusedWindow();
        const window =
          focused && profileByWebContentsId.get(focused.webContents.id) === profileId
            ? focused
            : BrowserWindow.getAllWindows().find(
                (candidate) => profileByWebContentsId.get(candidate.webContents.id) === profileId,
              );
        if (!window || window.isDestroyed()) {
          complete("No desktop window is available.");
          return;
        }
        entry.senderId = window.webContents.id;
        if (process.platform === "darwin") app.focus({ steal: true });
        window.focus();
        window.webContents.send("desktop:app-activations-available");
      })
      .catch((error: unknown) =>
        complete(error instanceof Error ? error.message : "Could not open the desktop window."),
      );
  });
}

function registerPromptLinkProtocol(): void {
  const entryScript = entryScriptInArgv(process.argv);
  const registration = protocolClientRegistration({
    defaultApp: Boolean(process.defaultApp),
    execPath: process.execPath,
    entryScript: entryScript ? Path.resolve(entryScript) : undefined,
  });
  const registered = registration
    ? app.setAsDefaultProtocolClient(PROMPT_LINK_SCHEME_FOR_BUILD, registration.path, [
        ...registration.args,
      ])
    : app.setAsDefaultProtocolClient(PROMPT_LINK_SCHEME_FOR_BUILD);
  writeDesktopLogHeader(
    `prompt link protocol ${PROMPT_LINK_SCHEME_FOR_BUILD} registered=${registered}`,
  );
}

/**
 * The running instance opens every link in the profile in use, so a link never starts a second
 * F5. Renderers take queued links when they load, when told, and when their window gains focus.
 */
function receivePromptLink(url: string): void {
  // Before the app is ready no profile window exists, so the first one to load takes the link.
  const profileId = app.isReady() ? reopenTargetProfileId() : null;
  if (!promptLinks.receive(url, profileId)) {
    writeDesktopLogHeader("prompt link ignored: not a link this build opens");
    return;
  }
  if (!app.isReady() || isQuitting) return;
  reopenApplication();
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed()) window.webContents.send(PROMPT_LINKS_AVAILABLE_CHANNEL);
}

/** The profile a reopen brings forward: the focused window's, else the last one opened. */
function reopenTargetProfileId(): string {
  const window = BrowserWindow.getFocusedWindow();
  return (window && profileByWebContentsId.get(window.webContents.id)) ?? lastOpenedProfileId;
}

function reopenApplication(): void {
  if (!app.isReady() || isQuitting) return;
  const profileId = reopenTargetProfileId();
  const runtime = backends.get(profileId);
  if (runtime?.startupFailure && !runtime.startupReady) {
    showStartupRecovery(runtime, runtime.startupFailure.reason);
    return;
  }
  void openProfile(profileId).catch((error) => {
    writeDesktopLogHeader(
      `profile reopen failed profile=${profileId}: ${formatErrorMessage(error)}`,
    );
    if (!isQuitting) dialog.showErrorBox("Cannot reopen F5", formatErrorMessage(error));
  });
}

const readDesktopProcessMetrics = createDesktopProcessMetrics(() => app.getAppMetrics());

function registerIpcHandlers(): void {
  ipcMain.handle("desktop:is-app-activation-pending", (event, id: string) => {
    authorizeAppMainFrame(event, "Desktop activation");
    const runtime = runtimeForRenderer(event.sender.id);
    const entry = appActivations.get(id);
    return entry?.profileId === runtime.profile.id && entry.senderId === event.sender.id;
  });
  ipcMain.handle("desktop:resolve-activation-paths", async (event, values: unknown) => {
    authorizeAppMainFrame(event, "Resolve activation paths");
    if (!Array.isArray(values) || values.length > 10_000) throw new Error("Invalid paths");
    const fs = await import("node:fs/promises");
    const result: (string | null)[] = [];
    for (const value of values) {
      result.push(typeof value === "string" ? await fs.realpath(value).catch(() => null) : null);
    }
    return result;
  });
  ipcMain.handle("desktop:reveal-window", (event) => {
    revealSenderWindow(
      () => {
        authorizeAppMainFrame(event, "Window reveal");
      },
      () => BrowserWindow.fromWebContents(event.sender),
      () => {
        if (process.platform === "darwin") app.focus({ steal: true });
      },
    );
  });
  const assertFileCaller = (event: Electron.IpcMainInvokeEvent) => {
    assertFileActionCaller({
      registered: appRendererWebContentsIds.has(event.sender.id),
      mainFrame: event.senderFrame === event.sender.mainFrame,
      origin: event.senderFrame?.origin ?? "",
      expectedOrigin: isDevelopment ? new URL(mainRendererUrl()).origin : `${DESKTOP_SCHEME}://app`,
    });
    runtimeForRenderer(event.sender.id);
  };
  const fileActions = registerDesktopFileActions(ipcMain, {
    assertCaller: assertFileCaller,
    ...(process.platform === "darwin"
      ? {
          canStartDrag: (event: Electron.IpcMainInvokeEvent) =>
            (runtimeForRenderer(event.sender.id).profile.executionEnvironment ?? "host") === "host",
          startDrag: async (event: Electron.IpcMainInvokeEvent, path: string) => {
            const window = BrowserWindow.fromWebContents(event.sender);
            if (
              !window ||
              window.isDestroyed() ||
              window.webContents !== event.sender ||
              !window.isFocused()
            )
              return false;
            const icon = await app.getFileIcon(path, { size: "normal" });
            if (window.isDestroyed() || !window.isFocused()) return false;
            window.webContents.startDrag({ file: path, icon });
            return true;
          },
        }
      : {}),
    openExternal: (url) => shell.openExternal(url, { activate: true }),
    revealFile: (filePath) =>
      process.platform !== "darwin"
        ? Promise.resolve(shell.showItemInFolder(filePath))
        : new Promise<void>((resolve, reject) => {
            const launch = macRevealLaunch(filePath);
            ChildProcess.execFile(
              launch.file,
              launch.args,
              { timeout: MAC_REVEAL_TIMEOUT_MS },
              (error, _stdout, stderr) =>
                error
                  ? reject(new Error(macRevealFailureMessage(Object.assign(error, { stderr }))))
                  : resolve(),
            );
          }),
  });
  registerBrowserOpenIpc(ipcMain, {
    authorize: (event) => authorizeAppMainFrame(event, "Browser open answers"),
    prompt: browserOpenPrompt,
  });
  registerHtmlPreviewIpc(
    ipcMain,
    (event) => {
      if (
        !appRendererWebContentsIds.has(event.sender.id) ||
        event.senderFrame !== event.sender.mainFrame
      )
        throw new Error("HTML previews require an F5 app main frame.");
      const expectedOrigin = isDevelopment
        ? new URL(mainRendererUrl()).origin
        : `${DESKTOP_SCHEME}://app`;
      if (event.senderFrame.origin !== expectedOrigin)
        throw new Error("Untrusted HTML preview origin.");
      runtimeForRenderer(event.sender.id);
    },
    writeDesktopLogHeader,
  );
  const closeActiveHtmlPreview = registerActiveHtmlFilePreview(ipcMain, (event) => {
    const profileId = authorizeAppMainFrame(event, "Active HTML file previews");
    const runtime = runtimeForRenderer(event.sender.id);
    return { profileId, authToken: runtime.backendAuthToken };
  });
  // Startup diagnostics: only the first marker per main window is logged.
  ipcMain.on("desktop:startup-marker", (event, marker: unknown) => {
    try {
      authorizeAppMainFrame(event, "Startup diagnostics");
    } catch {
      return;
    }
    const createdAt = windowCreatedAtByWebContentsId.get(event.sender.id);
    if (marker !== "composer-ready" || createdAt === undefined) return;
    windowCreatedAtByWebContentsId.delete(event.sender.id);
    writeDesktopLogHeader(`window composer ready ms=${Math.round(performance.now() - createdAt)}`);
  });
  ipcMain.on("desktop:get-ws-url", (event) => {
    try {
      authorizeAppMainFrame(event, "Backend connection requests");
      const runtime = runtimeForRenderer(event.sender.id);
      event.returnValue = getDesktopBackendWebSocketUrl(
        runtime.backendPort,
        runtime.backendAuthToken,
      );
    } catch {
      event.returnValue = null;
    }
  });
  const cliInstaller = createDesktopCliInstaller({
    executable: process.execPath,
    entry: resolveBackendEntry(),
    launcherDirectory: Path.join(app.getPath("userData"), "cli"),
    home: OS.homedir(),
    transientPaths: Boolean(process.env.APPIMAGE),
  });
  for (const [channel, action] of [
    ["desktop:cli-command-state", cliInstaller.state],
    ["desktop:cli-command-install", cliInstaller.install],
  ] as const) {
    ipcMain.handle(channel, async (event) => {
      assertUpdateCaller(event, runtimeForRenderer);
      if (!app.isPackaged) {
        if (channel === "desktop:cli-command-state")
          return { supported: false, installedPaths: { f5: null, t3: null }, onPath: false };
        throw new Error("The CLI installer requires a packaged desktop application.");
      }
      return action();
    });
  }
  const handleAppIpc = createAppIpcRegistrar({
    ipcMain,
    authorize: authorizeAppMainFrame,
  });
  handleAppIpc(
    "desktop:close-active-html-file-preview",
    "Active HTML file previews",
    ({ profileId }, projectId: unknown) => {
      if (typeof projectId !== "string" || !projectId) throw new Error("Invalid preview project.");
      closeActiveHtmlPreview(profileId, projectId);
    },
  );
  handleAppIpc("desktop:get-process-metrics", "Process metrics", readDesktopProcessMetrics);
  handleAppIpc("desktop:take-prompt-links", "Prompt links", ({ event }) => {
    const runtime = runtimeForRenderer(event.sender.id);
    const links = promptLinks.take(runtime.profile.id);
    let profileCount = 1;
    try {
      profileCount = readDesktopProfiles(STATE_DIR).length;
    } catch {
      // Without a readable registry there is only the default profile to name.
    }
    // With several profiles, the user is told which one the link opened in.
    return { links, profileName: profileCount > 1 ? runtime.profile.name : null };
  });
  handleAppIpc("desktop:take-app-activations", "Desktop activation", ({ event }) => {
    const runtime = runtimeForRenderer(event.sender.id);
    return takeAppActivations(appActivations, runtime.profile.id, event.sender.id);
  });
  handleAppIpc(
    "desktop:complete-app-activation",
    "Desktop activation",
    ({ event }, id: string, error?: string) => {
      const runtime = runtimeForRenderer(event.sender.id);
      completeAppActivation(appActivations, runtime.profile.id, event.sender.id, id, error);
    },
  );
  handleAppIpc(DESKTOP_NOTIFICATION_SHOW_CHANNEL, "Notification", ({ profileId }, raw: unknown) => {
    if (!Notification.isSupported()) return false;
    const input = parseDesktopNotificationInput(raw);
    if (!input) throw new Error("Invalid notification.");
    return desktopNotifications.show(profileId, input);
  });
  handleAppIpc(
    DESKTOP_NOTIFICATION_TAKE_ACTIVATIONS_CHANNEL,
    "Notification activation",
    ({ event, profileId }) => desktopNotifications.take(profileId, event.sender.id),
  );
  handleAppIpc("desktop:switch-profile", "Profile switch", async ({ profileId }, id: unknown) => {
    if (typeof id !== "string") return false;
    const opened = await openProfile(id);
    if (opened && profileId !== id) closeActiveHtmlPreview(profileId);
    return opened;
  });
  handleAppIpc("desktop:stop-profile", "Profile stop", async (_ctx, id: unknown) => {
    if (typeof id !== "string") return false;
    const runtime = backends.get(id);
    if (!runtime) return true;
    closeActiveHtmlPreview(id);
    await stopBackendAndWaitForExit(5000, runtime);
    for (const window of BrowserWindow.getAllWindows())
      if (profileByWebContentsId.get(window.webContents.id) === id) window.close();
    return runtime.backendProcess === null;
  });
  handleAppIpc(PICK_FOLDER_CHANNEL, "Folder picker", async () => {
    const owner = BrowserWindow.getFocusedWindow() ?? mainWindow;
    const result = owner
      ? await dialog.showOpenDialog(owner, {
          properties: ["openDirectory", "createDirectory"],
        })
      : await dialog.showOpenDialog({
          properties: ["openDirectory", "createDirectory"],
        });
    if (result.canceled) return null;
    return result.filePaths[0] ?? null;
  });

  handleAppIpc(CONFIRM_CHANNEL, "Confirm dialog", async (_ctx, message: unknown) => {
    if (typeof message !== "string") {
      return false;
    }

    const owner = BrowserWindow.getFocusedWindow() ?? mainWindow;
    return showDesktopConfirmDialog(message, owner);
  });

  handleAppIpc(SET_THEME_CHANNEL, "Theme updates", async (_ctx, rawTheme: unknown) => {
    const theme = getSafeTheme(rawTheme);
    if (!theme) {
      return;
    }

    if (desktopTheme) desktopTheme.setSource(theme);
    else nativeTheme.themeSource = theme;
  });

  handleAppIpc(
    CONTEXT_MENU_CHANNEL,
    "Context menu",
    async (
      { event },
      items: ContextMenuItem[],
      position?: { x: number; y: number },
      fileAction?: { editorTarget: string },
    ) => {
      if (fileAction) {
        assertFileCaller(event);
        fileActions.clearNativeMenu(event.sender.id);
      }
      if (!Array.isArray(items) || items.length === 0) {
        return null;
      }

      const window = BrowserWindow.getFocusedWindow() ?? mainWindow;
      if (!window) return null;
      const popupPosition = resolveContextMenuPopupPosition(
        position,
        window.webContents.getZoomFactor(),
      );

      return new Promise<string | null>((resolve) => {
        const template = buildContextMenuTemplate(
          items,
          (id) => {
            if (
              (id === "open-in-editor" || id === "reveal-in-file-manager") &&
              typeof fileAction?.editorTarget === "string"
            )
              fileActions.nativeMenuSelected(
                event.sender.id,
                fileAction.editorTarget,
                id === "open-in-editor" ? "editor" : "reveal",
              );
            resolve(id);
          },
          getDestructiveMenuIcon() ?? undefined,
        );
        if (template.length === 0) {
          resolve(null);
          return;
        }

        const menu = Menu.buildFromTemplate(template);
        menu.popup({
          window,
          ...popupPosition,
          callback: () => resolve(null),
        });
      });
    },
  );

  handleAppIpc(READ_CLIPBOARD_TEXT_CHANNEL, "Clipboard reads", (_ctx, source: unknown) => {
    if (source !== "clipboard" && source !== "selection")
      throw new Error("Invalid clipboard source.");
    if (source === "selection" && process.platform !== "linux") return "";
    return (source === "selection" ? clipboard.selection : clipboard).readText();
  });

  handleAppIpc(
    COPY_IMAGE_CHANNEL,
    "Image copy",
    async (_ctx, rawBytes: unknown, snapshot: unknown) => {
      const bytes = readDesktopImageActionBytes(rawBytes);
      const image = nativeImage.createFromBuffer(Buffer.from(bytes));
      if (image.isEmpty()) {
        throw new Error("F5 could not decode the image for copying.");
      }
      const formats: Record<string, Blob> = {
        "image/png": new Blob([new Uint8Array(image.toPNG())]),
      };
      if (snapshot !== undefined) {
        if (
          typeof snapshot !== "object" ||
          snapshot === null ||
          !("html" in snapshot) ||
          typeof snapshot.html !== "string" ||
          snapshot.html.length > 256_000 ||
          !("text" in snapshot) ||
          typeof snapshot.text !== "string" ||
          snapshot.text.length > 255
        )
          throw new Error("Invalid Snap Shot clipboard payload.");
        formats["text/html"] = new Blob([snapshot.html], { type: "text/html" });
        formats["text/plain"] = new Blob([snapshot.text], { type: "text/plain" });
      }
      await clipboard.write([new ClipboardItem(formats)]);
    },
  );

  handleAppIpc(
    DOWNLOAD_IMAGE_CHANNEL,
    "Image download",
    async (_ctx, rawBytes: unknown, rawFilename: unknown) => {
      const bytes = readDesktopImageActionBytes(rawBytes);
      const filename = typeof rawFilename === "string" ? rawFilename : "image";
      const savedPath = await saveDesktopImageDownload({
        downloadsDirectory: app.getPath("downloads"),
        filename,
        bytes,
      });
      return { savedPath };
    },
  );

  handleAppIpc(OPEN_EXTERNAL_CHANNEL, "External links", async (_ctx, rawUrl: unknown) => {
    const externalUrl = getSafeShellExternalUrl(rawUrl);
    if (!externalUrl) {
      return false;
    }

    try {
      await shell.openExternal(externalUrl);
      return true;
    } catch {
      return false;
    }
  });

  handleAppIpc(
    OPEN_THREAD_WINDOW_CHANNEL,
    "Thread windows",
    async ({ event }, rawThreadId: unknown) => {
      const threadId = normalizeThreadIdForDesktopWindow(rawThreadId);
      if (!threadId) return false;
      const now = Date.now();
      const previous = lastOpenThreadWindowAtByRenderer.get(event.sender.id) ?? 0;
      if (
        now - previous < OPEN_THREAD_WINDOW_MIN_INTERVAL_MS ||
        BrowserWindow.getAllWindows().length >= MAX_DESKTOP_WINDOWS
      ) {
        return false;
      }
      lastOpenThreadWindowAtByRenderer.set(event.sender.id, now);
      try {
        createWindow(threadId, runtimeForRenderer(event.sender.id));
        return true;
      } catch (error) {
        console.error(`[desktop] failed to open thread window: ${formatErrorMessage(error)}`);
        return false;
      }
    },
  );

  const assertUpdateSender = (event: Electron.IpcMainInvokeEvent) =>
    assertUpdateCaller(event, runtimeForRenderer);
  ipcMain.removeHandler(UPDATE_GET_STATE_CHANNEL);
  ipcMain.handle(UPDATE_GET_STATE_CHANNEL, async (event) => {
    assertUpdateSender(event);
    return updateState;
  });

  ipcMain.removeHandler(UPDATE_CHECK_CHANNEL);
  ipcMain.handle(UPDATE_CHECK_CHANNEL, async (event) => {
    assertUpdateSender(event);
    return (
      updateController?.requestCheck("about") ?? {
        accepted: false,
        completed: false,
        state: updateState,
      }
    );
  });
  ipcMain.removeHandler(UPDATE_SET_CHANNEL_CHANNEL);
  ipcMain.handle(UPDATE_SET_CHANNEL_CHANNEL, async (event, channel: unknown) => {
    assertUpdateSender(event);
    if (channel !== "stable" && channel !== "beta") throw new Error("Invalid update channel");
    return (
      updateController?.setChannel(channel) ?? {
        accepted: false,
        completed: false,
        state: updateState,
      }
    );
  });
  ipcMain.removeHandler(UPDATE_CLAIM_RECENT_INSTALL_CHANNEL);
  ipcMain.handle(UPDATE_CLAIM_RECENT_INSTALL_CHANNEL, async (event) => {
    assertUpdateSender(event);
    const { claimed, state } = claimRecentInstall(updateState);
    if (claimed) setUpdateState(state);
    return claimed;
  });
  registerAppIconIpc(ipcMain, appIcon(), (event) => assertUpdateCaller(event, runtimeForRenderer));
  ipcMain.removeHandler(UPDATE_DOWNLOAD_CHANNEL);
  ipcMain.handle(UPDATE_DOWNLOAD_CHANNEL, async (event) => {
    assertUpdateSender(event);
    const result = await downloadAvailableUpdate();
    return {
      accepted: result.accepted,
      completed: result.completed,
      state: updateState,
    } satisfies DesktopUpdateActionResult;
  });

  ipcMain.removeHandler(UPDATE_INSTALL_CHANNEL);
  ipcMain.handle(UPDATE_INSTALL_CHANNEL, async (event) => {
    assertUpdateSender(event);
    if (isQuitting) {
      return {
        accepted: false,
        completed: false,
        state: updateState,
      } satisfies DesktopUpdateActionResult;
    }
    const result = await installDownloadedUpdate();
    return {
      accepted: result.accepted,
      completed: result.completed,
      state: updateState,
    } satisfies DesktopUpdateActionResult;
  });

  const previewHandle = (channel: string, run: (owner: number, ...args: unknown[]) => unknown) => {
    handleAppIpc(channel, "Preview controls", ({ event }, ...args: unknown[]) =>
      run(event.sender.id, ...args),
    );
  };
  const stringArg = (value: unknown) => {
    if (typeof value !== "string" || value.length > 200 || !value.trim())
      throw new Error("Invalid browser argument.");
    return value;
  };
  previewHandle("browser-profiles:list", async (id) => {
    const profiles = browserStore(id).profiles;
    const selected = browserSelection.get(id) ?? (await profiles.config()).id;
    return (await profiles.list()).map((profile) => ({
      ...profile,
      selected: profile.id === selected,
    }));
  });
  previewHandle("browser-profiles:create", (id, name, persistent) => {
    if (typeof persistent !== "boolean") throw new Error("Invalid profile mode.");
    return browserStore(id).profiles.create(stringArg(name), persistent);
  });
  previewHandle("browser-profiles:select", async (id, profile) => {
    const value = stringArg(profile);
    await browserStore(id).profiles.select(value);
    browserSelection.set(id, value);
  });
  previewHandle("browser-profiles:set-agents-allowed", async (id, profile, allowed) => {
    if (typeof allowed !== "boolean") throw new Error("Invalid browser profile permission.");
    const partition = await browserStore(id).profiles.setAgentsAllowed(stringArg(profile), allowed);
    const discards: Promise<unknown>[] = [];
    for (const [tabId, tab] of previewTabs) {
      if (tab.partition !== partition) continue;
      tab.browserProfileAllowsAgents = allowed;
      if (!allowed) {
        cancelPreviewAutomation(tabId);
        for (const [recordingId, recording] of previewRecordingOwnerById) {
          if (recording.agent && recording.scopedTabId === tabId) {
            previewRecordingOwnerById.delete(recordingId);
            discards.push(previewRuntime.discardRecording(recordingId));
          }
        }
      }
    }
    await Promise.all(discards);
  });
  previewHandle("browser-profiles:delete", async (id, profile) => {
    const profileId = stringArg(profile);
    const partition = (await browserStore(id).profiles.config(profileId)).partition;
    if ([...previewTabs.values()].some((tab) => tab.partition === partition))
      throw new Error("Close this profile's tabs before deleting it.");
    await browserStore(id).profiles.delete(profileId);
    for (const [owner, selected] of browserSelection)
      if (selected === profileId) browserSelection.set(owner, "default");
  });
  previewHandle("browser-import:permissions", () =>
    process.platform === "darwin"
      ? shell.openExternal(
          "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
        )
      : undefined,
  );
  previewHandle("browser-import:sources", (id) => browserStore(id).imports.sources());
  previewHandle("browser-import:start", (id, source, profile, name) =>
    browserStore(id).imports.start(stringArg(source), stringArg(profile), stringArg(name)),
  );
  previewHandle("browser-import:cancel", (id, job) =>
    browserStore(id).imports.cancel(stringArg(job)),
  );
  previewHandle("browser-import:status", (id, job) =>
    browserStore(id).imports.status(stringArg(job)),
  );
  previewHandle("desktop-preview:link-target", (id, target) => {
    if (target !== "system" && target !== "preview") throw new Error("Invalid link target.");
    previewLinkTargets.set(id, target);
  });
  previewHandle("desktop-preview:muted", (id, tab, muted) => {
    if (typeof muted !== "boolean") throw new Error("Invalid mute flag.");
    setPreviewMuted(scopedPreviewTabId(id, stringArg(tab)), muted);
  });
  previewHandle("desktop-preview:zoom", (id, tab, factor) => {
    if (typeof factor !== "number" || !Number.isFinite(factor) || factor < 0.25 || factor > 3)
      throw new Error("Invalid zoom.");
    setPreviewZoom(scopedPreviewTabId(id, stringArg(tab)), factor);
  });
  ipcMain.on("preview:mouse-navigate", (event, direction) => {
    const entry = [...previewTabs.values()].find(
      (entry) => entry.webContentsId === event.sender.id,
    );
    if (!entry || !isPreviewGuestWebContents(event.sender)) return;
    const history = event.sender.navigationHistory;
    if (direction === "back" && history.canGoBack()) history.goBack();
    if (direction === "forward" && history.canGoForward()) history.goForward();
  });
  let capturePending = false;
  const capture = async (owner: number) => {
    if (capturePending) throw new Error("A SnapShot is already being captured.");
    if (process.platform !== "darwin") throw new Error("SnapShot is currently available on macOS.");
    if (systemPreferences.getMediaAccessStatus("screen") !== "granted")
      throw new Error("Grant Screen Recording permission to F5 in System Settings.");
    capturePending = true;
    try {
      return await captureMacWindow({
        pid: process.pid,
        image: (bytes) => nativeImage.createFromBuffer(bytes),
        focus: () => {
          const window = BrowserWindow.fromWebContents(electronWebContents.fromId(owner)!);
          window?.show();
          window?.focus();
        },
      });
    } finally {
      capturePending = false;
    }
  };
  previewHandle("snapshot:permissions", () => capturePermissions());
  previewHandle("snapshot:capture", (id) => capture(id));
  previewHandle("snapshot:permissions-open", () =>
    openComputerPermissionSettings("screen-recording"),
  );
  const captureShortcut = new CaptureShortcut(
    (key, run) => globalShortcut.register(key, run),
    (key) => globalShortcut.unregister(key),
    () => BrowserWindow.getFocusedWindow()?.webContents.id ?? lastCaptureOwner,
  );
  const captureShortcutOwners = new Set<number>();
  previewHandle("snapshot:configure", (id, shortcut, enabled) => {
    if (typeof enabled !== "boolean") throw new Error("Invalid shortcut flag.");
    const key = stringArg(shortcut);
    if (process.platform !== "darwin") throw new Error("SnapShot is currently available on macOS.");
    captureShortcut.configure(id, key, enabled, () => {
      void capture(id)
        .then((result) => {
          const owner = electronWebContents.fromId(id);
          if (owner && !owner.isDestroyed()) owner.send("snapshot:captured", result);
        })
        .catch(() => {
          void dialog.showMessageBox({
            type: "warning",
            message: "SnapShot capture failed.",
            detail:
              "Check Screen Recording and Accessibility permissions in F5's Integrations settings, then retry.",
          });
        });
    });
    if (enabled && !captureShortcutOwners.has(id)) {
      captureShortcutOwners.add(id);
      const window = BrowserWindow.fromWebContents(electronWebContents.fromId(id)!);
      if (window?.isFocused()) lastCaptureOwner = id;
      window?.on("focus", () => {
        lastCaptureOwner = id;
      });
      electronWebContents.fromId(id)?.once("destroyed", () => {
        captureShortcutOwners.delete(id);
        captureShortcut.release(id);
      });
    }
  });
  registerPreviewIpc(handleAppIpc, (ownerWebContentsId) => {
    const scopeTabId = (tabId: string) => scopedPreviewTabId(ownerWebContentsId, tabId);
    const requireOwnedRecording = (recordingId: string) => {
      if (previewRecordingOwnerById.get(recordingId)?.ownerWebContentsId !== ownerWebContentsId) {
        throw new Error("Preview recording is not owned by this window.");
      }
    };
    return {
      getConfig: async () => ({
        partition: (await browserStore(ownerWebContentsId).profiles.config()).partition,
        preload: pathToFileURL(Path.join(__dirname, "preview", "guestPreload.js")).href,
        webPreferences: PREVIEW_WEBVIEW_PREFERENCES,
      }),
      createTab: async (tabId, defaults) => {
        const entry = ensurePreviewTabEntry(scopeTabId(tabId));
        if (!entry) throw new Error("Invalid tab.");
        const config = await browserStore(ownerWebContentsId).profiles.withConfig(
          entry.browserProfileId ?? browserSelection.get(ownerWebContentsId),
          (config) => {
            entry.ownerWebContentsId = ownerWebContentsId;
            entry.partition = config.partition;
            entry.browserProfileId = config.id;
            entry.browserProfileAllowsAgents = browserProfileAllowsAgents(config);
            browserSelection.set(ownerWebContentsId, config.id);
            return config;
          },
        );
        if (defaults && !entry.defaultsApplied) {
          entry.defaultsApplied = true;
          entry.zoomFactor = defaults.zoomFactor;
          entry.muted = defaults.muted;
        }
        return {
          partition: config.partition,
          profileId: config.id,
          preload: pathToFileURL(Path.join(__dirname, "preview", "guestPreload.js")).href,
          webPreferences: PREVIEW_WEBVIEW_PREFERENCES,
        };
      },
      closeTab: (tabId) => closePreviewTab(scopeTabId(tabId)),
      registerWebview: (tabId, webContentsId) => {
        const scopedTabId = scopeTabId(tabId);
        const entry = ensurePreviewTabEntry(scopedTabId);
        if (!entry) return false;
        entry.ownerWebContentsId = ownerWebContentsId;
        if (!entry.partition) return false;
        const guest = electronWebContents.fromId(webContentsId);
        if (!guest || guest.session !== electronSession.fromPartition(entry.partition))
          return false;
        return registerPreviewWebContents(scopedTabId, webContentsId);
      },
      navigate: async (tabId, rawUrl, agent) => {
        const scopedTabId = scopeTabId(tabId);
        const guest = getPreviewWebContents(scopedTabId);
        const url = getSafePreviewUrl(rawUrl, previewTabExternalHosts(scopedTabId));
        if (!guest || !url) throw new Error("Preview navigation target is invalid.");
        const entry = lookupPreviewTabEntry(scopedTabId);
        if (entry) entry.documentGeneration += 1;
        if (!agent) return loadPreviewURL(guest, url);
        await previewAutomationControl.run(scopedTabId, async (takeover) => {
          requireAgentBrowserProfile(scopedTabId);
          if (getPreviewWebContents(scopedTabId) !== guest)
            throw new Error("Preview navigation target changed.");
          previewPicker.assertAutomationAllowed(guest);
          // Redirects from an agent's navigation are blocked, never opened externally.
          markAgentNavigation(scopedTabId);
          try {
            await withPreviewWake(guest, () => loadPreviewURL(guest, url));
          } catch (error) {
            takeover.check();
            throw error;
          }
          takeover.check();
        });
      },
      goBack: (tabId) => {
        const guest = getPreviewWebContents(scopeTabId(tabId));
        if (guest?.canGoBack()) guest.goBack();
      },
      goForward: (tabId) => {
        const guest = getPreviewWebContents(scopeTabId(tabId));
        if (guest?.canGoForward()) guest.goForward();
      },
      refresh: (tabId) => getPreviewWebContents(scopeTabId(tabId))?.reload(),
      hardReload: (tabId) => getPreviewWebContents(scopeTabId(tabId))?.reloadIgnoringCache(),
      openDevTools: (tabId) =>
        getPreviewWebContents(scopeTabId(tabId))?.openDevTools({ mode: "detach" }),
      pickElement: (tabId) => pickPreviewElement(scopeTabId(tabId)),
      cancelPickElement: async (tabId) => {
        const guest = getPreviewWebContents(scopeTabId(tabId));
        if (guest) await previewPicker.cancel(guest);
      },
      automationStatus: (tabId) => previewAutomationStatus(scopeTabId(tabId)),
      automationSnapshot: (tabId, save) => previewAutomationSnapshot(scopeTabId(tabId), save),
      automationClick: (tabId, input) => previewAutomationClick(scopeTabId(tabId), input),
      automationType: (tabId, input) => previewAutomationType(scopeTabId(tabId), input),
      automationPress: (tabId, input) => previewAutomationPress(scopeTabId(tabId), input),
      automationScroll: (tabId, input) => previewAutomationScroll(scopeTabId(tabId), input),
      automationEvaluate: (tabId, input) => previewAutomationEvaluate(scopeTabId(tabId), input),
      automationWaitFor: (tabId, input) => previewAutomationWaitFor(scopeTabId(tabId), input),
      automationCancel: (tabId) => cancelPreviewAutomation(scopeTabId(tabId)),
      setNavigationPolicy: (tabId, externalHosts) =>
        setPreviewNavigationPolicy(scopeTabId(tabId), externalHosts),
      captureThumbnail: (tabId) => capturePreviewThumbnail(scopeTabId(tabId)),
      setViewport: (tabId, viewport) => previewRuntime.setViewport(scopeTabId(tabId), viewport),
      setColorScheme: (tabId, colorScheme) =>
        previewRuntime.setColorScheme(scopeTabId(tabId), colorScheme),
      captureScreenshot: async (tabId, agent) => {
        const scopedTabId = scopeTabId(tabId);
        const generation = lookupPreviewTabEntry(scopedTabId)?.documentGeneration;
        if (agent) requireAllowedPreviewPage(scopedTabId, requirePreviewWebContents(scopedTabId));
        const artifact = await previewRuntime.captureScreenshot(scopedTabId);
        if (agent) {
          requireAllowedPreviewPage(scopedTabId, requirePreviewWebContents(scopedTabId));
          if (lookupPreviewTabEntry(scopedTabId)?.documentGeneration !== generation)
            throw new Error("Preview document changed during screenshot capture.");
        }
        return artifact;
      },
      setArtifactRetention: (days) =>
        previewRuntime.setArtifactRetention(
          runtimeForRenderer(ownerWebContentsId).profile.id,
          days,
        ),
      recordingStart: async (tabId, agent) => {
        const scopedTabId = scopeTabId(tabId);
        const generation = lookupPreviewTabEntry(scopedTabId)?.documentGeneration;
        if (agent) requireAllowedPreviewPage(scopedTabId, requirePreviewWebContents(scopedTabId));
        const recording = await previewRuntime.startRecording(scopedTabId);
        if (agent) {
          try {
            requireAllowedPreviewPage(scopedTabId, requirePreviewWebContents(scopedTabId));
            if (lookupPreviewTabEntry(scopedTabId)?.documentGeneration !== generation)
              throw new Error("Preview document changed during recording setup.");
          } catch (error) {
            await previewRuntime.discardRecording(recording.recordingId);
            throw error;
          }
        }
        previewRecordingOwnerById.set(recording.recordingId, {
          ownerWebContentsId,
          scopedTabId,
          agent,
        });
        return recording;
      },
      recordingAppend: (recordingId, chunk) => {
        requireOwnedRecording(recordingId);
        return previewRuntime.appendRecordingChunk(recordingId, chunk);
      },
      recordingStop: async (recordingId) => {
        requireOwnedRecording(recordingId);
        try {
          return await previewRuntime.stopRecording(recordingId);
        } finally {
          previewRecordingOwnerById.delete(recordingId);
        }
      },
      recordingDiscard: async (recordingId) => {
        requireOwnedRecording(recordingId);
        try {
          await previewRuntime.discardRecording(recordingId);
        } finally {
          previewRecordingOwnerById.delete(recordingId);
        }
      },
    };
  });
}

function getIconOption(): { icon: string } | Record<string, never> {
  if (process.platform === "darwin") return {}; // macOS uses .icns from app bundle
  const ext = process.platform === "win32" ? "ico" : "png";
  const iconPath = appIcon().windowIconPath() ?? resolveIconPath(ext);
  return iconPath ? { icon: iconPath } : {};
}

function mainRendererUrl(): string {
  return isDevelopment
    ? (process.env.VITE_DEV_SERVER_URL as string)
    : `${DESKTOP_SCHEME}://app/index.html`;
}

function createWindow(
  initialThreadId: string | null = null,
  runtime: BackendRuntime = defaultBackend,
  { activate = true }: { activate?: boolean } = {},
): BrowserWindow {
  const partition = profilePartition(runtime.profile);
  const appSession = partition
    ? electronSession.fromPartition(partition)
    : electronSession.defaultSession;
  registerDesktopProtocol(appSession);
  const rendererOrigin = appRendererOrigin();
  installAppFramePermissionPolicy(appSession, rendererOrigin);
  const rendererUrl = rendererUrlForThread(mainRendererUrl(), initialThreadId);
  const createdAt = performance.now();
  const placementPath =
    initialThreadId === null
      ? Path.join(STATE_DIR, "main-window-" + runtime.profile.id + ".json")
      : null;
  const placement = placementPath ? readMainWindowPlacement(placementPath) : null;
  const canRestorePlacement =
    placement !== null &&
    fitsConnectedDisplay(
      placement.bounds,
      screen.getAllDisplays().map((display) => display.bounds),
    );
  const window = new BrowserWindow({
    width: 1100,
    height: 780,
    ...(canRestorePlacement ? placement.bounds : {}),
    minWidth: 400,
    minHeight: 360,
    show: false,
    autoHideMenuBar: true,
    ...getIconOption(),
    title: APP_DISPLAY_NAME,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: {
      ...(partition ? { partition } : {}),
      additionalArguments: [
        ...profileWindowArguments(runtime.profile.id),
        `--f5-profile-environment=${runtime.profile.executionEnvironment ?? "host"}`,
        `--f5-system-locale=${systemLocale(app.getSystemLocale(), process.platform, process.env, (key) => systemPreferences.getUserDefault(key, "boolean"))}`,
        `--${APP_ICON_ARGUMENT}=${appIcon().id()}`,
      ],
      preload: Path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      zoomMode: "isolated",
    },
  });

  if (placementPath) persistMainWindowPlacement(window, placementPath, placement);
  appRendererWebContentsIds.add(window.webContents.id);
  profileByWebContentsId.set(window.webContents.id, runtime.profile.id);
  window.on("focus", () => {
    lastOpenedProfileId = runtime.profile.id;
  });
  window.webContents.once("destroyed", () => {
    appRendererWebContentsIds.delete(rendererWebContentsId);
    appIconController?.releaseCaller(rendererWebContentsId);
  });
  window.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    const partition = typeof params.partition === "string" ? params.partition : "";
    if (!browserStores.get(runtime.profile.id)?.profiles.ownsPartition(partition)) {
      event.preventDefault();
      return;
    }
    // Every guest attaches blank, even loopback: a local page could redirect elsewhere
    // before this tab's allowlist and navigation listeners exist. The renderer navigates
    // once the guest registers and those are in place.
    params.src = "about:blank";
    installPreviewPermissionPolicy(electronSession.fromPartition(partition), {
      isUserDriven: (guest) => {
        return (
          !guest.isDestroyed() &&
          [...previewTabs.entries()].some(
            ([tabId, tab]) => tab.webContentsId === guest.id && !isAgentPreviewNavigation(tabId),
          )
        );
      },
      confirmGeolocation: async (guest, origin) => {
        const host = guest.isDestroyed() ? null : guest.hostWebContents;
        const parent = host && !host.isDestroyed() ? BrowserWindow.fromWebContents(host) : null;
        if (!parent || parent.isDestroyed()) return undefined;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        locationPromptsByGuest.set(guest, controller);
        guest.once("did-start-navigation", cancel);
        guest.once("destroyed", cancel);
        guest.once("render-process-gone", cancel);
        try {
          const options = previewLocationPromptOptions(origin, controller.signal);
          const { response } =
            process.platform === "win32"
              ? await dialog.showMessageBox(options)
              : await dialog.showMessageBox(parent, options);
          return controller.signal.aborted ? undefined : response === 0;
        } finally {
          locationPromptsByGuest.delete(guest);
          guest.off("did-start-navigation", cancel);
          guest.off("destroyed", cancel);
          guest.off("render-process-gone", cancel);
        }
      },
    });
    // A page that goes fullscreen fills its own webview instead of the whole F5 window.
    webPreferences.disableHtmlFullscreenWindowResize = true;
    webPreferences.zoomMode = "isolated";
    webPreferences.sandbox = true;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.additionalArguments = [
      ...(webPreferences.additionalArguments ?? []).filter(
        (argument) => argument !== PASSKEY_BRIDGE_ARGUMENT,
      ),
      ...(previewPasskeys.bridgeEnabled ? [PASSKEY_BRIDGE_ARGUMENT] : []),
    ];
    webPreferences.preload = Path.join(__dirname, "preview", "guestPreload.js");
  });

  // A page in the thread can take the window full screen (a video, say). Escape always leaves,
  // read here before any page script can swallow the key.
  let htmlFullScreen = false;
  window.webContents.on("enter-html-full-screen", () => {
    htmlFullScreen = true;
  });
  window.webContents.on("leave-html-full-screen", () => {
    htmlFullScreen = false;
  });
  window.webContents.on("before-input-event", (event, input) => {
    if (!htmlFullScreen || input.type !== "keyDown" || input.key !== "Escape") return;
    event.preventDefault();
    void window.webContents
      .executeJavaScript("document.fullscreenElement && document.exitFullscreen()", true)
      .catch(() => undefined);
  });

  window.webContents.on("context-menu", (event, params) => {
    event.preventDefault();

    const menuTemplate: MenuItemConstructorOptions[] = [];

    if (params.misspelledWord) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
        menuTemplate.push({
          label: suggestion,
          click: () => window.webContents.replaceMisspelling(suggestion),
        });
      }
      if (params.dictionarySuggestions.length === 0) {
        menuTemplate.push({ label: "No suggestions", enabled: false });
      }
      menuTemplate.push({ type: "separator" });
    }

    menuTemplate.push(
      { role: "cut", enabled: params.editFlags.canCut },
      { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste },
      { role: "selectAll", enabled: params.editFlags.canSelectAll },
    );

    Menu.buildFromTemplate(menuTemplate).popup({ window });
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    const externalUrl = getSafeExternalUrl(url);
    if (externalUrl) {
      void shell.openExternal(externalUrl);
    }
    return { action: "deny" };
  });

  // Wheel events carry no phase; the renderer's swipe navigation needs to know when fingers lift.
  // Two-finger page swipes are a macOS trackpad convention, so other platforms get none.
  if (process.platform === "darwin") {
    // Read from the wheel event that starts each scroll; the gesture events do not carry it.
    let wheelPrecise: boolean | undefined;
    window.webContents.on("input-event", (_event, input) => {
      if (input.type === "mouseWheel") {
        const precise = (input as { hasPreciseScrollingDeltas?: unknown })
          .hasPreciseScrollingDeltas;
        wheelPrecise = typeof precise === "boolean" ? precise : undefined;
      } else if (input.type === "gestureScrollBegin") {
        window.webContents.send(
          TRACKPAD_SCROLL_CHANNEL,
          wheelPrecise === undefined
            ? { phase: "begin" }
            : { phase: "begin", precise: wheelPrecise },
        );
      } else if (input.type === "gestureScrollEnd") {
        window.webContents.send(TRACKPAD_SCROLL_CHANNEL, { phase: "end" });
      }
    });
  }

  const rendererWebContentsId = window.webContents.id;
  const rendererCrashRecovery = new MainRendererCrashRecovery({
    cleanupRendererResources: () => resetRendererOwnedPreviewResources(rendererWebContentsId),
    reloadRenderer: async () => {
      if (!window.isDestroyed()) {
        await window.loadURL(rendererUrl);
      }
    },
    showCrashScreen: async () => {
      if (!window.isDestroyed()) {
        await window.loadURL(mainRendererCrashScreenUrl(rendererUrl));
      }
    },
    reportError: (operation, error) => {
      const message = formatErrorMessage(error);
      console.error(`[renderer-recovery] ${operation} failed: ${message}`);
      writeDesktopLogHeader(`renderer recovery ${operation} failed error=${message}`);
    },
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") return;
    const reason = sanitizeLogValue(details.reason);
    writeDesktopLogHeader(
      `main renderer process gone reason=${reason} exitCode=${details.exitCode}`,
    );
    void rendererCrashRecovery.handleCrash();
  });
  const allowRendererNavigation = (event: Electron.Event, url: string) => {
    if (isAppRendererUrl(url, rendererOrigin)) return true;
    event.preventDefault();
    const externalUrl = getSafeExternalUrl(url);
    if (externalUrl) void shell.openExternal(externalUrl);
    return false;
  };
  window.webContents.on("will-navigate", (event, url) => {
    if (!allowRendererNavigation(event, url)) return;
    if (url === rendererUrl) rendererCrashRecovery.beginManualRetry();
  });
  window.webContents.on("will-redirect", (event) => {
    if (event.isMainFrame && !isAppRendererUrl(event.url, rendererOrigin)) event.preventDefault();
  });
  const blocksEmbeddedFrameNavigation = createEmbeddedFrameNavigationGuard();
  window.webContents.on("will-frame-navigate", (event) => {
    const frameIds: number[] = [];
    for (let frame = event.frame; frame; frame = frame.parent) frameIds.push(frame.frameTreeNodeId);
    const blocked = blocksEmbeddedFrameNavigation({
      isMainFrame: event.isMainFrame,
      isSameDocument: event.isSameDocument,
      frameIds,
      frameUrl: event.frame?.url,
      url: event.url,
    });
    if (blocked) event.preventDefault();
  });

  const applyWindowTitle = (pageTitle: string) =>
    window.setTitle(
      composeNativeWindowTitle({ pageTitle, appName: APP_DISPLAY_NAME, profile: runtime.profile }),
    );
  // Composition stays here so every page title (and its attention prefix) gets the profile.
  window.on("page-title-updated", (event, title) => {
    event.preventDefault();
    applyWindowTitle(title);
  });
  window.webContents.on("did-finish-load", () => {
    applyWindowTitle(window.webContents.getTitle());
    emitUpdateState();
  });
  windowCreatedAtByWebContentsId.set(rendererWebContentsId, createdAt);
  showMainWindowWhenReady(window, activate, canRestorePlacement && placement.maximized, () => {
    writeDesktopLogHeader(`window first paint ms=${Math.round(performance.now() - createdAt)}`);
  });

  void window.loadURL(rendererUrl);
  if (isDevelopment) {
    window.webContents.openDevTools({ mode: "detach" });
  }

  window.on("closed", () => {
    profileByWebContentsId.delete(rendererWebContentsId);
    windowCreatedAtByWebContentsId.delete(rendererWebContentsId);
    rendererCrashRecovery.dispose();
    lastOpenThreadWindowAtByRenderer.delete(rendererWebContentsId);
    void resetRendererOwnedPreviewResources(rendererWebContentsId);
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  return window;
}

// Override Electron's userData path before the `ready` event so that
// Chromium session data uses a filesystem-friendly directory name.
// Must be called synchronously at the top level — before `app.whenReady()`.
app.setPath("userData", resolveUserDataPath());

if (process.platform === "linux") {
  const switchValue = (name: string) =>
    app.commandLine.hasSwitch(name) ? app.commandLine.getSwitchValue(name) : null;
  // Chromium keeps only the last --disable-features value, so pass the merged list.
  const disableFeatures = resolveLinuxDisableFeaturesSwitch({
    env: process.env,
    ozonePlatform: switchValue("ozone-platform"),
    enableFeatures: switchValue("enable-features"),
    disableFeatures: switchValue("disable-features"),
    // Runs only on Hyprland Wayland sessions without an explicit feature override.
    readHyprctlVersionJson: () =>
      ChildProcess.execFileSync("hyprctl", ["version", "-j"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1000,
        maxBuffer: 64 * 1024,
      }),
  });
  if (disableFeatures !== null) app.commandLine.appendSwitch("disable-features", disableFeatures);
}

if (!app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", (_event, argv) => {
  const link = promptLinkInArgv(argv, PROMPT_LINK_SCHEME_FOR_BUILD);
  if (link) receivePromptLink(link);
  else reopenApplication();
});
// macOS delivers links as `open-url`, possibly before the app is ready; Windows and Linux pass
// them on the command line, to this launch or to a second one.
app.on("open-url", (event, url) => {
  event.preventDefault();
  receivePromptLink(url);
});
{
  const launchLink = promptLinkInArgv(process.argv, PROMPT_LINK_SCHEME_FOR_BUILD);
  if (launchLink) promptLinks.receive(launchLink);
}
configureAppIdentity();

async function bootstrap(): Promise<void> {
  writeDesktopLogHeader("bootstrap start");
  defaultBackend.backendPort = await Effect.service(NetService).pipe(
    Effect.flatMap((net) => net.reserveLoopbackPort()),
    Effect.provide(NetService.layer),
    Effect.runPromise,
  );
  writeDesktopLogHeader(`reserved backend port via NetService port=${defaultBackend.backendPort}`);
  defaultBackend.backendAuthToken = Crypto.randomBytes(24).toString("hex");
  defaultBackend.backendWsUrl = getDesktopBackendWebSocketUrl(
    defaultBackend.backendPort,
    defaultBackend.backendAuthToken,
  );
  process.env.T3CODE_DESKTOP_WS_URL = defaultBackend.backendWsUrl;
  writeDesktopLogHeader(
    `bootstrap resolved websocket endpoint=ws://127.0.0.1:${defaultBackend.backendPort}`,
  );

  const watchRoot = profilesRootDir(STATE_DIR);
  FS.mkdirSync(watchRoot, { recursive: true });
  let profileWatchTimer: ReturnType<typeof setTimeout> | undefined;
  const registryWatcher = FS.watch(watchRoot, (_event, filename) => {
    if (filename?.toString() !== "profiles.json") return;
    if (profileWatchTimer) clearTimeout(profileWatchTimer);
    profileWatchTimer = setTimeout(() => {
      configureApplicationMenu();
      for (const window of BrowserWindow.getAllWindows())
        window.webContents.send("desktop:profiles-changed");
    }, 100);
  });
  app.once("quit", () => {
    registryWatcher.close();
    if (profileWatchTimer) clearTimeout(profileWatchTimer);
  });
  const shellEnvironmentMs = await shellEnvironmentReady;
  writeDesktopLogHeader(
    `bootstrap shell environment ready durationMs=${Math.round(shellEnvironmentMs)}`,
  );
  await previewRuntime.initialize();
  initializeComputerSystem();
  registerIpcHandlers();
  writeDesktopLogHeader("bootstrap ipc handlers registered");
  configureBackendRequestAuthentication();
  writeDesktopLogHeader("bootstrap backend request authentication configured");
  mainWindow = createWindowWithOptionalControl({
    createWindow: () => createWindow(),
    startControl: () =>
      startDesktopAppControl(STATE_DIR, activateProject, (error) =>
        writeDesktopLogHeader("desktop CLI connection error: " + formatErrorMessage(error)),
      ),
    onError: (error) =>
      writeDesktopLogHeader("desktop CLI control unavailable: " + formatErrorMessage(error)),
    onReady: (stop) => {
      app.once("quit", () => {
        for (const entry of appActivations.values()) entry.complete("The desktop app is quitting.");
        void stop();
      });
    },
  });
  writeDesktopLogHeader("bootstrap main window created");
  if (!isQuitting) {
    try {
      await ensureBackendRunning(defaultBackend);
      writeDesktopLogHeader("bootstrap backend ready");
    } catch (error) {
      if (!isQuitting) showStartupRecovery(defaultBackend, formatErrorMessage(error));
    }
  }
}

installDesktopAttention((id) => profileByWebContentsId.get(id), authorizeAppMainFrame);

let shutdownPending = false;
let shutdownComplete = false;
function cancelQuit(): void {
  writeDesktopLogHeader("quit cancelled by renderer");
  shutdownPending = false;
  shutdownComplete = false;
  isQuitting = false;
  updateInstallOwnsQuit = false;
  quitStall.reset();
  for (const window of BrowserWindow.getAllWindows()) window.show();
}

function classifyCurrentQuitRequest(): QuitRequestDecision {
  return classifyQuitRequest({ tracker: quitStall, shutdownComplete, updateInstallOwnsQuit });
}

/** Handles a Quit or signal that arrived while a quit is already in progress. */
function handleRepeatedQuitRequest(source: string, decision: QuitRequestDecision): void {
  if (decision.kind === "stalled") {
    writeDesktopLogHeader(
      `desktop shutdown stalled; exiting without it source=${source} pendingMs=${decision.pendingMs}`,
    );
    restoreStdIoCapture?.();
    app.exit(0);
    return;
  }
  writeDesktopLogHeader(
    decision.kind === "pending"
      ? `quit already in progress source=${source} pendingMs=${decision.pendingMs}`
      : `quit already in progress source=${source} state=${decision.kind}`,
  );
}

async function cleanupBeforeExit(): Promise<void> {
  const end = startShutdownSpan(writeDesktopLogHeader, "desktop.app.shutdown");
  try {
    end(await runShutdownCleanup());
  } catch (error) {
    end("error");
    throw error;
  }
}

function runShutdownCleanup() {
  writeDesktopLogHeader("cleanup: closing computer control");
  // Normal shutdown: 2 s grace, then SIGTERM and SIGKILL for registered integration groups.
  // Awaited below (exit, or persisted recovery by 5 s) so no group outlives F5 untracked.
  const integrationsStopped =
    computerSystem?.supervisor.stopAndWait(() => true, "shutdown") ?? Promise.resolve();
  computerSystem?.channel.close();
  computerSystem?.controller.close();
  computerSystem?.overlay.close();
  computerSystem?.helper.close();
  writeDesktopLogHeader("cleanup: stopping backends and preview");
  clearUpdatePollTimer();
  return waitForShutdownCleanup(
    [
      ...[...backends.values()].map((runtime) =>
        withShutdownSpan(
          writeDesktopLogHeader,
          "desktop.backend.stop",
          () => stopBackendAndWaitForExit(5000, runtime),
          "pid=" + (runtime.backendProcess?.pid ?? "unknown"),
        ),
      ),
      withShutdownSpan(writeDesktopLogHeader, "desktop.preview.shutdown", () =>
        previewRuntime.dispose(),
      ),
      integrationsStopped,
      keepAwake?.dispose(),
    ],
    6000,
  );
}

app.on("web-contents-created", (_event, contents) => {
  if (contents.getType() === "webview") contents.setWindowOpenHandler(() => ({ action: "deny" }));
  // Electron cancels quit on a renderer veto. Keep drafts and backends usable.
  contents.on("will-prevent-unload", () => {
    if (isQuitting) cancelQuit();
  });
});
app.on("before-quit", () => {
  const decision = classifyCurrentQuitRequest();
  // Shutdown's own final app.quit() arrives as "complete".
  if (decision.kind !== "begin" && decision.kind !== "complete") {
    handleRepeatedQuitRequest("before-quit", decision);
    return;
  }
  writeDesktopLogHeader("before-quit received");
  beginQuitting();
});
app.on("will-quit", (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (shutdownPending) return;
  shutdownPending = true;
  beginQuitting();
  // will-quit is emitted only after all renderer unload checks have succeeded.
  void cleanupBeforeExit().finally(() => {
    appIconController?.publishDockChoiceAtQuit();
    shutdownComplete = true;
    writeDesktopLogHeader("shutdown complete");
    restoreStdIoCapture?.();
    app.quit();
  });
});

async function initializeKeepAwake(): Promise<void> {
  keepAwake = await installKeepAwake({
    authorize: (event) => authorizeAppMainFrame(event, "Keep awake settings"),
    backends: () =>
      [...backends.values()]
        .filter((runtime) => runtime.backendProcess !== null && runtime.startupReady)
        .map((runtime) => ({
          origin: getDesktopBackendHttpOrigin(runtime.backendPort),
          token: runtime.backendAuthToken,
        })),
    broadcast: (state) => {
      for (const window of BrowserWindow.getAllWindows())
        if (!window.isDestroyed() && appRendererWebContentsIds.has(window.webContents.id))
          window.webContents.send("desktop:keep-awake-state", state);
    },
  });
}

let desktopTheme: ReturnType<typeof createDesktopTheme> | undefined;
let previewPasskeys = createPreviewPasskeys({ browserPasskeys: false });
// Signing tools can take seconds. Start probing in parallel with Electron's
// initialization; windows and backends never wait for this optional feature.
const previewEntitlements = signedWebAuthnEntitlements();

app
  .whenReady()
  .then(async () => {
    writeDesktopLogHeader("app ready");
    void previewEntitlements
      .then((entitlements) => {
        previewPasskeys = createPreviewPasskeys(entitlements);
        previewPasskeys.configure();
        // Restored tabs may have attached while signing tools were running.
        // Bind the main-process checks and enable their existing preload too.
        for (const entry of previewTabs.values()) {
          const guest =
            entry.webContentsId === null
              ? undefined
              : electronWebContents.fromId(entry.webContentsId);
          if (!guest || guest.isDestroyed()) continue;
          entry.removeListeners.push(previewPasskeys.attachGuest(guest));
          previewPasskeys.installSessionHandlers(guest.session);
        }
      })
      .catch(() => {
        writeDesktopLogHeader("Touch ID passkeys could not be configured for this signed build.");
      });
    // Non-Linux artifacts omit dbus-next and its Unix-only native transport.
    const watchLinuxColorScheme =
      process.platform === "linux"
        ? (await import("./linuxColorScheme")).watchLinuxColorScheme
        : undefined;
    desktopTheme = createDesktopTheme(
      nativeTheme,
      watchLinuxColorScheme
        ? (onChange, onError) => watchLinuxColorScheme(onChange, undefined, onError)
        : undefined,
      (cause) =>
        writeDesktopLogHeader(
          `Linux system appearance watcher failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
    );
    app.once("quit", () => desktopTheme?.stop());
    configureAppIdentity();
    if (
      app.isPackaged &&
      process.platform === "darwin" &&
      (process.execPath.startsWith("/Volumes/") || process.execPath.includes("/AppTranslocation/"))
    ) {
      const moved = await offerApplicationsMove({
        prompt: async () =>
          (
            await dialog.showMessageBox({
              type: "question",
              message: "Move F5 to Applications?",
              buttons: ["Move to Applications", "Not Now"],
              defaultId: 0,
              cancelId: 1,
            })
          ).response === 0,
        move: () => app.moveToApplicationsFolder(),
        report: (error) => console.error("[desktop] Could not move F5 to Applications", error),
      });
      if (moved) return; // Electron relaunches the moved application itself.
    }
    configureApplicationMenu();
    registerDesktopProtocol();
    registerPromptLinkProtocol();
    const existingInstallation = FS.existsSync(updatePreferencesPath());
    await configureAutoUpdater();
    detectStaleDockIcon(existingInstallation);
    await initializeKeepAwake();
    const bootstrapReady = bootstrapGate.start(bootstrap);
    void bootstrapReady.catch((error) => {
      handleFatalStartupError("bootstrap", error);
    });

    app.on("activate", reopenApplication);
  })
  .catch((error) => {
    handleFatalStartupError("whenReady", error);
  });

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !isQuitting) {
    app.quit();
  }
});

if (process.platform !== "win32") {
  process.on("SIGINT", () => {
    const decision = classifyCurrentQuitRequest();
    if (decision.kind !== "begin") {
      handleRepeatedQuitRequest("SIGINT", decision);
      return;
    }
    beginQuitting();
    writeDesktopLogHeader("SIGINT received");
    clearUpdatePollTimer();
    app.quit();
  });

  process.on("SIGTERM", () => {
    const decision = classifyCurrentQuitRequest();
    if (decision.kind !== "begin") {
      handleRepeatedQuitRequest("SIGTERM", decision);
      return;
    }
    beginQuitting();
    writeDesktopLogHeader("SIGTERM received");
    clearUpdatePollTimer();
    app.quit();
  });
}
