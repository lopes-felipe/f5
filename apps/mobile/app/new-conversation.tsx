import {
  MOBILE_REPLY_MAX_CHARS,
  MobileNewConversationDefaults,
  MobileReplyReceipt,
  type MobileStartConversation,
} from "@t3tools/contracts/mobile/v1";
import { timeOrderedUuid } from "@t3tools/shared/ids";
import { Schema } from "effect";
import { uuid } from "expo";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Alert, FlatList, Pressable, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useShallow } from "zustand/react/shallow";
import { useMobileModel } from "../src/core/model";
import { readReplyDraft, writeReplyDraft } from "../src/core/replyStorage";
import { emptyDraft, type ReplyDraft } from "../src/core/send";
import { mobileSync } from "../src/core/sync";
import { MobileRpcError } from "../src/core/wsClient";
import { haptic } from "../src/design/haptics";
import { Icon } from "../src/design/icons";
import { InsetItem } from "../src/design/InsetGroup";
import {
  Button,
  Card,
  Chip,
  EmptyState,
  Field,
  Screen,
  Segmented,
  Spinner,
  Text,
} from "../src/design/primitives";
import { useTheme } from "../src/design/theme";
import { space } from "../src/design/tokens";
import { relativeTime } from "../src/features/connection/connection";
import { startableProjects } from "../src/features/conversations/projectPicker";
import { newConversationDraftKey } from "../src/features/share/shareDraft";
import { runtimeModeLabel } from "../src/features/thread/threadControls";

export { RouteErrorBoundary as ErrorBoundary } from "../src/features/shared/ErrorBoundary";

type Defaults = typeof MobileNewConversationDefaults.Type;
type Attempt = typeof MobileStartConversation.Type;
const decodeDefaults = Schema.decodeUnknownSync(MobileNewConversationDefaults);
const decodeReceipt = Schema.decodeUnknownSync(MobileReplyReceipt);

/** Pick a project, then write the first message. Opens straight to the message with `projectId`. */
export default function NewConversation() {
  const params = useLocalSearchParams<{ projectId?: string }>();
  const { shell, server, status, enabled } = useMobileModel(
    useShallow((state) => ({
      shell: state.shell,
      server: state.server,
      status: state.status,
      enabled: !!state.info?.newConversations,
    })),
  );
  const [projectId, setProjectId] = useState<string | null>(params.projectId ?? null);
  const [query, setQuery] = useState("");
  const projects = useMemo(() => startableProjects(shell, query), [shell, query]);
  const project = shell?.projects.find(
    (entry) => entry.id === projectId && entry.canStartConversation,
  );
  const palette = useTheme();

  if (!enabled)
    return (
      <Screen grouped>
        <Stack.Screen options={{ title: "New conversation" }} />
        <EmptyState
          icon="bubble.left.and.text.bubble.right"
          title="Not available"
          message="This host doesn't start conversations from iPhone. Update F5 on the host."
        />
      </Screen>
    );

  if (project && server)
    return (
      <FirstMessage
        key={server.deviceId + ":" + project.id}
        deviceId={server.deviceId}
        serverId={server.serverId}
        projectId={project.id}
        projectName={project.name}
        ready={status === "ready"}
        onChangeProject={params.projectId ? undefined : () => setProjectId(null)}
      />
    );

  return (
    <Screen grouped>
      <Stack.Screen options={{ title: "Choose a project" }} />
      <FlatList
        data={projects}
        keyExtractor={(entry) => entry.id}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: space.xxl }}
        ListHeaderComponent={
          <View style={{ padding: space.lg }}>
            <Field
              value={query}
              onChangeText={setQuery}
              placeholder="Search projects"
              accessibilityLabel="Search projects"
              clearButtonMode="while-editing"
              autoCorrect={false}
              returnKeyType="search"
            />
          </View>
        }
        ListEmptyComponent={
          shell ? (
            <EmptyState
              icon="folder"
              title={query ? "No matching projects" : "No projects"}
              message={
                query ? undefined : "Add a project on the host to start a conversation here."
              }
            />
          ) : (
            <Spinner label="Loading projects" size="large" />
          )
        }
        renderItem={({ item, index }) => (
          <InsetItem index={index} count={projects.length}>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                haptic.selection();
                setProjectId(item.id);
              }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: space.md,
                minHeight: 52,
                paddingHorizontal: space.lg,
                paddingVertical: space.sm,
                backgroundColor: pressed ? palette.controlHover : undefined,
              })}
            >
              <Icon name="folder" size={16} color={palette.mutedForeground} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text variant="callout" numberOfLines={1}>
                  {item.name}
                </Text>
                {item.latestActivityAt ? (
                  <Text variant="caption" tone="muted">
                    Active {relativeTime(item.latestActivityAt, Date.now())}
                  </Text>
                ) : null}
              </View>
              <Icon name="chevron.right" size={12} color={palette.faintForeground} />
            </Pressable>
          </InsetItem>
        )}
      />
    </Screen>
  );
}

function FirstMessage({
  deviceId,
  serverId,
  projectId,
  projectName,
  ready,
  onChangeProject,
}: {
  deviceId: string;
  serverId: string;
  projectId: string;
  projectName: string;
  ready: boolean;
  onChangeProject: (() => void) | undefined;
}) {
  const router = useRouter();
  const draftKey = newConversationDraftKey(projectId);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState<ReplyDraft>(emptyDraft);
  const [defaults, setDefaults] = useState<Defaults | null>(null);
  const [defaultsFailed, setDefaultsFailed] = useState(false);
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
        if (active) setNotice("Couldn't load the draft.");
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
    setDefaultsFailed(false);
    mobileSync.rpc("getNewConversationDefaults", { projectId }, true).then(
      (response) => {
        if (!active) return;
        try {
          setDefaults(decodeDefaults(response));
        } catch {
          setDefaultsFailed(true);
        }
      },
      () => {
        if (active) setDefaultsFailed(true);
      },
    );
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
        haptic.success();
        await saveDraft(emptyDraft);
        showConversation(threadId);
      } else if (receipt?.disposition === "rejected" || action === "discard") {
        const next = { text: saved.text };
        await saveDraft(next);
        current.current = next;
        if (mounted.current) {
          setDraft(next);
          haptic.warning();
          setNotice(
            receipt?.reason === "stale-defaults"
              ? "Project defaults changed. Review them and send again."
              : receipt?.reason === "desktop-composer"
                ? "Use the desktop composer for commands and skills."
                : action === "discard" && receipt?.disposition !== "rejected"
                  ? "Send attempt discarded. Your text was kept."
                  : "The conversation couldn't be started. Your draft was kept.",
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
            ? "Couldn't confirm the send. Check the outcome before starting again."
            : "Couldn't save the draft on this phone.",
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

  const locked = working || !!draft.newConversation;
  return (
    <Screen grouped>
      <Stack.Screen
        options={{
          title: projectName,
          ...(onChangeProject && {
            headerLeft: () => (
              <Button
                label="Projects"
                icon="chevron.left"
                variant="ghost"
                size="sm"
                disabled={locked}
                onPress={onChangeProject}
              />
            ),
          }),
        }}
      />
      <KeyboardAwareScrollView
        bottomOffset={space.xl}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.lg, gap: space.lg }}
      >
        {defaults ? (
          <View style={{ gap: space.md }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              <Chip
                label={defaults.model}
                icon="cpu"
                accessibilityLabel={`Model: ${defaults.model}`}
              />
              <Chip
                label={runtimeModeLabel(defaults.runtimeMode)}
                icon="lock.shield"
                accessibilityLabel={`Access: ${runtimeModeLabel(defaults.runtimeMode)}`}
              />
            </View>
            <Segmented
              value={mode}
              disabled={locked}
              options={[
                { value: "default", label: "Build" },
                { value: "plan", label: "Plan" },
              ]}
              onChange={setMode}
            />
            <Text variant="footnote" tone="muted">
              Runs in the project checkout.
            </Text>
          </View>
        ) : defaultsFailed ? (
          <Card tone="warning">
            <Text variant="footnote">
              Couldn't load project defaults. Check the project and provider on the host.
            </Text>
            <Button
              label="Try again"
              size="sm"
              disabled={!ready}
              onPress={() => setRefresh((value) => value + 1)}
            />
          </Card>
        ) : (
          <Spinner label="Loading project defaults" />
        )}
        <Field
          testID="new-conversation-message"
          accessibilityLabel="First message"
          placeholder="What should the agent do?"
          value={draft.text}
          multiline
          autoFocus
          maxLength={MOBILE_REPLY_MAX_CHARS}
          editable={loaded && !locked}
          style={{ minHeight: 140, textAlignVertical: "top" }}
          onChangeText={(text) => {
            if (busy.current || current.current.newConversation) return;
            const next = { text };
            current.current = next;
            setDraft(next);
            void saveDraft(next).catch(() => {
              if (mounted.current) setNotice("Couldn't save the draft on this phone.");
            });
          }}
        />
        {draft.newConversation ? (
          <View style={{ gap: space.sm }}>
            <Text variant="footnote" tone="warning">
              The last send wasn't confirmed.
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              <Button
                label="Check"
                disabled={!ready || working}
                onPress={() => void send("check")}
              />
              <Button
                label="Retry"
                variant="primary"
                disabled={!ready || working}
                onPress={() => void send("retry")}
              />
              <Button
                label="Discard"
                variant="ghost"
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
          </View>
        ) : (
          <Button
            testID="new-conversation-start"
            label="Start conversation"
            variant="primary"
            icon="arrow.up"
            stretch
            loading={working}
            disabled={!ready || !loaded || !defaults || working || !draft.text.trim()}
            onPress={() => void send("start")}
          />
        )}
        {notice || working ? (
          <Text variant="footnote" tone="muted" accessibilityLiveRegion="polite">
            {working ? "Checking send…" : notice}
          </Text>
        ) : null}
      </KeyboardAwareScrollView>
    </Screen>
  );
}
