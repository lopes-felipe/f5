import * as Notifications from "expo-notifications";
import { useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { Alert } from "react-native";
import { useMobileModel } from "../../core/model";
import {
  answerNotification,
  saveNotificationDraft,
  targetFromNotification,
} from "../../core/notificationActions";
import { notificationsForThread, showsForegroundBanner } from "../../core/notificationPresentation";
import { mobileSync } from "../../core/sync";
import { dismissToast, showToast } from "../../design/toast";
import { pushAvailable, registerNotificationActions, registerPushToken } from "../../notifications";
import { needsYouCount } from "../threads/status";

let handlerInstalled = false;

/** Banners for other conversations only; the open conversation updates in place. */
function installForegroundHandler() {
  if (handlerInstalled || !pushAvailable) return;
  handlerInstalled = true;
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const state = useMobileModel.getState();
      const banner = showsForegroundBanner(notification.request, {
        serverId: state.server?.serverId,
        selected: state.selected,
        active: state.active,
      });
      return {
        shouldShowBanner: banner,
        shouldShowList: true,
        shouldPlaySound: banner,
        shouldSetBadge: true,
      };
    },
  });
}

/** Removes delivered notifications about a conversation once it is open on the phone. */
export function useDismissThreadNotifications(
  serverId: string | undefined,
  threadId: string | undefined,
) {
  const ready = useMobileModel((state) => state.status === "ready");
  useEffect(() => {
    if (!pushAvailable || !serverId || !threadId || !ready) return;
    void Notifications.getPresentedNotificationsAsync()
      .then((delivered) =>
        Promise.all(
          notificationsForThread(delivered, serverId, threadId).map((id) =>
            Notifications.dismissNotificationAsync(id),
          ),
        ),
      )
      .catch(() => {});
  }, [ready, serverId, threadId]);
}

/**
 * Push registration, notification taps and lock-screen actions, plus the app badge, which tracks
 * the conversations that need you while F5 is open.
 */
export function useNotifications() {
  const router = useRouter();
  const loaded = useMobileModel((state) => state.loaded);
  const active = useMobileModel((state) => state.active);
  const status = useMobileModel((state) => state.status);
  const serverId = useMobileModel((state) => state.server?.serverId);
  const info = useMobileModel((state) => state.info);
  const shell = useMobileModel((state) => state.shell);
  const recentResponses = useRef(new Set<string>());
  const answering = useRef(false);

  useEffect(() => {
    installForegroundHandler();
    void registerNotificationActions().catch(() => {});
  }, []);

  useEffect(() => {
    if (active && info && status === "ready" && pushAvailable)
      void registerPushToken().catch(() => {});
  }, [active, info, status]);

  useEffect(() => {
    if (!pushAvailable || !active || status !== "ready" || !shell) return;
    void Notifications.setBadgeCountAsync(needsYouCount(shell.threads, Date.now())).catch(() => {});
  }, [active, shell, status]);

  useEffect(() => {
    if (!loaded || !pushAvailable) return;
    function open(response: Notifications.NotificationResponse) {
      const request = response.notification.request;
      const data = targetFromNotification(request);
      const { server, servers } = useMobileModel.getState();
      if (!data) return;
      if (data.serverId !== server?.serverId) {
        // A notification from another paired host: connect to it first, then handle it there.
        const host = servers.find((entry) => entry.serverId === data.serverId);
        if (host) {
          showToast(`Switching to ${host.profileName}`);
          void mobileSync.switchServer(data.serverId).then(
            () => {
              if (useMobileModel.getState().server?.serverId === data.serverId) open(response);
            },
            () =>
              showToast(`Couldn't switch to ${host.profileName}.`, {
                tone: "warning",
              }),
          );
        }
        return;
      }
      if (!server) return;
      const key = request.identifier + ":" + response.actionIdentifier;
      if (recentResponses.current.has(key)) return;
      if (recentResponses.current.size >= 32)
        recentResponses.current.delete(recentResponses.current.values().next().value!);
      recentResponses.current.add(key);
      Notifications.clearLastNotificationResponse();
      const showThread = () =>
        router.navigate({
          pathname: "/thread/[serverId]/[threadId]",
          params: { serverId: server.serverId, threadId: data.threadId },
        });
      if (response.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER) {
        showThread();
        return;
      }
      const isCurrent = () => {
        const paired = useMobileModel.getState().server;
        return paired?.serverId === server.serverId && paired.deviceId === server.deviceId;
      };
      const preserveDraft = () => {
        const answer = response.userText?.trim();
        if (
          response.actionIdentifier === "F5_ANSWER" &&
          data.kind === "input" &&
          data.requestId &&
          answer &&
          answer.length <= 8000
        ) {
          const saved = saveNotificationDraft(
            server.deviceId,
            data.threadId,
            data.requestId,
            answer,
          );
          if (!saved)
            Alert.alert(
              "Answer was not saved",
              "Your lock-screen reply drafts are full. Enter this answer in the conversation.",
            );
          return saved;
        }
        return true;
      };
      if (answering.current) {
        preserveDraft();
        showThread();
        if (response.actionIdentifier === "F5_DENY")
          showToast("Deny was not sent. Deny this request in the conversation.", {
            tone: "warning",
          });
        return;
      }
      answering.current = true;
      const toast = showToast(
        response.actionIdentifier === "F5_DENY" ? "Sending deny…" : "Sending answer…",
        { sticky: true },
      );
      void answerNotification(
        server,
        data,
        response.actionIdentifier,
        request.content.body,
        response.userText,
        isCurrent,
      )
        .then((result) => {
          dismissToast(toast);
          if (!isCurrent()) return;
          const saved = result !== "open" || preserveDraft();
          showThread();
          if (result === "sent")
            showToast(response.actionIdentifier === "F5_DENY" ? "Request denied" : "Answer sent", {
              tone: "success",
            });
          if (result === "open" && saved)
            showToast("Check the current request before answering again.", { tone: "warning" });
          if (result === "stale")
            showToast("Request unavailable. It may have been answered on another device.", {
              tone: "warning",
            });
        })
        .finally(() => {
          dismissToast(toast);
          answering.current = false;
        });
    }
    const subscription = Notifications.addNotificationResponseReceivedListener(open);
    const previous = Notifications.getLastNotificationResponse();
    if (previous) open(previous);
    return () => subscription.remove();
  }, [loaded, router, serverId]);
}
