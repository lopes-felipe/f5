import { ActionSheetIOS, Alert } from "react-native";
import { mobileSync } from "../../core/sync";
import { haptic } from "../../design/haptics";
import { showToast } from "../../design/toast";
import { describeRpcError } from "../shared/hostAction";
import { snoozePresets } from "./snooze";
import type { Thread } from "./status";

export type Method = "settle" | "unsettle" | "snooze" | "unsnooze" | "archive" | "unarchive";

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

export interface ThreadActionEntry {
  readonly key: Method;
  readonly label: string;
  readonly run: () => void;
  readonly destructive?: boolean;
}

/**
 * What a conversation row offers, for its current state: an archived conversation only comes back
 * (when the host supports that); others settle, snooze or archive. `onDone` hears each change the
 * host confirmed.
 */
export function threadActionEntries(
  thread: Thread,
  options: { canUnarchive: boolean; onDone?: (method: Method) => void },
): ThreadActionEntry[] {
  const after = (method: Method) => (ok: boolean) => {
    if (ok) options.onDone?.(method);
  };
  const run = (method: Method) => () => void runThreadAction(method, thread.id).then(after(method));
  if (thread.archivedAt)
    return options.canUnarchive
      ? [{ key: "unarchive", label: "Unarchive", run: run("unarchive") }]
      : [];
  const snoozed = !!thread.snoozedUntil && Date.parse(thread.snoozedUntil) > Date.now();
  return [
    thread.settledAt
      ? { key: "unsettle", label: "Move back to active", run: run("unsettle") }
      : { key: "settle", label: "Settle", run: run("settle") },
    snoozed
      ? { key: "unsnooze", label: "Unsnooze", run: run("unsnooze") }
      : { key: "snooze", label: "Snooze…", run: () => showSnoozeSheet(thread) },
    {
      key: "archive",
      label: "Archive",
      run: () => confirmArchive(thread, () => options.onDone?.("archive")),
      destructive: true,
    },
  ];
}

/** The long-press menu for a conversation row. */
export function showThreadActions(thread: Thread, entries: readonly ThreadActionEntry[]) {
  if (!entries.length) return;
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
