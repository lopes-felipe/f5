import { captureBoundedPage, releasePreviewCaptures } from "./capture";
import { acquirePreviewWake, withPreviewWake } from "./previewWake";
import path from "node:path";

import type {
  DesktopPreviewRecordingFrame,
  DesktopPreviewRecordingStartResult,
  DesktopPreviewColorScheme,
  PreviewArtifact,
  PreviewViewportSize,
} from "@t3tools/contracts";
import type { WebContents } from "electron";

import { PreviewArtifactStore } from "./PreviewArtifactStore";
import { previewDebugger } from "./previewDebugger";

export interface PreviewTabEntry {
  ownerWebContentsId: number | null;
  partition?: string;
  browserProfileId?: string;
  browserProfileAllowsAgents?: boolean;
  muted?: boolean;
  defaultsApplied?: boolean;
  webContentsId: number | null;
  zoomFactor: number;
  viewport: PreviewViewportSize | null;
  colorScheme: DesktopPreviewColorScheme;
  faviconDataUrl: string | null;
  faviconRequestGeneration: number;
  documentGeneration: number;
  faviconAbortController: AbortController | null;
  removeListeners: Array<() => void>;
  /** User-configured external sites this tab may load besides loopback. */
  externalHosts?: ReadonlyArray<string>;
  /** Open sign-in or other popup windows spawned by this tab. */
  popupCount?: number;
  /** Host of the last navigation the allowlist blocked while automation was running. */
  blockedHost?: string | null;
  /** Navigations before this time (ms) count as agent-driven, e.g. a click's page load. */
  agentNavigationUntil?: number;
  /** An agent-driven main-frame load still in progress; its redirects stay agent-driven. */
  agentNavigationActive?: boolean;
  /** Keep this page's subresource restrictions until the user takes over. */
  agentNetworkRestricted?: boolean;
  /** Closes agent-opened popups that the current allowlist no longer permits. */
  enforcePopupPolicy?: () => void;
}

interface ActiveRecording {
  readonly recordingId: string;
  readonly tabId: string;
  readonly guest: WebContents;
  readonly onDebuggerMessage: (
    event: Electron.Event,
    method: string,
    params: Record<string, unknown>,
  ) => void;
  readonly limitTimer: ReturnType<typeof setTimeout>;
  readonly removeGuestListeners: () => void;
  readonly releaseWake: () => void;
  stopped: boolean;
}

export interface PreviewRuntimeOptions {
  readonly stateDirectory: string;
  readonly defaultZoomFactor: number;
  readonly getWebContents: (tabId: string) => WebContents | null;
  readonly emitRecordingFrame: (frame: DesktopPreviewRecordingFrame) => void;
  readonly onTabStateChanged?: (tabId: string) => void;
}

const RECORDING_FAILSAFE_TIMEOUT_MS = 5 * 60 * 1000 + 5_000;

export class PreviewRuntime {
  readonly tabs = new Map<string, PreviewTabEntry>();
  readonly #defaultZoomFactor: number;
  readonly #getWebContents: (tabId: string) => WebContents | null;
  readonly #emitRecordingFrame: (frame: DesktopPreviewRecordingFrame) => void;
  readonly #onTabStateChanged: (tabId: string) => void;
  readonly #artifactStore: PreviewArtifactStore;
  readonly #recordings = new Map<string, ActiveRecording>();
  readonly #startingRecordings = new Set<string>();

  constructor(options: PreviewRuntimeOptions) {
    this.#defaultZoomFactor = options.defaultZoomFactor;
    this.#getWebContents = options.getWebContents;
    this.#emitRecordingFrame = options.emitRecordingFrame;
    this.#onTabStateChanged = options.onTabStateChanged ?? (() => undefined);
    this.#artifactStore = new PreviewArtifactStore({
      directory: path.join(options.stateDirectory, "preview-artifacts"),
    });
  }

  initialize(): Promise<void> {
    return this.#artifactStore.initialize();
  }

  /** Records one profile's retention; the longest across profiles applies. */
  setArtifactRetention(profileId: string, days: number | null): Promise<void> {
    return this.#artifactStore.setRetention(profileId, days);
  }

  ensureTab(tabId: unknown): PreviewTabEntry | null {
    if (typeof tabId !== "string" || tabId.trim().length === 0) return null;
    let entry = this.tabs.get(tabId) ?? null;
    if (!entry) {
      entry = {
        ownerWebContentsId: null,
        webContentsId: null,
        zoomFactor: this.#defaultZoomFactor,
        viewport: null,
        colorScheme: "system",
        faviconDataUrl: null,
        faviconRequestGeneration: 0,
        documentGeneration: 0,
        faviconAbortController: null,
        removeListeners: [],
      };
      this.tabs.set(tabId, entry);
    }
    return entry;
  }

  lookupTab(tabId: unknown): PreviewTabEntry | null {
    if (typeof tabId !== "string" || tabId.trim().length === 0) return null;
    return this.tabs.get(tabId) ?? null;
  }

  setViewport(tabId: string, viewport: PreviewViewportSize | null): boolean {
    const entry = this.ensureTab(tabId);
    if (!entry) return false;
    if (viewport === null) {
      entry.viewport = null;
      this.#onTabStateChanged(tabId);
      return true;
    }
    if (viewport.width < 320 || viewport.height < 320) return false;
    if (entry.viewport && viewport.revision <= entry.viewport.revision) return false;
    entry.viewport = {
      width: Math.floor(viewport.width),
      height: Math.floor(viewport.height),
      revision: Math.floor(viewport.revision),
    };
    this.#onTabStateChanged(tabId);
    return true;
  }

  async setColorScheme(tabId: string, colorScheme: DesktopPreviewColorScheme): Promise<boolean> {
    const entry = this.ensureTab(tabId);
    if (!entry) return false;
    const guest = this.#getWebContents(tabId);
    if (!guest || guest.isDestroyed()) return false;
    try {
      if (!previewDebugger(guest).isAttached()) previewDebugger(guest).attach("1.3");
      // Electron gives `<webview>` guests a transparent base, and Chromium paints its
      // dark canvas for dark-scheme pages only over an opaque one. Without this, pages
      // with no background of their own (text/plain, such as .md files) render white
      // text on white. White matches the webview's backing, so light pages look the
      // same. Every registration applies the scheme, so this also covers webview swaps.
      await previewDebugger(guest).sendCommand("Emulation.setDefaultBackgroundColorOverride", {
        color: { r: 255, g: 255, b: 255, a: 1 },
      });
      await previewDebugger(guest).sendCommand("Emulation.setEmulatedMedia", {
        features: [
          {
            name: "prefers-color-scheme",
            value: colorScheme === "system" ? "" : colorScheme,
          },
        ],
      });
      entry.colorScheme = colorScheme;
      this.#onTabStateChanged(tabId);
      return true;
    } catch {
      return false;
    }
  }

  saveScreenshot(png: Buffer, width: number, height: number): Promise<PreviewArtifact> {
    return this.#artifactStore.captureScreenshot({ png, width, height });
  }

  async captureScreenshot(tabId: string): Promise<PreviewArtifact> {
    const guest = this.#requireGuest(tabId);
    const bounded = await withPreviewWake(guest, () => captureBoundedPage(guest));
    const boundedSize = bounded.getSize();
    return this.#artifactStore.captureScreenshot({
      png: bounded.toPNG(),
      width: boundedSize.width,
      height: boundedSize.height,
    });
  }

  async startRecording(tabId: string): Promise<DesktopPreviewRecordingStartResult> {
    if (
      this.#startingRecordings.has(tabId) ||
      [...this.#recordings.values()].some((recording) => recording.tabId === tabId)
    ) {
      throw new Error("This preview tab is already recording.");
    }
    const guest = this.#requireGuest(tabId);
    const releaseWake = acquirePreviewWake(guest);
    this.#startingRecordings.add(tabId);
    try {
      return await this.#startRecording(tabId, guest, releaseWake);
    } catch (error) {
      releaseWake();
      throw error;
    } finally {
      this.#startingRecordings.delete(tabId);
    }
  }

  async #startRecording(
    tabId: string,
    guest: WebContents,
    releaseWake: () => void,
  ): Promise<DesktopPreviewRecordingStartResult> {
    const viewport = this.lookupTab(tabId)?.viewport;
    const capture = await captureBoundedPage(guest);
    const captureSize = capture.getSize();
    const recordingHandle = await this.#artifactStore.beginRecording({
      tabId,
      width: viewport?.width ?? captureSize.width,
      height: viewport?.height ?? captureSize.height,
    });
    if (guest.isDestroyed() || this.#getWebContents(tabId) !== guest) {
      await this.#artifactStore.discardRecording(recordingHandle.recordingId);
      throw new Error("Preview closed during recording setup.");
    }
    const needsDebugger = !previewDebugger(guest).isAttached();

    let recording!: ActiveRecording;
    const onGuestLost = () => {
      void this.discardRecording(recording.recordingId);
    };
    const limitTimer = setTimeout(() => {
      void this.discardRecording(recording.recordingId);
    }, RECORDING_FAILSAFE_TIMEOUT_MS);
    limitTimer.unref?.();
    recording = {
      recordingId: recordingHandle.recordingId,
      tabId,
      guest,
      releaseWake,
      limitTimer,
      removeGuestListeners: () => {
        guest.off("destroyed", onGuestLost);
        guest.off("render-process-gone", onGuestLost);
      },
      stopped: false,
      onDebuggerMessage: (_event, method, params) => {
        if (method !== "Page.screencastFrame" || recording.stopped) return;
        const sessionId = typeof params.sessionId === "number" ? params.sessionId : null;
        try {
          if (typeof params.data !== "string") return;
          const metadata =
            params.metadata && typeof params.metadata === "object"
              ? (params.metadata as Record<string, unknown>)
              : {};
          this.#emitRecordingFrame({
            recordingId: recording.recordingId,
            tabId,
            data: params.data,
            width:
              typeof metadata.deviceWidth === "number"
                ? Math.max(1, Math.floor(metadata.deviceWidth))
                : (viewport?.width ?? captureSize.width),
            height:
              typeof metadata.deviceHeight === "number"
                ? Math.max(1, Math.floor(metadata.deviceHeight))
                : (viewport?.height ?? captureSize.height),
          });
        } finally {
          if (sessionId !== null && previewDebugger(guest).isAttached()) {
            void previewDebugger(guest)
              .sendCommand("Page.screencastFrameAck", { sessionId })
              .catch(() => undefined);
          }
        }
      },
    };
    this.#recordings.set(recording.recordingId, recording);
    guest.once("destroyed", onGuestLost);
    guest.once("render-process-gone", onGuestLost);
    previewDebugger(guest).on("message", recording.onDebuggerMessage);
    try {
      if (needsDebugger) previewDebugger(guest).attach("1.3");
      await previewDebugger(guest).sendCommand("Page.enable");
      await previewDebugger(guest).sendCommand("Page.startScreencast", {
        format: "jpeg",
        quality: 75,
        maxWidth: 2560,
        maxHeight: 2560,
        everyNthFrame: 1,
      });
    } catch (cause) {
      await this.discardRecording(recording.recordingId);
      throw cause;
    }
    return recordingHandle;
  }

  appendRecordingChunk(recordingId: string, chunk: Uint8Array): Promise<void> {
    if (!this.#recordings.has(recordingId)) throw new Error("Unknown preview recording.");
    return this.#artifactStore.appendRecordingChunk(recordingId, chunk);
  }

  async stopRecording(recordingId: string): Promise<PreviewArtifact> {
    const recording = this.#recordings.get(recordingId);
    if (!recording) throw new Error("Unknown preview recording.");
    await this.#stopScreencast(recording);
    try {
      const artifact = await this.#artifactStore.commitRecording(recordingId);
      this.#recordings.delete(recordingId);
      return artifact;
    } catch (cause) {
      this.#recordings.delete(recordingId);
      await this.#artifactStore.discardRecording(recordingId).catch(() => undefined);
      throw cause;
    }
  }

  async discardRecording(recordingId: string): Promise<void> {
    const recording = this.#recordings.get(recordingId);
    if (recording) {
      await this.#stopScreencast(recording).catch(() => undefined);
      this.#recordings.delete(recordingId);
    }
    await this.#artifactStore.discardRecording(recordingId);
  }

  async discardRecordingsForTab(tabId: string): Promise<void> {
    await Promise.all(
      [...this.#recordings.values()]
        .filter((recording) => recording.tabId === tabId)
        .map((recording) => this.discardRecording(recording.recordingId)),
    );
  }

  async resetRendererOwnedResources(ownerWebContentsId?: number): Promise<void> {
    const ownedTabIds = new Set(
      [...this.tabs.entries()]
        .filter(
          ([, entry]) =>
            ownerWebContentsId === undefined || entry.ownerWebContentsId === ownerWebContentsId,
        )
        .map(([tabId]) => tabId),
    );
    await Promise.all(
      [...this.#recordings.values()]
        .filter((recording) => ownerWebContentsId === undefined || ownedTabIds.has(recording.tabId))
        .map((recording) => this.discardRecording(recording.recordingId)),
    );
    for (const tabId of ownedTabIds) {
      const entry = this.tabs.get(tabId);
      if (!entry) continue;
      entry.faviconAbortController?.abort();
      entry.faviconAbortController = null;
      for (const removeListener of entry.removeListeners.splice(0)) {
        removeListener();
      }
      const guest = this.#getWebContents(tabId);
      entry.webContentsId = null;
      if (guest) releasePreviewCaptures(guest);
      if (guest && !guest.isDestroyed()) {
        guest.close();
      }
      this.tabs.delete(tabId);
    }
  }

  async dispose(): Promise<void> {
    await this.resetRendererOwnedResources();
    await this.#artifactStore.dispose();
  }

  #requireGuest(tabId: string): WebContents {
    const guest = this.#getWebContents(tabId);
    if (!guest || guest.isDestroyed()) throw new Error("Preview webview is not attached.");
    return guest;
  }

  async #stopScreencast(recording: ActiveRecording): Promise<void> {
    if (recording.stopped) return;
    recording.stopped = true;
    clearTimeout(recording.limitTimer);
    recording.removeGuestListeners();
    previewDebugger(recording.guest).off("message", recording.onDebuggerMessage);
    try {
      if (previewDebugger(recording.guest).isAttached()) {
        await previewDebugger(recording.guest)
          .sendCommand("Page.stopScreencast")
          .catch(() => undefined);
        // The pinned debugger is shared with snapshots and input. Keep it for the guest's
        // lifetime; recording shutdown must not detach a click waiting for its mouseup.
      }
    } finally {
      recording.releaseWake();
    }
  }
}
