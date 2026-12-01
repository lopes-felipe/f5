import { ActionSheetIOS, Alert } from "react-native";
import { mobileSync } from "../../core/sync";
import { haptic } from "../../design/haptics";
import { showToast } from "../../design/toast";
import { describeRpcError } from "../shared/hostAction";
import { snoozePresets } from "./snooze";
import type { Thread } from "./status";

type Method = "settle" | "unsettle" | "snooze" | "unsnooze" | "archive" | "unarchive";

const done: Record<Method, string> = {
  settle: "Settled",
  unsettle: "Moved back to active",
  snooze: "Snoozed",
  unsnooze: "Unsnoozed",
  archive: "Archived",
  unarchive: "Unarchived",
};

/** Settles, snoozes or archives a conversation, confirming the outcome with a toast. */
export async function runThreadAction(method: Method, threadId: string, until?: Date) {
  try {
    if (method === "snooze") {
      await mobileSync.rpc(
        "snooze",
        { threadId, until: (until ?? new Date(Date.now() + 3600_000)).toISOString() },
        true,
      );
    } else if (method === "unarchive") {
      await mobileSync.rpc("unarchive", { threadId }, true);
    } else {
      await mobileSync.rpc(method, { threadId }, true);
    }
    haptic.success();
    showToast(done[method]);
    return true;
  } catch (error) {
    haptic.warning();
    showToast(describeRpcError(error, {}, "Couldn't confirm the change. Refresh and try again."), {
      tone: "warning",
    });
    return false;
  }
}

export function confirmArchive(thread: Pick<Thread, "id" | "title">, onDone?: () => void) {
  Alert.alert("Archive conversation?", thread.title, [
    { text: "Cancel", style: "cancel" },
    {
      text: "Archive",
      style: "destructive",
      onPress: () => void runThreadAction("archive", thread.id).then((ok) => ok && onDone?.()),
    },
  ]);
}

export function showSnoozeSheet(thread: Pick<Thread, "id" | "title">) {
  const presets = snoozePresets(new Date());
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title: "Snooze until",
      options: [
        ...presets.map(({ label, until }) =>
          label === "1 hour"
            ? label
            : `${label} · ${until.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`,
        ),
        "Cancel",
      ],
      cancelButtonIndex: presets.length,
    },
    (index) => {
      const preset = presets[index];
      if (preset) void runThreadAction("snooze", thread.id, preset.until);
    },
  );
}

/** The long-press menu for a conversation row. */
export function showThreadActions(
  thread: Thread,
  extra: { label: string; run: () => void }[] = [],
) {
  const snoozed = !!thread.snoozedUntil && Date.parse(thread.snoozedUntil) > Date.now();
  const entries: { label: string; run: () => void; destructive?: boolean }[] = [
    ...extra,
    thread.settledAt
      ? { label: "Move back to active", run: () => void runThreadAction("unsettle", thread.id) }
      : { label: "Settle", run: () => void runThreadAction("settle", thread.id) },
    snoozed
      ? { label: "Unsnooze", run: () => void runThreadAction("unsnooze", thread.id) }
      : { label: "Snooze…", run: () => showSnoozeSheet(thread) },
    thread.archivedAt
      ? { label: "Unarchive", run: () => void runThreadAction("unarchive", thread.id) }
      : { label: "Archive", run: () => confirmArchive(thread), destructive: true },
  ];
  haptic.light();
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title: thread.title,
      options: [...entries.map(({ label }) => label), "Cancel"],
      cancelButtonIndex: entries.length,
      destructiveButtonIndex: entries.findIndex((entry) => entry.destructive),
    },
    (index) => entries[index]?.run(),
  );
}
