import { useCallback, useState } from "react";

import {
  dismissThreadStatusNotificationPrompt,
  requestThreadStatusNotificationPermission,
  resetThreadStatusNotificationPrompt,
  useThreadStatusNotificationPermissionState,
} from "../../threadStatusNotifications";

/** The system notification permission and a way to ask for it again. */
export function useNotificationPermissionControls() {
  const notificationPermission = useThreadStatusNotificationPermissionState();
  const [isRequestingNotificationPermission, setIsRequestingNotificationPermission] =
    useState(false);
  const notificationPermissionSummary =
    notificationPermission === "granted"
      ? "granted"
      : notificationPermission === "denied"
        ? "denied"
        : notificationPermission === "default"
          ? "not requested"
          : "unsupported";

  const requestNotificationPermission = useCallback(() => {
    resetThreadStatusNotificationPrompt();
    setIsRequestingNotificationPermission(true);
    void requestThreadStatusNotificationPermission()
      .then((permissionState) => {
        if (permissionState !== "granted") {
          dismissThreadStatusNotificationPrompt();
        }
      })
      .catch(() => {
        dismissThreadStatusNotificationPrompt();
      })
      .finally(() => {
        setIsRequestingNotificationPermission(false);
      });
  }, []);

  return {
    notificationPermission,
    notificationPermissionSummary,
    isRequestingNotificationPermission,
    requestNotificationPermission,
  } as const;
}
