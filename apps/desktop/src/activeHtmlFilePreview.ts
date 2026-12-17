import { randomUUID } from "node:crypto";
import { BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron";
import { activeHtmlGrantProof, validActiveHtmlGrantProof } from "@t3tools/shared/activeHtmlGrant";

const GRANT_LIFETIME_MS = 30 * 60 * 1000;

function grantUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const handle = /^([0-9a-f]{32})\.localhost$/u.exec(url.hostname)?.[1];
    if (
      url.protocol !== "http:" ||
      !handle ||
      !url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !new RegExp("^/" + handle + "/[^/]+\\.html?$", "iu").test(url.pathname)
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

export function registerActiveHtmlFilePreview(
  ipc: IpcMain,
  authorize: (event: IpcMainInvokeEvent) => { profileId: string; authToken: string },
): (profileId: string, projectId?: string) => void {
  const windows = new Map<string, { window: BrowserWindow; projectId: string | undefined }>();
  ipc.handle("desktop:active-html-file-preview", async (event, value: unknown) => {
    const { profileId, authToken } = authorize(event);
    const grant = value as { url?: unknown; proof?: unknown; projectId?: unknown } | null;
    const target = grantUrl(grant?.url);
    const parent = BrowserWindow.fromWebContents(event.sender);
    const projectId = typeof grant?.projectId === "string" ? grant.projectId : undefined;
    if (
      !target ||
      !parent ||
      !validActiveHtmlGrantProof(authToken, "open", target.href, grant?.proof, projectId)
    )
      throw new Error("Invalid HTML file preview grant.");
    windows.get(profileId)?.window.destroy();
    const window = new BrowserWindow({
      parent,
      show: false,
      title: "HTML preview",
      autoHideMenuBar: true,
      webPreferences: {
        partition: "f5-active-html-" + randomUUID(),
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: true,
      },
    });
    windows.set(profileId, { window, projectId });
    const contents = window.webContents;
    const session = contents.session;
    session.setPermissionCheckHandler(() => false);
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.on("will-download", (event) => event.preventDefault());
    session.webRequest.onBeforeRequest(
      { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
      (details, callback) => callback({ cancel: new URL(details.url).origin !== target.origin }),
    );
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("will-frame-navigate", (event) => {
      if (event.isSameDocument) return;
      if (!event.isMainFrame || event.url.split("#", 1)[0] !== target.href) event.preventDefault();
    });
    contents.on("will-redirect", (event) => event.preventDefault());
    contents.on("page-title-updated", (event) => event.preventDefault());
    const expiry = setTimeout(() => {
      if (!window.isDestroyed()) window.destroy();
    }, GRANT_LIFETIME_MS);
    expiry.unref();
    window.once("closed", () => {
      clearTimeout(expiry);
      if (windows.get(profileId)?.window === window) windows.delete(profileId);
      void session
        .fetch(target.href, {
          method: "DELETE",
          headers: {
            "X-F5-Preview-Revoke": activeHtmlGrantProof(authToken, "revoke", target.href),
          },
          redirect: "error",
          signal: AbortSignal.timeout(2000),
        })
        .then((response) => response.body?.cancel())
        .catch(() => undefined)
        .finally(() => void session.clearStorageData().catch(() => undefined));
    });
    try {
      await session.setProxy({ mode: "direct" });
      await window.loadURL(target.href);
      if (!window.isDestroyed()) window.show();
    } catch {
      if (!window.isDestroyed()) window.destroy();
      throw new Error(
        "Active HTML preview could not load. The passive preview is still available.",
      );
    }
  });
  return (profileId, projectId) => {
    const grant = windows.get(profileId);
    if (grant && (projectId === undefined || grant.projectId === projectId)) grant.window.destroy();
  };
}
