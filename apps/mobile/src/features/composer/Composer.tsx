import { MOBILE_REPLY_MAX_CHARS, type MobileThreadTail } from "@t3tools/contracts/mobile/v1";
import { IMAGE_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerSendText";
import { timeOrderedUuid } from "@t3tools/shared/ids";
import { uuid } from "expo";
import { useFocusEffect } from "expo-router";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ComponentRef,
  type Ref,
} from "react";
import { ActionSheetIOS, Alert, Image, Pressable, ScrollView, TextInput, View } from "react-native";
import { useMobileModel } from "../../core/model";
import { readReplyDraft, ReplyDraftChanged, writeReplyDraft } from "../../core/replyStorage";
import {
  applyReceipt,
  emptyDraft,
  replyStatus,
  sendReply,
  type Receipt,
  type Reply,
  type ReplyDraft,
} from "../../core/send";
import { mobileSync } from "../../core/sync";
import { haptic } from "../../design/haptics";
import { Icon } from "../../design/icons";
import { Button, IconButton, Spinner, Text } from "../../design/primitives";
import { useTheme } from "../../design/theme";
import { radius, space, typeScale } from "../../design/tokens";
import { showToast } from "../../design/toast";
import { prepareReplyImage, type ReplyImageSource } from "../../replyImages";
import { takeSharedImage, usePendingAttachments } from "../share/pendingAttachments";
import { deletePhotoFile } from "../../core/photoFiles";
import { useHostAction } from "../shared/hostAction";
import { receiptNotice } from "./receiptNotice";

export interface ComposerHandle {
  focus(): void;
  implementPlan(): void;
}

/**
 * The reply dock: text, photos and send. Drafts are saved on the phone as you type, and a send
 * survives app restarts and lost responses: the phone checks the host before retrying.
 */
export function Composer({
  ref,
  deviceId,
  threadId,
  replyRevision,
  imageLimits,
  implementationRevision,
  runningTurn,
  steerTurnId,
  activeTurnId,
  ready,
  onSent,
}: {
  ref?: Ref<ComposerHandle>;
  deviceId: string;
  threadId: string;
  replyRevision: string | undefined;
  imageLimits: typeof MobileThreadTail.Type.replyImageLimits;
  implementationRevision: string | undefined;
  /** The running turn, "starting" while one is about to run, or null when idle. */
  runningTurn: string | null;
  steerTurnId: string | null;
  /** The turn Stop interrupts. */
  activeTurnId: string | null;
  ready: boolean;
  onSent?: () => void;
}) {
  const palette = useTheme();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [draft, setDraft] = useState<ReplyDraft>(emptyDraft);
  const [loaded, setLoaded] = useState(false);
  const [working, setWorking] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [notice, setNotice] = useState<{
    text: string;
    tone: "success" | "warning" | "neutral";
  } | null>(null);
  const current = useRef(draft);
  const busy = useRef(false);
  const mounted = useRef(false);
  const generation = useRef(0);
  const stop = useHostAction({
    settleMs: 8000,
    overrides: { "stale-action": "The turn already ended." },
  });

  const load = useCallback(() => {
    const request = ++generation.current;
    void readReplyDraft(deviceId, threadId).then(
      (stored) => {
        if (!mounted.current || request !== generation.current || busy.current) return;
        current.current = stored;
        setDraft(stored);
        setLoaded(true);
      },
      () => {
        if (mounted.current && request === generation.current)
          setNotice({ text: "Could not load the saved draft.", tone: "warning" });
      },
    );
  }, [deviceId, threadId]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Reload on focus: the share extension or another screen may have changed the draft.
  useFocusEffect(load);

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
      state.status === "ready"
    );
  }, [deviceId, threadId]);

  const run = useCallback(
    async (kind: "send" | "retry" | "check" | "dismiss", pending: Reply) => {
      if (!mounted.current || busy.current || (kind !== "dismiss" && !isSelected())) return;
      busy.current = true;
      setWorking(true);
      setNotice(null);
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
        const message =
          pending.implementationRevision && receipt.reason === "stale-defaults"
            ? {
                text: "The plan or conversation settings changed. Review the plan before trying again.",
                tone: "warning" as const,
              }
            : receiptNotice(receipt);
        if (
          receipt.disposition === "started" ||
          receipt.disposition === "steered" ||
          receipt.disposition === "queued"
        ) {
          haptic.success();
          if (kind !== "check") onSent?.();
          if (receipt.disposition !== "started") showToast(message.text, { tone: "success" });
        } else if (mounted.current && (kind !== "check" || receipt.disposition !== "unknown")) {
          if (receipt.disposition === "rejected") haptic.warning();
          setNotice(message);
        }
      } catch (error) {
        if (mounted.current) {
          if (error instanceof ReplyDraftChanged) load();
          else setNotice({ text: "Could not save the draft on this phone.", tone: "warning" });
        }
      } finally {
        busy.current = false;
        if (mounted.current) setWorking(false);
      }
    },
    [isSelected, load, onSent, persist],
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

  async function attach(source: ReplyImageSource) {
    if (!imageLimits || !isSelected() || busy.current || current.current.pending) return;
    busy.current = true;
    setAttaching(true);
    setNotice(null);
    const request = generation.current;
    try {
      const before = current.current;
      const images = before.images ?? [];
      if (images.length >= imageLimits.maxCount) return;
      const remaining =
        imageLimits.maxImagesBytes - images.reduce((sum, image) => sum + image.sizeBytes, 0);
      if (remaining <= 0) {
        setNotice({ text: "The draft has reached its photo size limit.", tone: "warning" });
        return;
      }
      const prepared = await prepareReplyImage(
        source,
        Math.min(remaining, imageLimits.maxImageBytes),
      );
      if (!prepared) return;
      // A system picker or permission prompt can briefly suspend the socket.
      const deadline = Date.now() + 10_000;
      while (
        mounted.current &&
        request === generation.current &&
        !isSelected() &&
        Date.now() < deadline
      )
        await new Promise((resolve) => setTimeout(resolve, 200));
      if (!mounted.current || request !== generation.current) return;
      if (!isSelected()) throw new Error("Host connection unavailable");
      const upload = await mobileSync.uploadReplyImage(threadId, prepared.bytes);
      if (request !== generation.current || !isSelected()) {
        if (useMobileModel.getState().server?.deviceId === deviceId)
          void mobileSync
            .rpc("releaseReplyImage", { threadId, uploadId: upload.uploadId })
            .catch(() => {});
        return;
      }
      const next = {
        ...current.current,
        images: [
          ...(current.current.images ?? []),
          {
            uploadId: upload.uploadId,
            sizeBytes: upload.sizeBytes,
            ...(prepared.thumbnailUri && { thumbnailUri: prepared.thumbnailUri }),
          },
        ],
      };
      await persist(next, current.current);
      current.current = next;
      setDraft(next);
      haptic.light();
    } catch (error) {
      if (error instanceof ReplyDraftChanged) load();
      if (mounted.current && request === generation.current)
        setNotice({
          text:
            error instanceof Error && error.message.startsWith("Allow camera")
              ? error.message
              : "Could not attach the photo. Check the connection and photo size, then try again.",
          tone: "warning",
        });
    } finally {
      busy.current = false;
      if (mounted.current) setAttaching(false);
    }
  }

  // Photos shared from another app attach one at a time once the thread can take uploads.
  const sharedWaiting = usePendingAttachments((state) => state.byThread[threadId]?.length ?? 0);
  useEffect(() => {
    // A send holds the busy guard, and attach would drop the photo it took.
    if (
      !sharedWaiting ||
      !ready ||
      !loaded ||
      !imageLimits ||
      attaching ||
      working ||
      draft.pending ||
      busy.current
    )
      return;
    const uri = takeSharedImage(threadId);
    // attach reads the latest draft through refs.
    // The shared copy is ours; it goes once the upload has its own.
    if (uri) void attach({ uri }).finally(() => void deletePhotoFile(uri));
    // A finished photo removal changes the images, which retries a photo skipped while it ran.
  }, [
    sharedWaiting,
    ready,
    loaded,
    imageLimits,
    attaching,
    working,
    draft.pending,
    draft.images,
    threadId,
  ]);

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
      void deletePhotoFile(
        before.images?.find((image) => image.uploadId === uploadId)?.thumbnailUri,
      );
      current.current = next;
      if (mounted.current) setDraft(next);
      if (useMobileModel.getState().server?.deviceId === deviceId)
        void mobileSync.rpc("releaseReplyImage", { threadId, uploadId }).catch(() => {});
    } catch (error) {
      if (error instanceof ReplyDraftChanged) load();
      if (mounted.current)
        setNotice({ text: "Could not remove the photo from the draft.", tone: "warning" });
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

  function implementNow() {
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

  useImperativeHandle(ref, () => ({
    focus: () => input.current?.focus(),
    implementPlan: () =>
      Alert.alert(
        "Implement plan?",
        "This starts a Build turn with the conversation's current access mode.",
        [
          { text: "Cancel", style: "cancel" },
          { text: "Implement", onPress: implementNow },
        ],
      ),
  }));

  const images = draft.images ?? [];
  if (!replyRevision && !draft.pending && !draft.text && !images.length) {
    return activeTurnId ? (
      <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm }}>
        <Button
          label="Stop turn"
          icon="stop.fill"
          disabled={!ready || stop.pending}
          onPress={() =>
            void stop.run(() =>
              mobileSync.rpc("interrupt", { threadId, turnId: activeTurnId }, true),
            )
          }
        />
      </View>
    ) : null;
  }
  const hasContent = draft.text.trim().length > 0 || images.length > 0;
  const sendDisabled =
    !loaded ||
    !ready ||
    !replyRevision ||
    working ||
    attaching ||
    !hasContent ||
    (images.length > 0 && !imageLimits);
  const running = runningTurn !== null;
  const canAttach = !!imageLimits && imageLimits.maxCount > images.length && !draft.pending;
  const showStop = running && !hasContent && !!activeTurnId && !draft.pending;

  const openSendMenu = () => {
    if (sendDisabled) return;
    const options = [
      ...(steerTurnId ? [{ label: "Steer now", run: () => submit("steer", steerTurnId) }] : []),
      { label: "Queue next", run: () => submit("queue-tail") },
    ];
    haptic.light();
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: "The agent is working",
        message: steerTurnId
          ? "Steer adds your message to the running turn. Queue sends it when the turn ends."
          : "Queue sends your message when the turn ends.",
        options: [...options.map((option) => option.label), "Cancel"],
        cancelButtonIndex: options.length,
      },
      (index) => options[index]?.run(),
    );
  };

  return (
    <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.xs }}>
      {notice || working || attaching || stop.error ? (
        <View
          accessibilityLiveRegion="polite"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: space.xs,
          }}
        >
          {working || attaching ? <Spinner /> : null}
          <Text
            variant="footnote"
            tone={notice?.tone === "warning" || stop.error ? "warning" : "muted"}
            style={{ flex: 1 }}
          >
            {attaching
              ? "Attaching photo…"
              : working
                ? "Checking with the host…"
                : stop.error || notice?.text}
          </Text>
        </View>
      ) : null}
      {draft.pending && !working ? (
        <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
          <Button
            label="Check outcome"
            size="sm"
            disabled={!ready}
            onPress={() => draft.pending && void run("check", draft.pending)}
          />
          <Button
            label="Retry send"
            size="sm"
            variant="primary"
            disabled={
              !ready || !replyRevision || (!!draft.pending.attachments?.length && !imageLimits)
            }
            onPress={() => draft.pending && void run("retry", draft.pending)}
          />
          <Button
            label="Dismiss"
            size="sm"
            variant="ghost"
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
      ) : null}
      <View
        style={{
          backgroundColor: palette.popover,
          borderRadius: radius.sheet,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: palette.border,
          shadowColor: palette.scheme === "dark" ? palette.chrome : palette.foreground,
          shadowOpacity: palette.scheme === "dark" ? 0.5 : 0.08,
          shadowRadius: 16,
          shadowOffset: { width: 0, height: 4 },
          paddingHorizontal: space.sm,
          paddingVertical: space.xs + 2,
          gap: space.xs,
        }}
      >
        {images.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: space.sm, padding: space.xs }}
          >
            {images.map((image, index) => (
              <View key={image.uploadId}>
                <View
                  style={{
                    width: 56,
                    height: 56,
                    borderRadius: radius.control,
                    overflow: "hidden",
                    backgroundColor: palette.secondary,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Icon name="photo" size={18} color={palette.faintForeground} />
                  {image.thumbnailUri ? (
                    <Image
                      source={{ uri: image.thumbnailUri }}
                      accessibilityLabel={`Photo ${index + 1}`}
                      style={{ position: "absolute", width: 56, height: 56 }}
                    />
                  ) : null}
                </View>
                {!draft.pending ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Remove photo ${index + 1}`}
                    hitSlop={10}
                    disabled={working || attaching}
                    onPress={() => void removeImage(image.uploadId)}
                    style={{
                      position: "absolute",
                      top: -6,
                      right: -6,
                      width: 22,
                      height: 22,
                      borderRadius: 11,
                      backgroundColor: palette.foreground,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Icon name="xmark" size={10} color={palette.background} weight="bold" />
                  </Pressable>
                ) : null}
              </View>
            ))}
          </ScrollView>
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space.xs }}>
          {canAttach ? (
            <IconButton
              icon="plus"
              label="Add photo"
              variant="ghost"
              disabled={!ready || !loaded || working || attaching}
              onPress={() =>
                ActionSheetIOS.showActionSheetWithOptions(
                  { options: ["Take photo", "Choose photo", "Cancel"], cancelButtonIndex: 2 },
                  (index) => {
                    if (index === 0) void attach("camera");
                    if (index === 1) void attach("library");
                  },
                )
              }
            />
          ) : null}
          <TextInput
            ref={input}
            accessibilityLabel="Reply"
            placeholder={running ? "Queue a reply or steer the agent" : "Reply"}
            placeholderTextColor={palette.faintForeground}
            selectionColor={palette.primary}
            keyboardAppearance={palette.scheme}
            multiline
            maxLength={MOBILE_REPLY_MAX_CHARS}
            value={draft.text}
            editable={loaded && !working && !attaching && !draft.pending}
            style={{
              flex: 1,
              ...typeScale.body,
              color: palette.foreground,
              maxHeight: typeScale.body.lineHeight * 6 + 16,
              minHeight: 36,
              paddingHorizontal: space.sm,
              paddingTop: 8,
              paddingBottom: 8,
            }}
            onChangeText={(text) => {
              if (!mounted.current || !loaded || busy.current || current.current.pending) return;
              const previous = current.current;
              const next = { ...previous, text };
              current.current = next;
              setDraft(next);
              void persist(next, previous).then(
                () => {
                  if (mounted.current && current.current === next) setNotice(null);
                },
                (error) => {
                  if (mounted.current && current.current === next) {
                    if (error instanceof ReplyDraftChanged) load();
                    else
                      setNotice({
                        text: "Could not save the draft on this phone.",
                        tone: "warning",
                      });
                  }
                },
              );
            }}
          />
          {showStop ? (
            <IconButton
              icon="stop.fill"
              label="Stop turn"
              variant="destructive"
              disabled={!ready || stop.pending}
              onPress={() =>
                void stop.run(async () => {
                  await mobileSync.rpc("interrupt", { threadId, turnId: activeTurnId! }, true);
                  haptic.warning();
                })
              }
            />
          ) : (
            <IconButton
              icon="arrow.up"
              label={running ? "Queue next" : "Send"}
              variant="primary"
              disabled={sendDisabled || !!draft.pending}
              testID="composer-send"
              onPress={() => submit(running ? "queue-tail" : "auto")}
              onLongPress={running ? openSendMenu : undefined}
            />
          )}
        </View>
      </View>
      {running && hasContent && !draft.pending ? (
        <Text variant="caption" tone="faint" style={{ textAlign: "right", paddingRight: space.xs }}>
          Tap to queue · hold for more options
        </Text>
      ) : null}
    </View>
  );
}
