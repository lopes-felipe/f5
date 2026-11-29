import { MOBILE_REPLY_MAX_CHARS } from "@t3tools/contracts/mobile/v1";
import { timeOrderedUuid } from "@t3tools/shared/ids";
import { uuid } from "expo";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Text, View } from "react-native";
import { useMobileModel } from "./core/model";
import { readReplyDraft, ReplyDraftChanged, writeReplyDraft } from "./core/replyStorage";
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
      return "Host accepted the reply into its queue.";
    case "paused":
      return "Host accepted the reply. Its queue is paused.";
    case "started":
      return "Reply sent.";
    case "steered":
      return "Reply sent to the running turn.";
    case "rejected":
      switch (receipt.reason) {
        case "stale-defaults":
          return "The conversation settings changed. Review and send again.";
        case "stale-turn":
          return "The active turn changed or can no longer be steered. Your draft was kept.";
        case "queue-full":
          return "The host queue is full. Your draft was kept.";
        case "queue-paused":
          return "The host queue is paused. Your draft was kept.";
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
  runningTurn,
  steerTurnId,
  stop,
  ready,
  bottom,
}: {
  deviceId: string;
  threadId: string;
  replyRevision: string | undefined;
  runningTurn: string | null;
  steerTurnId: string | null;
  stop: ReactNode;
  ready: boolean;
  bottom: number;
}) {
  const [draft, setDraft] = useState<ReplyDraft>(emptyDraft);
  const [loaded, setLoaded] = useState(false);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState("");
  const [optionsTurn, setOptionsTurn] = useState<string | null>(null);
  const current = useRef(draft);
  const busy = useRef(false);
  const mounted = useRef(false);
  const focus = useRef(0);
  const load = useCallback(() => {
    const generation = focus.current;
    setLoaded(false);
    void readReplyDraft(deviceId, threadId).then(
      (stored) => {
        if (!mounted.current || generation !== focus.current) return;
        current.current = stored;
        setDraft(stored);
        setNotice("");
        setLoaded(true);
      },
      () => {
        if (mounted.current && generation === focus.current)
          setNotice("Could not load the saved draft.");
      },
    );
  }, [deviceId, threadId]);

  useFocusEffect(
    useCallback(() => {
      mounted.current = true;
      focus.current++;
      load();
      return () => {
        mounted.current = false;
      };
    }, [load]),
  );

  const persist = useCallback(
    (next: ReplyDraft, expected: ReplyDraft) => writeReplyDraft(deviceId, threadId, next, expected),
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
      if (!mounted.current || busy.current || (kind !== "dismiss" && !isSelected())) return;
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
          if (current.current.pending?.submissionId !== pending.submissionId) return;
          await persist(next, current.current);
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
              await persist(next, current.current);
              update(next);
            },
            transport,
            kind === "retry",
          );
        }
        const deadline = Date.now() + 10_000;
        for (
          let wait = 500;
          kind !== "check" &&
          applyReceipt(saved, receipt) === saved &&
          isSelected() &&
          Date.now() < deadline;
          wait = Math.min(2000, wait * 2)
        ) {
          await new Promise((resolve) => setTimeout(resolve, wait));
          if (!isSelected()) break;
          receipt = await replyStatus(pending, transport);
        }
        if (receipt.disposition !== "unknown") {
          const next = applyReceipt(saved, receipt);
          await persist(next, saved);
          update(next);
          if (
            (receipt.reason === "stale-defaults" || receipt.reason === "stale-turn") &&
            isSelected()
          )
            mobileSync.retry();
        }
        if (mounted.current) setNotice(receiptNotice(receipt));
      } catch (error) {
        if (mounted.current) {
          if (error instanceof ReplyDraftChanged) load();
          else setNotice("Could not save the draft on this phone.");
        }
      } finally {
        busy.current = false;
        if (mounted.current) setWorking(false);
      }
    },
    [isSelected, load, persist],
  );

  useEffect(() => {
    if (ready && loaded && current.current.pending) void run("check", current.current.pending);
  }, [ready, loaded, run]);
  useEffect(() => {
    if (!ready || !loaded || draft.pending?.intent !== "steer") return;
    const pending = draft.pending;
    const timer = setInterval(() => void run("check", pending), 5000);
    return () => clearInterval(timer);
  }, [ready, loaded, draft.pending, run]);

  function submit(intent: "auto" | "queue-tail" | "steer", observedTurnId?: string) {
    const text = current.current.text;
    if (!replyRevision || !text.trim() || current.current.pending) return;
    setOptionsTurn(null);
    void run("send", {
      threadId,
      submissionId: timeOrderedUuid(uuid.v4()),
      messageId: timeOrderedUuid(uuid.v4()),
      createdAt: new Date().toISOString(),
      intent,
      text,
      replyRevision,
      ...(observedTurnId === undefined ? {} : { observedTurnId }),
    });
  }

  if (!replyRevision && !draft.pending && !draft.text) return null;
  const sendDisabled = !loaded || !ready || !replyRevision || working || !draft.text.trim();
  const showOptions =
    runningTurn !== null && (optionsTurn === runningTurn || optionsTurn === "starting");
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
          if (!mounted.current || !loaded || busy.current || current.current.pending) return;
          const previous = current.current;
          const next = { text };
          current.current = next;
          setDraft(next);
          void persist(next, previous).then(
            () => {
              if (mounted.current && current.current === next) setNotice("");
            },
            (error) => {
              if (mounted.current && current.current === next) {
                if (error instanceof ReplyDraftChanged) load();
                else setNotice("Could not save the draft on this phone.");
              }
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
      ) : showOptions ? (
        <View style={styles.row}>
          <Action label="Queue next" disabled={sendDisabled} onPress={() => submit("queue-tail")} />
          {steerTurnId && (
            <Action
              label="Steer now"
              quiet
              disabled={sendDisabled}
              onPress={() => submit("steer", steerTurnId)}
            />
          )}
          <Action label="Hide options" quiet onPress={() => setOptionsTurn(null)} />
        </View>
      ) : (
        <Action
          label={runningTurn === null ? "Send" : "Send options"}
          disabled={runningTurn === null ? sendDisabled : !ready}
          onPress={() => (runningTurn === null ? submit("auto") : setOptionsTurn(runningTurn))}
        />
      )}
      {stop}
    </View>
  );
}
