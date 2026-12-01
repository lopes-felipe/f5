import { MOBILE_REPLY_MAX_CHARS, type MobileThreadTail } from "@t3tools/contracts/mobile/v1";
import { IMAGE_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerSendText";
import { timeOrderedUuid } from "@t3tools/shared/ids";
import { uuid } from "expo";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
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
import { prepareReplyImage } from "./replyImages";
import { Action, Field, colors, styles } from "./ui";

function receiptNotice(receipt: Receipt) {
  switch (receipt.disposition) {
    case "unknown":
      return "Send outcome unknown.";
    case "queued":
      return "Host accepted the reply into its queue.";
    case "paused":
      switch (receipt.holdReasons?.[0]) {
        case "worktree_missing":
        case "worktree_setup_failed":
          return "Reply queued. Open the conversation on the host to fix its workspace.";
        case "delivery_ambiguous":
        case "delivery_rejected":
          return "Reply queued. An earlier delivery needs attention on the host.";
        case "turn_failed":
          return "Reply queued. The previous turn failed, and the queue is paused.";
        default:
          return "Host accepted the reply. Its queue is paused.";
      }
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
        case "image-unavailable":
          return "A photo expired or is unavailable. Remove it and attach it again.";
        case "image-limit":
          return "The photos exceed this conversation’s attachment limits.";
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
  imageLimits,
  implementationRevision,
  runningTurn,
  steerTurnId,
  ready,
  bottom,
}: {
  deviceId: string;
  threadId: string;
  replyRevision: string | undefined;
  imageLimits: typeof MobileThreadTail.Type.replyImageLimits;
  implementationRevision: string | undefined;
  runningTurn: string | null;
  steerTurnId: string | null;
  ready: boolean;
  bottom: number;
}) {
  const [draft, setDraft] = useState<ReplyDraft>(emptyDraft);
  const [loaded, setLoaded] = useState(false);
  const [working, setWorking] = useState(false);
  const [attaching, setAttaching] = useState(false);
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
          const { pending: _pending, ...next } = current.current;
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
        if (mounted.current)
          setNotice(
            pending.implementationRevision && receipt.reason === "stale-defaults"
              ? "The proposed plan or conversation settings changed. Review the plan before trying again."
              : receiptNotice(receipt),
          );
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
    if (
      !ready ||
      !loaded ||
      !draft.pending ||
      (draft.pending.intent !== "steer" && !draft.pending.implementationRevision)
    )
      return;
    const pending = draft.pending;
    const timer = setInterval(() => void run("check", pending), 5000);
    return () => clearInterval(timer);
  }, [ready, loaded, draft.pending, run]);

  async function attach(source: "camera" | "library") {
    if (!imageLimits || !isSelected() || busy.current || current.current.pending) return;
    busy.current = true;
    setAttaching(true);
    setNotice("");
    const generation = focus.current;
    try {
      const before = current.current;
      const images = before.images ?? [];
      if (images.length >= imageLimits.maxCount) return;
      const remaining =
        imageLimits.maxImagesBytes - images.reduce((sum, image) => sum + image.sizeBytes, 0);
      if (remaining <= 0) {
        setNotice("The draft has reached its photo size limit.");
        return;
      }
      const bytes = await prepareReplyImage(source, Math.min(remaining, imageLimits.maxImageBytes));
      if (!bytes) return;
      // A system picker or permission prompt can temporarily suspend the socket.
      const deadline = Date.now() + 10_000;
      while (
        mounted.current &&
        generation === focus.current &&
        !isSelected() &&
        Date.now() < deadline
      )
        await new Promise((resolve) => setTimeout(resolve, 200));
      if (!mounted.current || generation !== focus.current) return;
      if (!isSelected()) throw new Error("Host connection unavailable");
      const upload = await mobileSync.uploadReplyImage(threadId, bytes);
      if (generation !== focus.current || !isSelected()) {
        if (useMobileModel.getState().server?.deviceId === deviceId)
          void mobileSync
            .rpc("releaseReplyImage", { threadId, uploadId: upload.uploadId })
            .catch(() => {});
        return;
      }
      const next = {
        ...before,
        images: [...images, { uploadId: upload.uploadId, sizeBytes: upload.sizeBytes }],
      };
      await persist(next, before);
      current.current = next;
      setDraft(next);
    } catch (error) {
      if (error instanceof ReplyDraftChanged) load();
      if (mounted.current && generation === focus.current)
        setNotice(
          error instanceof Error && error.message.startsWith("Allow camera")
            ? error.message
            : "Could not attach the photo. Check the connection and photo size, then try again.",
        );
    } finally {
      busy.current = false;
      if (mounted.current) setAttaching(false);
    }
  }

  async function removeImage(uploadId: string) {
    if (busy.current || current.current.pending) return;
    busy.current = true;
    const before = current.current;
    const next = {
      ...before,
      images: (before.images ?? []).filter((image) => image.uploadId !== uploadId),
    };
    try {
      await persist(next, before);
      current.current = next;
      if (mounted.current) setDraft(next);
      if (useMobileModel.getState().server?.deviceId === deviceId)
        void mobileSync.rpc("releaseReplyImage", { threadId, uploadId }).catch(() => {});
    } catch (error) {
      if (error instanceof ReplyDraftChanged) load();
      if (mounted.current) setNotice("Could not remove the photo from the draft.");
    } finally {
      busy.current = false;
    }
  }

  function submit(intent: "auto" | "queue-tail" | "steer", observedTurnId?: string) {
    const { text, images, pending } = current.current;
    if (
      !replyRevision ||
      (!text.trim() && !images?.length) ||
      pending ||
      (images?.length && !imageLimits)
    )
      return;
    setOptionsTurn(null);
    void run("send", {
      threadId,
      submissionId: timeOrderedUuid(uuid.v4()),
      messageId: timeOrderedUuid(uuid.v4()),
      createdAt: new Date().toISOString(),
      intent,
      text: text.trim() || !images?.length ? text : IMAGE_ONLY_BOOTSTRAP_PROMPT,
      ...(images?.length && {
        attachments: images.map(({ uploadId }) => ({ type: "upload" as const, uploadId })),
      }),
      replyRevision,
      ...(observedTurnId === undefined ? {} : { observedTurnId }),
    });
  }

  function implement() {
    if (!replyRevision || !implementationRevision || current.current.pending) return;
    void run("send", {
      threadId,
      submissionId: timeOrderedUuid(uuid.v4()),
      messageId: timeOrderedUuid(uuid.v4()),
      createdAt: new Date().toISOString(),
      intent: "auto",
      text: "Implement the proposed plan.",
      replyRevision,
      implementationRevision,
    });
  }

  const images = draft.images ?? [];
  if (!replyRevision && !draft.pending && !draft.text && !images.length) return null;
  const sendDisabled =
    !loaded ||
    !ready ||
    !replyRevision ||
    working ||
    attaching ||
    (!draft.text.trim() && !images.length) ||
    (images.length > 0 && !imageLimits);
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
        editable={loaded && !working && !attaching && !draft.pending}
        style={{ maxHeight: 144 }}
        onChangeText={(text) => {
          if (!mounted.current || !loaded || busy.current || current.current.pending) return;
          const previous = current.current;
          const next = { ...previous, text };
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
      {images.length > 0 && (
        <View style={styles.row}>
          {images.map((image, index) => (
            <Action
              key={image.uploadId}
              label={draft.pending ? "Photo " + (index + 1) : "Remove photo " + (index + 1)}
              quiet
              disabled={working || attaching || !!draft.pending}
              onPress={() => void removeImage(image.uploadId)}
            />
          ))}
        </View>
      )}
      {imageLimits && imageLimits.maxCount > images.length && !draft.pending && (
        <View style={styles.row}>
          <Action
            label="Choose photo"
            quiet
            disabled={!ready || !loaded || working || attaching}
            onPress={() => void attach("library")}
          />
          <Action
            label="Take photo"
            quiet
            disabled={!ready || !loaded || working || attaching}
            onPress={() => void attach("camera")}
          />
        </View>
      )}
      {working || attaching || notice ? (
        <Text style={styles.muted} accessibilityLiveRegion="polite">
          {attaching ? "Attaching photo…" : working ? "Checking reply…" : notice}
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
            disabled={
              working ||
              !ready ||
              !replyRevision ||
              (!!draft.pending.attachments?.length && !imageLimits)
            }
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
      {implementationRevision && !draft.pending && runningTurn === null && (
        <Action
          label="Implement plan"
          disabled={!ready || !loaded || working || attaching}
          onPress={() =>
            Alert.alert(
              "Implement plan?",
              "This starts a Build turn with the conversation’s current access mode.",
              [
                { text: "Cancel", style: "cancel" },
                { text: "Implement", onPress: implement },
              ],
            )
          }
        />
      )}
    </View>
  );
}
