import {
  MOBILE_REPLY_MAX_CHARS,
  MobileNewConversationDefaults,
  MobileReplyReceipt,
  type MobileStartConversation,
} from "@t3tools/contracts/mobile/v1";
import { timeOrderedUuid } from "@t3tools/shared/ids";
import { Schema } from "effect";
import { uuid } from "expo";
import { useRouter } from "expo-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Alert, ScrollView, Text, View } from "react-native";
import { useMobileModel } from "../src/core/model";
import { readReplyDraft, writeReplyDraft } from "../src/core/replyStorage";
import { emptyDraft, type ReplyDraft } from "../src/core/send";
import { mobileSync } from "../src/core/sync";
import { MobileRpcError } from "../src/core/wsClient";
import { Action, Card, Field, styles } from "../src/ui";

type Defaults = typeof MobileNewConversationDefaults.Type;
type Attempt = typeof MobileStartConversation.Type;
const decodeDefaults = Schema.decodeUnknownSync(MobileNewConversationDefaults);
const decodeReceipt = Schema.decodeUnknownSync(MobileReplyReceipt);

export default function NewConversation() {
  const { shell, server, status, stale, info } = useMobileModel();
  const [projectId, setProjectId] = useState<string | null>(null);
  const project = shell?.projects.find((entry) => entry.id === projectId);
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      style={styles.screen}
      contentContainerStyle={styles.content}
    >
      {project && server && info?.newConversations ? (
        <FirstMessage
          key={server.deviceId + ":" + project.id}
          deviceId={server.deviceId}
          serverId={server.serverId}
          projectId={project.id}
          projectName={project.name}
          ready={status === "ready" && !stale}
        />
      ) : (
        <Card title="Choose a project">
          {shell?.projects
            .filter((entry) => entry.canStartConversation)
            .map(({ id, name }) => (
              <Action key={id} label={name} quiet onPress={() => setProjectId(id)} />
            ))}
        </Card>
      )}
    </ScrollView>
  );
}

function FirstMessage({
  deviceId,
  serverId,
  projectId,
  projectName,
  ready,
}: {
  deviceId: string;
  serverId: string;
  projectId: string;
  projectName: string;
  ready: boolean;
}) {
  const router = useRouter();
  const draftKey = "new-conversation:" + projectId;
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState<ReplyDraft>(emptyDraft);
  const [defaults, setDefaults] = useState<Defaults | null>(null);
  const [mode, setMode] = useState<"default" | "plan">("default");
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  const current = useRef(draft);
  const persisted = useRef(draft);
  const writes = useRef(Promise.resolve());
  const busy = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    void readReplyDraft(deviceId, draftKey).then(
      (stored) => {
        if (!active) return;
        current.current = stored;
        persisted.current = stored;
        setDraft(stored);
        setMode(stored.newConversation?.overrides?.interactionMode ?? "default");
        setLoaded(true);
      },
      () => {
        if (active) setNotice("Could not load the draft.");
      },
    );
    return () => {
      active = false;
      mounted.current = false;
    };
  }, [deviceId, draftKey]);

  useEffect(() => {
    if (!ready) return;
    let active = true;
    setDefaults(null);
    void mobileSync
      .rpc("getNewConversationDefaults", { projectId }, true)
      .then(
        (response) => {
          if (active) setDefaults(decodeDefaults(response));
        },
        () => {
          if (active)
            setNotice(
              "Could not load project defaults. Check the project and provider on the host.",
            );
        },
      )
      .catch(() => {
        if (active) setNotice("Could not read project defaults.");
      });
    return () => {
      active = false;
    };
  }, [projectId, ready, refresh]);

  function showConversation(threadId: string) {
    if (mounted.current && useMobileModel.getState().server?.deviceId === deviceId)
      router.replace({ pathname: "/thread/[serverId]/[threadId]", params: { serverId, threadId } });
  }

  async function saveDraft(next: ReplyDraft) {
    const write = writes.current.then(async () => {
      await writeReplyDraft(deviceId, draftKey, next, persisted.current);
      persisted.current = next;
    });
    writes.current = write.catch(() => {});
    await write;
  }

  async function send(action: "start" | "retry" | "check" | "discard") {
    const before = current.current;
    const text = before.text.trim();
    if (!ready || busy.current || !loaded) return;
    let attempt: Attempt;
    if (action === "start") {
      if (!defaults || !text || before.newConversation) return;
      attempt = {
        projectId,
        defaultsRevision: defaults.revision,
        threadId: timeOrderedUuid(uuid.v4()),
        messageId: timeOrderedUuid(uuid.v4()),
        submissionId: timeOrderedUuid(uuid.v4()),
        createdAt: new Date().toISOString(),
        text,
        ...(mode === "plan" && { overrides: { interactionMode: mode } }),
      };
    } else {
      if (!before.newConversation) return;
      attempt = before.newConversation;
    }
    busy.current = true;
    setWorking(true);
    setNotice("");
    const saved = { ...before, newConversation: attempt };
    try {
      if (action === "start") {
        await saveDraft(saved);
        current.current = saved;
        if (mounted.current) setDraft(saved);
      }
      if (!mounted.current || useMobileModel.getState().server?.deviceId !== deviceId) return;
      const { threadId, messageId, submissionId } = attempt;
      const known =
        action === "start"
          ? null
          : decodeReceipt(
              await mobileSync.rpc("submissionStatus", { threadId, messageId, submissionId }, true),
            );
      const receipt =
        known?.disposition !== "unknown" && known !== null
          ? known
          : action === "check" || action === "discard"
            ? known
            : decodeReceipt(await mobileSync.rpc("startConversation", attempt, true));
      if (receipt?.disposition === "started") {
        await saveDraft(emptyDraft);
        showConversation(threadId);
      } else if (receipt?.disposition === "rejected" || action === "discard") {
        const next = { text: saved.text };
        await saveDraft(next);
        current.current = next;
        if (mounted.current) {
          setDraft(next);
          setNotice(
            receipt?.reason === "stale-defaults"
              ? "Project defaults changed. Review them and send again."
              : receipt?.reason === "desktop-composer"
                ? "Use the desktop composer for commands and skills."
                : "The conversation could not be started. Your draft was kept.",
          );
          setRefresh((value) => value + 1);
        }
      } else if (mounted.current) {
        setNotice("Send outcome unknown. Check the host or retry the same request.");
      }
    } catch (error) {
      if (mounted.current)
        setNotice(
          error instanceof MobileRpcError || current.current.newConversation
            ? "Could not confirm the send. Check the outcome before starting again."
            : "Could not save the draft on this phone.",
        );
    } finally {
      busy.current = false;
      if (mounted.current) setWorking(false);
    }
  }

  const recover = useEffectEvent(() => {
    if (current.current.newConversation) void send("check");
  });
  useEffect(() => {
    if (ready && loaded) recover();
  }, [ready, loaded]);

  return (
    <Card title={projectName}>
      {defaults ? (
        <>
          <Text style={styles.muted}>Runs in the project checkout.</Text>
          <Text style={styles.muted}>
            {defaults.model} · {defaults.runtimeMode}
          </Text>
          <Action
            label={mode === "plan" ? "Mode: Plan" : "Mode: Build"}
            quiet
            disabled={working || !!draft.newConversation}
            onPress={() => setMode(mode === "plan" ? "default" : "plan")}
          />
        </>
      ) : (
        <Action
          label="Reload project defaults"
          quiet
          disabled={!ready || working}
          onPress={() => setRefresh((value) => value + 1)}
        />
      )}
      <Field
        accessibilityLabel="First message"
        placeholder="Message"
        value={draft.text}
        multiline
        maxLength={MOBILE_REPLY_MAX_CHARS}
        editable={loaded && !working && !draft.newConversation}
        onChangeText={(text) => {
          if (busy.current || current.current.newConversation) return;
          const next = { text };
          current.current = next;
          setDraft(next);
          void saveDraft(next).catch(() => {
            if (mounted.current) setNotice("Could not save the draft on this phone.");
          });
        }}
      />
      {draft.newConversation ? (
        <View style={styles.row}>
          <Action
            label="Check outcome"
            quiet
            disabled={!ready || working}
            onPress={() => void send("check")}
          />
          <Action
            label="Retry send"
            disabled={!ready || working}
            onPress={() => void send("retry")}
          />
          <Action
            label="Discard send attempt"
            quiet
            disabled={!ready || working}
            onPress={() =>
              Alert.alert(
                "Discard this send attempt?",
                "F5 will check the host first and keep your text.",
                [
                  { text: "Cancel", style: "cancel" },
                  { text: "Discard attempt", onPress: () => void send("discard") },
                ],
              )
            }
          />
        </View>
      ) : (
        <Action
          label="Start conversation"
          disabled={!ready || !loaded || !defaults || working || !draft.text.trim()}
          onPress={() => void send("start")}
        />
      )}
      {(notice || working) && (
        <Text accessibilityLiveRegion="polite" style={styles.muted}>
          {working ? "Checking send…" : notice}
        </Text>
      )}
    </Card>
  );
}
