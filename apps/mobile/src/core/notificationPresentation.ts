import { targetFromNotification } from "./notificationActions";

type Request = Parameters<typeof targetFromNotification>[0];

/**
 * Whether a notification that arrives while F5 is open should show a banner. One about the
 * conversation already on screen stays in Notification Center without interrupting.
 */
export function showsForegroundBanner(
  request: Request,
  current: { serverId: string | undefined; selected: string | null; active: boolean },
) {
  const target = targetFromNotification(request);
  return !(
    current.active &&
    target &&
    target.serverId === current.serverId &&
    target.threadId === current.selected
  );
}

/** Identifiers of delivered notifications about one conversation. */
export function notificationsForThread(
  delivered: readonly { request: Request & { identifier: string } }[],
  serverId: string,
  threadId: string,
) {
  return delivered
    .filter(({ request }) => {
      const target = targetFromNotification(request);
      return target?.serverId === serverId && target.threadId === threadId;
    })
    .map(({ request }) => request.identifier);
}
