import { createContext, useContext, useCallback } from "react";
import { useRouter } from "@tanstack/react-router";
import { formatSourceControlPullRequestKey } from "@t3tools/shared/sourceControl";
import { parseLocalEditorFileUrl } from "@t3tools/shared/editorLinks";
import { parsePullRequestReference } from "../lib/pullRequestReference";
import { LOCAL_ENVIRONMENT_ID, ThreadId } from "@t3tools/contracts";
import { type AppSettings, useAppSettingsSelector } from "../appSettings";
import * as nativeApi from "../nativeApi";
import { useRightPanelStore } from "../rightPanelStore";
import { threadIdOfThreadReferenceUrl } from "@t3tools/shared/threadReferences";
import { toastManager } from "../components/ui/toast";
import { useStore } from "../store";
import { selectThreadById } from "../threadSelectors";
import { environmentAllows, environmentForThreadId } from "../environmentCapabilities";
import { localPathBridge } from "../localPathBridge";
import { backendAttachmentUrl } from "../lib/backendAttachmentUrl";
import { downloadAsset } from "../lib/downloadAsset";
// remotePreview reaches the WebSocket client, and every rendered link calls this hook, so it is
// loaded only once a remote thread opens a link.
const loadRemotePreview = () => import("../remotePreview");
export function setMostRecentOpenLinkThread(_thread: ThreadId): void {}
export const OpenLinkThread = createContext<ThreadId | undefined>(undefined);
/** Web builds always use the system browser. Preview URLs require a current thread. */
function selectOpenLinkSettings(settings: AppSettings) {
  return {
    linkOpenTarget: settings.linkOpenTarget,
    pullRequestLinksOpenInApp: settings.pullRequestLinksOpenInApp,
    previewDefaults: { colorScheme: settings.previewDefaults.colorScheme },
  };
}

/** Whether `useOpenLink(...)(url, { preview: true })` can open the integrated browser here. */
export function useCanOpenLinkInPreview(threadId?: ThreadId): boolean {
  const currentThread = useContext(OpenLinkThread);
  return (
    typeof window !== "undefined" &&
    environmentAllows(environmentForThreadId(threadId ?? currentThread), "preview") &&
    Boolean(window.desktopBridge?.preview && (threadId ?? currentThread))
  );
}

export function useOpenLink(threadId?: ThreadId) {
  // Every rendered markdown fragment calls this, so it must ignore unrelated setting writes.
  const settings = useAppSettingsSelector(selectOpenLinkSettings);
  const currentThread = useContext(OpenLinkThread);
  const router = useRouter({ warn: false });
  threadId ??= currentThread;
  return useCallback(
    async (
      url: string,
      // `preview` opens http(s) links in the integrated browser regardless of the link settings.
      options?: { external?: boolean; preview?: boolean },
    ) => {
      // A thread reference always opens in the app, even when an external open is requested;
      // the OS opener would hand it back to F5 or to nothing.
      const referencedThreadId = threadIdOfThreadReferenceUrl(url);
      if (referencedThreadId) {
        const referenced = selectThreadById(
          useStore.getState(),
          ThreadId.makeUnsafe(referencedThreadId),
        );
        if (!referenced || !router) {
          toastManager.add({ type: "info", title: "That thread is no longer available." });
          return;
        }
        await router.navigate({ to: "/$threadId", params: { threadId: referenced.id } });
        return;
      }
      const target = new URL(url, window.location.href);
      if (backendAttachmentUrl(target.href)) {
        await downloadAsset(target.href, target.pathname.split("/").at(-1) || "attachment", {
          credentials: "include",
        });
        return;
      }
      const environmentId = environmentForThreadId(threadId);
      if (parseLocalEditorFileUrl(target.href)) {
        if (!environmentAllows(environmentId, "localPath")) return;
        await localPathBridge({ environmentId, path: decodeURIComponent(target.pathname) }, () =>
          window.desktopBridge
            ? window.desktopBridge.openExternal(target.href)
            : window.open(target.href, "_blank", "noopener,noreferrer"),
        );
        return;
      }
      if (!["http:", "https:", "mailto:"].includes(target.protocol)) return;
      const owner = threadId;
      const pr = parsePullRequestReference(target.href);
      if (
        environmentAllows(environmentId, "workflows") &&
        !options?.external &&
        !options?.preview &&
        settings.pullRequestLinksOpenInApp &&
        pr
      ) {
        if (owner) {
          useRightPanelStore.getState().openPullRequest(owner, {
            key: formatSourceControlPullRequestKey(pr),
            url: target.href,
          });
          return;
        }
        if (router) {
          await router.navigate({ to: "/pull-requests", search: { url: target.href } });
          return;
        }
      }
      const inAppPreview =
        environmentAllows(environmentId, "preview") &&
        !options?.external &&
        (options?.preview ||
          (!(pr && !settings.pullRequestLinksOpenInApp) &&
            settings.linkOpenTarget === "preview")) &&
        Boolean(window.desktopBridge?.preview) &&
        owner !== undefined &&
        ["http:", "https:"].includes(target.protocol);
      const remote = environmentId !== LOCAL_ENVIRONMENT_ID;
      const remotePreview = remote ? await loadRemotePreview() : undefined;
      // A forward listens on the computer running F5. A browser on another device would open
      // its own loopback instead, so only the desktop app opens servers on remote hosts.
      if (
        remotePreview &&
        !window.desktopBridge &&
        remotePreview.remoteLoopbackTarget(target.href)
      ) {
        toastManager.add({
          type: "info",
          title: "Open servers on remote hosts from the F5 desktop app.",
        });
        return;
      }
      // A localhost link from a remote thread names a server on that host: forward it first.
      // Both openers resolve here, so a refusal (disconnected, privileged port, forward cap)
      // always reaches the user.
      // Local links open without waiting, in the same task as the click.
      const href = !remotePreview
        ? target.href
        : await remotePreview
            .resolvePreviewUrl(environmentId, target.href, inAppPreview ? "preview" : "external")
            .catch((cause: unknown) => {
              toastManager.add({
                type: "error",
                title:
                  cause instanceof Error ? cause.message : "The remote server could not be opened.",
              });
              return undefined;
            });
      if (!href) return;
      if (inAppPreview && owner) {
        await nativeApi.ensureNativeApi().preview.open({
          threadId: owner,
          url: href,
          colorScheme: settings.previewDefaults.colorScheme,
        });
        useRightPanelStore.getState().open(owner, "preview");
        return;
      }
      if (!window.desktopBridge) {
        window.open(href, "_blank", "noopener,noreferrer");
        return;
      }
      await window.desktopBridge.openExternal(href);
    },
    [
      settings.linkOpenTarget,
      settings.pullRequestLinksOpenInApp,
      settings.previewDefaults.colorScheme,
      threadId,
      router,
    ],
  );
}
