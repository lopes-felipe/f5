import { MOBILE_REPLY_MAX_CHARS } from "@t3tools/contracts/mobile/v1";
import { timeOrderedUuid } from "@t3tools/shared/ids";
import { uuid } from "expo";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Text, View } from "react-native";
import { useMobileModel } from "./core/model";
import { readReplyDraft, writeReplyDraft } from "./core/replyStorage";
import {
  applyReceipt,
  emptyDraft,
  replyStatus,
  sendReply,
  type Receipt,
  type Reply,
  type ReplyDraft,
} from "./core/send";
import { mobileSync } from "./core/sync";
import { Action, Field, colors, styles } from "./ui";

function receiptNotice(receipt: Receipt) {
  switch (receipt.disposition) {
    case "unknown":
      return "Send outcome unknown.";
    case "queued":
      return "Reply queued.";
    case "paused":
      return "Reply queued. The host’s queue is paused.";
    case "started":
    case "steered":
      return "Reply sent.";
    case "rejected":
      switch (receipt.reason) {
        case "stale-defaults":
          return "The conversation settings changed. Review and send again.";
        case "desktop-composer":
          return "Use the desktop composer for commands and skills.";
        case "workspace-unavailable":
          return "Open this conversation on the host to resolve the workspace issue.";
        default:
          return "The host rejected this reply. Your draft was kept.";
      }
  }
}

export function ReplyComposer({
  deviceId,
  threadId,
  replyRevision,
  ready,
  bottom,
}: {
  deviceId: string;
  threadId: string;
  replyRevision: string | undefined;
  ready: boolean;
  bottom: number;
}) {
  const [draft, setDraft] = useState<ReplyDraft>(emptyDraft);
  const [loaded, setLoaded] = useState(false);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState("");
  const current = useRef(draft);
  const busy = useRef(false);
  const mounted = useRef(false);
  const load = useCallback(() => {
    void readReplyDraft(deviceId, threadId).then(
      (stored) => {
        if (!mounted.current) return;
        current.current = stored;
        setDraft(stored);
        setNotice("");
        setLoaded(true);
      },
      () => {
        if (mounted.current) setNotice("Could not load the saved draft.");
      },
    );
  }, [deviceId, threadId]);

  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const persist = useCallback(
    (next: ReplyDraft, expectedSubmissionId: string | null) =>
      writeReplyDraft(deviceId, threadId, next, expectedSubmissionId),
    [deviceId, threadId],
  );
  const isSelected = useCallback(() => {
    const state = useMobileModel.getState();
    return (
      mounted.current &&
      state.server?.deviceId === deviceId &&
      state.selected === threadId &&
      state.active &&
      !state.stale &&
      state.status === "ready"
    );
  }, [deviceId, threadId]);

  const run = useCallback(
    async (kind: "send" | "retry" | "check" | "dismiss", pending: Reply) => {
      if (busy.current || (kind !== "dismiss" && !isSelected())) return;
      busy.current = true;
      setWorking(true);
      setNotice("");
      const transport = {
        send: (body: Reply) =>
          isSelected() ? mobileSync.rpc("submitReply", body, true) : Promise.resolve(undefined),
        status: (body: Pick<Reply, "threadId" | "messageId" | "submissionId">) =>
          isSelected()
            ? mobileSync.rpc("submissionStatus", body, true)
            : Promise.resolve(undefined),
      };
      const update = (next: ReplyDraft) => {
        current.current = next;
        if (mounted.current) setDraft(next);
      };
      try {
        if (kind === "dismiss") {
          const next = { text: current.current.text };
          await persist(next, pending.submissionId);
          update(next);
          return;
        }
        const saved = { ...current.current, pending };
        let receipt: Receipt;
        if (kind === "check") {
          receipt = await replyStatus(pending, transport);
        } else {
          receipt = await sendReply(
            saved,
            async (next) => {
              await persist(next, kind === "retry" ? pending.submissionId : null);
              update(next);
            },
            transport,
            kind === "retry",
          );
        }
        const deadline = Date.now() + 10_000;
        for (
          let wait = 500;
          receipt.disposition === "unknown" && isSelected() && Date.now() < deadline;
          wait = Math.min(2000, wait * 2)
        ) {
          await new Promise((resolve) => setTimeout(resolve, wait));
          if (!isSelected()) break;
          receipt = await replyStatus(pending, transport);
        }
        if (receipt.disposition !== "unknown") {
          const next = applyReceipt(saved, receipt);
          await persist(next, pending.submissionId);
          update(next);
          if (receipt.reason === "stale-defaults" && isSelected()) mobileSync.retry();
        }
        if (mounted.current) setNotice(receiptNotice(receipt));
      } catch {
        if (mounted.current) setNotice("Could not save the draft on this phone.");
      } finally {
        busy.current = false;
        if (mounted.current) setWorking(false);
      }
    },
    [isSelected, persist],
  );

  useEffect(() => {
    if (ready && loaded && current.current.pending) void run("check", current.current.pending);
  }, [ready, loaded, run]);

  if (!replyRevision && !draft.pending && !draft.text) return null;
  return (
    <View
      style={{
        paddingHorizontal: 16,
        paddingTop: 8,
        paddingBottom: Math.max(8, bottom),
        backgroundColor: colors.background,
        gap: 8,
      }}
    >
      <Field
        accessibilityLabel="Reply"
        placeholder="Reply to this conversation"
        multiline
        maxLength={MOBILE_REPLY_MAX_CHARS}
        value={draft.text}
        editable={loaded && !working && !draft.pending}
        style={{ maxHeight: 144 }}
        onChangeText={(text) => {
          if (busy.current || current.current.pending) return;
          const next = { text };
          current.current = next;
          setDraft(next);
          void persist(next, null).then(
            () => {
              if (mounted.current && current.current === next) setNotice("");
            },
            () => {
              if (mounted.current && current.current === next)
                setNotice("Could not save the draft on this phone.");
            },
          );
        }}
      />
      {working || notice ? (
        <Text style={styles.muted} accessibilityLiveRegion="polite">
          {working ? "Checking reply…" : notice}
        </Text>
      ) : null}
      {!loaded && notice ? (
        <Action label="Retry loading draft" quiet onPress={load} />
      ) : draft.pending ? (
        <View style={styles.row}>
          <Action
            label="Check outcome"
            quiet
            disabled={working || !ready}
            onPress={() => draft.pending && void run("check", draft.pending)}
          />
          <Action
            label="Retry send"
            quiet
            disabled={working || !ready || !replyRevision}
            onPress={() => draft.pending && void run("retry", draft.pending)}
          />
          <Action
            label="Dismiss"
            quiet
            disabled={working}
            onPress={() =>
              Alert.alert("Dismiss this send?", "It may already have reached the host.", [
                { text: "Cancel", style: "cancel" },
                {
                  text: "Dismiss",
                  onPress: () => draft.pending && void run("dismiss", draft.pending),
                },
              ])
            }
          />
        </View>
      ) : (
        <Action
          label="Send"
          disabled={!loaded || !ready || !replyRevision || working || !draft.text.trim()}
          onPress={() => {
            const text = current.current.text;
            if (!replyRevision || !text.trim() || current.current.pending) return;
            void run("send", {
              threadId,
              submissionId: timeOrderedUuid(uuid.v4()),
              messageId: timeOrderedUuid(uuid.v4()),
              createdAt: new Date().toISOString(),
              intent: "auto",
              text,
              replyRevision,
            });
          }}
        />
      )}
    </View>
  );
}
